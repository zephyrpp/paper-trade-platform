import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, getEnvBool, getEnvNum } from './env.mjs';
import { FutuPaperClient, Trd_Common } from './futu_client.mjs';
import { checkPreCycle } from '../risk_wall.mjs';

loadEnvFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(PLATFORM_DIR, '..', 'data');
const DOCS_DIR = path.join(PLATFORM_DIR, 'docs');
const SNAPSHOT_OUT = path.join(DOCS_DIR, 'futu_snapshot.json');
const META_FILE = path.join(__dirname, 'futu_meta.json');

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
const PARKING_ETFS = new Set(['BIL', 'GLD', 'SHV', 'SGOV']);

const STATUS_LABELS = {
  [-1]: '未知',
  0: '未提交',
  1: '待提交',
  2: '提交中',
  3: '提交失败',
  4: '已超时',
  5: '待成交',
  10: '部分成交',
  11: '全部成交',
  12: '部成撤单中',
  13: '撤单中',
  14: '部成已撤',
  15: '已撤单',
  21: '下单失败',
  22: '已失效',
  23: '已删除',
  24: '成交已撤销'
};

function maskAccId(idStr) {
  const s = String(idStr || '');
  return s.length <= 4 ? s : '****' + s.slice(-4);
}

function loadMeta() {
  if (!fs.existsSync(META_FILE)) {
    return { initialAssets: 0, peakEquity: 0, positions: {}, equityHistory: [], lastRunDate: null };
  }
  try {
    const m = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    if (!Array.isArray(m.equityHistory)) m.equityHistory = [];
    if (!m.positions || typeof m.positions !== 'object') m.positions = {};
    return m;
  } catch {
    return { initialAssets: 0, peakEquity: 0, positions: {}, equityHistory: [], lastRunDate: null };
  }
}

function saveMeta(meta) {
  fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2), 'utf8');
}

function loadCachedSnapshot() {
  if (!fs.existsSync(SNAPSHOT_OUT)) return null;
  try {
    return JSON.parse(fs.readFileSync(SNAPSHOT_OUT, 'utf8'));
  } catch {
    return null;
  }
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
  const period1 = period2 - 420 * 86400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?period1=${period1}&period2=${period2}&interval=1d&events=div,splits`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(8000)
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

async function loadAllBars(offline = false) {
  const allTickers = ['SPY', 'QQQ', 'BIL', 'GLD', ...TICKERS_49];
  const barMap = new Map();
  let ok = 0, fail = 0;
  if (offline) {
    for (const t of allTickers) {
      try {
        const bars = loadCSV(t);
        if (bars && bars.length > 0) { barMap.set(t, bars); ok++; } else fail++;
      } catch { fail++; }
    }
    return { barMap, ok, fail };
  }
  const batchSize = 8;
  for (let i = 0; i < allTickers.length; i += batchSize) {
    const chunk = allTickers.slice(i, i + batchSize);
    await Promise.all(chunk.map(async t => {
      try {
        const bars = await fetchYahooBars(t);
        if (bars && bars.length > 0) { barMap.set(t, bars); ok++; } else fail++;
      } catch { fail++; }
    }));
    if (i + batchSize < allTickers.length) await new Promise(r => setTimeout(r, 150));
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

function computeMarketSection(barMap, cfg, heldCoreTickers, totalEquity, curDD, offline) {
  const spyBars = barMap.get('SPY') || [];
  const spyCloses = spyBars.map(b => b.close);
  const si = spyBars.length - 1;
  const spy = {
    date: spyBars[si]?.date || '',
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
  const volScale = cfg.useVolTarget && qqqVol20 > 0.20 ? Math.min(1.0, 0.20 / qqqVol20) : 1.0;
  const qqq = {
    date: qqqBars[qi]?.date || spy.date,
    close: qqqCloses[qi] || 0,
    ma200: qqqMa200[qi] || 0,
    bull: qqqMa200[qi] ? qqqCloses[qi] > qqqMa200[qi] : false,
    distPct: qqqMa200[qi] ? qqqCloses[qi] / qqqMa200[qi] - 1 : 0,
    vol20: qqqVol20,
    volScale
  };

  const gldBars = barMap.get('GLD') || [];
  const gldCloses = gldBars.map(b => b.close);
  const gldMa100 = sma(gldCloses, 100);
  const gi = gldBars.length - 1;
  const gldBull = gi >= 0 && gldMa100[gi] ? gldCloses[gi] > gldMa100[gi] : false;
  const activeCashTicker = cfg.useGldParking && gldBull ? 'GLD' : 'BIL';
  const gld = {
    close: gldCloses[gi] || 0,
    ma100: gldMa100[gi] || 0,
    bull: gldBull,
    distPct: gldMa100[gi] ? gldCloses[gi] / gldMa100[gi] - 1 : 0
  };

  const records = [];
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

    records.push({
      ticker: t,
      sector: SECTOR_OF[t] || '',
      date: bars[i].date,
      close,
      ma50: ma50[i],
      atrPct,
      initStop: close - 2.0 * atrLast,
      obvBreak: obv[i] > obvMax20,
      priceBreak: close > max20,
      trendOk: close > ma20[i] && ma20[i] > ma50[i],
      rsOk: ret20 > spy.ret20 || ret60 > spy.ret60,
      squeeze,
      ret20,
      ret60,
      rps60: 0
    });
  }

  const sorted = [...records].sort((a, b) => a.ret60 - b.ret60);
  sorted.forEach((r, idx) => { r.rps60 = (idx / Math.max(1, sorted.length - 1)) * 100; });

  const maxSlotPct = (1 / cfg.maxSlots) * volScale;
  const riskFrac = (cfg.riskPerTradePct / 100) * volScale;
  for (const r of records) {
    const stopDistPct = Math.max(2.0 * r.atrPct, 0.02);
    const weight = Math.min(maxSlotPct, riskFrac / stopDistPct);
    r.weight = weight;
    r.suggestedShares = Math.floor((totalEquity * weight) / r.close);
  }

  const buySignals = records
    .filter(r => !heldCoreTickers.has(r.ticker) && r.trendOk && r.rsOk && r.rps60 >= 70 && r.atrPct >= 0.018 && r.squeeze && r.priceBreak && r.obvBreak)
    .sort((a, b) => b.ret60 - a.ret60);

  const leaders = [...records].sort((a, b) => b.rps60 - a.rps60).slice(0, 12);

  const riskWall = checkPreCycle({
    baseDir: PLATFORM_DIR,
    spyDate: spy.date,
    totalCoreCount: TICKERS_49.length,
    loadedCoreCount: records.length,
    curDD,
    maxAllowedDD: cfg.maxAllowedDD,
    offline
  });

  return {
    market: {
      date: spy.date || new Date().toISOString().slice(0, 10),
      qqq,
      gld,
      activeCashTicker,
      breadth: { aboveMa50, total: records.length, ratio: records.length ? aboveMa50 / records.length : 0 },
      riskWall
    },
    buySignals,
    leaders
  };
}

export async function syncFutuSnapshot({ fast = false, offline = false } = {}) {
  const cfg = {
    maxSlots: getEnvNum('FUTU_MAX_SLOTS', 6),
    riskPerTradePct: getEnvNum('FUTU_RISK_PER_TRADE_PCT', 1.5),
    useVolTarget: getEnvBool('FUTU_USE_VOL_TARGET', true),
    useGldParking: getEnvBool('FUTU_USE_GLD_PARKING', true),
    maxAllowedDD: getEnvNum('FUTU_MAX_ALLOWED_DD', -0.25)
  };

  let acc, funds, rawPositions, rawOrders;
  const client = offline ? null : new FutuPaperClient();
  try {
    if (offline) {
      acc = { accIdStr: '0000', trdEnvLabel: 'SIMULATE' };
      funds = { totalAssets: 1000000, cash: 1000000, power: 2000000, marketVal: 0, currency: 'USD' };
      rawPositions = [];
      rawOrders = [];
    } else {
      await client.connect();
      acc = await client.getUsAccount();
      funds = await client.getFunds(acc);
      rawPositions = await client.getPositions(acc);
      rawOrders = await client.getOrderList(acc);
    }
  } finally {
    if (client) client.close();
  }

  const meta = loadMeta();
  if (!meta.initialAssets || meta.initialAssets <= 0) {
    meta.initialAssets = funds.totalAssets > 0 ? funds.totalAssets : 1000000;
  }
  if (funds.totalAssets > (meta.peakEquity || 0)) {
    meta.peakEquity = funds.totalAssets;
  }

  const today = new Date().toISOString().slice(0, 10);
  const pt = {
    date: today,
    equity: Number(funds.totalAssets.toFixed(2)),
    cash: Number(funds.cash.toFixed(2)),
    invested: Number(funds.marketVal.toFixed(2))
  };
  const exIdx = meta.equityHistory.findIndex(e => e.date === today);
  if (exIdx >= 0) meta.equityHistory[exIdx] = pt;
  else meta.equityHistory.push(pt);
  meta.equityHistory.sort((a, b) => a.date.localeCompare(b.date));

  let peak = meta.initialAssets, maxDD = 0;
  for (const e of meta.equityHistory) {
    if (e.equity > peak) peak = e.equity;
    const dd = peak > 0 ? e.equity / peak - 1 : 0;
    if (dd < maxDD) maxDD = dd;
  }
  const curDD = meta.peakEquity > 0 ? funds.totalAssets / meta.peakEquity - 1 : 0;
  if (curDD < maxDD) maxDD = curDD;

  const positions = rawPositions.map(p => {
    const isParking = PARKING_ETFS.has(p.ticker);
    const pm = meta.positions[p.ticker] || null;
    const holdDays = pm?.entryDate
      ? Math.max(0, Math.round((Date.now() - Date.parse(pm.entryDate)) / 86400000))
      : 0;
    const price = p.nominalPrice > 0 ? p.nominalPrice : p.costPrice;
    const marketVal = p.marketVal > 0 ? p.marketVal : p.qty * price;
    let action = isParking ? 'PARKING' : 'HOLD';
    if (!isParking && pm?.initialStop && price < pm.initialStop) action = 'STOP_ALERT';
    return {
      ticker: p.ticker,
      sector: isParking ? '现金泊车' : (SECTOR_OF[p.ticker] || ''),
      isParking,
      qty: p.qty,
      canSellQty: p.canSellQty,
      costPrice: p.costPrice,
      price,
      marketVal,
      plVal: p.plVal,
      plRatio: p.plRatio,
      holdDays,
      initialStop: pm?.initialStop || null,
      action
    };
  });

  const corePositions = positions.filter(p => !p.isParking && p.qty > 0);
  const heldCoreTickers = new Set(corePositions.map(p => p.ticker));

  const orders = rawOrders.map(o => ({
    orderID: o.orderID,
    ticker: o.ticker,
    isParking: PARKING_ETFS.has(o.ticker),
    side: o.trdSide === Trd_Common.TrdSide.TrdSide_Buy ? 'BUY' : 'SELL',
    qty: o.qty,
    dealtQty: o.dealtQty,
    price: o.price,
    dealtAvgPrice: o.dealtAvgPrice,
    statusCode: o.orderStatus,
    statusLabel: STATUS_LABELS[o.orderStatus] || `状态 ${o.orderStatus}`
  }));

  const cached = fast ? loadCachedSnapshot() : null;
  let market, buySignals, leaders;
  if (fast && cached?.market) {
    market = cached.market;
    buySignals = cached.buySignals || [];
    leaders = cached.leaders || [];
  } else {
    const { barMap } = await loadAllBars(offline);
    ({ market, buySignals, leaders } = computeMarketSection(
      barMap, cfg, heldCoreTickers, funds.totalAssets, curDD, offline
    ));
  }

  saveMeta(meta);

  const snapshot = {
    generatedAt: new Date().toISOString(),
    source: offline ? 'Futu OpenD (OFFLINE MOCK)' : 'Futu OpenD (SIMULATE)',
    accountLabel: `${acc.trdEnvLabel} · ${maskAccId(acc.accIdStr)}`,
    funds: {
      totalAssets: funds.totalAssets,
      initialAssets: meta.initialAssets,
      totalReturnPct: meta.initialAssets > 0 ? funds.totalAssets / meta.initialAssets - 1 : 0,
      cash: funds.cash,
      power: funds.power,
      marketVal: funds.marketVal,
      maxDD,
      curDD,
      usedCoreSlots: corePositions.length,
      maxSlots: cfg.maxSlots
    },
    positions,
    orders,
    market,
    buySignals,
    leaders,
    equityHistory: meta.equityHistory
  };

  fs.mkdirSync(DOCS_DIR, { recursive: true });
  fs.writeFileSync(SNAPSHOT_OUT, JSON.stringify(snapshot, null, 2), 'utf8');
  return snapshot;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const fast = process.argv.includes('--fast');
  const offline = process.argv.includes('--offline');
  const shouldPush = process.argv.includes('--push');
  syncFutuSnapshot({ fast, offline })
    .then(snap => {
      console.log(
        `OK | account=${snap.accountLabel} | assets=$${snap.funds.totalAssets.toFixed(2)} | cash=$${snap.funds.cash.toFixed(2)} | ` +
          `positions=${snap.positions.length} | orders=${snap.orders.length} | QQQ=${snap.market.qqq.close.toFixed(1)}/${snap.market.qqq.ma200.toFixed(1)}`
      );
      if (shouldPush) {
        execSync('git add docs/futu_snapshot.json', { cwd: PLATFORM_DIR, stdio: 'inherit' });
        const diff = execSync('git status --porcelain docs/futu_snapshot.json', { cwd: PLATFORM_DIR }).toString().trim();
        if (diff) {
          execSync(`git commit -m "chore: sync futu paper snapshot (${new Date().toISOString().slice(0, 10)})"`, { cwd: PLATFORM_DIR, stdio: 'inherit' });
          execSync('git push origin main', { cwd: PLATFORM_DIR, stdio: 'inherit' });
        } else {
          console.log('No snapshot changes to push.');
        }
      }
    })
    .catch(err => {
      console.error('[sync_dashboard error]', err?.message || err);
      process.exit(1);
    });
}
