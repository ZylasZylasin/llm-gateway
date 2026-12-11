> 作者：Zylas ｜ GitHub：https://github.com/ZylasZylasin ｜ 个人站：https://www.zzoppi.top

# LLM Gateway

<p align="center"><img src="docs/images/llm-gateway-overview.webp" width="860" alt="总览：网关在线状态、本地模型、云端余额与最近请求"><br><sub>总览：网关在线状态、本地模型、云端余额与最近请求</sub></p>

<p align="center"><img src="docs/images/llm-gateway-usage.webp" width="860" alt="用量：7 个上游账号的余额、额度走势与预计可用天数"><br><sub>用量：7 个上游账号的余额、额度走势与预计可用天数</sub></p>

<p align="center"><img src="docs/images/llm-gateway-monitor.webp" width="860" alt="实时监控：8 个上游的连通性、延迟与 RPM"><br><sub>实时监控：8 个上游的连通性、延迟与 RPM</sub></p>

<p align="center"><img src="docs/images/llm-gateway-workbuddy.webp" width="860" alt="WorkBuddy 账号池：多账号调度与余额管理"><br><sub>WorkBuddy 账号池：多账号调度与余额管理</sub></p>

<p align="center"><img src="docs/images/llm-gateway-bench.webp" width="860" alt="测速：本地推理 TTFB、实时速度与 token 吞吐"><br><sub>测速：本地推理 TTFB、实时速度与 token 吞吐</sub></p>


自托管的 LLM 网关：把多种上游统一成一套 OpenAI 兼容接口，附带多 Key 轮换、失败重试、余额熔断和用量面板。

A self-hosted gateway that unifies multiple LLM providers behind one OpenAI-compatible API, with key rotation, retry, balance circuit-breaking, and a usage dashboard.

同一份 `app/` 代码，同时提供 **Windows 免安装版** 和 **Docker 版**，两端逐字节一致。

---

## 特性

- **统一入口**：上游按名字区分，客户端请求 `/名称/v1/chat/completions` 即可，无需改代码
- **多 Key 与多地址**：同一上游可配多个 Key 轮换；同一家可配主备地址，自动探活切换
- **排队与限流**：并发满后按队列等待，超过阈值返回明确的 429 而不是干等
- **熔断**：余额不足、额度耗尽、账号异常时自动跳过该 Key，冷却后重试
- **流式透传**：SSE 原样转发，不改写、不缓冲整包
- **用量面板**：请求日志、Token 统计、按模型/上游/账号聚合，支持日报
- **零依赖部署**：Windows 包内置 Node 运行时，解压双击即可；Docker 版仅需 `docker compose up -d`

---

## 快速开始

### Windows

1. 从 [Releases](../../releases) 下载 `llm-gateway-v22-r17-windows-x64-portable.zip`，解压到固定目录（如 `D:\llm-gateway`）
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

---

## 端点

| 路径 | 用途 |
|---|---|
| `/<上游名>/v1/chat/completions` | OpenAI 兼容对话接口 |
| `/<上游名>/v1/models` | 模型列表 |
| `/usage/` | 用量面板 |
| `/usage/api/health` | 健康检查 |

---

## 目录结构

```
.
├── app/            # 网关本体（Windows 与 Docker 共用）
│   ├── proxy.js    # 主服务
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
