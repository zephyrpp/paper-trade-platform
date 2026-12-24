import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Long = require('long');
const { Proto } = require('futu-api');
const PARKING_ETFS = new Set(['BIL', 'GLD', 'SHV', 'SGOV']);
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
    this.port = Number(opts.port || process.env.FUTU_PORT || 11111);
    this.reqTimeout = Number(opts.reqTimeout || 10000);
    this.userID = opts.userID || (process.env.FUTU_USER_ID ? Number(process.env.FUTU_USER_ID) : 0);
    this.pwdMd5 = opts.pwdMd5 || process.env.FUTU_PWD_MD5 || '';
    const resolved = resolveTrdEnv();
    this.trdEnv = opts.trdEnv ?? resolved.trdEnv;
    this.trdEnvLabel = this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Real ? 'REAL' : 'SIMULATE';

    if (this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Real && process.env.FUTU_ALLOW_REAL !== 'YES_I_CONFIRM') {
      throw new Error('安全锁拦截：必须设置 FUTU_ALLOW_REAL=YES_I_CONFIRM 才能初始化实盘客户端。');
    }

    this.socket = null;
    this.rxBuf = Buffer.alloc(0);
    this.connID = null;
    this.serialNo = 0;
    this.pending = new Map();
  }

  _pack(protoId, serialNo, bodyUint8) {
    const bodyBuf = Buffer.from(bodyUint8);
    const header = Buffer.alloc(HEAD_LENGTH);
    header.write('FT', 0, 'ascii');       // [0..1]  arrHeaderFlag
    header.writeUInt32LE(protoId, 2);     // [2..5]  nProtoID
    header.writeUInt8(0, 6);              // [6]     nProtoFmtType (0 = Protobuf)
    header.writeUInt8(0, 7);              // [7]     nProtoVer
    header.writeUInt32LE(serialNo, 8);    // [8..11] nSerialNo
    header.writeUInt32LE(bodyBuf.length, 12); // [12..15] nBodyLen
    const sha1 = crypto.createHash('sha1').update(bodyBuf).digest();
    sha1.copy(header, 16);                // [16..35] arrBodySHA1 (20 bytes)
    // [36..43] arrReserved (8 zero bytes)
    return Buffer.concat([header, bodyBuf]);
  }

  _onData(chunk) {
    this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
    while (this.rxBuf.length >= HEAD_LENGTH) {
      const flag = this.rxBuf.subarray(0, 2).toString('ascii');
      if (flag !== 'FT') {
        this._rejectAll(new Error(`FutuOpenD TCP 协议头标识无效: "${flag}"`));
        this.close();
        return;
      }
      const protoId = this.rxBuf.readUInt32LE(2);
      const protoFmtType = this.rxBuf.readUInt8(6);
      const serialNo = this.rxBuf.readUInt32LE(8);
      const bodyLen = this.rxBuf.readUInt32LE(12);
      const frameLen = HEAD_LENGTH + bodyLen;
      if (this.rxBuf.length < frameLen) return; // Wait for full packet

      const body = this.rxBuf.subarray(HEAD_LENGTH, frameLen);
      this.rxBuf = this.rxBuf.subarray(frameLen);

      const handler = this.pending.get(serialNo);
      if (!handler) continue;
      this.pending.delete(serialNo);
      clearTimeout(handler.timer);

      if (protoFmtType !== 0) {
        handler.reject(new Error(`不支持的响应格式类型 nProtoFmtType=${protoFmtType} (protoId=${protoId})`));
        continue;
      }
      handler.resolve(Buffer.from(body));
    }
  }

  _rejectAll(err) {
    for (const [, h] of this.pending.entries()) {
      clearTimeout(h.timer);
      h.reject(err);
    }
    this.pending.clear();
  }

  async _request(name, c2s) {
    const proto = Proto[name];
    const protoId = PROTO_ID[name];
    if (!proto || !protoId) {
      throw new Error(`未知协议: ${name}`);
    }
    if (!this.socket || this.socket.destroyed) {
      throw new Error('TCP 尚未连接到 FutuOpenD');
    }
    if (proto.C2S && c2s) {
      const errMsg = proto.C2S.verify(c2s);
      if (errMsg) throw new Error(`协议 ${name} 参数校验失败: ${errMsg}`);
    }
    const payload = proto.Request.encode({ c2s: c2s || {} }).finish();
    const serialNo = ++this.serialNo;
    const frame = this._pack(protoId, serialNo, payload);

    const responseBuf = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(serialNo);
        reject(new Error(`请求 ${name} 超时 (${this.reqTimeout}ms)`));
      }, this.reqTimeout);

      this.pending.set(serialNo, { resolve, reject, timer });
      this.socket.write(frame, err => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(serialNo);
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
    await new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      this.rxBuf = Buffer.alloc(0);

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(Object.assign(new Error(`连接 ${this.host}:${this.port} 超时`), { code: 'ETIMEDOUT' }));
        }
      }, this.reqTimeout);

      socket.once('connect', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });

      socket.once('error', err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      socket.on('data', chunk => this._onData(chunk));
      socket.on('close', () => {
        this._rejectAll(new Error('与 FutuOpenD 的 TCP 连接已断开'));
      });
    });

    const initRes = await this._request('InitConnect', {
      clientVer: 100,
      clientID: 'core49-futu-bridge',
      recvNotify: false,
      packetEncAlgo: -1,
      pushProtoFmt: 0,
      programmingLanguage: 'JavaScript'
    });

    if (initRes.connID !== undefined && initRes.connID !== null) {
      this.connID = initRes.connID;
    }
    if (!this.userID && initRes.loginUserID) {
      this.userID = initRes.loginUserID;
    }

    const state = await this._request('GetGlobalState', { userID: this.userID || 0 });

    if (this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Real) {
      if (!this.pwdMd5) {
        throw new Error('实盘模式必须提供 FUTU_PWD_MD5（交易密码的 MD5）以解锁交易。');
      }
      await this._request('Trd_UnlockTrade', { unlock: true, pwdMD5: this.pwdMd5 });
    }

    return {
      url: `tcp://${this.host}:${this.port}`,
      connID: toStrId(this.connID),
      loginUserID: toStrId(this.userID),
      trdLogined: Boolean(state.trdLogined),
      qotLogined: Boolean(state.qotLogined)
    };
  }

  close() {
    if (this.socket) {
      try { this.socket.end(); this.socket.destroy(); } catch { /* ignore */ }
      this.socket = null;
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

  async getOrderList(acc) {
    const res = await this._request('Trd_GetOrderList', {
      header: acc.header,
      refreshCache: true
    });
    return (res.orderList || []).map(o => ({
      orderID: toStrId(o.orderID),
      rawOrderID: o.orderID,
      code: String(o.code || ''),
      ticker: String(o.code || '').replace(/^US\./i, '').toUpperCase(),
      trdSide: o.trdSide,
      orderStatus: o.orderStatus,
      qty: toNum(o.qty),
      dealtQty: toNum(o.dealtQty),
      price: toNum(o.price),
      dealtAvgPrice: toNum(o.dealtAvgPrice)
    }));
  }

  async modifyUsOrder(acc, { orderID, op = Trd_Common.ModifyOrderOp.ModifyOrderOp_Normal, qty, price }) {
    if (this.trdEnv === Trd_Common.TrdEnv.TrdEnv_Simulate && acc.trdEnv !== Trd_Common.TrdEnv.TrdEnv_Simulate) {
      throw new Error('安全锁拦截：禁止修改非模拟盘账户订单。');
    }
    const idVal = typeof orderID === 'object' && orderID !== null && typeof orderID.low === 'number'
      ? orderID
      : Long.fromString(String(orderID), true);
    const req = {
      packetID: this._nextPacketID(),
      header: acc.header,
      orderID: idVal,
      modifyOrderOp: op
    };
    if (op === Trd_Common.ModifyOrderOp.ModifyOrderOp_Normal) {
      if (qty !== undefined && qty !== null) req.qty = Math.floor(Number(qty));
      if (price !== undefined && price !== null) req.price = Number(Number(price).toFixed(2));
    }
    const res = await this._request('Trd_ModifyOrder', req);
    return { orderID: toStrId(res.orderID || orderID), op, qty: req.qty, price: req.price };
  }

  async placeUsLimitOrder(acc, { ticker, side, qty, price, bufferPct }) {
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

    const cleanTicker = String(ticker).replace(/^US\./i, '').toUpperCase();
    // Tighter ±0.1% buffer for low-vol cash parking ETFs; ±0.5% for Core-49 stocks
    const effectiveBuffer = bufferPct !== undefined
      ? Number(bufferPct)
      : PARKING_ETFS.has(cleanTicker) ? 0.001 : 0.005;
    const rawLimit = isBuy ? Number(price) * (1 + effectiveBuffer) : Number(price) * (1 - effectiveBuffer);
    const limitPrice = Number(rawLimit.toFixed(2));
    if (!Number.isFinite(limitPrice) || limitPrice <= 0) {
      throw new Error(`无效限价: ${price}`);
    }

    const res = await this._request('Trd_PlaceOrder', {
      packetID: this._nextPacketID(),
      header: acc.header,
      trdSide: isBuy ? Trd_Common.TrdSide.TrdSide_Buy : Trd_Common.TrdSide.TrdSide_Sell,
      orderType: Trd_Common.OrderType.OrderType_Normal,
      code: cleanTicker,
      qty: cleanQty,
      price: limitPrice,
      secMarket: Trd_Common.TrdSecMarket.TrdSecMarket_US
    });

    return {
      orderID: toStrId(res.orderID),
      ticker: cleanTicker,
      side: upperSide,
      qty: cleanQty,
      limitPrice
    };
  }
}

export { Trd_Common };
