# 富途 OpenD 模拟盘接入指南（Windows）

本目录通过本地 **Futu OpenD** 的原生 **TCP API 端口（默认 `127.0.0.1:11111`）** 对接富途**美股模拟盘**——OpenD 登录后即可直接连接，无需额外配置 WebSocket 端口。信号计算仍复用免费的 Yahoo Finance 日线（无需额外购买富途美股行情权限）。

> **安全机制**：默认强制锁定为 `SIMULATE`（模拟盘），除非同时设置 `FUTU_TRD_ENV=REAL` 和 `FUTU_ALLOW_REAL=YES_I_CONFIRM`，否则代码会直接拦截任何实盘请求。

---

## 第 1 步：下载并登录 Futu OpenD

1. 前往官方下载页获取 Windows 版 **Futu OpenD（推荐 GUI 可视化版）**：
   https://www.futunn.com/download/OpenAPI
   （海外 moomoo 账号用：https://www.moomoo.com/download/OpenAPI）
2. 解压并运行 `Futu_OpenD.exe` / `FutuOpenD.exe`。
3. 使用你的富途牛牛账号登录并完成手机验证码/设备校验。

## 第 2 步：确认美股模拟账户已开通

- 在手机或电脑版**富途牛牛 / moomoo App** 中点「交易 → 模拟交易」，确认已开通**美股模拟账户**。
- OpenD 登录后默认自动监听 `127.0.0.1:11111`，无需修改任何端口设置。

## 第 3 步：运行 3 条命令

在 `paper_platform\futu_bridge` 目录下打开 PowerShell（若脚本执行策略限制 `npm`，请用 `npm.cmd`）：

```powershell
# 1. 验证连接并查看美股模拟盘资产与持仓
npm.cmd run check

# 2. 预览今日 Core-49 V12 信号与计划订单（不下单）
npm.cmd run dry-run

# 3. 确认无误后，正式向富途模拟盘提交限价单（±0.5% 保护性限价）
npm.cmd run trade
```

如需自定义端口或关闭闲置资金自动泊车，可复制 `.env.example` 为 `.env` 后修改。

## 可选：离线测试（无需启动 OpenD）

```powershell
node run_futu_v12.mjs --offline --dry-run
```

## 后续迁移 / 定时运行

- 若要在本机自动运行，可用 Windows **任务计划程序**在美股收盘后（例如北京时间 `05:30` 或开盘后 `22:35`）执行 `node run_futu_v12.mjs --execute`。
- 后续如需 24 小时无人值守，可将 `futu_bridge/` 整个目录迁移到一台 VPS 运行。
