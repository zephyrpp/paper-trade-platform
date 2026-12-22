import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPreCycle, checkBuyOrder, evaluateHealthCheck } from './risk_wall.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const STATE_FILE = path.join(__dirname, 'paper_state.json');
const DOCS_DIR = path.join(__dirname, 'docs');
const SNAPSHOT_FILE = path.join(DOCS_DIR, 'snapshot.json');
const FEE_RATE = 0.0005;
const OFFLINE = process.argv.includes('--offline');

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
    maxAllowedDD: -0.25,
    smartRotate: true,
    rotateMinDays: 20,
    rotateMaxGainPct: 5,
    autoPilot: true,
    lastRunDate: null,
    positions: [],
    trades: [],
    equityHistory: [{ date: today, equity: initialCash, cash: initialCash, invested: 0 }],
    logs: [{ time: new Date().toISOString(), msg: `Cloud paper account initialized with $${initialCash.toLocaleString()}` }]
  };
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return defaultState(100000);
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

async function fetchYahooBars(ticker) {
  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - 420 * 86400; // ~420 calendar days for MA200 + BBW lookback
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
  const bars = [];
  for (let i = 0; i < timestamps.length; i++) {
    const o = quote.open?.[i], h = quote.high?.[i], l = quote.low?.[i], c = quote.close?.[i], ac = adjcloseArr?.[i], v = quote.volume?.[i];
    if (o == null || h == null || l == null || c == null || ac == null || v == null || c <= 0) continue;
    const ratio = ac / c;
    const d = new Date(timestamps[i] * 1000).toISOString().slice(0, 10);
    bars.push({
      date: d,
      open: Number((o * ratio).toFixed(4)),
      high: Number((h * ratio).toFixed(4)),
      low: Number((l * ratio).toFixed(4)),
      close: Number(ac.toFixed(4)),
      volume: Math.round(v)
    });
  }
  return bars;
}

async function loadAllBars() {
  const allTickers = ['SPY', 'QQQ', 'BIL', 'GLD', ...TICKERS_49];
  const barMap = new Map();
  let ok = 0, fail = 0;
  for (const t of allTickers) {
    try {
      const bars = OFFLINE ? loadCSV(t) : await fetchYahooBars(t);
      if (bars && bars.length > 0) {
        barMap.set(t, bars);
        ok++;
      } else {
        fail++;
      }
      if (!OFFLINE) await new Promise(r => setTimeout(r, 80));
    } catch (e) {
      fail++;
      console.error(`WARN: failed ${t}: ${e.message}`);
    }
  }
  return { barMap, ok, fail };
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

function computeSnapshot(state, barMap) {
  const spyBars = barMap.get('SPY') || [];
  const spyCloses = spyBars.map(b => b.close);
  const spyMa200 = sma(spyCloses, 200);
  const si = spyBars.length - 1;
  const spy = {
    date: spyBars[si]?.date || '',
    close: spyCloses[si] || 0,
    ma200: spyMa200[si] || 0,
    bull: spyMa200[si] ? spyCloses[si] > spyMa200[si] : false,
    distPct: spyMa200[si] ? spyCloses[si] / spyMa200[si] - 1 : 0,
    ret20: si >= 20 ? spyCloses[si] / spyCloses[si - 20] - 1 : 0,
    ret60: si >= 60 ? spyCloses[si] / spyCloses[si - 60] - 1 : 0
  };

  const qqqBars = barMap.get('QQQ') || [];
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

  const gldBars = barMap.get('GLD') || [];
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

  const records = [];
  const recMap = new Map();
  let aboveMa50 = 0;
  for (const t of TICKERS_49) {
    const bars = barMap.get(t);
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

  const sorted = [...records].sort((a, b) => a.ret60 - b.ret60);
  sorted.forEach((r, idx) => { r.rps60 = (idx / Math.max(1, sorted.length - 1)) * 100; });

  const spyDateIdx = new Map();
  spyBars.forEach((b, idx) => spyDateIdx.set(b.date, idx));
  const rotateMinDays = state.rotateMinDays ?? 20;
  const rotateMaxGain = (state.rotateMaxGainPct ?? 5) / 100;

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

  for (const r of records) {
    const stopDistPct = Math.max(2.0 * r.atrPct, 0.02);
    const weight = Math.min(maxSlotPct, riskFrac / stopDistPct);
    const allocDollar = totalEquity * weight;
    r.weight = weight;
    r.allocDollar = allocDollar;
    r.suggestedShares = Math.floor(allocDollar / r.close);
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

  return {
    generatedAt: new Date().toISOString(),
    account: {
      initialCash: state.initialCash,
      cash: state.cash,
      invested,
      totalEquity,
      totalReturnPct: state.initialCash > 0 ? totalEquity / state.initialCash - 1 : 0,
      maxDD,
      curDD,
      maxSlots: state.maxSlots,
      usedSlots: state.positions.length,
      riskPerTradePct: state.riskPerTradePct,
      idleCashTicker: state.idleCashTicker || 'BIL',
      activeCashTicker,
      enforceSpyBull: state.enforceSpyBull !== false,
      useVolTarget,
      useGldParking,
      useDdCushion,
      ddScale,
      smartRotate: state.smartRotate !== false,
      rotateMinDays,
      rotateMaxGainPct: state.rotateMaxGainPct ?? 5,
      lastRunDate: state.lastRunDate,
      tradeCount: state.trades.length,
      winRate: state.trades.length ? wins.length / state.trades.length : null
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
  if (idx === -1) return false;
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
  return true;
}

function executePaperBuy(state, ticker, price, shares, initialStop, date, note, totalEquity, maxSlotPct) {
  if (state.positions.some(p => p.ticker === ticker)) return false;
  if (state.positions.length >= state.maxSlots) return false;
  const execPrice = price * (1 + FEE_RATE);
  const qty = Math.min(Math.floor(shares), Math.floor(state.cash / execPrice));
  const check = checkBuyOrder({ ticker, price: execPrice, shares: qty, initialStop, totalEquity, maxSlotPct });
  if (!check.ok) {
    addLog(state, `[RISK_WALL ORDER BLOCK] ${check.code}: ${check.reason}`);
    return false;
  }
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
  return true;
}

function upsertEquityPoint(state, snapshot) {
  const date = snapshot.spy.date || new Date().toISOString().slice(0, 10);
  const pt = {
    date,
    equity: Number(snapshot.account.totalEquity.toFixed(2)),
    cash: Number(snapshot.account.cash.toFixed(2)),
    invested: Number(snapshot.account.invested.toFixed(2))
  };
  const existingIdx = state.equityHistory.findIndex(e => e.date === date);
  if (existingIdx >= 0) state.equityHistory[existingIdx] = pt;
  else state.equityHistory.push(pt);
  state.equityHistory.sort((a, b) => a.date.localeCompare(b.date));
}

async function main() {
  const state = loadState();
  // Ensure V12 defaults exist when migrating older state files
  if (state.useVolTarget === undefined) state.useVolTarget = true;
  if (state.useGldParking === undefined) state.useGldParking = true;
  if (state.useDdCushion === undefined) state.useDdCushion = false;
  if (state.maxAllowedDD === undefined) state.maxAllowedDD = -0.25;
  if (state.smartRotate === undefined) state.smartRotate = true;
  if (state.rotateMinDays === undefined) state.rotateMinDays = 20;
  if (state.rotateMaxGainPct === undefined) state.rotateMaxGainPct = 5;

  const { barMap, ok, fail } = await loadAllBars();
  let snap = computeSnapshot(state, barMap);
  const date = snap.spy.date || new Date().toISOString().slice(0, 10);
  const alreadyRanToday = state.lastRunDate === date;
  const loadedCoreCount = TICKERS_49.filter(t => barMap.has(t)).length;

  const riskCheck = checkPreCycle({
    baseDir: __dirname,
    spyDate: snap.spy.date,
    totalCoreCount: TICKERS_49.length,
    loadedCoreCount,
    curDD: snap.account.curDD,
    maxAllowedDD: state.maxAllowedDD,
    offline: OFFLINE
  });

  let sold = 0, bought = 0;
  const cycleBuys = [];
  const cycleSells = [];

  if (!OFFLINE) {
    addLog(state, `[Cloud ${date}] Synced market data: ${ok} ok, ${fail} failed.`);
  }

  if (alreadyRanToday) {
    addLog(state, `[Idempotent] Date ${date} already processed; refreshing snapshot only.`);
  } else if (riskCheck.code === 'DATA_INCOMPLETE' || riskCheck.code === 'STALE_FEED') {
    addLog(state, `[RISK_WALL BLOCK] ${riskCheck.code}: ${riskCheck.reason}`);
  } else {
    const haltNewBuys = riskCheck.code === 'KILL_SWITCH' || riskCheck.code === 'DRIFT_HALT';
    if (haltNewBuys) {
      addLog(state, `[RISK_WALL HALT] ${riskCheck.code}: ${riskCheck.reason}`);
    }

    // 1. Auto-sell triggered exits (always allowed to protect capital)
    for (const pos of snap.openPositions) {
      if (pos.action === 'SELL_STOP' || pos.action === 'SELL_MA50') {
        if (executePaperSell(state, pos.ticker, pos.close, pos.action, date)) {
          sold++;
          const t = state.trades[0];
          if (t) {
            cycleSells.push({
              ticker: t.ticker,
              shares: t.shares,
              price: t.exitPrice,
              pnlPct: t.pnlPct,
              reason: t.reason
            });
          }
        }
      }
    }
    snap = computeSnapshot(state, barMap);

    // 2. Smart Rotate (blocked if KILL_SWITCH or DRIFT_HALT)
    const allowBuys = !haltNewBuys && (snap.qqq.bull || !state.enforceSpyBull);
    if (allowBuys && state.smartRotate !== false && snap.buySignals.length > 0) {
      const emptySlots = state.maxSlots - state.positions.length;
      const unmetSignals = Math.max(0, snap.buySignals.length - emptySlots);
      if (unmetSignals > 0) {
        const zombies = snap.openPositions.filter(p => p.isZombie).sort((a, b) => a.pnlPct - b.pnlPct);
        for (let k = 0; k < Math.min(unmetSignals, zombies.length); k++) {
          if (executePaperSell(state, zombies[k].ticker, zombies[k].close, `ROTATE_ZOMBIE (${zombies[k].holdDays}d)`, date)) {
            sold++;
            const t = state.trades[0];
            if (t) {
              cycleSells.push({
                ticker: t.ticker,
                shares: t.shares,
                price: t.exitPrice,
                pnlPct: t.pnlPct,
                reason: t.reason
              });
            }
          }
        }
        if (zombies.length > 0) snap = computeSnapshot(state, barMap);
      }
    }

    // 3. Auto-buy signals (every order checked by Risk Wall)
    if (allowBuys) {
      const maxSlotPct = (1 / state.maxSlots) * snap.qqq.volScale;
      for (const sig of snap.buySignals) {
        if (state.positions.length >= state.maxSlots) break;
        const note = `Cloud V12 (vol=${snap.qqq.volScale.toFixed(2)}x, dd=${snap.account.ddScale.toFixed(2)}x)`;
        if (executePaperBuy(state, sig.ticker, sig.close, sig.suggestedShares, sig.initStop, sig.date, note, snap.account.totalEquity, maxSlotPct)) {
          bought++;
          const p = state.positions[state.positions.length - 1];
          if (p) {
            cycleBuys.push({
              ticker: p.ticker,
              shares: p.shares,
              price: p.entryPrice,
              initialStop: p.initialStop
            });
          }
        }
      }
    } else if (!haltNewBuys && snap.buySignals.length > 0) {
      addLog(state, `AUTO paused: QQQ < MA200 (${snap.buySignals.length} signal(s) skipped)`);
    }

    // 4. Accrue idle cash daily yield (GLD if GLD>MA100 & enabled, else BIL)
    if (state.cash > 0) {
      const parkTicker = snap.account.activeCashTicker || 'BIL';
      const parkBars = barMap.get(parkTicker);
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
    if (sold === 0 && bought === 0) {
      addLog(state, `[${OFFLINE ? 'Offline Test' : 'Cloud Auto'}] Completed ${date}: 0 sells, 0 buys.`);
    }
  }

  const finalSnap = computeSnapshot(state, barMap);
  upsertEquityPoint(state, finalSnap);
  finalSnap.riskWall = riskCheck;
  finalSnap.lastCycleTrades = { date, buys: cycleBuys, sells: cycleSells };
  finalSnap.health = evaluateHealthCheck({
    trades: state.trades,
    curDD: finalSnap.account.curDD,
    maxDD: finalSnap.account.maxDD,
    equityHistory: state.equityHistory,
    backtestMaxDD: -0.233
  });

  fs.mkdirSync(DOCS_DIR, { recursive: true });
  saveState(state);
  fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(finalSnap, null, 2), 'utf8');

  console.log(
    `OK | mode=${OFFLINE ? 'offline' : 'online'} | idemp=${alreadyRanToday} | risk=${riskCheck.code} | date=${date} | bars=${ok}/${ok + fail} | ` +
      `equity=$${finalSnap.account.totalEquity.toFixed(2)} | QQQ=${finalSnap.qqq.close.toFixed(1)}/${finalSnap.qqq.ma200.toFixed(1)} (bull=${finalSnap.qqq.bull}) | ` +
      `park=${finalSnap.account.activeCashTicker} | sold=${sold} bought=${bought} | signals=${finalSnap.buySignals.length} | health=${finalSnap.health.status}`
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
