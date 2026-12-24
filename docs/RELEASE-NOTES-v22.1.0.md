# LLM Gateway v22.1.0 发布说明

- 基线版本：v22.0.1
- 版本性质：新增功能 → 次版本号 +1（22.0.1 → 22.1.0）
- 日期：2026-12-24（正式发布）

## 一、模型与协议（多厂商 + 多协议入口）

- 新增 provider 预设：openai、anthropic、gemini、xai、mistral、groq、volcengine、qianfan、spark（`app/lib/providers.js`、`app/usage-router.js` 别名表），另有 `probeModelsList` 只读探活。
- 新增协议转译层 `app/lib/proto-adapt.js`：
  - Anthropic Messages `/v1/messages`（含流式 SSE）
  - Gemini `:generateContent` / `:streamGenerateContent`
  - OpenAI Responses `/v1/responses`（含 SSE 事件序列）
  - 统一转换为 OpenAI Chat Completions 发往上游，支持文本、图片、工具调用、thinking/reasoning、usage。
- **Realtime 语音（m12）**：新增 `app/lib/realtime-proxy.js`，网关处理 WebSocket 升级，把 `ws://` 或 `wss://` 的 `/v1/realtime`（或 `/<上游名>/v1/realtime`）握手透传给上游：
  - 改写 Host 与 Authorization（注入上游 API Key），保留查询串与 `Sec-WebSocket-*` 头；
  - 双向字节流透传，不解析/不改写 WebSocket 帧；只接受 `/v1/realtime` 路径，其它升级请求本地 404。
  - 普通 HTTP POST `/v1/realtime` 返回 426 并提示改用 WebSocket。
- 透传端点保持原样：`/v1/embeddings`、`/v1/rerank`、`/v1/images/generations`、`/v1/audio/speech`、`/v1/video/generations`、`GET /v1/models`。
- **端点能力表（m14）**：新增 `app/lib/endpoint-capabilities.js`。网关不识别的 `/v1/...`、`/v1beta/...` 端点（已去掉 `/<上游名>` 前缀后判断）在网关本地直接返回 OpenAI 错误形状的 JSON，**不再静默转发给上游换 404**：
  - 未知端点 → 404 `error.code = unsupported_endpoint`，`error.supported_endpoints` 列出支持列表；
  - 已知但未实现的端点（`images/edits`、`audio/translations`、`batches`、`files`、`fine_tuning` 等）→ 501 + 具体原因；
  - `POST /v1/realtime` → 426（需要用 WebSocket 升级）。

## 二、出站代理（p01–p12）

- 新增 `app/lib/proxy-agent.js`：HTTP CONNECT、HTTPS 代理（TLS 到代理）、SOCKS5（含账号密码认证、远端域名解析，ATYP=3）。
- 总开关：环境变量 `OUTBOUND_PROXY`（如 `http://127.0.0.1:7890` 或 `socks5://user:pass@127.0.0.1:1080`）；不设置即全部直连。
- 默认策略：设置后默认 `auto`，仅海外预设上游走代理，国内/自定义/未知上游直连；`OUTBOUND_PROXY_SCOPE=all` 可改为全部走代理。
- 每上游覆盖：`upstreams.json` 支持 `proxy`（`default` / `direct` / `custom`）与 `proxyUrl`；主面板上游编辑弹窗可设置。
- 模型转发、探活、预热、余额查询（`lib/http.js`）均按上游选择 Agent。
- 面板提醒：新增 `GET /__monitor/proxy`；添加海外上游且代理未开时弹窗提醒，页面顶部横幅提示，「我知道了」后不再提醒。
- 独立出口进程（供只支持按进程分流的 VPN 使用）：`scripts/outbound-relay.js` + `runtime/outbound-relay.exe`（`runtime/node.exe` 副本）+ `start-outbound-relay.bat`，默认监听 `127.0.0.1:19080`。
- VPN 客户端配置文档：`调研/VPN客户端配置说明-20261224.md`（工作区内，不随包发布）。

## 三、安全与工程

- **导出接口鉴权（e03）**：`GET /usage/api/accounts/export` 在未设置 `syncToken` 时直接返回 403，不再明文导出账号凭据；设置后需携带 `?token=` 或 `X-Sync-Token` 头（常量时间比较）。
- **凭据落盘加密（e04）**：
  - 新增 `app/lib/secret-box.js`（AES-256-GCM）。
  - `data/usage/config.json` 中的账号 API Key/token、SMTP 授权码、同步令牌落盘加密，内存中保持明文，读取时自动解密（兼容老的明文配置）。
  - 未配置 `SECRET_FILE` 时自动生成 `data/.secret.key` 作为本机密钥，`upstreams.json` 的 API Key 也以密文（`v2:` 前缀）落盘；配置了 `SECRET_FILE` 继续使用原有 `v1:` 格式，老密文可直接解开。`app/lib/store.js` 与 `app/proxy.js` 共用同一把根目录本机密钥（`DATA_DIR/.secret.key`），避免两处各自初始化导致重启后 usage 配置解不开。
- **单实例锁（e05）**：同一个 `DATA_DIR` 只允许一个网关实例（`<DATA_DIR>/.gateway.lock`），防止两个实例同时写 `data/wb/config.json`、`data/usage/config.json` 互相覆盖；不同 `DATA_DIR` 可并行。
- 源码基线统一为 `源码基线/llm-gateway/`（自 v22.0.1 的 repo 包解出并叠加本次改动），根目录新增 `VERSION`（`VERSION=22.1.0`）；旧的 `2-两端源工程` 不再使用。
- 工具链校验改为零依赖脚本 `源码基线/tools/check.js`（不需要 bash / zip / unzip / md5sum）。

## 四、已知限制 / 未验证项

- 新增 provider 未使用真实 API Key 端到端验证（仅离线测试与本地假上游）。
- 协议转译入口不经过余额熔断/排队/请求日志。
- m12：TTS/STT 有原百炼适配与透传测试；Realtime 为纯字节流透传（不改写帧），未对真实 OpenAI Realtime 服务做端到端验证，也不经过余额熔断/排队/请求日志/出站代理。
- m14：端点能力表只校验 `/v1/...` 与 `/v1beta/...`，更冷门的路径可能被误判为不支持；可在 `app/lib/endpoint-capabilities.js` 的 `SUPPORTED` 表里补充。
- tts/asr 适配层直连，不经过 `OUTBOUND_PROXY`。
- `https://` 代理的 TLS 到代理代码已写，未实测。
- 独立出口中继未在真实 VPN 客户端上实测；Docker 镜像不随包提供 `outbound-relay.exe`。
- `data/wb/` 由 wb2api.exe 管理，未纳入网关的加密范围。
- Docker 端未部署验证；wb2api.exe 停维护后的替代方案为评估建议，未实施替换。
- 前端弹窗/横幅交互未在浏览器实测。

## 五、测试

离线测试（`tests/v22.1.0/`，日志同名 `.log`）：

| 测试 | 断言数 | 覆盖 |
|---|---|---|
| test-providers.js | 42 | provider 预设与别名 |
| test-proto-adapt.js | 59 | Anthropic/Gemini/Responses 转译单元 |
| test-proto-http.js | 17 | 转译端到端（端口 18993） |
| test-passthrough-endpoints.js | 13 | 透传端点 + m14 未支持端点本地报错（端口 18992） |
| test-realtime.js | 9 | Realtime WebSocket 升级/双向透传/上游 Key 注入（端口 18984） |
| test-proxy-agent.js | 13 | HTTP/SOCKS5 代理、密码、远端域名、海外判定 |
| test-proxy-integration.js | 10 | 网关经代理转发/直连、每上游覆盖（端口 18991） |
| test-outbound-relay.js | 4 | 独立出口中继 |
| test-auth-export.js | 8 | 导出接口鉴权（端口 18989） |
| test-secret-box.js | 23 | 凭据落盘加密与重启解密、upstreams 自动加密（端口 18988） |
| test-secret-restart.js | 9 | 网关真实进程顺序下加密 config 后重启仍能解密（端口 18982） |
| test-dual-instance.js | 7 | 同 DATA_DIR 单实例锁（端口 18987/18986/18985） |

回归：WorkBuddy 国际版补签 / wb-router / 重启幂等三个回归测试（28 + 23 + 7 项断言）全部通过。全部 15 个测试文件共 272 项断言通过；源码基线校验脚本 `tools/check.js` 校验 exit=0。
