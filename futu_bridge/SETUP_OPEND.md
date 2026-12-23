# 富途 OpenD 模拟盘接入指南（Windows）

本目录通过本地 **Futu OpenD** 的 WebSocket 接口对接富途**美股模拟盘**，信号计算仍复用免费的 Yahoo Finance 日线（无需额外购买富途美股行情权限）。

> **安全机制**：默认强制锁定为 `SIMULATE`（模拟盘），除非同时设置 `FUTU_TRD_ENV=REAL` 和 `FUTU_ALLOW_REAL=YES_I_CONFIRM`，否则代码会直接拦截任何实盘请求。

---

## 第 1 步：下载并登录 Futu OpenD

1. 前往官方下载页获取 Windows 版 **Futu OpenD（推荐 GUI 可视化版）**：
   https://openapi.futunn.com/futu-api-doc/quick/opend-base.html
2. 解压并运行 `FutuOpenD.exe`。
3. 使用你的富途牛牛账号登录（首次登录会要求手机验证码/设备校验）。

## 第 2 步：开启 WebSocket 端口

在 OpenD 界面中打开 **设置（或配置文件 `FutuOpenD.xml`）**，确认以下设置：
- **监听地址**：`127.0.0.1`
- **WebSocket 端口**：`33333`（若未开启请勾选/添加 `<websocket_port>33333</websocket_port>`）
- **WebSocket 密钥**：可选（如果填写了密钥，需同步填入本目录 `.env` 的 `FUTU_WS_KEY`）

> 提示：同时确保在富途牛牛 / moomoo App 中已经开通了**美股模拟交易账户**。

## 第 3 步：创建 `.env` 配置文件

在本目录下复制 `.env.example` 为 `.env`：

```powershell
Copy-Item .env.example .env
```

默认配置已经是 `FUTU_TRD_ENV=SIMULATE` 和 `127.0.0.1:33333`，一般只需按需填入 `FUTU_WS_KEY`（如果 OpenD 设了密钥）。

## 第 4 步：安装依赖并运行 3 条命令

在 `paper_platform\futu_bridge` 目录下打开 PowerShell（若脚本执行策略限制 `npm`，请用 `npm.cmd`）：

```powershell
# 1. 验证连接并查看美股模拟盘资产与持仓
npm.cmd run check

# 2. 预览今日 Core-49 V12 信号与计划订单（不下单）
npm.cmd run dry-run

# 3. 确认无误后，正式向富途模拟盘提交限价单（±0.5% 保护性限价）
npm.cmd run trade
```

## 可选：离线测试（无需启动 OpenD）

```powershell
node run_futu_v12.mjs --offline --dry-run
```

## 后续迁移 / 定时运行

- 若要在本机自动运行，可用 Windows **任务计划程序**在美股收盘后（例如北京时间 `05:30` 或开盘后 `22:35`）执行 `node run_futu_v12.mjs --execute`。
- 后续如需 24 小时无人值守，可将 `futu_bridge/` 整个目录迁移到一台 VPS 运行。
