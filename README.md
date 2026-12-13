> 作者：Zylas ｜ GitHub：https://github.com/ZylasZylasin ｜ 个人站：https://www.zzoppi.top

# LLM Gateway

**简体中文** ｜ [English](README.en.md)

> **In short:** A self-hosted LLM gateway that puts every provider you hold behind one OpenAI-compatible endpoint. Unlike general-purpose gateways, it tracks **how much credit is left in each upstream account**, breaks the circuit before the money runs out, and recovers automatically after a top-up. No database — all state in one JSON file. Ships as a zero-dependency Windows build and a Docker image from the same code.

<p align="center"><img src="docs/images/llm-gateway-overview.webp" width="860" alt="总览：网关在线状态、本地模型、云端余额与最近请求"><br><sub>总览：网关在线状态、本地模型、云端余额与最近请求</sub></p>

<p align="center"><img src="docs/images/llm-gateway-usage.webp" width="860" alt="用量：7 个上游账号的余额、额度走势与预计可用天数"><br><sub>用量：7 个上游账号的余额、额度走势与预计可用天数</sub></p>

<p align="center"><img src="docs/images/llm-gateway-monitor.webp" width="860" alt="实时监控：8 个上游的连通性、延迟与 RPM"><br><sub>实时监控：8 个上游的连通性、延迟与 RPM</sub></p>

<p align="center"><img src="docs/images/llm-gateway-workbuddy.webp" width="860" alt="WorkBuddy 账号池：多账号调度与余额管理"><br><sub>WorkBuddy 账号池：多账号调度与余额管理</sub></p>

<p align="center"><img src="docs/images/llm-gateway-bench.webp" width="860" alt="测速：本地推理 TTFB、实时速度与 token 吞吐"><br><sub>测速：本地推理 TTFB、实时速度与 token 吞吐</sub></p>

自托管的 LLM 网关：把多种上游统一成一套 OpenAI 兼容接口，附带多 Key 轮换、失败重试、余额熔断和用量面板。

A self-hosted gateway that unifies multiple LLM providers behind one OpenAI-compatible API, with key rotation, retry, balance circuit-breaking, and a usage dashboard.

同一份 `app/` 代码，同时提供 **Windows 免安装版** 和 **Docker 版**，两端逐字节一致。

---

## 为什么做这个

自建 LLM 网关的人，多数会遇到三个绕不开的问题：

**一是余额看不见。** 手里有 DeepSeek、智谱、Moonshot、百川、通义、阶跃、MiniMax 好几个平台的 Key，每个后台都要单独登一次才知道还剩多少钱。等某一家的额度悄悄用光，客户端才开始报错，而这时候你正在赶活。

**二是额度断在半路。** 单个 Key 有并发和速率限制，请求一多就排队或者 429；某家平台临时抽风，整个应用跟着卡住。手工切 Key、手工换上游，做几次就烦了。

**三是账单对不上。** 到底哪个模型最费钱、哪家平台这个月花了多少、每次请求的 token 是怎么用的，没有一个地方能一次性看全。

LLM Gateway 就是把这三件事一次性解决：**一个入口接所有上游，一个面板看所有余额与用量，余额不够时自动熔断而不是等它报错。**

---

## 核心特性

### 余额熔断（本项目最关键的能力）

多数网关只管转发，不管上游还剩多少钱。等都扣到 0 才报错，业务侧只能看到一个莫名其妙的 402 或 500。

这个网关把余额当成一等公民：

- **阈值熔断**：每个账号可单独设提醒阈值，余额低于阈值时直接熔断，网关返回明确的 402，而不是把请求打到已经欠费的 Key 上
- **自动恢复**：充值或签到回血后，下一轮轮询自动解冻，不需要手工重启
- **按账号粒度**：7 个账号各算各的，不搞全局一刀切
- **趋势预测**：按近 7 日消耗速率估算「还剩几天可用」，快见底时提前一天提醒，而不是当天才发现

截图里那 7 张账号卡片，每张都带余额、今日消耗、近 7 日消耗、日均、预计可用天数和 24 小时额度走势曲线——这是其他网关基本不做的部分。

### 多 Key 与多地址轮换

- 同一个上游可以配多个 Key，请求时轮换，单 Key 触发限流自动换下一个
- 同一家平台可以配主备两个地址（`|` 分隔），主地址探活失败自动切备用
- 每个 Key 独立计冷却状态，429 软冷却、402 硬冷却分开处理，不会因为一个 Key 挂了把整个上游标死

### 用量与余额面板

- **实时监控**：每个上游的连通性、延迟（毫秒）、今日请求数、并发占用、RPM 上限，一眼看出哪家在抽风
- **请求统计**：今日请求数、成功率、平均首字延迟、平均吞吐（t/s）、今日 token 总量、在途请求数
- **用量明细**：按模型、按上游、按账号聚合，支持日报
- **本地测速**：内置 llm-bench 页面，直连本地 llama.cpp / SGLang / vLLM 测 TTFB、实时速度和 token 吞吐，不用另外装压测工具

### 排队与限流

并发满了不是直接拒绝，而是按队列等待；超过队列上限才返回 429，并且响应体里写清楚是排队超时还是超出速率。客户端能据此做出正确决策，而不是收到一个含糊的错误。

### 流式透传

SSE 原样转发，不改写、不缓冲整包、不等到结束才吐。首字延迟不会被网关拉长——这对聊天类应用是硬要求。

### 隐私扫描

请求内容会过一遍隐私检测（身份证号、手机号、银行卡号、密钥形态等常见模式），命中后按配置决定放行还是拦截，并在面板上记录命中与误报。适合把内部数据往上游发之前做一道兜底。

### 零依赖部署

- **Windows**：包内已内置 Node 运行时，解压双击 `start-gateway.bat` 即可，不需要装 Node、不需要配环境变量
- **Docker**：`docker compose up -d` 完事，配置文件挂载进容器

两版跑的是同一份 `app/` 代码，行为逐字节一致。

---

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

## 典型场景

**个人开发者**：手上 5–8 家平台的 Key，用不同模型做不同的事（长文本用一家、代码用一家、便宜批量用一家）。统一入口后，客户端只改 base URL，切换模型只是改路径前缀。

**小团队内部**：几个人共用一套 Key，需要知道谁在用、用了多少、这个月花了多少。用量面板按上游和模型聚合，日报直接发邮箱。

**本地模型 + 云端兜底**：本机跑 llama.cpp 或 vLLM，配成 `local` 上游；本地挂了或者超出并发，自动切到云端。主备地址探活就是为这个场景做的。

**批量任务**：夜间跑大量请求，怕中途某家额度耗尽导致整批失败。余额熔断会在额度见底前就拦下来，配合排队机制，能把剩下的任务平滑转到其他上游。

---

## 快速开始

### Windows

1. 从 [Releases](../../releases) 下载 `llm-gateway-v22-r18-windows-x64-portable.zip`，解压到固定目录（如 `D:\llm-gateway`）
2. 双击 `start-gateway.bat`
3. 浏览器打开 `http://127.0.0.1:8999`

首次运行 Windows 会弹防火墙提示，勾选「专用网络」并允许，否则局域网内其他设备连不上。

如果只想要最小体积，可以用 `windows-x64-lite` 版；需要完整功能（含全部面板与测速页）用 portable 版。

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

上游的 API Key 在面板里添加，保存在 `data/upstreams.json`（可选用 `SECRET_FILE` 加密）。

其余可调项都在同一个文件里，每项都有中文注释：探活间隔、请求日志保留天数、队列等待时长与队列上限、DNS 线程数、上游空闲超时、余额熔断缓存时间、隐私扫描字符上限等。

---

## 端点

| 路径 | 用途 |
|---|---|
| `/<上游名>/v1/chat/completions` | OpenAI 兼容对话接口 |
| `/<上游名>/v1/models` | 模型列表 |
| `/usage/` | 用量面板 |
| `/usage/api/health` | 健康检查 |

客户端只需要把 `base_url` 从 `https://api.deepseek.com` 改成 `http://你的网关:8999/deepseek`，其余代码一行不用动。

---

## 目录结构

```
.
├── app/            # 网关本体（Windows 与 Docker 共用）
│   ├── proxy.js    # 主服务
│   ├── lib/        # 上游适配、告警、邮件、隐私扫描、存储
│   ├── usage/      # 用量面板前端
│   └── wb/         # WorkBuddy 面板前端
├── scripts/        # Windows 启动链（launch/guard/preflight）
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
