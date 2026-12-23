import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const ByteBuffer = require('bytebuffer');
const { Proto } = require('futu-api');
const protoIdPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'node_modules',
  'futu-api',
  'dist',
  'src',
  'proto',
  'protoid.json'
);
const PROTO_ID = JSON.parse(fs.readFileSync(protoIdPath, 'utf8'));

const { Trd_Common } = Proto;
const HEAD_SIGN = 'ft-v1.0\0';
const HEAD_LENGTH = 44;

function toNum(v, fallback = 0) {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toStrId(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object' && typeof v.toString === 'function') return v.toString();
  return String(v);
}

/**
 * Resolve & enforce trading environment safety lock.
 * Defaults strictly to TrdEnv_Simulate (0).
 * Refuses TrdEnv_Real (1) unless BOTH FUTU_TRD_ENV=REAL and FUTU_ALLOW_REAL=YES_I_CONFIRM.
 */
export function resolveTrdEnv(env = process.env) {
  const raw = (env.FUTU_TRD_ENV || 'SIMULATE').trim().toUpperCase();
  if (raw === 'SIMULATE' || raw === 'PAPER' || raw === 'SIM') {
    return { trdEnv: Trd_Common.TrdEnv.TrdEnv_Simulate, label: 'SIMULATE' };
  }
  if (raw === 'REAL' || raw === 'LIVE') {
    if ((env.FUTU_ALLOW_REAL || '').trim() !== 'YES_I_CONFIRM') {
      throw new Error(
        '安全锁拦截：禁止切换到实盘（REAL）。如需实盘，必须同时设置 FUTU_TRD_ENV=REAL 与 FUTU_ALLOW_REAL=YES_I_CONFIRM。'
      );
    }
    return { trdEnv: Trd_Common.TrdEnv.TrdEnv_Real, label: 'REAL' };
  }
  throw new Error(`无效的 FUTU_TRD_ENV="${raw}"，仅支持 SIMULATE 或 REAL。`);
}

export class FutuPaperClient {
  constructor(opts = {}) {
    this.host = opts.host || process.env.FUTU_HOST || '127.0.0.1';
    this.port = Number(opts.port || process.env.FUTU_PORT || 33333);
    this.isSSL = Boolean(opts.isSSL ?? (process.env.FUTU_ENABLE_SSL === 'true'));
    this.wsKey = opts.wsKey ?? (process.env.FUTU_WS_KEY || '');
    this.reqTimeout = Number(opts.reqTimeout || 10000);
    this.userID = opts.userID || (process.env.FUTU_USER_ID ? Number(process.env.FUTU_USER_ID) : 0);
    this.pwdMd5 = opts.pwdMd5 || process.env.FUTU_PWD_MD5 || '';
    const resolved = resolveTrdEnv();
    this.trdEnv = opts.trdEnv ?? resolved.trdEnv;
    this.trdEnvLabel = this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Real ? 'REAL' : 'SIMULATE';

    if (this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Real && process.env.FUTU_ALLOW_REAL !== 'YES_I_CONFIRM') {
      throw new Error('安全锁拦截：必须设置 FUTU_ALLOW_REAL=YES_I_CONFIRM 才能初始化实盘客户端。');
    }

    this.ws = null;
    this.connID = null;
    this.reqSeq = 1;
    this.serialNo = 1;
    this.pending = new Map();
  }

  _pack(cmd, reqId, payload) {
    const buf = new ByteBuffer();
    buf.writeUTF8String(HEAD_SIGN);
    buf.writeUint32(cmd);
    buf.writeUint64(reqId);
    buf.append(payload);
    buf.flip();
    return buf.toArrayBuffer();
  }

  _unpack(data) {
    const buf = new ByteBuffer(data.byteLength, false);
    buf.append(data);
    buf.flip();
    const sign = buf.readUTF8String(8);
    const cmd = buf.readUint32();
    const reqId = buf.readUint64().toNumber();
    const error = buf.readInt32();
    const errMsg = buf.readUTF8String(20).replace(/\0/g, '');
    const body = data.byteLength > HEAD_LENGTH ? buf.readBytes(data.byteLength - HEAD_LENGTH).toArrayBuffer() : null;
    return { sign, cmd, reqId, error, errMsg, data: body };
  }

  _onMessage(raw) {
    if (!raw || !(raw instanceof Buffer)) return;
    const pkt = this._unpack(raw);
    const handler = this.pending.get(pkt.reqId);
    if (!handler) return;
    this.pending.delete(pkt.reqId);
    clearTimeout(handler.timer);
    if (pkt.error !== 0) {
      handler.reject(new Error(`FutuOpenD 协议错误 (${pkt.error}): ${pkt.errMsg}`));
      return;
    }
    if (!pkt.sign.includes(HEAD_SIGN)) {
      handler.reject(new Error('FutuOpenD 响应头标识无效'));
      return;
    }
    handler.resolve(pkt.data);
  }

  async _request(name, c2s) {
    const proto = Proto[name];
    const cmd = PROTO_ID[name];
    if (!proto || !cmd) {
      throw new Error(`未知协议: ${name}`);
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket 尚未连接到 FutuOpenD');
    }
    if (proto.C2S && c2s) {
      const errMsg = proto.C2S.verify(c2s);
      if (errMsg) throw new Error(`协议 ${name} 参数校验失败: ${errMsg}`);
    }
    const payload = proto.Request.encode({ c2s: c2s || {} }).finish();
    const reqId = ++this.reqSeq;

    const responseBuf = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`请求 ${name} 超时 (${this.reqTimeout}ms)`));
      }, this.reqTimeout);

      this.pending.set(reqId, { resolve, reject, timer });
      this.ws.send(this._pack(cmd, reqId, payload), err => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(reqId);
          reject(err);
        }
      });
    });

    const decoded = proto.Response.decode(new Uint8Array(responseBuf));
    if (decoded.retType !== 0) {
      throw new Error(`FutuOpenD ${name} 失败 (retType=${decoded.retType}, errCode=${decoded.errCode}): ${decoded.retMsg}`);
    }
    return decoded.s2c || {};
  }

  async connect() {
    const url = `${this.isSSL ? 'wss' : 'ws'}://${this.host}:${this.port}`;
    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.terminate(); } catch { /* ignore */ }
          reject(Object.assign(new Error(`连接 ${url} 超时`), { code: 'ETIMEDOUT' }));
        }
      }, this.reqTimeout);

      ws.once('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });

      ws.once('error', err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      ws.on('message', data => this._onMessage(data));
      ws.on('close', () => {
        for (const [, h] of this.pending.entries()) {
          clearTimeout(h.timer);
          h.reject(new Error('与 FutuOpenD 的连接已断开'));
        }
        this.pending.clear();
      });
    });

    const initReq = {
      clientVer: 100,
      clientID: 'core49-futu-bridge'
    };
    if (this.wsKey) {
      const isMd5 = /^[a-f0-9]{32}$/i.test(this.wsKey);
      initReq.websocketKey = isMd5
        ? this.wsKey
        : crypto.createHash('md5').update(this.wsKey).digest('hex');
    }

    const initRes = await this._request('InitWebSocket', initReq);
    if (initRes.connID) this.connID = initRes.connID;

    const state = await this._request('GetGlobalState', { userID: this.userID || 0 });
    if (state.connID) this.connID = state.connID;

    if (this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Real) {
      if (!this.pwdMd5) {
        throw new Error('实盘模式必须提供 FUTU_PWD_MD5（交易密码的 MD5）以解锁交易。');
      }
      await this._request('Trd_UnlockTrade', { unlock: true, pwdMD5: this.pwdMd5 });
    }

    return {
      url,
      connID: toStrId(this.connID),
      trdLogined: Boolean(state.trdLogined),
      qotLogined: Boolean(state.qotLogined)
    };
  }

  close() {
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  _nextPacketID() {
    return {
      connID: this.connID || 0,
      serialNo: ++this.serialNo
    };
  }

  async getUsAccount(preferredAccId = process.env.FUTU_ACC_ID || '') {
    const res = await this._request('Trd_GetAccList', { userID: this.userID || 0 });
    const list = res.accList || [];
    const usMarket = Trd_Common.TrdMarket.TrdMarket_US;

    const candidates = list.filter(acc => {
      const envMatch = acc.trdEnv === this.trdEnv;
      const authList = acc.trdMarketAuthList || [];
      const marketMatch = authList.includes(usMarket);
      return envMatch && marketMatch;
    });

    if (candidates.length === 0) {
      const summary = list.map(a => `id=${toStrId(a.accID)}, env=${a.trdEnv}, markets=[${(a.trdMarketAuthList || []).join(',')}]`).join('; ');
      throw new Error(`未找到匹配环境 (${this.trdEnvLabel}) 且支持美股的账户。当前可用账户: ${summary || '无'}`);
    }

    let picked = candidates[0];
    if (preferredAccId) {
      const exact = candidates.find(a => toStrId(a.accID) === String(preferredAccId).trim());
      if (!exact) {
        throw new Error(`未找到指定 FUTU_ACC_ID=${preferredAccId} 的 ${this.trdEnvLabel} 美股账户`);
      }
      picked = exact;
    }

    if (this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Simulate && picked.trdEnv !== Trd_Common.TrdEnv.TrdEnv_Simulate) {
      throw new Error('安全锁拦截：选中的账户不是模拟盘账户！');
    }

    return {
      accID: picked.accID,
      accIdStr: toStrId(picked.accID),
      trdEnv: picked.trdEnv,
      trdEnvLabel: this.trdEnvLabel,
      trdMarket: usMarket,
      accType: picked.accType,
      header: {
        trdEnv: picked.trdEnv,
        accID: picked.accID,
        trdMarket: usMarket
      }
    };
  }

  async getFunds(acc) {
    const res = await this._request('Trd_GetFunds', {
      header: acc.header,
      refreshCache: true,
      currency: Trd_Common.Currency.Currency_USD
    });
    const f = res.funds || {};
    return {
      totalAssets: toNum(f.totalAssets),
      cash: toNum(f.cash),
      power: toNum(f.power),
      marketVal: toNum(f.marketVal),
      currency: 'USD'
    };
  }

  async getPositions(acc) {
    const res = await this._request('Trd_GetPositionList', {
      header: acc.header,
      refreshCache: true
    });
    return (res.positionList || []).map(p => {
      const rawCode = String(p.code || '');
      const ticker = rawCode.replace(/^US\./i, '').toUpperCase();
      return {
        ticker,
        code: rawCode || `US.${ticker}`,
        qty: toNum(p.qty),
        canSellQty: toNum(p.canSellQty),
        costPrice: toNum(p.costPrice),
        nominalPrice: toNum(p.price),
        marketVal: toNum(p.val),
        plVal: toNum(p.plVal),
        plRatio: toNum(p.plRatio) / 100
      };
    });
  }

  async placeUsLimitOrder(acc, { ticker, side, qty, price }) {
    if (this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Simulate && acc.trdEnv !== Trd_Common.TrdEnv.TrdEnv_Simulate) {
      throw new Error('安全锁拦截：禁止向非模拟盘账户下单。');
    }
    const cleanQty = Math.floor(Number(qty));
    if (!Number.isFinite(cleanQty) || cleanQty <= 0) {
      throw new Error(`无效下单数量: ${qty}`);
    }
    const upperSide = String(side).toUpperCase();
    const isBuy = upperSide === 'BUY';
    const isSell = upperSide === 'SELL';
    if (!isBuy && !isSell) {
      throw new Error(`无效下单方向: ${side}`);
    }

    // Marketable limit price (+0.5% for BUY, -0.5% for SELL) rounded to 2 decimals
    const rawLimit = isBuy ? Number(price) * 1.005 : Number(price) * 0.995;
    const limitPrice = Number(rawLimit.toFixed(2));
    if (!Number.isFinite(limitPrice) || limitPrice <= 0) {
      throw new Error(`无效限价: ${price}`);
    }

    const res = await this._request('Trd_PlaceOrder', {
      packetID: this._nextPacketID(),
      header: acc.header,
      trdSide: isBuy ? Trd_Common.TrdSide.TrdSide_Buy : Trd_Common.TrdSide.TrdSide_Sell,
      orderType: Trd_Common.OrderType.OrderType_Normal,
      code: String(ticker).replace(/^US\./i, '').toUpperCase(),
      qty: cleanQty,
      price: limitPrice,
      secMarket: Trd_Common.TrdSecMarket.TrdSecMarket_US
    });

    return {
      orderID: toStrId(res.orderID),
      ticker: String(ticker).replace(/^US\./i, '').toUpperCase(),
      side: upperSide,
      qty: cleanQty,
      limitPrice
    };
  }
}

export { Trd_Common };
