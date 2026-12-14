# 手机工作会话 v2 读取验收

工作包 §0.2 第 6 笔、§4.1 读取部分，起点为 Astra PASS `80df5214f09a01061394cf034766a5855acc2e09`。

## 生产入口

- RN 的扫码、电脑选择和工作台会话列表继续使用现有入口。`RemoteScreen` 通过 `useRemoteApp` 启用 `MobileSessionReads`，接收经配对认证的 Host 在 `auth.ok` 提供的持久会话服务标识，并用同一连接协商 v2。
- 直连与设备中继共用 `RemoteHostManager` 的 `/ws`。它按已认证的设备和连接代次分派 `session.v2.read`，将失效连接或已撤权设备的结果丢弃。Desktop Main 经 `mobile/sessionV2Read` 调用 Host utility 中与 Desktop preload 同一组 `sessionV2Methods`。项目、挂载、工作区与历史围栏在读取前后检查，登记、日志和详情由同一 storage worker 读取。
- `SessionV2Reader` 按稳定 Item/Turn ID 合并同一日志。前台刷新从已提交游标读取，断线后待同一 Host 重新授权才展示。RN 本地持久化 Host、设备、项目与会话分域的尾部游标。进程重启先重建到该游标的可读前缀，再读取增量。历史浏览每次读取至多 64 帧，不推进尾部游标。工作台保留 256 个最新 Item 和当前查看的一页较早记录，条目正文按需获取。
- 只有 Host 明确返回无登记才走该会话的既有读取。版本或能力不匹配显示升级提示。项目撤权清除当前设备与 Host 下该项目的所有持久游标和已确认投影，并使在途回复失效。设备撤权清除该设备与 Host 的全部项目进度。缺口、游标过期、无效游标分别显示。显式重读以获准的当前日志尾页作为新起点，桌面仍保留的较早页可继续浏览，实际丢失的前缀始终标为缺口。会话选择保留原命令入口以维持既有审批与写入归属。

## 复跑

在配有同版本 Bun、Electron 和本机 Chromium 的隔离工作树运行。RN 依赖用应用自己的 npm 锁文件。

```sh
bun install --frozen-lockfile --offline
bun run typecheck
bun run --cwd packages/desktop build
bun run lint
bun run lint:engine-bypass
bun run lint:workflow-test-paths
bun run lint:test-shards
node scripts/run-bun-test-shard.mjs --timeout 30000 \
  tests/session-v2-read.test.ts tests/eslint-boundary-guard.test.ts \
  packages/server/src/mobile-remote/mobile-client-event-validator.test.ts \
  packages/server/src/mobile-remote/remote-host-manager.native.test.ts \
  packages/server/src/mobile-remote/account-relay-access.native.test.ts \
  packages/desktop/src/main/mobile-remote/session-list.test.ts \
  packages/web/src/hooks/mobileOutputClient.test.ts

cd apps/mobile
npm ci --offline --no-audit --no-fund
npm run typecheck
EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 CI=1 ./node_modules/.bin/expo export \
  --platform web --output-dir /tmp/codeshell-session-v2-rn-web
EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 CI=1 ./node_modules/.bin/expo export \
  --platform ios --output-dir /tmp/codeshell-session-v2-rn-ios
cd ../..
node packages/desktop/scripts/e2e-mobile-session-v2.mjs /tmp/codeshell-session-v2-rn-web
```

可通过 `CODESHELL_TEST_CHROMIUM` 指定本机浏览器。若同时实点 iOS，令 `CODESHELL_SESSION_V2_SIM_EVIDENCE` 指向新建的本地目录。脚本会生成一份独立的一次性二维码，供空白模拟器导入。模拟器可复用本地原生壳运行从验收提交导出的 Hermes bundle，回环配对和匿名联网桩须保持隔离。保存模拟器截图后在同一目录创建 `sim-finished`，继续 Web 与中继检查。脚本核对运行中的 Electron 主进程、独立 HOME 和实际模型 worker，打印 Desktop Main、Host、preload 与 RN Web bundle 的 SHA-256。它从 Desktop 创建临时会话，从导出的 RN Web 扫码打开这个会话，逐项比对冻结日志前缀，点开条目，再人工注入重复回复与断线。长会话用 370 帧强制超出热窗口，从 RN 实际滚动、加载较早页、查看首条详情并回到尾部。轮转用实际 journal append，确认过期、保留的结尾、详情和缺口。撤权用 Desktop 信任设置和设备管理，覆盖 A/B、对照项目 C、第二设备、在途回复及 Chromium 冷启动。随后同一 Desktop 启用生产中继入口，经本地 TLS 中继、Host 口令和已认证设备重读。中继登记与证书是脚本生成的临时样本，脚本对桌面和手机的联网入口使用本地限制与匿名桩。

| 平台 | 验收 |
| --- | --- |
| Chromium RN Web 手机视口与 macOS Electron | 配对、列表、消息、条目详情、两个 Turn 的顺序与稳定 ID、断线游标、重复回复、断线后保留输入草稿、项目与设备撤权、实际 journal 轮转、较早页和首条详情 |
| macOS Electron 生产设备中继与回环 TLS 夹具 | 口令拒绝、未认证拒绝、版本不匹配、Host 与项目不匹配、设备撤权、分页重连及重复页 |
| iPhone 17 Pro 模拟器 iOS 26.3 | 当前工作树的 RN JS 在缓存模拟器原生壳中运行，使用本地匿名网络桩。实点二维码图片导入、工作台会话和 Item 详情 |
| 隔离定向 Bun 测试 | 无登记、冷启动游标、过期、缺口、Host 换身份、历史页预算和撤权门禁 |

待验范围包括独立重编 iOS 原生壳后的签名构建、Android、真机和实际账号中继。模拟器条目验证使用本地直连，网络重连和中继断言由 RN Web 与回环传输夹具覆盖。
