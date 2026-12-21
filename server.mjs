import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(BASE_DIR, 'data');
const STATE_FILE = path.join(__dirname, 'paper_state.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3456);
const FEE_RATE = 0.0005;

const CORE_49 = {
  TechSemi: [
    'AAPL', 'MSFT', 'NVDA', 'AVGO', 'AMD', 'QCOM', 'TXN', 'INTC', 'MU', 'AMAT',
    'LRCX', 'KLAC', 'ADI', 'MRVL', 'MCHP', 'ON', 'NXPI', 'ASML', 'SNPS', 'CDNS', 'SMCI', 'WDC', 'IBM', 'CSCO'
  ],
  Software: [
    'GOOGL', 'META', 'AMZN', 'NFLX', 'ORCL', 'CRM', 'ADBE', 'INTU', 'NOW', 'PANW',
    'CRWD', 'FTNT', 'ZS', 'DDOG', 'TEAM', 'WDAY', 'ADSK', 'PLTR', 'SNOW', 'APP', 'TTD', 'SHOP', 'ZM', 'PYPL', 'MSTR'
  ]
};
const TICKERS_49 = Object.values(CORE_49).flat();
const SECTOR_OF = {};
for (const [sec, list] of Object.entries(CORE_49)) {
  for (const t of list) SECTOR_OF[t] = sec;
}

function defaultState(initialCash = 100000) {
  const today = new Date().toISOString().slice(0, 10);
  return {
    initialCash,
    cash: initialCash,
    maxSlots: 6,
    riskPerTradePct: 1.5,
    idleCashTicker: 'BIL',
    enforceSpyBull: true,
    useVolTarget: true,
    useGldParking: true,
    useDdCushion: false,
    smartRotate: true,
    rotateMinDays: 20,
    rotateMaxGainPct: 5,
    autoPilot: true,
    autoRunHourCST: 5,
    autoRunMinCST: 30,
    lastAutoCycleKey: null,
    lastRunDate: null,
    positions: [],
    trades: [],
    equityHistory: [{ date: today, equity: initialCash, cash: initialCash, invested: 0 }],
    logs: [{ time: new Date().toISOString(), msg: `Auto-Pilot paper account initialized with $${initialCash.toLocaleString()}` }]
  };
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) {
    const s = defaultState(100000);
    saveState(s);
    return s;
  }
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

function addLog(state, msg) {
  state.logs.unshift({ time: new Date().toISOString(), msg });
  if (state.logs.length > 80) state.logs = state.logs.slice(0, 80);
}

function loadCSV(ticker) {
  const filePath = path.join(DATA_DIR, `${ticker}.csv`);
  if (!fs.existsSync(filePath)) return null;
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const [date, open, high, low, close, volume] = lines[i].split(',');
    bars.push({ date, open: +open, high: +high, low: +low, close: +close, volume: +volume });
  }
  return bars;
}

async function refreshTicker(ticker) {
  const period1 = Math.floor(new Date('2017-01-01T00:00:00Z').getTime() / 1000);
  const period2 = Math.floor(Date.now() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?period1=${period1}&period2=${period2}&interval=1d&events=div,splits`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error('Empty chart');
  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0] || {};
  const adjcloseArr = result.indicators?.adjclose?.[0]?.adjclose || quote.close;
  const rows = ['date,open,high,low,close,volume'];
  for (let i = 0; i < timestamps.length; i++) {
    const o = quote.open?.[i], h = quote.high?.[i], l = quote.low?.[i], c = quote.close?.[i], ac = adjcloseArr?.[i], v = quote.volume?.[i];
    if (o == null || h == null || l == null || c == null || ac == null || v == null || c <= 0) continue;
    const ratio = ac / c;
    const d = new Date(timestamps[i] * 1000).toISOString().slice(0, 10);
    rows.push(`${d},${(o * ratio).toFixed(4)},${(h * ratio).toFixed(4)},${(l * ratio).toFixed(4)},${ac.toFixed(4)},${Math.round(v)}`);
  }
  fs.writeFileSync(path.join(DATA_DIR, `${ticker}.csv`), rows.join('\n'), 'utf8');
}

function sma(arr, p) {
  const out = new Array(arr.length).fill(null);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    sum += arr[i];
    if (i >= p) sum -= arr[i - p];
    if (i >= p - 1) out[i] = sum / p;
  }
  return out;
}

function stdDev(arr, p, ma) {
  const out = new Array(arr.length).fill(null);
  for (let i = p - 1; i < arr.length; i++) {
    let s = 0;
    for (let j = i - p + 1; j <= i; j++) s += (arr[j] - ma[i]) ** 2;
    out[i] = Math.sqrt(s / p);
  }
  return out;
}

function atr14(bars, p = 14) {
  const out = new Array(bars.length).fill(null);
  let rma = 0;
  for (let i = 0; i < bars.length; i++) {
    const tr = i === 0
      ? bars[i].high - bars[i].low
      : Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    if (i < p) {
      rma += tr;
      if (i === p - 1) { rma /= p; out[i] = rma; }
    } else {
      rma = (rma * (p - 1) + tr) / p;
      out[i] = rma;
    }
  }
  return out;
}

function prevMax(arr, p) {
  const i = arr.length - 1;
  if (i < p) return null;
  let m = -Infinity;
  for (let j = i - p; j < i; j++) if (arr[j] > m) m = arr[j];
  return m;
}

function computeOBV(bars) {
  const out = new Array(bars.length).fill(0);
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].close > bars[i - 1].close) out[i] = out[i - 1] + bars[i].volume;
    else if (bars[i].close < bars[i - 1].close) out[i] = out[i - 1] - bars[i].volume;
    else out[i] = out[i - 1];
  }
  return out;
}

function hasRecentSqueeze(closes, period = 20, lookback = 120, pctThresh = 0.35, recentWindow = 15) {
  const ma = sma(closes, period);
  const sd = stdDev(closes, period, ma);
  const bbw = closes.map((_, i) => (ma[i] && sd[i] !== null ? (4 * sd[i]) / ma[i] : null));
  const end = closes.length - 1;
  for (let idx = end - recentWindow; idx <= end; idx++) {
    if (idx < lookback || bbw[idx] === null) continue;
    let less = 0, valid = 0;
    for (let j = idx - lookback + 1; j <= idx; j++) {
      if (bbw[j] !== null) { valid++; if (bbw[j] <= bbw[idx]) less++; }
    }
    if (valid > 0 && less / valid <= pctThresh) return true;
  }
  return false;
}

function computeSnapshot(state) {
  const spyBars = loadCSV('SPY') || [];
  const spyCloses = spyBars.map(b => b.close);
  const spyMa200 = sma(spyCloses, 200);
  const si = spyBars.length - 1;
  const spy = {
    date: spyBars[si]?.date || '',
    close: spyCloses[si] || 0,
    ma200: spyMa200[si] || 0,
    bull: spyCloses[si] > spyMa200[si],
    distPct: spyMa200[si] ? spyCloses[si] / spyMa200[si] - 1 : 0,
    ret20: si >= 20 ? spyCloses[si] / spyCloses[si - 20] - 1 : 0,
    ret60: si >= 60 ? spyCloses[si] / spyCloses[si - 60] - 1 : 0
  };

  // V12: QQQ MA200 regime + 20d realized volatility targeting (<= 20%)
  const qqqBars = loadCSV('QQQ') || [];
  const qqqCloses = qqqBars.map(b => b.close);
  const qqqMa200 = sma(qqqCloses, 200);
  const qi = qqqBars.length - 1;
  const qqqRets = [];
  for (let j = Math.max(1, qi - 19); j <= qi; j++) {
    if (qqqCloses[j - 1] > 0) qqqRets.push(qqqCloses[j] / qqqCloses[j - 1] - 1);
  }
  const qMean = qqqRets.length ? qqqRets.reduce((a, b) => a + b, 0) / qqqRets.length : 0;
  const qVar = qqqRets.length ? qqqRets.reduce((a, b) => a + (b - qMean) ** 2, 0) / qqqRets.length : 0;
  const qqqVol20 = Math.sqrt(qVar * 252);
  const useVolTarget = state.useVolTarget !== false;
  const volScale = useVolTarget && qqqVol20 > 0.20 ? Math.min(1.0, 0.20 / qqqVol20) : 1.0;
  const qqq = {
    date: qqqBars[qi]?.date || spy.date,
    close: qqqCloses[qi] || 0,
    ma200: qqqMa200[qi] || 0,
    bull: qqqMa200[qi] ? qqqCloses[qi] > qqqMa200[qi] : spy.bull,
    distPct: qqqMa200[qi] ? qqqCloses[qi] / qqqMa200[qi] - 1 : 0,
    vol20: qqqVol20,
    volScale
  };

  // V12: GLD > MA100 idle cash parking
  const gldBars = loadCSV('GLD') || [];
  const gldCloses = gldBars.map(b => b.close);
  const gldMa100 = sma(gldCloses, 100);
  const gi = gldBars.length - 1;
  const gldBull = gi >= 0 && gldMa100[gi] ? gldCloses[gi] > gldMa100[gi] : false;
  const useGldParking = state.useGldParking !== false;
  const activeCashTicker = useGldParking && gldBull ? 'GLD' : (state.idleCashTicker || 'BIL');
  const gld = {
    date: gldBars[gi]?.date || spy.date,
    close: gldCloses[gi] || 0,
    ma100: gldMa100[gi] || 0,
    bull: gldBull,
    distPct: gldMa100[gi] ? gldCloses[gi] / gldMa100[gi] - 1 : 0
  };

  // Compute current equity based on latest cached closes
  const records = [];
  const recMap = new Map();
  let aboveMa50 = 0;
  for (const t of TICKERS_49) {
    const bars = loadCSV(t);
    if (!bars || bars.length < 150) continue;
    const closes = bars.map(b => b.close);
    const obv = computeOBV(bars);
    const ma20 = sma(closes, 20);
    const ma50 = sma(closes, 50);
    const atr = atr14(bars, 14);
    const i = bars.length - 1;
    const close = closes[i];
    const atrLast = atr[i];
    const atrPct = atrLast / close;
    const max20 = prevMax(closes, 20);
    const obvMax20 = prevMax(obv, 20);
    const ret20 = close / closes[i - 20] - 1;
    const ret60 = close / closes[i - 60] - 1;
    const squeeze = hasRecentSqueeze(closes, 20, 120, 0.35, 15);
    if (close > ma50[i]) aboveMa50++;

    const rec = {
      ticker: t,
      sector: SECTOR_OF[t],
      date: bars[i].date,
      close,
      open: bars[i].open,
      ma20: ma20[i],
      ma50: ma50[i],
      atr: atrLast,
      atrPct,
      initStop: close - 2.0 * atrLast,
      max20,
      distToHigh: close / max20 - 1,
      obvBreak: obv[i] > obvMax20,
      priceBreak: close > max20,
      trendOk: close > ma20[i] && ma20[i] > ma50[i],
      rsOk: ret20 > spy.ret20 || ret60 > spy.ret60,
      squeeze,
      ret20,
      ret60,
      rps60: 0
    };
    records.push(rec);
    recMap.set(t, rec);
  }

  // RPS60 across Core-49
  const sorted = [...records].sort((a, b) => a.ret60 - b.ret60);
  sorted.forEach((r, idx) => { r.rps60 = (idx / Math.max(1, sorted.length - 1)) * 100; });

  // Helper: trading days held using SPY calendar
  const spyDates = spyBars.map(b => b.date);
  const spyDateIdx = new Map();
  spyDates.forEach((d, idx) => spyDateIdx.set(d, idx));
  const rotateMinDays = state.rotateMinDays ?? 20;
  const rotateMaxGain = (state.rotateMaxGainPct ?? 5) / 100;

  // Evaluate open positions
  let invested = 0;
  const openPositions = state.positions.map(p => {
    const r = recMap.get(p.ticker);
    const close = r ? r.close : p.entryPrice;
    const ma50 = r ? r.ma50 : 0;
    const marketValue = p.shares * close;
    invested += marketValue;
    const pnlDollar = marketValue - p.shares * p.entryPrice;
    const pnlPct = p.entryPrice > 0 ? close / p.entryPrice - 1 : 0;
    const distMa50 = ma50 > 0 ? close / ma50 - 1 : 0;
    const eIdx = spyDateIdx.get(p.entryDate);
    const holdDays = eIdx !== undefined && si >= eIdx ? si - eIdx : 0;
    const isZombie = holdDays >= rotateMinDays && pnlPct < rotateMaxGain;
    let action = 'HOLD';
    if (close < p.initialStop) action = 'SELL_STOP';
    else if (ma50 > 0 && close < ma50) action = 'SELL_MA50';
    else if (isZombie && state.smartRotate !== false) action = 'ZOMBIE_WATCH';
    return {
      ...p,
      sector: SECTOR_OF[p.ticker] || '',
      close,
      ma50,
      holdDays,
      isZombie,
      marketValue,
      pnlDollar,
      pnlPct,
      distMa50,
      action
    };
  });

  const totalEquity = state.cash + invested;

  const eqs = state.equityHistory.map(e => e.equity);
  let peak = state.initialCash || 0, maxDD = 0;
  for (const v of eqs) {
    if (v > peak) peak = v;
    const dd = peak > 0 ? v / peak - 1 : 0;
    if (dd < maxDD) maxDD = dd;
  }
  const curDD = peak > 0 ? totalEquity / peak - 1 : 0;
  if (curDD < maxDD) maxDD = curDD;

  const useDdCushion = Boolean(state.useDdCushion);
  let ddScale = 1.0;
  if (useDdCushion) {
    if (curDD < -0.10) ddScale = 0.6;
    else if (curDD >= -0.02 && state.initialCash > 0 && totalEquity > state.initialCash * 1.10) ddScale = 1.2;
  }
  const maxSlotPct = (1 / state.maxSlots) * volScale;
  const riskFrac = (state.riskPerTradePct / 100) * volScale * ddScale;

  // Add ATR Risk sizing to each record
  for (const r of records) {
    const stopDistPct = Math.max(2.0 * r.atrPct, 0.02);
    const weight = Math.min(maxSlotPct, riskFrac / stopDistPct);
    const allocDollar = totalEquity * weight;
    const shares = Math.floor(allocDollar / r.close);
    r.weight = weight;
    r.allocDollar = allocDollar;
    r.suggestedShares = shares;
  }

  const heldSet = new Set(state.positions.map(p => p.ticker));
  const buySignals = records
    .filter(r => !heldSet.has(r.ticker) && r.trendOk && r.rsOk && r.rps60 >= 70 && r.atrPct >= 0.018 && r.squeeze && r.priceBreak && r.obvBreak)
    .sort((a, b) => b.ret60 - a.ret60);

  const watchlist = records
    .filter(r => !heldSet.has(r.ticker) && !(r.priceBreak && r.obvBreak) && r.trendOk && r.rsOk && r.rps60 >= 70 && r.atrPct >= 0.018 && r.squeeze)
    .sort((a, b) => b.distToHigh - a.distToHigh);

  const leaders = [...records].sort((a, b) => b.rps60 - a.rps60).slice(0, 12);

  const wins = state.trades.filter(t => t.pnlPct > 0);
  const winRate = state.trades.length ? wins.length / state.trades.length : null;

  return {
    account: {
      initialCash: state.initialCash,
      cash: state.cash,
      invested,
      totalEquity,
      totalReturnPct: state.initialCash > 0 ? totalEquity / state.initialCash - 1 : 0,
      maxDD,
      maxSlots: state.maxSlots,
      usedSlots: state.positions.length,
      riskPerTradePct: state.riskPerTradePct,
      idleCashTicker: state.idleCashTicker,
      activeCashTicker,
      enforceSpyBull: state.enforceSpyBull,
      useVolTarget,
      useGldParking,
      curDD,
      useDdCushion,
      ddScale,
      smartRotate: state.smartRotate !== false,
      rotateMinDays: state.rotateMinDays ?? 20,
      rotateMaxGainPct: state.rotateMaxGainPct ?? 5,
      autoPilot: state.autoPilot !== false,
      nextAutoRun: getNextAutoRunLabel(state),
      lastRunDate: state.lastRunDate,
      tradeCount: state.trades.length,
      winRate
    },
    spy,
    qqq,
    gld,
    breadth: { aboveMa50, total: records.length, ratio: records.length ? aboveMa50 / records.length : 0 },
    openPositions,
    buySignals,
    watchlist,
    leaders,
    trades: state.trades.slice(0, 50),
    equityHistory: state.equityHistory,
    logs: state.logs.slice(0, 30)
  };
}

function executePaperSell(state, ticker, price, reason, date) {
  const idx = state.positions.findIndex(p => p.ticker === ticker);
  if (idx === -1) return { ok: false, error: `Position ${ticker} not found` };
  const p = state.positions[idx];
  const execPrice = price * (1 - FEE_RATE);
  const proceeds = p.shares * execPrice;
  state.cash += proceeds;
  const pnlDollar = proceeds - p.shares * p.entryPrice;
  const pnlPct = execPrice / p.entryPrice - 1;
  state.trades.unshift({
    ticker: p.ticker,
    entryDate: p.entryDate,
    exitDate: date,
    shares: p.shares,
    entryPrice: p.entryPrice,
    exitPrice: execPrice,
    pnlDollar,
    pnlPct,
    reason
  });
  state.positions.splice(idx, 1);
  addLog(state, `SELL ${p.ticker} ${p.shares}sh @ $${execPrice.toFixed(2)} (${(pnlPct * 100).toFixed(1)}%) — ${reason}`);
  return { ok: true };
}

function executePaperBuy(state, ticker, price, shares, initialStop, date, note = 'Manual') {
  if (state.positions.some(p => p.ticker === ticker)) {
    return { ok: false, error: `${ticker} already held` };
  }
  if (state.positions.length >= state.maxSlots) {
    return { ok: false, error: `Max slots (${state.maxSlots}) reached` };
  }
  const execPrice = price * (1 + FEE_RATE);
  let qty = Math.floor(shares);
  const maxAffordable = Math.floor(state.cash / execPrice);
  qty = Math.min(qty, maxAffordable);
  if (qty <= 0) return { ok: false, error: 'Insufficient cash for 1 share' };
  const cost = qty * execPrice;
  state.cash -= cost;
  state.positions.push({
    ticker,
    shares: qty,
    entryPrice: execPrice,
    entryDate: date,
    initialStop
  });
  addLog(state, `BUY  ${ticker} ${qty}sh @ $${execPrice.toFixed(2)} ($${Math.round(cost).toLocaleString()}), Stop $${initialStop.toFixed(2)} — ${note}`);
  return { ok: true };
}

function recordEquityPoint(state, snapshot) {
  const date = snapshot.spy.date || new Date().toISOString().slice(0, 10);
  const last = state.equityHistory[state.equityHistory.length - 1];
  const pt = {
    date,
    equity: Number(snapshot.account.totalEquity.toFixed(2)),
    cash: Number(snapshot.account.cash.toFixed(2)),
    invested: Number(snapshot.account.invested.toFixed(2))
  };
  if (last && last.date === date) state.equityHistory[state.equityHistory.length - 1] = pt;
  else state.equityHistory.push(pt);
}

function runAutoStep(state) {
  let snap = computeSnapshot(state);
  const date = snap.spy.date || new Date().toISOString().slice(0, 10);
  let sold = 0, bought = 0;

  // 1. Auto-sell triggered exits
  for (const pos of snap.openPositions) {
    if (pos.action === 'SELL_STOP' || pos.action === 'SELL_MA50') {
      const res = executePaperSell(state, pos.ticker, pos.close, pos.action, date);
      if (res.ok) sold++;
    }
  }

  // 2. Recompute snapshot after exits
  snap = computeSnapshot(state);

  // 2.5 Smart Rotation: only rotate zombie positions (>=20d & <+5%) if slots full AND fresh signals waiting
  const allowBuys = snap.qqq.bull || !state.enforceSpyBull;
  if (allowBuys && state.smartRotate !== false && snap.buySignals.length > 0) {
    const emptySlots = state.maxSlots - state.positions.length;
    const unmetSignals = Math.max(0, snap.buySignals.length - emptySlots);
    if (unmetSignals > 0) {
      const zombies = snap.openPositions
        .filter(p => p.isZombie)
        .sort((a, b) => a.pnlPct - b.pnlPct);
      for (let k = 0; k < Math.min(unmetSignals, zombies.length); k++) {
        const z = zombies[k];
        const res = executePaperSell(state, z.ticker, z.close, `ROTATE_ZOMBIE (${z.holdDays}d)`, date);
        if (res.ok) sold++;
      }
      if (zombies.length > 0) snap = computeSnapshot(state);
    }
  }

  // 3. Auto-buy signals if QQQ regime allows
  if (allowBuys) {
    for (const sig of snap.buySignals) {
      if (state.positions.length >= state.maxSlots) break;
      const res = executePaperBuy(state, sig.ticker, sig.close, sig.suggestedShares, sig.initStop, sig.date, `Auto V12 (volScale=${snap.qqq.volScale.toFixed(2)}x)`);
      if (res.ok) bought++;
    }
  } else if (snap.buySignals.length > 0) {
    addLog(state, `AUTO paused: QQQ < MA200 (${snap.buySignals.length} signal(s) skipped)`);
  }

  // 4. Accrue active cash parking yield (GLD if GLD>MA100 & enabled, else BIL)
  if (state.lastRunDate !== date && state.cash > 0) {
    const parkTicker = snap.account.activeCashTicker || 'BIL';
    const parkBars = loadCSV(parkTicker);
    if (parkBars && parkBars.length >= 2) {
      const rPark = parkBars[parkBars.length - 1].close / parkBars[parkBars.length - 2].close - 1;
      if (parkTicker === 'GLD' || rPark > 0) {
        const interest = state.cash * rPark;
        state.cash += interest;
        addLog(state, `${parkTicker} idle cash daily P&L: ${interest >= 0 ? '+' : ''}$${interest.toFixed(2)}`);
      }
    }
  }

  state.lastRunDate = date;
  const finalSnap = computeSnapshot(state);
  recordEquityPoint(state, finalSnap);
  if (sold === 0 && bought === 0) addLog(state, `Auto-step completed for ${date}: 0 sells, 0 buys.`);
  saveState(state);
  return { sold, bought, snapshot: finalSnap };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/api/state') {
      const state = loadState();
      return sendJson(res, 200, computeSnapshot(state));
    }

    if (req.method === 'POST' && urlPath === '/api/refresh') {
      let ok = 0, fail = 0;
      for (const t of ['SPY', 'QQQ', 'BIL', 'GLD', ...TICKERS_49]) {
        try {
          await refreshTicker(t);
          ok++;
          await new Promise(r => setTimeout(r, 90));
        } catch {
          fail++;
        }
      }
      const state = loadState();
      addLog(state, `Market data refreshed: ${ok} ok, ${fail} failed.`);
      const snap = computeSnapshot(state);
      recordEquityPoint(state, snap);
      saveState(state);
      return sendJson(res, 200, { ok, fail, snapshot: snap });
    }

    if (req.method === 'POST' && urlPath === '/api/auto-step') {
      const state = loadState();
      const out = runAutoStep(state);
      return sendJson(res, 200, out);
    }

    if (req.method === 'POST' && urlPath === '/api/order/buy') {
      const body = await readJsonBody(req);
      const state = loadState();
      const snap = computeSnapshot(state);
      const rec = [...snap.buySignals, ...snap.watchlist, ...snap.leaders].find(r => r.ticker === body.ticker);
      if (!rec) return sendJson(res, 400, { error: `Ticker ${body.ticker} not found in active signals/leaders` });
      const shares = body.shares ? Number(body.shares) : rec.suggestedShares;
      const result = executePaperBuy(state, rec.ticker, rec.close, shares, rec.initStop, rec.date, 'Manual UI');
      if (!result.ok) return sendJson(res, 400, result);
      const updated = computeSnapshot(state);
      recordEquityPoint(state, updated);
      saveState(state);
      return sendJson(res, 200, updated);
    }

    if (req.method === 'POST' && urlPath === '/api/order/sell') {
      const body = await readJsonBody(req);
      const state = loadState();
      const snap = computeSnapshot(state);
      const pos = snap.openPositions.find(p => p.ticker === body.ticker);
      if (!pos) return sendJson(res, 400, { error: `Position ${body.ticker} not open` });
      const result = executePaperSell(state, pos.ticker, pos.close, 'Manual Close', snap.spy.date);
      if (!result.ok) return sendJson(res, 400, result);
      const updated = computeSnapshot(state);
      recordEquityPoint(state, updated);
      saveState(state);
      return sendJson(res, 200, updated);
    }

    if (req.method === 'POST' && urlPath === '/api/auto-cycle') {
      const out = await runFullAutoCycle('Manual Cycle');
      if (out.busy) return sendJson(res, 409, { error: 'Auto-cycle already running' });
      return sendJson(res, 200, out);
    }

    if (req.method === 'POST' && urlPath === '/api/settings') {
      const body = await readJsonBody(req);
      const state = loadState();
      if (body.maxSlots !== undefined) state.maxSlots = Math.max(2, Math.min(12, Number(body.maxSlots)));
      if (body.riskPerTradePct !== undefined) state.riskPerTradePct = Math.max(0.5, Math.min(5, Number(body.riskPerTradePct)));
      if (body.enforceSpyBull !== undefined) state.enforceSpyBull = Boolean(body.enforceSpyBull);
      if (body.useVolTarget !== undefined) state.useVolTarget = Boolean(body.useVolTarget);
      if (body.useGldParking !== undefined) state.useGldParking = Boolean(body.useGldParking);
      if (body.useDdCushion !== undefined) state.useDdCushion = Boolean(body.useDdCushion);
      if (body.smartRotate !== undefined) state.smartRotate = Boolean(body.smartRotate);
      if (body.autoPilot !== undefined) state.autoPilot = Boolean(body.autoPilot);
      addLog(state, `Settings updated: slots=${state.maxSlots}, risk=${state.riskPerTradePct}%, qqqGate=${state.enforceSpyBull}, volTarget=${state.useVolTarget !== false}, gldPark=${state.useGldParking !== false}, ddCushion=${Boolean(state.useDdCushion)}, rotate=${state.smartRotate !== false}`);
      saveState(state);
      return sendJson(res, 200, computeSnapshot(state));
    }

    if (req.method === 'POST' && urlPath === '/api/reset') {
      const body = await readJsonBody(req);
      const cash = Number(body.initialCash) > 0 ? Number(body.initialCash) : 100000;
      const state = defaultState(cash);
      saveState(state);
      return sendJson(res, 200, computeSnapshot(state));
    }

    // Serve static files
    const targetFile = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const fullPath = path.join(PUBLIC_DIR, targetFile);
    if (fullPath.startsWith(PUBLIC_DIR) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      const ext = path.extname(fullPath);
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css' };
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
      return fs.createReadStream(fullPath).pipe(res);
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: err.message });
  }
});

function getCSTParts(now = new Date()) {
  // Convert to UTC+8 (Asia/Shanghai) deterministically without locale quirks
  const cst = new Date(now.getTime() + 8 * 3600 * 1000);
  return {
    dateKey: cst.toISOString().slice(0, 10),
    dayOfWeek: cst.getUTCDay(), // 0=Sun, 1=Mon, 2=Tue ... 6=Sat
    hour: cst.getUTCHours(),
    minute: cst.getUTCMinutes()
  };
}

function getNextAutoRunLabel(state) {
  const targetH = state.autoRunHourCST ?? 5;
  const targetM = state.autoRunMinCST ?? 30;
  const now = new Date();
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(now.getTime() + offset * 86400000);
    const p = getCSTParts(candidate);
    // US market closes Tue-Sat early morning Beijing time
    if (p.dayOfWeek < 2 || p.dayOfWeek > 6) continue;
    if (offset === 0 && (p.hour > targetH || (p.hour === targetH && p.minute >= targetM))) continue;
    return `${p.dateKey} ${String(targetH).padStart(2, '0')}:${String(targetM).padStart(2, '0')} CST`;
  }
  return 'Tue-Sat 05:30 CST';
}

let isCycleRunning = false;
async function runFullAutoCycle(triggerLabel = 'Scheduler') {
  if (isCycleRunning) return { busy: true };
  isCycleRunning = true;
  try {
    let ok = 0, fail = 0;
    for (const t of ['SPY', 'QQQ', 'BIL', 'GLD', ...TICKERS_49]) {
      try {
        await refreshTicker(t);
        ok++;
        await new Promise(r => setTimeout(r, 90));
      } catch {
        fail++;
      }
    }
    const state = loadState();
    addLog(state, `[${triggerLabel}] Market data synced: ${ok} ok, ${fail} failed.`);
    const out = runAutoStep(state);
    return { busy: false, ok, fail, ...out };
  } finally {
    isCycleRunning = false;
  }
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Core-49 Auto-Pilot Paper Trading Platform running at http://127.0.0.1:${PORT}`);
  // Initial check on startup: auto-run once on latest cached data if never run for this date
  const st = loadState();
  const snap = computeSnapshot(st);
  if (st.autoPilot !== false && st.lastRunDate !== snap.spy.date) {
    addLog(st, `[Startup] Processing latest cached market date ${snap.spy.date} automatically.`);
    runAutoStep(st);
  }
  // Built-in daily scheduler (checks every 60s; runs Tue-Sat at 05:30 Beijing time after US close)
  setInterval(async () => {
    const s = loadState();
    if (s.autoPilot === false) return;
    const p = getCSTParts();
    const targetH = s.autoRunHourCST ?? 5;
    const targetM = s.autoRunMinCST ?? 30;
    if (p.dayOfWeek >= 2 && p.dayOfWeek <= 6 && p.hour === targetH && p.minute >= targetM && p.minute < targetM + 10) {
      if (s.lastAutoCycleKey !== p.dateKey) {
        s.lastAutoCycleKey = p.dateKey;
        saveState(s);
        await runFullAutoCycle('Auto-Pilot 05:30 CST');
      }
    }
  }, 60 * 1000);
});
