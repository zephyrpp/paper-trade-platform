import fs from 'node:fs';
import path from 'node:path';

/**
 * Hard Risk Wall — pure deterministic code, zero AI inside.
 * Checked before every daily cycle and every buy order.
 */
export function checkPreCycle({
  baseDir,
  spyDate,
  totalCoreCount,
  loadedCoreCount,
  curDD,
  maxAllowedDD = -0.25,
  offline = false
}) {
  const killFile = path.join(baseDir, 'KILL');
  if (fs.existsSync(killFile)) {
    return { ok: false, code: 'KILL_SWITCH', reason: 'KILL file detected — new buys halted' };
  }

  const minRequired = Math.floor(totalCoreCount * 0.85);
  if (!spyDate || loadedCoreCount < minRequired) {
    return {
      ok: false,
      code: 'DATA_INCOMPLETE',
      reason: `Loaded ${loadedCoreCount}/${totalCoreCount} Core-49 tickers (min ${minRequired} required)`
    };
  }

  if (!offline) {
    const spyMs = Date.parse(`${spyDate}T21:00:00Z`);
    if (Number.isNaN(spyMs)) {
      return { ok: false, code: 'STALE_FEED', reason: `Invalid SPY date: ${spyDate}` };
    }
    const ageDays = (Date.now() - spyMs) / 86400000;
    if (ageDays > 6) {
      return {
        ok: false,
        code: 'STALE_FEED',
        reason: `SPY feed is ${ageDays.toFixed(1)} days old (${spyDate} > 6d limit)`
      };
    }
  }

  if (curDD <= maxAllowedDD) {
    return {
      ok: false,
      code: 'DRIFT_HALT',
      reason: `Drawdown ${(curDD * 100).toFixed(1)}% breached limit ${(maxAllowedDD * 100).toFixed(1)}% — new buys halted`
    };
  }

  return { ok: true, code: 'PASS', reason: 'All Risk Wall checks passed' };
}

export function checkBuyOrder({ ticker, price, shares, initialStop, totalEquity, maxSlotPct }) {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(shares) || shares <= 0) {
    return { ok: false, code: 'INVALID_QTY_OR_PRICE', reason: `${ticker}: invalid price=${price} or shares=${shares}` };
  }
  if (!Number.isFinite(initialStop) || initialStop <= 0 || initialStop >= price) {
    return {
      ok: false,
      code: 'MISSING_OR_INVALID_STOP',
      reason: `${ticker}: stop=${initialStop} must be positive and below price=${price}`
    };
  }
  const notional = price * shares;
  const limit = totalEquity * maxSlotPct * 1.02; // 2% rounding cushion
  if (notional > limit) {
    return {
      ok: false,
      code: 'ORDER_TOO_LARGE',
      reason: `${ticker}: notional $${Math.round(notional)} exceeds slot cap $${Math.round(limit)}`
    };
  }
  return { ok: true, code: 'PASS', reason: 'Order approved by Risk Wall' };
}

export function evaluateHealthCheck({ trades, curDD, maxDD, equityHistory, backtestMaxDD = -0.233 }) {
  const closedTrades = trades.length;
  const paperDays = equityHistory.length;
  const wins = trades.filter(t => t.pnlPct > 0);
  const losses = trades.filter(t => t.pnlPct <= 0);
  const winRate = closedTrades > 0 ? wins.length / closedTrades : null;
  const avgWin = wins.length > 0 ? wins.reduce((s, t) => s + t.pnlPct, 0) / wins.length : null;
  const avgLoss = losses.length > 0 ? losses.reduce((s, t) => s + t.pnlPct, 0) / losses.length : null;
  const payoffRatio = avgWin !== null && avgLoss !== null && avgLoss !== 0 ? avgWin / Math.abs(avgLoss) : null;
  const ddMultiple = Math.abs(backtestMaxDD) > 0 ? Math.abs(maxDD) / Math.abs(backtestMaxDD) : 0;

  let status = 'COLLECTING';
  let statusText = `样本积累中 (${closedTrades}/20 笔)`;
  if (Math.abs(maxDD) >= Math.abs(backtestMaxDD) * 1.5 || curDD <= -0.25) {
    status = 'HALT';
    statusText = '触发回撤熔断 — 建议暂停复盘';
  } else if (closedTrades >= 20) {
    if ((winRate !== null && winRate < 0.32) || (payoffRatio !== null && payoffRatio < 2.0)) {
      status = 'WARN';
      statusText = '偏离回测基准 — 建议降仓观察';
    } else {
      status = 'HEALTHY';
      statusText = '健康达标 — 符合 V12 基准';
    }
  }

  const paperDone = paperDays >= 30 && closedTrades >= 20;
  const healthDone = status === 'HEALTHY';

  const ladder = [
    { step: 1, label: '9年回测通过 (t-stat≈4.74)', status: 'done' },
    { step: 2, label: `云端模拟盘 (${paperDays}/30天 · ${closedTrades}/20笔)`, status: paperDone ? 'done' : 'in_progress' },
    { step: 3, label: '策略体检达标', status: healthDone ? 'done' : status === 'HALT' ? 'halt' : 'pending' },
    { step: 4, label: '真钱 10% 小仓位试水', status: 'pending' },
    { step: 5, label: '满仓运行', status: 'pending' }
  ];

  return {
    status,
    statusText,
    closedTrades,
    paperDays,
    winRate,
    payoffRatio,
    ddMultiple,
    backtestWinRate: 0.462,
    backtestPayoff: 3.5,
    backtestMaxDD,
    ladder
  };
}
