import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_FILE = path.join(__dirname, 'docs', 'snapshot.json');
const DASHBOARD_URL = 'https://zephyrpp.github.io/paper-trade-platform/';
const DRY_RUN = process.argv.includes('--dry-run');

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

function buildFeishuPayload(s, secret) {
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

  const payload = {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: headerColor,
        title: { tag: 'plain_text', content: `Core-49 模拟盘日报 · ${date}` }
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
  };

  if (secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const stringToSign = `${timestamp}\n${secret}`;
    const sign = crypto.createHmac('sha256', stringToSign).update('').digest('base64');
    payload.timestamp = timestamp;
    payload.sign = sign;
  }

  return payload;
}

async function main() {
  if (!fs.existsSync(SNAPSHOT_FILE)) {
    throw new Error(`Snapshot file not found: ${SNAPSHOT_FILE}`);
  }
  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  const webhookUrl = (process.env.FEISHU_WEBHOOK_URL || '').trim();
  const secret = (process.env.FEISHU_WEBHOOK_SECRET || '').trim();

  const payload = buildFeishuPayload(snapshot, secret);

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
  console.log('Feishu daily brief sent successfully.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
