import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_FILE = path.join(__dirname, 'docs', 'snapshot.json');
const FUTU_SNAPSHOT_FILE = path.join(__dirname, 'docs', 'futu_snapshot.json');
const DASHBOARD_URL = 'https://zephyrpp.github.io/paper-trade-platform/';
const FUTU_DASHBOARD_URL = 'https://zephyrpp.github.io/paper-trade-platform/futu.html';
const DRY_RUN = process.argv.includes('--dry-run');
const modeArg = process.argv.find(a => a.startsWith('--mode='));
const MODE = modeArg ? modeArg.split('=')[1].trim().toLowerCase() : 'morning';
const sourceArg = process.argv.find(a => a.startsWith('--source='));
const SOURCE = sourceArg ? sourceArg.split('=')[1].trim().toLowerCase() : 'cloud';

function fmt$(v) {
  return '$' + Math.round(Number(v) || 0).toLocaleString('en-US');
}
function fmtPct(v, d = 1) {
  return `${(Number(v) * 100).toFixed(d)}%`;
}
function fmtSignedPct(v, d = 1) {
  const n = Number(v) || 0;
  return `${n >= 0 ? '+' : ''}${(n * 100).toFixed(d)}%`;
}

function signPayload(payload, secret) {
  if (secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const stringToSign = `${timestamp}\n${secret}`;
    const sign = crypto.createHmac('sha256', stringToSign).update('').digest('base64');
    payload.timestamp = timestamp;
    payload.sign = sign;
  }
  return payload;
}

function buildTradePayload(s, secret) {
  const a = s.account;
  const rw = s.riskWall || { ok: true, code: 'PASS', reason: '' };
  const lct = s.lastCycleTrades || { date: a.lastRunDate || s.spy?.date || '', buys: [], sells: [] };
  const date = lct.date || a.lastRunDate || s.spy?.date || new Date().toISOString().slice(0, 10);
  const buys = Array.isArray(lct.buys) ? lct.buys : [];
  const sells = Array.isArray(lct.sells) ? lct.sells : [];

  const headerColor = !rw.ok ? 'red' : 'blue';
  const title = !rw.ok
    ? `Core-49 风控墙告警 · ${date}`
    : `Core-49 交易成交通知 · ${date}`;

  const elements = [];

  if (!rw.ok) {
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**风控墙触发阻断**\n• 状态：**${rw.code}**\n• 原因：${rw.reason || '未提供原因'}`
      }
    });
  }

  if (buys.length > 0) {
    const buyLines = buys
      .map(b => `• **BUY ${b.ticker}** ${b.shares}股 @ **$${Number(b.price).toFixed(2)}** ｜ 止损 $${Number(b.initialStop).toFixed(2)}`)
      .join('\n');
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: `**买入成交（${buys.length}）**\n${buyLines}` }
    });
  }

  if (sells.length > 0) {
    const sellLines = sells
      .map(t => `• **SELL ${t.ticker}** ${t.shares}股 @ **$${Number(t.price).toFixed(2)}**（${fmtSignedPct(t.pnlPct, 2)}）｜ ${t.reason}`)
      .join('\n');
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: `**卖出成交（${sells.length}）**\n${sellLines}` }
    });
  }

  if (elements.length > 0) elements.push({ tag: 'hr' });

  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content:
        `**更新后账户**\n` +
        `• 总资产：**${fmt$(a.totalEquity)}**（累计 **${fmtSignedPct(a.totalReturnPct, 2)}**）\n` +
        `• 可用现金：**${fmt$(a.cash)}**（泊车：**${a.activeCashTicker}**）｜ 槽位：**${a.usedSlots}/${a.maxSlots}**`
    }
  });

  elements.push({
    tag: 'action',
    actions: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '打开云端可视化看板' },
        type: 'primary',
        url: DASHBOARD_URL
      }
    ]
  });

  return signPayload({
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: headerColor,
        title: { tag: 'plain_text', content: title }
      },
      elements
    }
  }, secret);
}

function buildMorningPayload(s, secret) {
  const a = s.account;
  const qqq = s.qqq || s.spy;
  const gld = s.gld || { close: 0, ma100: 0, bull: false };
  const rw = s.riskWall || { ok: true, code: 'PASS', reason: '' };
  const date = a.lastRunDate || s.spy?.date || new Date().toISOString().slice(0, 10);

  const headerColor = !rw.ok ? 'red' : qqq.bull ? 'green' : 'orange';
  const regimeLabel = qqq.bull ? 'BULL · 允许开仓' : 'BEAR · 休眠泊车';

  const accountMd =
    `**账户概览**\n` +
    `• 总资产：**${fmt$(a.totalEquity)}**（累计 **${fmtSignedPct(a.totalReturnPct, 2)}**）\n` +
    `• 最大回撤：**${fmtPct(a.maxDD, 2)}** ｜ 槽位：**${a.usedSlots}/${a.maxSlots}**\n` +
    `• 闲置资金：**${fmt$(a.cash)}**（当前泊车：**${a.activeCashTicker}**）`;

  const marketMd =
    `**市场与风控**\n` +
    `• QQQ：**${qqq.close.toFixed(1)}** / MA200 **${qqq.ma200.toFixed(1)}**（**${regimeLabel}**）\n` +
    `• Vol20：**${fmtPct(qqq.vol20)}**（缩放 **${(qqq.volScale || 1).toFixed(2)}×**）｜ 宽度：**${s.breadth.aboveMa50}/${s.breadth.total}**\n` +
    `• GLD：**${gld.close.toFixed(1)}** / MA100 **${gld.ma100.toFixed(1)}** ｜ 风控墙：**${rw.ok ? 'PASS' : 'BLOCKED: ' + rw.code}**`;

  const posLines = (s.openPositions || []).length > 0
    ? s.openPositions.map(p => `• **${p.ticker}** ${p.shares}股 ｜ ${fmtSignedPct(p.pnlPct)} ｜ ${p.holdDays}d ｜ ${p.action}`).join('\n')
    : `• 当前空仓，资金停泊在 **${a.activeCashTicker}**`;
  const logLines = (s.logs || []).slice(0, 3).map(l => `• ${l.msg}`).join('\n') || '• 暂无日志';
  const actionMd = `**持仓与最新动态**\n${posLines}\n\n**最新日志**\n${logLines}`;

  const allowed = qqq.bull || !a.enforceSpyBull;
  const sigLines = (s.buySignals || []).length > 0
    ? s.buySignals.map(r =>
        `• **${r.ticker}** $${r.close.toFixed(2)} ｜ RPS60 **${Math.round(r.rps60)}** ｜ 权重 ${fmtPct(r.weight)} ｜ 止损 $${r.initStop.toFixed(2)}`
      ).join('\n')
    : '• 今日无满足 V5_C1 共振条件的买入信号';
  const sigNote = (s.buySignals || []).length > 0 && !allowed ? '\n*（当前 QQQ < MA200，已按纪律暂停开仓）*' : '';
  const sigMd = `**今日 V5_C1 信号**\n${sigLines}${sigNote}`;

  return signPayload({
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: headerColor,
        title: { tag: 'plain_text', content: `Core-49 模拟盘早报 (08:00) · ${date}` }
      },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: accountMd } },
        { tag: 'hr' },
        { tag: 'div', text: { tag: 'lark_md', content: marketMd } },
        { tag: 'hr' },
        { tag: 'div', text: { tag: 'lark_md', content: actionMd } },
        { tag: 'hr' },
        { tag: 'div', text: { tag: 'lark_md', content: sigMd } },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '打开云端可视化看板' },
              type: 'primary',
              url: DASHBOARD_URL
            }
          ]
        }
      ]
    }
  }, secret);
}

function buildFutuPayload(s, mode, secret) {
  const f = s.funds || {};
  const m = s.market || {};
  const qqq = m.qqq || { close: 0, ma200: 0, bull: false, vol20: 0, volScale: 1 };
  const gld = m.gld || { close: 0, ma100: 0, bull: false };
  const br = m.breadth || { aboveMa50: 0, total: 49 };
  const rw = m.riskWall || { ok: true, code: 'PASS', reason: '' };
  const date = m.date || new Date().toISOString().slice(0, 10);
  const orders = Array.isArray(s.orders) ? s.orders : [];
  const positions = Array.isArray(s.positions) ? s.positions : [];

  const headerColor = !rw.ok
    ? 'red'
    : mode === 'sync' && orders.length > 0
      ? 'blue'
      : qqq.bull
        ? 'green'
        : 'orange';

  const title = mode === 'sync'
    ? `Core-49 富途模拟盘交易与持仓更新 · ${date}`
    : `Core-49 富途模拟盘早报 (08:00) · ${date}`;

  const regimeLabel = qqq.bull ? 'BULL · 允许开仓' : 'BEAR · 休眠泊车';
  const accountMd =
    `**账户概览（${s.accountLabel || 'SIMULATE'}）**\n` +
    `• 总资产：**${fmt$(f.totalAssets)}**（累计 **${fmtSignedPct(f.totalReturnPct, 2)}**）\n` +
    `• 持仓市值：**${fmt$(f.marketVal)}** ｜ 可用现金：**${fmt$(f.cash)}**\n` +
    `• 当前/最大回撤：**${fmtPct(f.curDD, 2)} / ${fmtPct(f.maxDD, 2)}** ｜ Core-49 槽位：**${f.usedCoreSlots || 0}/${f.maxSlots || 6}**`;

  const posLines = positions.length > 0
    ? positions.map(p => {
        const tag = p.isParking ? '泊车' : 'Core-49';
        const plSign = p.plVal >= 0 ? '+' : '';
        const extra = p.initialStop ? ` ｜ 止损 $${Number(p.initialStop).toFixed(2)}` : '';
        return `• **${p.ticker}**（${tag}）${p.qty.toLocaleString('en-US')}股 ｜ 成本 $${Number(p.costPrice).toFixed(2)} / 现价 $${Number(p.price).toFixed(2)} ｜ 浮盈亏 **${plSign}$${Number(p.plVal).toFixed(2)}**${extra}`;
      }).join('\n')
    : '• 当前空仓';
  const posMd = `**当前持仓（${positions.length}）**\n${posLines}`;

  const orderLines = orders.length > 0
    ? orders.map(o => {
        const px = o.dealtAvgPrice > 0 ? `成交 $${Number(o.dealtAvgPrice).toFixed(2)}` : `限价 $${Number(o.price).toFixed(2)}`;
        return `• **${o.side} ${o.ticker}** ${o.qty.toLocaleString('en-US')}股 ｜ ${px} ｜ **${o.statusLabel}**`;
      }).join('\n')
    : '• 今日无新增委托或成交';
  const orderMd = `**当日交易 / 挂单（${orders.length}）**\n${orderLines}`;

  const sigs = Array.isArray(s.buySignals) ? s.buySignals : [];
  const sigLines = sigs.length > 0
    ? sigs.map(r => `• **${r.ticker}** $${Number(r.close).toFixed(2)} ｜ RPS60 **${Math.round(r.rps60)}** ｜ 权重 ${fmtPct(r.weight)} ｜ 止损 $${Number(r.initStop).toFixed(2)}`).join('\n')
    : '• 今日无满足 V5_C1 共振条件的买入信号';
  const sigNote = sigs.length > 0 && !qqq.bull ? '\n*（当前 QQQ < MA200，已按纪律暂停开仓）*' : '';
  const marketMd =
    `**市场与风控**\n` +
    `• QQQ：**${Number(qqq.close).toFixed(1)}** / MA200 **${Number(qqq.ma200).toFixed(1)}**（**${regimeLabel}**）\n` +
    `• Vol20：**${fmtPct(qqq.vol20)}**（缩放 **${(qqq.volScale || 1).toFixed(2)}×**）｜ 宽度：**${br.aboveMa50}/${br.total}**\n` +
    `• GLD：**${Number(gld.close).toFixed(1)}** / MA100 **${Number(gld.ma100).toFixed(1)}** ｜ 泊车：**${m.activeCashTicker || 'BIL'}** ｜ 风控墙：**${rw.ok ? 'PASS' : 'BLOCKED: ' + rw.code}**\n\n` +
    `**今日 V5_C1 信号**\n${sigLines}${sigNote}`;

  return signPayload({
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: headerColor,
        title: { tag: 'plain_text', content: title }
      },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: accountMd } },
        { tag: 'hr' },
        { tag: 'div', text: { tag: 'lark_md', content: posMd } },
        { tag: 'hr' },
        { tag: 'div', text: { tag: 'lark_md', content: orderMd } },
        { tag: 'hr' },
        { tag: 'div', text: { tag: 'lark_md', content: marketMd } },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '打开富途模拟盘看板' },
              type: 'primary',
              url: FUTU_DASHBOARD_URL
            }
          ]
        }
      ]
    }
  }, secret);
}

async function main() {
  if (MODE !== 'trade' && MODE !== 'morning' && MODE !== 'sync') {
    throw new Error(`Invalid --mode=${MODE}. Expected "trade", "morning", or "sync".`);
  }
  if (SOURCE !== 'cloud' && SOURCE !== 'futu') {
    throw new Error(`Invalid --source=${SOURCE}. Expected "cloud" or "futu".`);
  }

  const snapPath = SOURCE === 'futu' ? FUTU_SNAPSHOT_FILE : SNAPSHOT_FILE;
  if (!fs.existsSync(snapPath)) {
    throw new Error(`Snapshot file not found: ${snapPath}`);
  }

  const snapshot = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  const webhookUrl = (process.env.FEISHU_WEBHOOK_URL || '').trim();
  const secret = (process.env.FEISHU_WEBHOOK_SECRET || '').trim();

  if (SOURCE === 'cloud' && MODE === 'trade') {
    const lct = snapshot.lastCycleTrades || { buys: [], sells: [] };
    const buys = Array.isArray(lct.buys) ? lct.buys : [];
    const sells = Array.isArray(lct.sells) ? lct.sells : [];
    const rwOk = snapshot.riskWall?.ok !== false;
    if (buys.length === 0 && sells.length === 0 && rwOk) {
      console.log('No buy/sell events in latest cycle; skipping trade alert.');
      return;
    }
  }

  const payload = SOURCE === 'futu'
    ? buildFutuPayload(snapshot, MODE, secret)
    : MODE === 'trade'
      ? buildTradePayload(snapshot, secret)
      : buildMorningPayload(snapshot, secret);

  if (DRY_RUN) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  if (!webhookUrl) {
    console.log('Skipping Feishu notification: FEISHU_WEBHOOK_URL not configured.');
    return;
  }

  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Feishu webhook HTTP ${res.status}: ${text}`);
  }
  let data = {};
  try { data = JSON.parse(text); } catch { /* ignore non-JSON */ }
  const code = data.code ?? data.StatusCode;
  if (code !== undefined && code !== 0) {
    throw new Error(`Feishu webhook error (code=${code}): ${text}`);
  }
  console.log(`Feishu ${SOURCE}/${MODE} notification sent successfully.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
