> 作者：Zylas ｜ GitHub：https://github.com/ZylasZylasin ｜ 个人站：https://www.zzoppi.top

# LLM Gateway

自托管的 LLM 网关：把多种上游统一成一套 OpenAI 兼容接口，附带多地址探活、失败重试、余额熔断与自动转移、用量面板和告警日报。

A self-hosted gateway that unifies multiple LLM providers behind one OpenAI-compatible API, with candidate failover, retry, balance circuit-breaking, usage dashboard and alerts.

同一份 `app/` 代码，同时提供 **Windows 免安装版** 和 **Docker 版**，两端逐字节一致。

---

## 特性

- **统一入口**：上游按名字区分，客户端请求 `/名称/v1/chat/completions` 即可，无需改代码
- **多地址与单 Key**：同一上游可配多个候选地址，自动探活择优；每个上游保存一个 API Key（**没有实现多 Key 轮换**）
- **排队与限流**：并发满后按队列等待，超过阈值返回明确的 429 而不是干等
- **熔断与转移**：额度耗尽、连续失败或余额低于熔断线时自动熔断，可转入备用上游，恢复后自动切回
- **流式透传**：SSE 原样转发，不改写、不缓冲整包
- **用量面板**：请求日志、Token 统计、按模型/上游/账号聚合，支持日报
- **出站代理与线路（v22.3.0）**：
  - 全局出站代理只接受代理地址（`http://` / `https://` / `socks5://` 的主机+端口，可带账号密码）；**Clash 订阅链接不是代理地址**，填进 Clash Verge / Clash Meta 客户端后，把网关的全局代理指向客户端的本地混合端口即可。保存会做真实隧道握手测试，不再只凭 URL 能解析就提示“已启用”。
  - 默认策略 `auto` 只按明确海外域名判断（OpenAI、Anthropic、Gemini、Grok、Mistral、Groq、OpenRouter 等），**不再按上游名字里有没有 gpt 来猜**；`all` 为全部上游走全局代理。
  - 每条上游可单独选：跟随默认策略 / 强制直连 / 强制走全局代理 / 自定义代理；上游列表行内可直接改，保存一条不会重置其它上游。
  - **Clash Verge / Clash Meta（Mihomo）External Controller 集成**：列出策略组与节点，Selector 组可切换线路；可锁定某条线路，网关每 15 秒核对，被 Clash 面板 / 规则重载切走会自动切回；URLTest / Fallback / 自动组只读显示，不能强制。
  - 独立出口中继 `outbound-relay`（Windows 便携包）在设置中心显示运行状态与地址，仍需双击 `start-outbound-relay.bat` 启动。
- **设置中心（v22.3.0）**：主面板右上角齿轮「设置」按六类集中管理：出站代理（含 Clash 线路、代理测试、各上游出口）、上游与模型、告警 · 日报 · 熔断、WorkBuddy、运行参数、关于与数据（含同步令牌、自动刷新、扩展平台预设）
- **零依赖部署**：Windows 包内置 Node 运行时，解压双击即可；Docker 版仅需 `docker compose up -d`（见下方 Docker 说明）

## 和其他网关的区别

one-api、new-api 这类项目做得很好，覆盖面广、渠道多、有计费体系，适合对外提供服务。**LLM Gateway 的定位不一样：它是给「一个人或一个小团队自用」设计的，重点不在渠道数量和计费，而在于「自己的钱别白花、活别断在半路」。**

| 能力 | LLM Gateway | one-api | new-api | LiteLLM |
|---|:---:|:---:|:---:|:---:|
| **上游账号余额实时查询** | ✅ 按账号逐个查 | ❌ | ❌ | ❌ |
| **余额阈值熔断** | ✅ 达阈值即断 | ❌ | ❌ | ⚠️ 仅支出上限 |
| **充值后自动恢复** | ✅ 下轮轮询解冻 | ❌ | ❌ | ❌ |
| **无需数据库** | ✅ 单 JSON 文件 | ❌ 必需 | ❌ 必需 | ⚠️ 生产建议 PG/Redis |
| **状态单文件可迁移** | ✅ 拷走即用 | ❌ | ❌ | ❌ |
| **本地推理测速** | ✅ 内置 llm-bench | ❌ | ❌ | ❌ |
| **请求隐私扫描** | ✅ | ❌ | ❌ | ❌ |
| **多用户与计费体系** | ❌ 不提供 | ✅ | ✅✅ | ⚠️ 部分 |
| **渠道 / 模型覆盖广度** | 取决于你配多少 | 广 | 最广 | 最广 |

> ✅ 支持 ｜ ⚠️ 有限或需额外配置 ｜ ❌ 不提供
>
> 表中对比基于各项目公开文档整理，时间点为 2026 年 12 月。这些项目迭代很快，具体能力请以各自的官方文档为准。

**这张表最需要看清的一点**：one-api 系列和 LiteLLM 管理的「余额 / 额度」是**分配给你用户的使用配额**，而这里说的是**你上游账号里还剩多少钱**。前者解决「谁能用多少」，后者解决「我自己的钱什么时候会花完」。两者不冲突，也不互相替代。

如果你的场景是对外提供服务、需要用户体系和计费，用 one-api 那类更合适；如果你是自己在用、手上有一堆平台的 Key、不想哪天突然发现某家欠费了，这个更对路。

---
---

## 快速开始

### Windows

1. 从 [Releases](../../releases) 下载 `llm-gateway-v22.3.0-windows-x64-portable.zip`，解压到固定目录（如 `D:\llm-gateway`）
2. 双击 `start-gateway.bat`
3. 浏览器打开 `http://127.0.0.1:8999`

首次运行 Windows 会弹防火墙提示，勾选「专用网络」并允许，否则局域网内其他设备连不上。

### Docker

```bash
# 1. 改配置
notepad gateway.env        # 至少改 TARGETS

# 2. 启动
docker compose up -d

# 3. 访问
# http://<主机IP>:8999
```

`docker-compose.yml` 是「挂载源码」模式，改完代码 `docker compose restart` 即生效。
需要分发镜像时用 `docker-compose.build.yml`。

> Docker 包在本机没有 Docker 环境，**未实际构建镜像/运行验证**；设置中心对单文件 bind mount 的保存已加入 EBUSY 回退原地写并有单元测试，但不等同于 Docker 实测。

---

## 配置

所有配置集中在 `gateway.env`，最常改的是 `TARGETS`：

```ini
# 单个上游
TARGETS=deepseek=https://api.deepseek.com

# 多个上游
TARGETS=deepseek=https://api.deepseek.com,zhipu=https://open.bigmodel.cn/api/paas/v4

# 主备地址（用 | 分隔，自动探活）
TARGETS=local=http://127.0.0.1:8000|http://127.0.0.1:8001
```

上游的 API Key 在面板里添加，保存在 `data/upstreams.json`（可选用 `SECRET_FILE` 加密；未配置时自动使用本机密钥 `data/.secret.key`）。

### 出站代理与 Clash 线路

- **普通代理**：设置中心 →「出站代理」→ 填 `http://127.0.0.1:7897`（Clash Verge 常见混合端口）或 `socks5://用户:密码@127.0.0.1:1080`，保存后立即生效。地址里含账号密码、路径或查询参数时，页面与接口只显示掩码（如 `http://***@host:port`、`https://host/***/***?token=***`），日志只打印 `host:port`。
- **Clash Verge / Clash Meta 线路选择与锁定**：在设置中心同一页填 External Controller 地址（常见 `http://127.0.0.1:9097` / `http://127.0.0.1:9090`，以客户端实际显示为准）与 Secret；网关通过控制器读取 Selector 策略组与节点、切换线路并锁定。Secret 用 `secret-box` 加密保存到 `data/clash.json`，接口不回显明文，日志不打印。
- **两条链路分开**：控制器负责“选哪条线路/锁定”；实际流量出口仍由上面的「全局出站代理」指向 Clash 的混合端口。Clash 面板里切换节点不会自动修改网关的代理地址。
- **策略组限制**：只有 `Selector` 类型可手动选节点与锁定；`URLTest` / `Fallback` / `LoadBalance` 由 Clash 自动决定，网关只读显示。锁定每 15 秒核对一次，可点「立即核对锁定」手动触发。订阅更新后节点改名会导致该组锁定失败并在界面提示。
- **手机端 Clash Meta**：需要让 External Controller 监听局域网地址且网关主机可访问；本版未在手机真机实测。
- **旧配置兼容**：`gateway.env` 里已有的 `OUTBOUND_PROXY` / `OUTBOUND_PROXY_SCOPE` 仍可继续使用；带路径/查询参数的地址会被视为非代理地址，运行时按直连处理并在设置中心提示原因，不再静默“已启用”。
- **余额/用量查询**：也遵循默认策略；`auto` 下国内平台与未知域名直连，`all` 下全部走全局代理，不再无条件把国内余额查询送进代理。

### 页面里的设置中心（v22.3.0）

打开 `http://127.0.0.1:8999/`，点右上角 **「设置」**，左侧分六类：

| 分类 | 内容 | 生效方式 |
|---|---|---|
| 出站代理 | 全局代理地址、默认策略（`auto` 仅明确海外域名 / `all` 全部）、测试出站代理（真实隧道握手）、各上游出口行内修改；Clash 控制器配置、读写策略组/节点、切换 Selector 线路、锁定/解锁、立即核对；outbound-relay 运行状态 | 保存即生效，无需重启（控制器锁定时钟每 15 秒自动核对） |
| 上游与模型 | 上游列表；行内直接改出口；「编辑」弹窗改地址、API Key、并发、RPM、熔断转移、每条上游的出口（跟随默认 / 强制直连 / 强制走全局代理 / 自定义代理）；厂商预设覆盖 20+ 个 OpenAI 兼容平台（OpenRouter、硅基流动、火山方舟、千帆、星火、Groq、Mistral、xAI、Gemini OpenAI 兼容层、OpenAI 等） | 立即生效 |
| 告警 · 日报 · 熔断 | 收件邮箱、启用邮件告警、恢复/池不可用/余额查询失败通知开关、全局提醒阈值、**告急线比例（`criticalRatio`，可编辑百分比）**、持续提醒间隔、ETA 预警天数、恢复确认冷静期、日报开关与时间、SMTP 全部参数、发送测试邮件、熔断开关/比例/估算参与/通知、恢复已忽略提示 | 保存即生效（授权码只写不读） |
| WorkBuddy | `/wb/` 的签到计划：自动签到、猫猫旅行、活跃上报、Token 保活的开关与整点时段；账号登录、余额刷新、任务补领、夜猫子、连登兑换、api_key 等更多原生项请到 `/wb/` 或 wb2api `/panel/` 管理；国际版只补签到 | 保存到 wb2api `config.json`，部分项需重启面板（结果会提示）；仅 Windows 便携包含 wb2api |
| 运行参数 | 端口、探活间隔、日志保留天数/内存条数、排队等待/队列长度、DNS 线程数、时区、正文采集上限、上游空闲超时、余额熔断结果有效期、隐私扫描上限、请求体检查副本上限、DNS 兜底、WorkBuddy 国际版补签检查间隔、WorkBuddy 面板起始端口 | 写回 `gateway.env`，**重启后生效**（页面标出「待重启生效」） |
| 关于与数据 | 版本、访问地址、Node 运行时、用量面板显示偏好（自动刷新开关、刷新间隔、紧凑排版）、**同步令牌 `syncToken`（只写不读，可生成随机令牌/保存/清除）**、相关入口、密钥备份提示 | 偏好与令牌保存即生效 |

同步令牌用途：外部工具（如安卓客户端）导出账号凭据时调用 `/usage/api/accounts/export?token=你的令牌` 或带 `X-Sync-Token` 请求头。未设置时导出一律 403，已设置但令牌不对返回 401；令牌加密保存在 `data/usage/config.json`，`bootstrap` 等接口只回 `******` 掩码。**生成后请先复制保存再点保存**，页面之后不会回显。

安全说明：

- `TARGETS`、`SECRET_FILE`、`DATA_DIR`、`USAGE_DATA_DIR` 等敏感 / 部署项**不通过设置中心暴露或修改**，仍需手工编辑 `gateway.env`。`openBrowser` 是没有实际功能的旧字段，设置中心不暴露。
- 代理地址里的账号密码、路径、查询参数值在页面与接口中只显示 `***` 掩码；Clash Secret 加密落盘且不回显；告警授权码只写不读；API Key 不回显。日志不打印订阅 token、代理密码、同步令牌或 Clash Secret。
- 设置中心每次真正写入前自动备份原 `gateway.env` 到 `data\settings-backups\`（保留最近 20 份）；写入保留原注释、空行与其他配置。单文件 bind mount 下 `rename` 报 EBUSY 时回退为原地覆盖。
- 设置中心、Clash 代理接口与其他面板一样**没有额外鉴权**，只适合本机 / 可信内网；不要把 8999 端口或 Clash 控制器直接映射到公网。
- 已知限制：同一上游只支持一个 API Key（无多 Key 轮换）；Clash 仅在假 Mihomo 控制器上自动化验证，未用你的真实订阅/真机做端到端实测；Docker 仅代码兼容与单测，未实测。

---

## 端点

| 路径 | 用途 |
|---|---|
| `/<上游名>/v1/chat/completions` | OpenAI 兼容对话接口 |
| `/<上游名>/v1/models` | 模型列表 |
| `/usage/` | 用量面板 |
| `/usage/api/health` | 健康检查 |
| `GET/POST /__monitor/settings` | 设置中心读写 `gateway.env` 白名单项 |
| `GET /__monitor/proxy`、`POST /__monitor/proxy/test` | 当前代理状态（仅掩码）/ 真实隧道拨测 |
| `GET/POST /__monitor/clash/config`、`GET /__monitor/clash/proxies`、`POST /__monitor/clash/select`、`/lock`、`/check` | Clash 控制器配置、策略组读取、选择线路、锁定、立即核对 |
| `GET /__monitor/relay` | 独立出口中继探活状态 |

---

## 目录结构

```
.
├── app/            # 网关本体（Windows 与 Docker 共用）
│   ├── proxy.js    # 主服务
│   ├── lib/        # proxy-agent / http / settings-center / clash 等零依赖模块
│   ├── usage/      # 用量面板前端
│   └── wb/         # WorkBuddy 面板前端
├── scripts/        # Windows 启动链（launch/guard/preflight）与 outbound-relay.js
├── *.bat           # Windows 入口
├── Dockerfile
├── docker-compose.yml
├── docker-compose.build.yml
├── gateway.env     # 配置
└── data/           # 运行数据（已 gitignore）
```

---

## 第三方依赖

WorkBuddy 通道（`/workbuddy/v1/*`）依赖第三方项目
[`linguo2625469/workbuddy2api-panel`](https://github.com/linguo2625469/workbuddy2api-panel)
编译出的 `wb2api.exe`。

**本仓库不包含该二进制**。如需该通道，请自行获取并遵守其许可证；不使用该通道时，网关的其余功能完全不受影响。

Clash Verge / Clash Meta（Mihomo）是用户自行安装的独立客户端，本项目不包含也不分发它们的二进制，仅通过其公开的 External Controller REST API 交互。

---

## 注意

- 面板与网关**默认没有鉴权**，请勿直接映射到公网
- `data/` 与 `secrets/` 含凭据，已在 `.gitignore` 中排除，提交前请确认
- 本项目仅供个人自托管使用，请遵守各上游服务商的条款

---

## 关于作者

**Zylas（ZylasZylasin）** — 全栈开发 · 数码折腾 · AI 工具实践

- GitHub：https://github.com/ZylasZylasin
- 个人网站：https://www.zzoppi.top
- 联系：zylas.zzoppi@outlook.com

本项目基于 [MIT License](LICENSE) 开源。
