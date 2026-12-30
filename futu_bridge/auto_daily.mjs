import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, getEnvNum } from './env.mjs';

loadEnvFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM_DIR = path.resolve(__dirname, '..');
const LOG_FILE = path.join(__dirname, 'auto_daily.log');
const HOST = process.env.FUTU_HOST || '127.0.0.1';
const PORT = getEnvNum('FUTU_PORT', 11111);

function cstNow() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' CST';
}

function log(msg) {
  const line = `[${cstNow()}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch { /* ignore log write error */ }
}

function trimLog() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    const lines = fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/);
    if (lines.length > 300) {
      fs.writeFileSync(LOG_FILE, lines.slice(-220).join('\n') + '\n', 'utf8');
    }
  } catch { /* ignore */ }
}

function checkPort(host, port, timeoutMs = 3000) {
  return new Promise(resolve => {
    const s = net.createConnection({ host, port });
    const done = ok => {
      try { s.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    s.setTimeout(timeoutMs);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.once('timeout', () => done(false));
  });
}

function runCmd(cmd, args, cwd) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.stdout) log(res.stdout.trim());
  if (res.stderr) log(`STDERR: ${res.stderr.trim()}`);
  return res.status ?? 1;
}

async function main() {
  trimLog();
  log('=== Core-49 Futu Auto Daily Start ===');

  let ready = false;
  for (let i = 1; i <= 3; i++) {
    ready = await checkPort(HOST, PORT);
    if (ready) break;
    log(`Futu OpenD (${HOST}:${PORT}) 暂未就绪，等待 15s 后重试 (${i}/3)...`);
    if (i < 3) await new Promise(r => setTimeout(r, 15000));
  }

  if (!ready) {
    log(`WARNING: Futu OpenD (${HOST}:${PORT}) 未启动，本次自动任务跳过。请先打开并登录 Futu OpenD。`);
    process.exit(0);
  }

  // 1. Run V12 auto-execution (idempotent by market date)
  const rcTrade = runCmd(process.execPath, ['run_futu_v12.mjs', '--execute'], __dirname);
  log(`run_futu_v12.mjs 退出码: ${rcTrade}`);

  // 2. Sync live Futu snapshot to docs/futu_snapshot.json
  const rcSync = runCmd(process.execPath, ['sync_dashboard.mjs'], __dirname);
  log(`sync_dashboard.mjs 退出码: ${rcSync}`);

  // 3. Push docs/futu_snapshot.json to GitHub Pages if modified
  if (rcSync === 0) {
    const status = spawnSync('git', ['status', '--porcelain', 'docs/futu_snapshot.json'], {
      cwd: PLATFORM_DIR,
      encoding: 'utf8',
      windowsHide: true
    });
    if ((status.stdout || '').trim()) {
      const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      runCmd('git', ['add', 'docs/futu_snapshot.json'], PLATFORM_DIR);
      const rcCommit = runCmd('git', ['commit', '-m', `chore: sync futu paper snapshot (${today})`], PLATFORM_DIR);
      if (rcCommit === 0) {
        runCmd('git', ['pull', '--rebase', 'origin', 'main'], PLATFORM_DIR);
        const rcPush = runCmd('git', ['push', 'origin', 'main'], PLATFORM_DIR);
        log(`git push 退出码: ${rcPush}`);
      }
    } else {
      log('docs/futu_snapshot.json 无变化，跳过推送。');
    }
  }

  log('=== Core-49 Futu Auto Daily Done ===');
}

main().catch(err => {
  log(`ERROR: ${err?.message || err}`);
  process.exit(1);
});
