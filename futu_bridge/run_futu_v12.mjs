import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, getEnvBool, getEnvNum } from './env.mjs';
import { FutuPaperClient } from './futu_client.mjs';
import { checkPreCycle, checkBuyOrder } from '../risk_wall.mjs';

loadEnvFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(PLATFORM_DIR, '..', 'data');
const META_FILE = path.join(__dirname, 'futu_meta.json');

const EXECUTE = process.argv.includes('--execute');
const OFFLINE = process.argv.includes('--offline');
const FORCE = process.argv.includes('--force');
const DRY_RUN = !EXECUTE || process.argv.includes('--dry-run');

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
const PARKING_ETFS = new Set(['BIL', 'GLD', 'SHV', 'SGOV']);

function loadMeta() {
  if (!fs.existsSync(META_FILE)) {
    return { peakEquity: 0, positions: {}, lastRunDate: null };
  }
  try {
    return JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
  } catch {
    return { peakEquity: 0, positions: {}, lastRunDate: null };
  }
}

function saveMeta(meta) {
  fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2), 'utf8');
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

async function loadAllBars() {
  const allTickers = ['SPY', 'QQQ', 'BIL', 'GLD', ...TICKERS_49];
  const barMap = new Map();
  let ok = 0, fail = 0;
  if (OFFLINE) {
    for (const t of allTickers) {
      try {
        const bars = loadCSV(t);
        if (bars && bars.length > 0) {
          barMap.set(t, bars);
          ok++;
        } else {
          fail++;
        }
      } catch (e) {
        fail++;
        console.error(`WARN: failed ${t}: ${e.message}`);
      }
    }
    return { barMap, ok, fail };
  }

  const batchSize = 8;
  for (let i = 0; i < allTickers.length; i += batchSize) {
    const chunk = allTickers.slice(i, i + batchSize);
    await Promise.all(
      chunk.map(async t => {
        try {
          const bars = await fetchYahooBars(t);
          if (bars && bars.length > 0) {
            barMap.set(t, bars);
            ok++;
          } else {
            fail++;
          }
        } catch (e) {
          fail++;
          console.error(`WARN: failed ${t}: ${e.message}`);
        }
      })
    );
    if (i + batchSize < allTickers.length) {
      await new Promise(r => setTimeout(r, 150));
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

function computeMarketAndSignals(barMap, cfg, heldCoreTickers, totalEquity, curDD) {
  const spyBars = barMap.get('SPY') || [];
  const spyCloses = spyBars.map(b => b.close);
  const si = spyBars.length - 1;
  const spy = {
    date: spyBars[si]?.date || '',
    close: spyCloses[si] || 0,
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
    close: qqqCloses[qi] || 0,
    ma200: qqqMa200[qi] || 0,
    bull: qqqMa200[qi] ? qqqCloses[qi] > qqqMa200[qi] : false,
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
    bull: gldBull
  };

  const bilBars = barMap.get('BIL') || [];
  const bilPrice = bilBars.length ? bilBars[bilBars.length - 1].close : 0;
  const parkPrice = activeCashTicker === 'GLD' ? gld.close : bilPrice;

  const records = [];
  const recMap = new Map();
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

    const rec = {
      ticker: t,
      date: bars[i].date,
      close,
      ma20: ma20[i],
      ma50: ma50[i],
      atr: atrLast,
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
    };
    records.push(rec);
    recMap.set(t, rec);
  }

  const sorted = [...records].sort((a, b) => a.ret60 - b.ret60);
  sorted.forEach((r, idx) => { r.rps60 = (idx / Math.max(1, sorted.length - 1)) * 100; });

  let ddScale = 1.0;
  if (cfg.useDdCushion) {
    if (curDD < -0.10) ddScale = 0.6;
  }
  const maxSlotPct = (1 / cfg.maxSlots) * volScale;
  const riskFrac = (cfg.riskPerTradePct / 100) * volScale * ddScale;

  for (const r of records) {
    const stopDistPct = Math.max(2.0 * r.atrPct, 0.02);
    const weight = Math.min(maxSlotPct, riskFrac / stopDistPct);
    const allocDollar = totalEquity * weight;
    r.weight = weight;
    r.allocDollar = allocDollar;
    r.suggestedShares = Math.floor(allocDollar / r.close);
  }

  const buySignals = records
    .filter(r => !heldCoreTickers.has(r.ticker) && r.trendOk && r.rsOk && r.rps60 >= 70 && r.atrPct >= 0.018 && r.squeeze && r.priceBreak && r.obvBreak)
    .sort((a, b) => b.ret60 - a.ret60);

  const spyDateIdx = new Map();
  spyBars.forEach((b, idx) => spyDateIdx.set(b.date, idx));

  return { spy, qqq, gld, activeCashTicker, parkPrice, bilPrice, recMap, buySignals, spyDateIdx, spyLastIdx: si, maxSlotPct };
}

function getMockAccount() {
  return {
    acc: { accIdStr: 'OFFLINE-MOCK-SIM', trdEnvLabel: 'SIMULATE' },
    funds: { totalAssets: 100000, cash: 100000, power: 100000, marketVal: 0, currency: 'USD' },
    positions: []
  };
}

async function main() {
  const cfg = {
    maxSlots: getEnvNum('FUTU_MAX_SLOTS', 6),
    riskPerTradePct: getEnvNum('FUTU_RISK_PER_TRADE_PCT', 1.5),
    useVolTarget: getEnvBool('FUTU_USE_VOL_TARGET', true),
    useGldParking: getEnvBool('FUTU_USE_GLD_PARKING', true),
    useDdCushion: getEnvBool('FUTU_USE_DD_CUSHION', false),
    smartRotate: getEnvBool('FUTU_SMART_ROTATE', true),
    rotateMinDays: 20,
    rotateMaxGain: 0.05,
    maxAllowedDD: getEnvNum('FUTU_MAX_ALLOWED_DD', -0.25),
    useCashParking: getEnvBool('FUTU_USE_CASH_PARKING', true),
    cashBuffer: getEnvNum('FUTU_CASH_BUFFER', 500)
  };

  console.log(`=== Core-49 V12 Futu OpenD Bridge ===`);
  console.log(`模式: ${OFFLINE ? 'OFFLINE 模拟测试' : 'ONLINE 实时行情'} | 执行: ${DRY_RUN ? 'DRY-RUN（仅预览，不下单）' : 'EXECUTE（提交真实模拟单）'}`);

  let client = null;
  let acc, funds, futuPositions;

  try {
    if (OFFLINE) {
      ({ acc, funds, positions: futuPositions } = getMockAccount());
    } else {
      client = new FutuPaperClient();
      await client.connect();
      acc = await client.getUsAccount();
      funds = await client.getFunds(acc);
      futuPositions = await client.getPositions(acc);
    }

    console.log(`账户: ${acc.trdEnvLabel} / ${acc.accIdStr} | 总资产: $${funds.totalAssets.toFixed(2)} | 现金: $${funds.cash.toFixed(2)} | 持仓数: ${futuPositions.length}`);

    const { barMap, ok, fail } = await loadAllBars();
    console.log(`行情同步: ${ok}/${ok + fail} 成功`);

    const meta = loadMeta();
    if (funds.totalAssets > (meta.peakEquity || 0)) meta.peakEquity = funds.totalAssets;
    const curDD = meta.peakEquity > 0 ? funds.totalAssets / meta.peakEquity - 1 : 0;

    const corePositions = futuPositions.filter(p => p.qty > 0 && !PARKING_ETFS.has(p.ticker));
    const parkPositions = futuPositions.filter(p => p.qty > 0 && PARKING_ETFS.has(p.ticker));
    const heldCoreTickers = new Set(corePositions.map(p => p.ticker));

    const mkt = computeMarketAndSignals(barMap, cfg, heldCoreTickers, funds.totalAssets, curDD);
    const date = mkt.spy.date || new Date().toISOString().slice(0, 10);

    const riskCheck = checkPreCycle({
      baseDir: PLATFORM_DIR,
      spyDate: mkt.spy.date,
      totalCoreCount: TICKERS_49.length,
      loadedCoreCount: TICKERS_49.filter(t => barMap.has(t)).length,
      curDD,
      maxAllowedDD: cfg.maxAllowedDD,
      offline: OFFLINE
    });

    console.log(
      `状态 [${date}]: QQQ=${mkt.qqq.close.toFixed(1)}/${mkt.qqq.ma200.toFixed(1)} (${mkt.qqq.bull ? 'BULL' : 'BEAR'}) | ` +
        `Vol20=${(mkt.qqq.vol20 * 100).toFixed(1)}% (${mkt.qqq.volScale.toFixed(2)}x) | ` +
        `GLD=${mkt.gld.close.toFixed(1)}/${mkt.gld.ma100.toFixed(1)} | 泊车目标=${mkt.activeCashTicker} | RiskWall=${riskCheck.code}`
    );

    if (riskCheck.code === 'DATA_INCOMPLETE' || riskCheck.code === 'STALE_FEED') {
      console.error(`[RISK_WALL BLOCK] ${riskCheck.code}: ${riskCheck.reason}`);
      process.exitCode = 1;
      return;
    }

    if (EXECUTE && !FORCE && meta.lastRunDate === date) {
      console.log(`[Idempotent] 市场日期 ${date} 已执行过交易，跳过重复下单（如需强制重跑请加 --force）。`);
      return;
    }

    const haltNewBuys = riskCheck.code === 'KILL_SWITCH' || riskCheck.code === 'DRIFT_HALT';
    if (haltNewBuys) {
      console.warn(`[RISK_WALL HALT] ${riskCheck.code}: ${riskCheck.reason}（仍允许执行止损卖出）`);
    }

    const orders = [];
    let estCash = funds.cash;
    let remainingCoreSlots = cfg.maxSlots - corePositions.length;

    // 1. Exits (SELL_STOP / SELL_MA50)
    const zombieCandidates = [];
    for (const p of corePositions) {
      const rec = mkt.recMap.get(p.ticker);
      if (!rec) continue;
      const pm = meta.positions[p.ticker] || { entryDate: date, initialStop: p.costPrice * 0.90 };
      const sellQty = Math.floor(p.canSellQty > 0 ? p.canSellQty : p.qty);
      if (rec.close < pm.initialStop) {
        orders.push({ stage: '1-EXIT', ticker: p.ticker, side: 'SELL', qty: sellQty, price: rec.close, reason: `SELL_STOP (stop=$${pm.initialStop.toFixed(2)})` });
        estCash += sellQty * rec.close * 0.995;
        remainingCoreSlots++;
      } else if (rec.ma50 > 0 && rec.close < rec.ma50) {
        orders.push({ stage: '1-EXIT', ticker: p.ticker, side: 'SELL', qty: sellQty, price: rec.close, reason: `SELL_MA50 (ma50=$${rec.ma50.toFixed(2)})` });
        estCash += sellQty * rec.close * 0.995;
        remainingCoreSlots++;
      } else {
        const eIdx = mkt.spyDateIdx.get(pm.entryDate);
        const holdDays = eIdx !== undefined && mkt.spyLastIdx >= eIdx ? mkt.spyLastIdx - eIdx : 0;
        const pnlPct = p.costPrice > 0 ? rec.close / p.costPrice - 1 : 0;
        if (holdDays >= cfg.rotateMinDays && pnlPct < cfg.rotateMaxGain) {
          zombieCandidates.push({ p, rec, holdDays, pnlPct, sellQty });
        }
      }
    }

    // 2. Smart Rotate
    const allowBuys = !haltNewBuys && mkt.qqq.bull;
    if (allowBuys && cfg.smartRotate && mkt.buySignals.length > 0) {
      const unmet = Math.max(0, mkt.buySignals.length - remainingCoreSlots);
      zombieCandidates.sort((a, b) => a.pnlPct - b.pnlPct);
      for (let k = 0; k < Math.min(unmet, zombieCandidates.length); k++) {
        const z = zombieCandidates[k];
        orders.push({
          stage: '2-ROTATE',
          ticker: z.p.ticker,
          side: 'SELL',
          qty: z.sellQty,
          price: z.rec.close,
          reason: `ROTATE_ZOMBIE (${z.holdDays}d, ${(z.pnlPct * 100).toFixed(1)}%)`
        });
        estCash += z.sellQty * z.rec.close * 0.995;
        remainingCoreSlots++;
      }
    }

    // 3. New V5_C1 Buys
    const plannedBuys = [];
    if (allowBuys) {
      for (const sig of mkt.buySignals) {
        if (remainingCoreSlots <= 0) break;
        const qty = sig.suggestedShares;
        const check = checkBuyOrder({
          ticker: sig.ticker,
          price: sig.close,
          shares: qty,
          initialStop: sig.initStop,
          totalEquity: funds.totalAssets,
          maxSlotPct: mkt.maxSlotPct
        });
        if (!check.ok) {
          console.warn(`[RISK_WALL ORDER BLOCK] ${sig.ticker}: ${check.code} - ${check.reason}`);
          continue;
        }
        plannedBuys.push(sig);
        remainingCoreSlots--;
      }
    } else if (mkt.buySignals.length > 0) {
      console.log(`跳过 ${mkt.buySignals.length} 个 V5_C1 信号（${mkt.buySignals.map(s => s.ticker).join(', ')}）：当前 QQQ < MA200 或风控暂停`);
    }

    const totalBuyCost = plannedBuys.reduce((s, b) => s + b.suggestedShares * b.close * 1.005, 0);

    // 4. Parking ETF switch / raise cash / deploy idle cash
    if (cfg.useCashParking) {
      // Sell wrong parking ETF
      for (const pp of parkPositions) {
        if (pp.ticker !== mkt.activeCashTicker) {
          const pBars = barMap.get(pp.ticker);
          const pPrice = pBars?.length ? pBars[pBars.length - 1].close : pp.nominalPrice;
          const sellQty = Math.floor(pp.canSellQty > 0 ? pp.canSellQty : pp.qty);
          if (sellQty > 0 && pPrice > 0) {
            orders.push({
              stage: '3-PARK-OUT',
              ticker: pp.ticker,
              side: 'SELL',
              qty: sellQty,
              price: pPrice,
              reason: `泊车切换 (${pp.ticker} -> ${mkt.activeCashTicker})`
            });
            estCash += sellQty * pPrice * 0.995;
          }
        }
      }

      // If we still need cash for stock buys, trim active parking ETF
      const shortfall = totalBuyCost + cfg.cashBuffer - estCash;
      if (shortfall > 0) {
        const activeParkPos = parkPositions.find(pp => pp.ticker === mkt.activeCashTicker);
        if (activeParkPos && mkt.parkPrice > 0) {
          const canSell = Math.floor(activeParkPos.canSellQty > 0 ? activeParkPos.canSellQty : activeParkPos.qty);
          const trimQty = Math.min(canSell, Math.ceil(shortfall / (mkt.parkPrice * 0.995)));
          if (trimQty > 0) {
            orders.push({
              stage: '3-PARK-TRIM',
              ticker: activeParkPos.ticker,
              side: 'SELL',
              qty: trimQty,
              price: mkt.parkPrice,
              reason: `释放现金供 Core-49 买入`
            });
            estCash += trimQty * mkt.parkPrice * 0.995;
          }
        }
      }
    }

    // Queue stock buy orders after raising cash
    for (const sig of plannedBuys) {
      orders.push({
        stage: '4-BUY',
        ticker: sig.ticker,
        side: 'BUY',
        qty: sig.suggestedShares,
        price: sig.close,
        initialStop: sig.initStop,
        reason: `V5_C1 (RPS60=${Math.round(sig.rps60)}, stop=$${sig.initStop.toFixed(2)})`
      });
      estCash -= sig.suggestedShares * sig.close * 1.005;
    }

    // Deploy remaining idle cash into active parking ETF
    if (cfg.useCashParking && mkt.parkPrice > 0) {
      const investable = estCash - cfg.cashBuffer;
      const parkQty = Math.floor(investable / (mkt.parkPrice * 1.001));
      if (parkQty >= 1 && investable >= Math.max(mkt.parkPrice, 200)) {
        orders.push({
          stage: '5-PARK-IN',
          ticker: mkt.activeCashTicker,
          side: 'BUY',
          qty: parkQty,
          price: mkt.parkPrice,
          reason: `闲置资金自动泊车 (${mkt.activeCashTicker}, 保留 $${cfg.cashBuffer} 缓冲)`
        });
      }
    }

    console.log(`\n=== 计划订单（${orders.length} 笔）===`);
    if (orders.length === 0) {
      console.log('今日无需调仓。');
    } else {
      for (const o of orders) {
        const estVal = Math.round(o.qty * o.price).toLocaleString('en-US');
        console.log(`  [${o.stage}] ${o.side} ${o.ticker} ${o.qty}股 @ ~$${o.price.toFixed(2)} (≈$${estVal}) — ${o.reason}`);
      }
    }

    if (DRY_RUN) {
      console.log('\n[DRY-RUN] 未向富途发送任何真实订单。确认无误后可使用 npm run trade（或 --execute）执行。');
      return;
    }

    if (OFFLINE) {
      console.log('\n[OFFLINE] 离线模式禁止真实下单。');
      return;
    }

    // Execute sequentially
    for (const o of orders) {
      const res = await client.placeUsLimitOrder(acc, {
        ticker: o.ticker,
        side: o.side,
        qty: o.qty,
        price: o.price
      });
      console.log(`  ✅ 已下单: orderID=${res.orderID} | ${res.side} ${res.ticker} ${res.qty}股 @ 限价 $${res.limitPrice.toFixed(2)}`);

      if (o.side === 'BUY' && o.stage === '4-BUY') {
        meta.positions[o.ticker] = { entryDate: date, initialStop: o.initialStop };
      } else if (o.side === 'SELL' && (o.stage === '1-EXIT' || o.stage === '2-ROTATE')) {
        delete meta.positions[o.ticker];
      }
    }

    meta.lastRunDate = date;
    saveMeta(meta);
    console.log(`\n执行完成，已更新本地风控元数据 ${META_FILE}`);
  } finally {
    if (client) client.close();
  }
}

main().catch(err => {
  console.error('\n[运行错误]', err?.message || err);
  process.exit(1);
});
