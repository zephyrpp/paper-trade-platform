import { loadEnvFile } from './env.mjs';
import { FutuPaperClient } from './futu_client.mjs';

loadEnvFile();

async function main() {
  const client = new FutuPaperClient();
  try {
    console.log(`正在连接 Futu OpenD (${client.isSSL ? 'wss' : 'ws'}://${client.host}:${client.port}) ...`);
    const info = await client.connect();
    console.log(`连接成功 | connID=${info.connID} | trdLogined=${info.trdLogined} | qotLogined=${info.qotLogined}`);

    const acc = await client.getUsAccount();
    console.log(`美股账户 | 环境=${acc.trdEnvLabel} | accID=${acc.accIdStr}`);

    const funds = await client.getFunds(acc);
    console.log(
      `账户资金 (USD) | 总资产=$${funds.totalAssets.toFixed(2)} | 现金=$${funds.cash.toFixed(2)} | 购买力=$${funds.power.toFixed(2)} | 持仓市值=$${funds.marketVal.toFixed(2)}`
    );

    const positions = await client.getPositions(acc);
    if (positions.length === 0) {
      console.log('当前持仓: 空仓');
    } else {
      console.log(`当前持仓 (${positions.length}):`);
      for (const p of positions) {
        console.log(
          `  - ${p.ticker} (${p.code}) | ${p.qty}股 (可卖 ${p.canSellQty}) | 成本=$${p.costPrice.toFixed(2)} | 现价=$${p.nominalPrice.toFixed(2)} | 浮盈=$${p.plVal.toFixed(2)} (${(p.plRatio * 100).toFixed(2)}%)`
        );
      }
    }
  } catch (err) {
    console.error('\n[连接失败] ' + (err?.message || String(err)));
    if (err?.code === 'ECONNREFUSED' || err?.code === 'EACCES' || err?.code === 'ETIMEDOUT' || /ECONNREFUSED|EACCES/i.test(String(err))) {
      console.error('\n排查建议：');
      console.error('  1. 请确认已启动并登录 Windows 版 Futu OpenD 客户端。');
      console.error(`  2. 请在 OpenD 设置中确认已开启 WebSocket 端口（当前配置: ${client.host}:${client.port}）。`);
      console.error('  3. 如 OpenD 设置了 WebSocket 密钥，请将其填入 futu_bridge/.env 的 FUTU_WS_KEY。');
      console.error('  4. 详细安装配置步骤见 futu_bridge/SETUP_OPEND.md。');
    }
    process.exitCode = 1;
  } finally {
    client.close();
  }
}

main();
