# Core-49 云端全自动模拟交易平台 (V12)

基于 **GitHub Actions + GitHub Pages** 免费托管的美股大波段模拟交易系统，电脑关机也能每天美股收盘后自动跑完交易并更新网页，手机随时打开查看。

## 策略摘要 (V12)
- **股票池**：`Core-49`（49 只美股科技 / 半导体 / 软件龙头）
- **大盘与波动率**：`QQQ > MA200` 允许开新仓；`QQQ` 20 日年化波动率 `> 20%` 时按 `20% / Vol20` 自动缩仓
- **入场 (`V5_C1`)**：`Close > MA20 > MA50` + 跑赢 `SPY` + `RPS60 ≥ 70` + `ATR% ≥ 1.8%` + 近 15 日 `BBW` 收缩 + 收盘价与 `OBV` 同创 20 日新高
- **仓位与泊车**：6 槽位、`ATR Risk 1.5%` 动态定仓；闲置资金按 `GLD > MA100 ? GLD : BIL` 自动计息
- **离场与换股**：`2×ATR` 硬止损 / 严格收盘破 `MA50` 离场；满仓且有新信号排队时，自动换出持仓 `≥20d` 且浮盈 `<+5%` 的横盘股
- **定时调度**：每周二至周六北京时间 `05:30`（`21:30 UTC`）自动运行

## 上线步骤（3 分钟完成）
1. 在 GitHub 新建一个**空仓库**（例如 `core49-paper-trade`，不勾选 README）。
2. 在本目录绑定并推送代码：
   ```powershell
   git remote add origin https://github.com/<你的用户名>/<仓库名>.git
   git push -u origin main
   ```
3. 打开仓库的 **Settings → Pages**：
   - Source 选择 **Deploy from a branch**
   - Branch 选择 **`main`**，目录选择 **`/docs`**，点 **Save**。
4. 等待 1 分钟即可在手机浏览器打开：
   `https://<你的用户名>.github.io/<仓库名>/`
5. 如需立即测试一次云端更新，进入 **Actions → Daily Core-49 Paper Trade → Run workflow**。

## 本地调试
```powershell
node test_risk_wall.mjs        # 运行风控墙 9 项单元测试
node run_daily.mjs --offline   # 使用上级 ../data 缓存离线测试
node run_daily.mjs             # 在线拉取 Yahoo Finance 行情并更新 docs/snapshot.json
node server.mjs                # 启动本地交互控制台 (http://127.0.0.1:3456)
```

## 风控墙、KILL 熔断与上线阶梯
- **硬风控墙 (`risk_wall.mjs`)**：每次每日循环和每笔买单前执行纯代码校验：检查 `KILL` 开关、行情完整性（≥85% 核心股票）、行情新鲜度（≤6 天）、回撤熔断（`≤-25%` 停止新开仓）、硬止损合法性及单槽位上限。
- **幂等防重入**：同一交易日（`lastRunDate` 相同）重复触发 GitHub Actions 只刷新快照，不会重复买卖或重复计息。
- **紧急停机 (`KILL` 文件)**：在 GitHub 仓库根目录新建一个名为 **`KILL`** 的空文件，系统会立即停止一切新开仓和换股（仍保留 `2×ATR` 与 `MA50` 防守卖出）。
- **5 级上线阶梯**：回测通过 → 云端模拟盘 30 天 / 20 笔 → 策略体检达标（胜率 / 盈亏比 / 回撤倍数）→ 真钱 10% 试水 → 满仓运行。

## 飞书每日日报推送（可选）
1. 在飞书群聊中 **设置 → 群机器人 → 添加机器人 → 自定义机器人**，复制生成的 **Webhook 地址**（如开启签名校验，同时复制 **密钥**）。
2. 打开 GitHub 仓库的 **Settings → Secrets and variables → Actions → New repository secret**：
   - 必填：`FEISHU_WEBHOOK_URL` = 你的飞书机器人 Webhook 地址
   - 可选：`FEISHU_WEBHOOK_SECRET` = 签名校验密钥（未开启签名可不填）
3. 以后每次 GitHub Actions 自动运行完毕后，都会向飞书群推送一张互动日报卡片（包含账户概览、QQQ/Vol20/GLD 状态、持仓与今日信号，以及一键打开看板按钮）。本地可用 `node notify_feishu.mjs --dry-run` 预览卡片 JSON。
