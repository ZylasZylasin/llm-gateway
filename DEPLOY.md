# 自托管 LLM 网关 · Docker 部署说明

一个地址接所有模型。把 DeepSeek、智谱 GLM、腾讯混元、Kimi、OpenRouter 等 13 类上游
统一成 OpenAI 兼容地址，多 Key 轮换、排队重试、额度与余额熔断自动切换，
附带实时监控、用量统计、测速、告警与每日日报。

不需要数据库，不需要 npm install，一个容器 + 一个数据目录就能跑。

> 包内程序版本：**v22 (r18)**，与 Windows 版同源同版本，
> `app/` 25 个文件（含 `data/.gitkeep` 占位）逐字节相同（md5 全一致）。
> r18 相对 r17：修复告警刷屏（探测失败告警加 1 小时最小间隔，只在升级或恢复时发送）
> 与退出丢状态（`store` 在 exit / SIGINT 前同步落盘），改动 `lib/alert.js`、`lib/store.js`。
> 对外接口、启动脚本、第三方二进制均未改动。
> r17 相对 r16：仅修正文档表述（版本归属、`app/` 文件计数口径），代码未改动。
> r15 阶段的两项实质变化（启动脚本身份标识、`wb2api` 修复版）保持不变，
> 详见 `docs/WB2API-PATCH.md`。

---

## 1. 包里有什么

```
llm-gateway-docker/
├── docker-compose.yml        默认：挂载代码卷，改代码 restart 即生效
├── docker-compose.build.yml  可选：构建镜像后运行
├── Dockerfile                镜像定义，只拷 app/，不含 data/secrets/runtime
├── gateway.env               全部环境变量，通常只需要改 TARGETS
├── DOCKER-README.md          完整说明（能力清单、配置表、FAQ）
├── DEPLOY.md               本文件
├── app/                      程序本体（25 个文件）
│   ├── proxy.js              网关主程序
│   ├── usage-router.js       用量面板后端
│   ├── wb-router.js          WorkBuddy 账号池路由（容器内不可用，见第 6 节）
│   ├── lib/                  存储、告警、邮件、DNS、上游预设、面板管理
│   ├── usage/                用量面板前端
│   └── wb/                   账号池页面（容器内不可用）
├── data/                     运行数据，首次启动后写入，务必备份
└── secrets/                  加密密钥（默认不启用）
```

---

## 2. 开始之前

| 项 | 要求 |
|---|---|
| Docker | 20.10 以上，带 Compose v2（`docker compose version` 能出结果） |
| 内存 | 1 GB 够用，compose 已限制 1 GB |
| 磁盘 | 100 MB 起步，请求记录按天累积，`LOG_RETENTION_DAYS` 天自动清理 |
| 端口 | 8999 未被占用（要改见第 8 节） |
| 网络 | 能访问上游 API；首次启动会拉取 `node:20-alpine` |

---

## 3. 启动（3 步）

**第一步：解压，进入目录**

```bash
cd llm-gateway-docker
```

**第二步：改上游地址**

打开 `gateway.env`，找到 `TARGETS=` 这一行：

```ini
TARGETS=deepseek=https://api.example.com
```

格式是 `名称=地址`：

- 多个上游用英文逗号分隔：`deepseek=https://api.example.com,zhipu=https://api.example.com/v4`
- 同一家上游有主备地址，用 `|` 分隔，网关自动探活切换
- 名称只能用字母、数字、`-`、`_`，它就是客户端 URL 的第一段

**第三步：启动**

```bash
docker compose up -d
```

然后浏览器打开 `http://<主机IP>:8999`。

> 想用镜像方式部署（不挂载源码）：
> `docker compose -f docker-compose.build.yml up -d --build`

---

## 4. 客户端怎么接

| 场景 | base_url |
|---|---|
| 走指定上游 | `http://<主机IP>:8999/deepseek/v1` |
| 走默认路由 | `http://<主机IP>:8999/v1` |

`api_key` 填一个占位值即可（例如 `sk-xxxx`），网关不校验客户端传来的 Key，
真正使用的是 `data/upstreams.json` 里配置的上游 Key。

---

## 5. 数据与备份

全部状态在 `data/`，容器本身无状态：

| 文件 | 内容 |
|---|---|
| `data/upstreams.json` | 上游地址、Key、熔断与转移配置 |
| `data/requests-YYYY-MM-DD.jsonl` | 请求归档，按天分文件 |
| `data/privacy-feedback.jsonl` | 隐私脱敏反馈，只有提交过反馈才生成 |
| `data/usage/config.json` | 邮件告警、日报、阈值、收件人 |
| `data/usage/history.json` | 余额快照历史（余额走势与充值记录的数据源） |

备份与迁移：

```bash
docker compose down
tar czf llm-gateway-data-$(date +%Y%m%d).tar.gz data/ secrets/
# 换机器：整个目录复制过去，再 docker compose up -d
```

`data/` 里是明文上游 Key 和邮件授权码（除非启用 `SECRET_FILE`），
备份文件不要往网盘和群里丢。启用加密后，`secrets/` 必须一起迁，丢了 Key 解不开。

---

## 6. 与 Windows 版的差异

Docker 版完整可用：模型转发、多 Key 轮换、失败切换、排队重试、熔断与自动转移、
实时监控、逐模型用量、测速、池级告警、见底预警、每日日报。

**WorkBuddy 账号池仅 Windows 版提供**（签到、余额刷新、成长任务、自动计划）。
它依赖 Windows 程序 `wb2api.exe`，Linux 容器无法运行。镜像和包里都不含 `runtime/`，
`/wb/` 页面会提示缺少 exe，`/workbuddy/v1/*` 返回不可用；其余功能不受影响。

另外：通过 `http://IP:8999` 远程访问时，浏览器会拒绝通知权限（非 HTTPS），
告警请用邮件日报。

---

## 7. 安全提醒

- **默认无鉴权。** 能访问 8999 端口的人都能用掉你的上游额度。
- 不要直接把端口映射到公网。要暴露就在前面加一层带鉴权的反向代理
  （Nginx basic auth、Caddy、Cloudflare Access 任选）。
- 只允许本机访问：把 compose 的 `ports` 改成 `"127.0.0.1:8999:8999"`。
- `data/upstreams.json` 与 `data/usage/config.json` 里是明文 Key 和授权码。

---

## 8. 常见改动

**改端口**

改 `gateway.env` 的 `PORT`，同步 `docker-compose.yml` 的 `ports`，然后：

```bash
docker compose up -d
```

`restart` 不会重建端口映射，必须 `up -d`。

**启用 Key 加密**

```bash
openssl rand -base64 32 > secrets/secret.txt
```

在 `gateway.env` 取消 `SECRET_FILE=/run/secrets/llm_key` 的注释，
再取消 `docker-compose.yml` 末尾 `secrets:` 段的注释，`docker compose up -d`。

**配邮件告警 / 日报**

不在环境变量里。打开「用量 → 设置 → 邮件告警」，填 SMTP 账号与授权码、收件人，
保存即可。写 `SMTP_HOST=...` 没有任何作用，代码不读。

**容器内 DNS 不稳**

在 `docker-compose.yml` 取消 `dns:` 两行注释，改成你的 DNS，
或在 `gateway.env` 设 `DNS_FALLBACK=223.5.5.5,119.29.29.29`。

---

## 9. 排障

| 现象 | 原因与处理 |
|---|---|
| 页面 404 | 启动命令必须是 `node app/proxy.js`，且 `app/` 完整 |
| 一直 429 | 并发超过 `QUEUE_MAX` + `QUEUE_WAIT_MS`，调大等待或多配 Key |
| 某上游整片红 | 401/402 是 Key 问题，429 是限流，超时是网络 |
| 余额显示未知但能用 | 正常，查不到余额不等于熔断 |
| 换机器 Key 解不开 | `secrets/secret.txt` 没迁过来，只能重新填 Key |

更多问题见 `DOCKER-README.md` 第 9 节。
