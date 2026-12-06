# 自托管 LLM 网关：13 类上游统一成 OpenAI 兼容地址，多 Key 轮换、排队重试、额度与余额熔断自动切换，附带实时监控与用量日报。

> 一个地址接所有模型。

---

## 1. 它解决什么问题

换一家模型服务，就要改客户端里的地址、Key、模型名，代码里到处是厂商判断。
这个网关把上游收进一个 OpenAI 兼容地址，客户端只认 `base_url`，换上游不动代码。

请求进来后由网关选路：哪把 Key 可用、哪个通道没熔断、哪条延迟低。
上游出问题时自动轮换 Key 或切换通道，客户端只看到一次正常响应，或者一次明确的错误。

所有状态落在挂载的 `data` 卷里，不经过第三方。

---

## 2. 快速开始

```bash
cd llm-gateway-docker
# 打开 gateway.env，把 TARGETS 改成你的上游地址，保存
docker compose up -d
```

起来后打开 `http://<主机IP>:8999`。

只想构建镜像、不挂载源码：

```bash
docker compose -f docker-compose.build.yml up -d --build
```

> 默认没有鉴权，能访问 8999 端口的人都能用掉你的额度。
> 不要直接映射到公网；要暴露请在前面加一层带鉴权的反向代理。

---

## 3. 客户端怎么接

两种写法，取决于你想固定走哪个上游：

| 场景 | base_url |
|---|---|
| 走指定上游 | `http://<主机IP>:8999/deepseek/v1` |
| 走默认路由 | `http://<主机IP>:8999/v1` |

`api_key` 填一个占位值即可，例如 `sk-xxxx`。网关不校验客户端传来的 Key，
真正使用的是 `data/upstreams.json` 里配置的上游 Key。

```bash
curl http://<主机IP>:8999/v1/chat/completions \
  -H "Authorization: Bearer sk-xxxx" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"hi"}]}'
```

---

## 4. 能力清单

- 13 类上游统一接入，OpenAI 兼容，客户端只配一个 base_url
- 同一上游多 Key 自动轮换，失败切换，恢复放回
- 并发排队 + 429 退避重试，不会把上游打爆
- 额度不足或连续失败自动熔断并切换通道
- 实时监控、逐模型用量、延迟测速
- 额度见底预警、池级故障告警、每日日报（邮件 / 浏览器通知）
- 单进程零依赖，数据全在挂载卷里

> WorkBuddy 账号池为 Windows 版独有功能，依赖 wb2api.exe，Linux 容器中不可用。
> Docker 版的模型转发、Key 轮换、熔断、监控、日报均完整可用。

---

## 5. 配置说明

所有变量写在 `gateway.env`，改完 `docker compose up -d` 生效。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `TARGETS` | `local=http://127.0.0.1:8000` | 上游列表，**必改**。格式见下 |
| `PORT` | `8999` | 监听端口，改了要同步 compose 的 ports |
| `DATA_DIR` | `/app/data` | 数据根目录，存 `upstreams.json`、`requests-*.jsonl`，必须指向挂载卷 |
| `USAGE_DATA_DIR` | `/app/data/usage` | 用量面板目录，存 `config.json`、`history.json`。**不要删**：不设会回落到 `app/data`，而 `app/` 在容器里只读，写不进去 |
| `TZ` | 系统时区 | 建议 `Asia/Shanghai`，影响日志分天与日报 |
| `PROBE_INTERVAL` | `15` | 上游探活间隔（秒） |
| `QUEUE_WAIT_MS` | `8000` | 并发满后单请求最长排队（毫秒） |
| `QUEUE_MAX` | `8` | 排队长度上限 |
| `LOG_RETENTION_DAYS` | `7` | 请求日志保留天数 |
| `LOG_MAX_MEMORY` | `500` | 内存中保留的记录条数 |
| `CONTENT_CAPTURE_MAX` | `8000` | 单次请求正文采集上限（字符），0 关闭 |
| `UPSTREAM_IDLE_MS` | `120000` | 上游空闲超时（毫秒） |
| `BALANCE_GATE_TTL_MS` | `1800000` | 余额熔断判定缓存（毫秒） |
| `PRIVACY_SCAN_MAX` | `65536` | 隐私扫描最大正文字符数 |
| `BODY_INSPECT_MAX` | `4194304` | 请求体解析上限（字节） |
| `UV_THREADPOOL_SIZE` | `4` | DNS 解析线程数，并发高时调 16 |
| `SECRET_FILE` | 空 | Key 加密密钥文件路径，可选 |
| `DNS_FALLBACK` | `223.5.5.5,119.29.29.29` | 兜底 DNS，可选 |

`TARGETS` 的写法：

```
名称=地址                          单个上游
名称=地址,名称2=地址2               多个上游，英文逗号分隔
名称=地址A|地址B                    同一上游主备，| 分隔，自动探活
```

名称只能用字母、数字、`-`、`_`，它就是客户端 URL 的第一段。

**邮件与日报不在环境变量里。** `smtpHost`、`smtpPort`、`smtpUser`、`smtpPass`、
收件人、日报开关都保存在 `data/usage/config.json` 的 `alert` 段，
在「用量 → 设置 → 邮件告警」页面填写并保存。写 `SMTP_HOST=...` 没有任何作用。

---

## 6. 数据与备份

`data/` 里是全部状态，容器本身无状态：

```
data/
├── upstreams.json                上游地址、Key、熔断与转移配置
├── requests-YYYY-MM-DD.jsonl     请求归档，按天分文件，保留 LOG_RETENTION_DAYS 天
└── usage/
    ├── config.json               邮件告警、日报、阈值、收件人
    └── history.json              余额快照历史（余额走势与充值记录的数据源）
```

`config.json` 和 `history.json` 在 `usage/` 下，不在 `data/` 根目录。
这是由 `USAGE_DATA_DIR=/app/data/usage` 决定的，不要单独改这个目录，
否则 `upstreams.json` 与面板数据会分家。

备份：

```bash
docker compose down
tar czf llm-gateway-data-$(date +%Y%m%d).tar.gz data/
docker compose up -d
```

换机器：把整个目录（含 `data/`、`secrets/`、`gateway.env`）复制过去，再 `docker compose up -d`。
如果启用了 `SECRET_FILE`，密钥文件必须一起迁，否则 Key 解不开。

---

## 7. 与 Windows 版的差异

Docker 版包含模型转发、多 Key 轮换、熔断切换、实时监控、用量统计、测速、告警与日报。
**WorkBuddy 账号池仅 Windows 版提供**（签到、余额刷新、成长任务、自动计划），
它依赖 Windows 程序 `wb2api.exe`，Linux 容器无法运行。
Docker 镜像里不含 `runtime/`，`/workbuddy/v1/*` 不可用，其余功能不受影响。

另外：远程通过 `http://IP:8999` 访问时，浏览器会拒绝通知权限（非 HTTPS），
告警请用邮件日报。

---

## 8. 安全提醒

- **默认无鉴权。** 任何能访问 8999 的人都能调用你的上游额度。
- 不要直接把端口映射到公网。要暴露就加一层带鉴权的反向代理
  （Nginx basic auth、Caddy、Cloudflare Access 任选）。
- `data/upstreams.json` 里是明文 Key（除非启用 `SECRET_FILE`）。
  备份文件不要往网盘和群里丢。
- 邮件授权码同样明文存在 `data/usage/config.json`，备份时一并注意。

---

## 9. 常见问题

**一直 429 / 排队超时**
并发超过 `QUEUE_MAX` + `QUEUE_WAIT_MS`。调大等待时间，或给同一上游多配几把 Key。

**某个上游整片变红**
先看「总览」里是 Key 失效还是余额不足。401/402 是 Key 问题，429 是限流，超时是网络。

**容器起来了，页面 404**
确认启动命令是 `node app/proxy.js`，不是 `npm start`；确认 `app/` 整个目录都在镜像或挂载里。

**余额显示「未知」但请求还能用**
正常。查不到余额不等于熔断，只有上游明确返回额度不足才会熔断。

**换了机器，加密的 Key 解不开**
`SECRET_FILE` 指向的密钥文件没跟着迁。没有它无法解密，只能重新填 Key。

**端口改了不生效**
`PORT` 改了还要同步 compose 的 `ports`，然后 `docker compose up -d` 重建容器，
`restart` 不会重建端口映射。healthcheck 读的是容器内的 `PORT`，会跟着变，
不需要改 healthcheck。

---

## 10. 镜像与版本

- 镜像标签与程序版本对齐：`llm-gateway:v22-r17`，同时打 `latest` 时生产请用具体版本号
- 构建：`docker compose -f docker-compose.build.yml build`
- 本版本代码与 Windows 版同源同版本（v22 / r17），`app/` 25 个文件（含 `data/.gitkeep` 占位）逐字节相同；账号池仍为 Windows 独有
