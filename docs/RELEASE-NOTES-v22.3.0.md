# LLM Gateway v22.3.0 发布说明

- 基线版本：v22.2.0
- 版本性质：缺陷修复 + 新增功能 → 次版本号 +1（22.2.0 → 22.3.0）
- 日期：2026-12-26

## 为什么要发这一版

v22.2.0 设置中心虽然提供了入口，但对用户真实使用路径存在严重盲区：保存一个上游会把其它上游的出口重置；设置中心里显示的代理地址被截短，且后端忽略路径与 token；把 Clash 订阅链接填进代理框会被判定合法并显示“已启用”，随后模型请求 502；许多后端已经实现的功能没有任何前端入口。本版逐条修复并补齐，同时把测试改成覆盖真实保存与真实浏览器操作。

## 一、出站代理与上游出口修复（P0）

1. **保存一个上游不再重置其它上游的出口**
   - 旧版 `llm-bench.html` 的 `saveUp()` 重建列表时漏了 `proxy` / `proxyUrl`，后端把缺省值归一成 `default`；现在完整回传所有上游出口。
   - 旧版「出口」下拉实际只存在于隐藏的「批量导入」弹窗中，编辑上游弹窗里没有；现在出口下拉与自定义代理地址真正放进上游编辑弹窗，批量导入使用独立的 `bulkProxy` / `bulkProxyUrl` 并作用于导入条目。
   - 设置中心列表每行可直接改出口（行内下拉立即保存），并增加保存中禁用与 `upsEpoch` 版本保护，避免快速连续修改或保存前旧轮询覆盖最新结果。
   - 读取 `data/upstreams.json` 时也识别 `global`，重启后「强制走全局代理」不会退回 `default`。
2. **新增「强制走全局代理」模式**：每个上游可选 `default` 跟随默认策略 / `direct` 强制直连 / `global` 强制走全局代理 / `custom` 自定义代理；未配置全局代理时 `global` 回落直连。
3. **`auto` 只按明确海外域名判断**：`proxy-agent.js` 删除 `OVERSEAS_NAME_HINTS`（含 `gpt` 等），改为明确主机后缀白名单（OpenAI、Anthropic、Gemini、Grok/xAI、Mistral、Groq、OpenRouter、Novita、Cohere 等）。名为 `Fuel_GPT-Plus` 等的国内中转不再被误送进代理；自定义/未知域名走直连，需要代理时请在单上游显式选择 `global` 或 `custom`。前端提示横幅同步采用域名判定。
4. **余额/用量查询按策略选路**：`lib/http.js` 不再只要配置了 `OUTBOUND_PROXY` 就无条件走代理。`auto` 下仅明确海外域名走代理，国内/未知域名直连；`all` 下全部走代理；支持 `opts.proxy` 显式覆盖；地址无效按直连。国内账号余额查询不再因代理故障全部失败刷屏。
5. **代理地址显示保真 + 订阅链接识别**
   - `parseProxyUrl()` 拒绝带路径 / 查询参数 / 锚点的 URL，并返回明确提示：这是 Clash 订阅链接或网页地址，不是代理地址，应填到 Clash 客户端、网关只填本地代理端口；错误信息不回显 token。
   - `maskProxyUrl()` 不再砍掉路径与查询，保留结构但把所有敏感值掩码：账号密码 → `***@`，路径每段 → `/***`，查询参数只留参数名、值 → `***`。例如 `https://api2.xfltd.cyou:443/aaaa/bbbb/cccc/ddd?token=…` 显示为 `https://api2.xfltd.cyou/***/***/***/***?token=***`，页面/接口/日志均不泄露 token。
   - 页面状态措辞从“代理已启用”改为“代理已加载 / 地址已解析”，不再仅凭解析成功宣称可用。
   - 新增 `POST /__monitor/proxy/test`：按 HTTP / HTTPS / SOCKS5 真正建立 CONNECT 隧道拨测，返回目标、耗时或脱敏后的失败原因。设置中心新增「测试出站代理」按钮；保存正常代理后自动拨测一次，405 等失败会明确显示。
   - `/__monitor/proxy` 保留旧字段 `proxy`（仅 host:port，兼容旧调用），新增 `display`（全掩码）、`invalid`、`configured`。`settings-center.read()` / 保存响应增加 `displayFull`、`looksLikeSubscription`。
6. **Docker 单文件挂载写入兼容（代码 + 单测）**：`settings-center.save()` 的临时文件 `rename` 在单文件 bind mount 上遇 `EBUSY/EXDEV/EPERM/EACCES` 时回退为原地覆盖（保留 inode），其余错误仍抛出；已用单测模拟 EBUSY 验证。Docker 引擎本身未实测。

## 二、Clash Verge / Clash Meta（Mihomo）External Controller 集成（新增）

- 新增 `app/lib/clash.js`（零依赖）与接口：
  - `GET/POST /__monitor/clash/config`：控制器地址（仅 `http(s)://host:port`，拒绝带路径/凭据/查询）与 Secret；Secret 经 `secret-box` 加密存到 `data/clash.json`，接口只回 `secretConfigured`，永不回显明文。
  - `GET /__monitor/clash/proxies`：读取 `/proxies`，列出带 `all` 的策略组：Selector 可手动选择/锁定；URLTest / Fallback / LoadBalance 只读显示当前节点，不能强制。
  - `POST /__monitor/clash/select`：仅允许 Selector 组且在可选列表中的节点；写入控制器后同步记录选中项。
  - `POST /__monitor/clash/lock`：锁定 Selector 组到指定节点（后续在网关里改选新节点会同步更新锁定目标），或解锁。
  - `POST /__monitor/clash/check`：立即核对全部锁定组，被切走则恢复并返回 `restored`。
  - 网关启动后自动运行锁定守护，每 15 秒核对；无锁定或未配置时不发请求；解锁后不再干预。控制器 401/403 返回“鉴权失败，请检查 Secret”，不泄露 Secret 或响应体。
- 设置中心「出站代理」新增卡片：填控制器地址与 Secret、保存、读取策略组/节点、下拉切换线路、锁定当前线路/解除锁定、立即核对，显示锁定状态与漂移恢复结果。
- **重要边界**：控制器只负责切换/锁定线路，实际流量仍需把「全局出站代理」指向 Clash 客户端的混合端口（Clash Verge 常见 7897、Clash Meta 常见 7890，以实际为准）。手机端 Clash Meta 需开放局域网可访问的控制器；本版只在假 Mihomo 控制器上自动化验证，**未用真实订阅/真机实测**。

## 三、补齐缺失的设置入口

| 功能 | 旧现状 | v22.3.0 |
|---|---|---|
| 同步令牌 `syncToken` | 后端支持但无输入框，导出永远 403；`bootstrap` 还明文回显已保存令牌 | 设置中心「关于与数据」可生成 48 位十六进制随机令牌、填写保存、清除；**只写不读**，响应/`bootstrap` 只回 `******` 与 `syncTokenSet`；掩码占位符不会覆盖原令牌；存量令牌加密落盘。实测设置后带令牌导出 200、不带/错误 401、清除后 403 |
| 告急线比例 `criticalRatio` | 仅旧弹窗说明文字显示 ×20%，不可编辑 | 设置中心告警页新增百分比输入（1–100，默认 20），随告警配置保存并立即生效（如 35% → 0.35） |
| 用量面板 `autoRefresh` | 只在 `/usage/` iframe 工具栏 | 设置中心「关于与数据」新增自动刷新开关，与刷新间隔、紧凑排版一起保存 |
| 新平台厂商预设 | 上游弹窗只有 8 个旧项（含本地节点） | 上游预设下拉改为由 `VENDORS` 统一生成，覆盖 20 项：DeepSeek、智谱、Moonshot、百川、MiniMax、百炼、阶跃、硅基流动、腾讯混元 TokenHub、火山方舟、千帆、星火、OpenAI、Gemini（OpenAI 兼容层 `/v1beta/openai`）、xAI、Mistral、Groq、OpenRouter、Novita、本地节点。批量「填入平台预设」同步扩展。Anthropic 原生 Messages 不是 OpenAI 兼容上游，不提供误导性预设（网关只负责入站协议转译），需要时填兼容中转地址 |
| WorkBuddy 计划 | 设置中心只有运行参数里的两个环境变量，没有 WorkBuddy 分类 | 新增「WorkBuddy」分类：经 `/wb/api/config` 读取/保存签到计划的自动签到、猫猫旅行、活跃上报、Token 保活开关与整点时段；非法小时（如 25）拦截；保存后展示 `restart_required` 提示；提供 `/wb/` 与 wb2api 原生 `/panel/` 入口；国际版说明只补签到。账号登录、余额刷新、任务补领、夜猫子、连登兑换、api_key 等更多原生项仍由 `/wb/` / `/panel/` 管理，不重复造一套 |
| 独立出口中继 outbound-relay | 无状态入口 | 设置中心「出站代理」新增状态卡：服务端探测 `OUTBOUND_RELAY_HOST:OUTBOUND_RELAY_PORT`（默认 `127.0.0.1:19080`），显示运行中/未检测到、地址、是否被全局代理指向及启动指引；它是独立进程，仍需手动运行 `start-outbound-relay.bat`，lite/Docker 不含该 exe |
| 各上游出口 | 只在只读列表显示，需点编辑且编辑弹窗里没有字段 | 列表行内下拉可直接改跟随/直连/强制全局（选自定义会打开编辑弹窗填地址）；弹窗保存不再重置其它上游 |

## 四、其它修复与文档纠正

- 修复监控/设置所在第二段脚本原本没有本地 `toast` 函数、调用时实际落到 `<div id="toast">` 而抛 `toast is not a function` 的问题；统一本作用域 `showToast(msg, ms, maybeMs)`，兼容旧调用 `(msg,'err',4000)` 与新调用 `(msg,4000)`。第一段测速脚本的同名函数同步改名，消除与 DOM id 的命名冲突。
- 修复从设置中心打开上游弹窗按 Esc 时两层一起关：上游弹窗的 Esc 监听调用 `stopImmediatePropagation()`，设置中心 Esc 监听也检查上游弹窗是否打开。
- 修复 `scRenderUps` 依赖的 `ups` 尚未轮询完成时一直“读取中”：`renderUp` 更新列表后在设置中心打开时同步刷新列表。
- 清理 `PROTECTED_KEYS` 中从未使用的 `PORT_OVERRIDE_NOTE`。
- **文档与实现对齐**：README、DOCKER-README、DEPLOY、USAGE 中“多 Key 轮换 / 同一上游多 Key 自动轮换”的描述删除——代码从未实现多 Key，每个上游只有一个 API Key；保留真实存在的多候选地址探活与熔断转移描述。同步更新设置中心六类、代理掩码/订阅链接规则、Clash 集成、WorkBuddy/同步令牌/告警线等说明；`gateway.env` 模板与 `docker-compose.yml` 注释补充订阅链接/全局模式说明。

## 五、测试与验证

- 新增 `tests/v22.3.0/test-proxy-routing.js`：**52 项断言**。覆盖订阅链接拒绝与 token 不泄露、掩码保真、`maskProxyUrl`/校验、auto 域名判定（含 Fuel_GPT-Plus 不被误判）、settings-center 失效地址读取与 EBUSY 回退写、`lib/http.js` 在 auto/all/显式覆盖下的真实本地隧道选路、`lib/clash.js` 假 Mihomo 控制器的加密保存/列组/选择/拒绝自动组/锁定/漂移恢复/2 秒定时核对/解锁后不干预/401 脱敏。
- 新增 `tests/v22.3.0/test-gateway-api.js`：**55 项断言**。隔离端口/数据/配置启动真实网关：上游保存 global/direct/custom 互不覆盖并经重启保持；订阅链接保存 400 且不落盘、405 坏代理拨测失败、好代理拨测成功；真实请求验证「强制全局经全局假代理」「强制直连不经代理」「自定义代理走自定义假代理」「名字含 GPT 的本地上游 auto 直连」；清空代理热恢复直连；syncToken/criticalRatio/autoRefresh 保存读取与导出鉴权；Clash HTTP API 全流程；outbound-relay 探测；网关日志不含任何测试凭据。
- 新增 `tests/v22.3.0/test-ui-cdp.js` + `cdp-client.js`：**44 项断言**。Edge 无头真实浏览器经 CDP 操作隔离网关页面：六类入口；上游弹窗实际保存、行内下拉改出口、连续修改不互相覆盖、Esc 只关上层；订阅链接界面报错、保存好代理自动拨测并显示 `***@` 掩码、坏代理 405 手动测试失败、当前代理测试成功；Clash 保存/读取/切换 B/锁定/漂移 C 被恢复/解锁后保持 C；告急线 35% 保存回填；syncToken 生成/保存只回掩码/导出 200/清除后 403；autoRefresh 关闭保存；WorkBuddy 计划回填、保存载荷、非法时段拦截（`/wb/api/config` 用页面 fetch 桩，隔离环境无 wb2api 运行条件）；20+ 平台预设与 OpenRouter 自动填充；中继运行状态；页面无未捕获异常；日志无密码/令牌。
- 旧测试适配：`test-proxy-agent.js` 与 `test-proxy-integration.js` 原先断言“名字 openai/claude 即海外”“本地假目标 openai 自动走代理”，已改为新语义（仅域名；显式 global 才走代理）；`test-settings-center.js` 为本机假上游显式设置 `global` 后继续验证保存/清空代理热生效（142 项）。旧 17 个测试文件共 456 项断言，加新增 151 项，合计 20 个测试文件、**607 项断言全部通过**，证据见工作区 `验证记录-v22.3.0-20261226.md`。
- 真实外部服务未验证：Clash 只测假控制器；WorkBuddy 真实 `wb2api.exe` 的计划接口未在隔离测试中启动；Docker 未实测；未用用户的真实订阅/上游 Key 发请求。

## 六、升级与兼容

- 直接覆盖 `app/`、`docs/`、根说明文档、`VERSION`、`MD5SUMS.txt` 即可；不要覆盖你自己的 `gateway.env`、`data/`、`secrets/`。`data/.secret.key` 必须与 `data/` 一起备份，丢失后已加密凭据无法解密。
- 新增 `app/lib/clash.js`；Clash 配置写在 `data/clash.json`（可选，不存在则未配置）；不会修改 Clash 客户端本身配置文件或订阅。
- 上游保存格式兼容旧值 `default/direct/custom`，新增 `global`；旧 `OUTBOUND_PROXY` / `OUTBOUND_PROXY_SCOPE` 继续有效。
- 行为变更：带路径/查询或 token 的已保存 `OUTBOUND_PROXY` 不再被当作可用代理，运行时会按直连处理并在设置中心提示“不是代理地址/订阅链接”；名称含 gpt 等但域名不属于海外白名单的上游在 `auto` 下改为直连，如需走代理请显式设 `global` 或 `custom`。
