import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { checkPreCycle, checkBuyOrder, evaluateHealthCheck } from './risk_wall.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core49-risk-test-'));
const killPath = path.join(tmpDir, 'KILL');

try {
  // 1. Clean PASS case
  const pass = checkPreCycle({
    baseDir: tmpDir,
    spyDate: '2026-12-17',
    totalCoreCount: 49,
    loadedCoreCount: 49,
    curDD: -0.05,
    maxAllowedDD: -0.25,
    offline: true
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.code, 'PASS');

  // 2. KILL switch detection
  fs.writeFileSync(killPath, '', 'utf8');
  const killRes = checkPreCycle({
    baseDir: tmpDir,
    spyDate: '2026-12-17',
    totalCoreCount: 49,
    loadedCoreCount: 49,
    curDD: 0,
    offline: true
  });
  assert.equal(killRes.ok, false);
  assert.equal(killRes.code, 'KILL_SWITCH');
  fs.unlinkSync(killPath);

  // 3. Incomplete data
  const incRes = checkPreCycle({
    baseDir: tmpDir,
    spyDate: '2026-12-17',
    totalCoreCount: 49,
    loadedCoreCount: 10,
    curDD: 0,
    offline: true
  });
  assert.equal(incRes.ok, false);
  assert.equal(incRes.code, 'DATA_INCOMPLETE');

  // 4. Stale feed in online mode
  const staleRes = checkPreCycle({
    baseDir: tmpDir,
    spyDate: '2020-01-01',
    totalCoreCount: 49,
    loadedCoreCount: 49,
    curDD: 0,
    offline: false
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.code, 'STALE_FEED');

  // 5. Drawdown halt
  const ddRes = checkPreCycle({
    baseDir: tmpDir,
    spyDate: '2026-12-17',
    totalCoreCount: 49,
    loadedCoreCount: 49,
    curDD: -0.26,
    maxAllowedDD: -0.25,
    offline: true
  });
  assert.equal(ddRes.ok, false);
  assert.equal(ddRes.code, 'DRIFT_HALT');

  // 6. Order validation: missing/invalid stop
  const stopRes = checkBuyOrder({
    ticker: 'NVDA',
    price: 100,
    shares: 10,
    initialStop: 105,
    totalEquity: 100000,
    maxSlotPct: 1 / 6
  });
  assert.equal(stopRes.ok, false);
  assert.equal(stopRes.code, 'MISSING_OR_INVALID_STOP');

  // 7. Order validation: oversized order
  const sizeRes = checkBuyOrder({
    ticker: 'NVDA',
    price: 100,
    shares: 300,
    initialStop: 90,
    totalEquity: 100000,
    maxSlotPct: 1 / 6
  });
  assert.equal(sizeRes.ok, false);
  assert.equal(sizeRes.code, 'ORDER_TOO_LARGE');

  // 8. Order validation: valid order
  const okOrder = checkBuyOrder({
    ticker: 'NVDA',
    price: 100,
    shares: 100,
    initialStop: 90,
    totalEquity: 100000,
    maxSlotPct: 1 / 6
  });
  assert.equal(okOrder.ok, true);

  // 9. Health check ladder
  const health = evaluateHealthCheck({
    trades: [],
    curDD: 0,
    maxDD: 0,
    equityHistory: [{ date: '2026-12-17', equity: 100000 }]
  });
  assert.equal(health.status, 'COLLECTING');
  assert.equal(health.ladder.length, 5);
  assert.equal(health.ladder[0].status, 'done');

  console.log('ALL 9 RISK WALL TESTS PASSED');
} finally {
  if (fs.existsSync(killPath)) fs.unlinkSync(killPath);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
