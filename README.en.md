> ⚠️ **This English README is based on an older version and is pending update. The Chinese [README.md](README.md) is authoritative (v22.3.0).**

> Author: Zylas ｜ GitHub: https://github.com/ZylasZylasin ｜ Website: https://www.zzoppi.top

# LLM Gateway

**English** ｜ [简体中文](README.md)

<p align="center"><img src="docs/images/llm-gateway-overview.webp" width="860" alt="Overview: gateway status, local models, cloud balances and recent requests"><br><sub>Overview: gateway status, local models, cloud balances and recent requests</sub></p>

<p align="center"><img src="docs/images/llm-gateway-usage.webp" width="860" alt="Usage: balances, quota trend and estimated days remaining across 7 upstream accounts"><br><sub>Usage: balances, quota trend and estimated days remaining across 7 upstream accounts</sub></p>

<p align="center"><img src="docs/images/llm-gateway-monitor.webp" width="860" alt="Live monitor: reachability, latency and RPM for 8 upstreams"><br><sub>Live monitor: reachability, latency and RPM for 8 upstreams</sub></p>

<p align="center"><img src="docs/images/llm-gateway-workbuddy.webp" width="860" alt="WorkBuddy account pool: multi-account scheduling and balance management"><br><sub>WorkBuddy account pool: multi-account scheduling and balance management</sub></p>

<p align="center"><img src="docs/images/llm-gateway-bench.webp" width="860" alt="Benchmark: local inference TTFB, live throughput and token rate"><br><sub>Benchmark: local inference TTFB, live throughput and token rate</sub></p>

A self-hosted gateway that unifies multiple LLM providers behind one OpenAI-compatible API, with key rotation, retry, balance circuit-breaking, and a usage dashboard.

同一份 `app/` 代码，同时提供 **Windows 免安装版** 和 **Docker 版**，两端逐字节一致。

---

## Why this exists

If you run your own LLM gateway, you eventually hit three problems you cannot dodge.

**You can't see your balance.** You hold keys on DeepSeek, Zhipu, Moonshot, Baichuan, Qwen, StepFun, MiniMax — and you have to log into every single console separately just to learn how much is left. By the time one provider quietly runs dry, your client starts throwing errors, and of course that happens while you're in the middle of real work.

**Quota dies mid-flight.** A single key has concurrency and rate limits. Push a little traffic and you're queuing or getting 429s. One provider hiccups and the whole application stalls behind it. Rotating keys by hand, switching upstreams by hand — it gets old fast.

**The bill doesn't reconcile.** Which model actually costs the most? How much did each provider take this month? Where did the tokens go on that one request? There's no single place that shows all of it.

LLM Gateway fixes all three at once: **one endpoint for every upstream, one dashboard for every balance and every token, and circuit-breaking before your money runs out instead of after it does.**

---

## Core features

### Balance circuit-breaking (the capability that matters most here)

Most gateways only forward requests. They don't know or care how much money is left upstream. You find out when the account hits zero — and all the application sees is a puzzling 402 or 500.

This gateway treats balance as a first-class concern:

- **Threshold breaking** — every account gets its own alert threshold. Below that threshold the gateway breaks the circuit and returns an explicit 402, instead of routing traffic to a key that is already out of credit
- **Automatic recovery** — after a top-up or a daily check-in restores credit, the next polling cycle unfreezes the account automatically. No restart required
- **Per-account granularity** — seven accounts are tracked as seven accounts. No blunt global switch
- **Trend projection** — consumption rate over the last 7 days is used to estimate "days remaining", so you get warned a day early instead of the same day it runs out

The seven account cards in the screenshot each carry balance, today's spend, 7-day spend, daily average, estimated days remaining, and a 24-hour quota trend line. This is the part other gateways generally don't build.

### Multi-key and multi-endpoint rotation

- Multiple keys per upstream, rotated per request; a rate-limited key is skipped automatically
- Primary and backup endpoints per provider (separated by `|`), with automatic failover when the primary stops responding
- Independent cooldown state per key — 429 soft cooldown and 402 hard cooldown are handled separately, so one dead key never marks the whole upstream as down

### Usage and balance dashboard

- **Live monitor** — reachability, latency in milliseconds, today's request count, concurrency in use and RPM ceiling for every upstream. You can see at a glance which provider is misbehaving
- **Request statistics** — today's requests, success rate, average time-to-first-byte, average throughput (t/s), today's token total, in-flight requests
- **Usage detail** — aggregated by model, by upstream and by account, with daily reports
- **Built-in benchmark** — an llm-bench page that talks directly to local llama.cpp / SGLang / vLLM to measure TTFB, live speed and token throughput. No separate load-testing tool needed

### Queueing and rate limiting

When concurrency is saturated the gateway queues instead of rejecting. Only after the queue limit is exceeded does it return 429 — and the response body states whether it was a queue timeout or a rate excess. Clients can act on that correctly instead of receiving a vague error.

### Streaming passthrough

SSE is forwarded verbatim: not rewritten, not buffered into a whole packet, not held until completion. Time-to-first-byte is not inflated by the gateway — a hard requirement for any chat-style application.

### Privacy scanning

Request content is scanned for common sensitive patterns (national ID numbers, phone numbers, bank card numbers, key-shaped strings). On a hit, the configured policy decides whether to pass through or block, and both hits and false positives are recorded on the dashboard. A useful backstop before sending internal data upstream.

### Zero-dependency deployment

- **Windows** — the Node runtime is bundled in the archive. Unzip and double-click `start-gateway.bat`. No Node install, no environment variables
- **Docker** — `docker compose up -d`. The config file is mounted into the container

Both builds run the same `app/` code and behave identically, byte for byte.

---

## How this differs from other gateways

Projects like one-api and new-api are excellent: broad provider coverage, many channels, a full billing system, well suited to serving users at scale. **LLM Gateway has a different target: it is designed for one person or one small team running their own stack.** The emphasis is not on channel count or billing, but on *not wasting your own money* and *not letting work die halfway through.*

| Capability | LLM Gateway | one-api | new-api | LiteLLM |
|---|:---:|:---:|:---:|:---:|
| **Live upstream account balance** | ✅ per account | ❌ | ❌ | ❌ |
| **Balance-threshold circuit breaking** | ✅ breaks at threshold | ❌ | ❌ | ⚠️ spend cap only |
| **Automatic recovery after top-up** | ✅ unfreezes next poll | ❌ | ❌ | ❌ |
| **No database required** | ✅ single JSON file | ❌ required | ❌ required | ⚠️ PG/Redis advised |
| **Portable state (copy one file)** | ✅ | ❌ | ❌ | ❌ |
| **Local inference benchmark** | ✅ built-in llm-bench | ❌ | ❌ | ❌ |
| **Request privacy scanning** | ✅ | ❌ | ❌ | ❌ |
| **Multi-user and billing** | ❌ not offered | ✅ | ✅✅ | ⚠️ partial |
| **Provider / model breadth** | as many as you configure | broad | broadest | broadest |

> ✅ supported ｜ ⚠️ limited or requires extra setup ｜ ❌ not offered
>
> This comparison is compiled from each project's public documentation as of December 2026. All of these iterate quickly — check their own docs for current capability.

**The distinction worth noticing:** the "balance" that one-api-family projects and LiteLLM manage is the **usage quota you allocate to your own users**. What's described here is **how much credit is left in your upstream accounts**. The former answers "who can use how much"; the latter answers "when will my own money run out." They solve different problems and don't replace each other.

If your scenario is serving external users with accounts and billing, the one-api family is a better fit. If you're running it yourself, hold keys on a pile of providers, and don't want to discover one day that an account went negative — this is closer to what you want.

---

## Typical scenarios

**Individual developer** — five to eight provider keys, different models for different jobs (long context from one, code from another, cheap batch from a third). With a unified endpoint, clients only change their base URL; switching models is just changing a path prefix.

**Small team** — a few people share one set of keys and need to know who used what and what the month cost. The usage dashboard aggregates by upstream and model, and daily reports go straight to email.

**Local model with cloud fallback** — llama.cpp or vLLM runs on the same machine, configured as the `local` upstream. If it dies or exceeds concurrency, traffic falls through to the cloud. Primary/backup endpoint probing exists for exactly this case.

**Batch jobs** — large volumes of requests run overnight and you don't want the whole batch to fail because one provider ran out of credit. Balance circuit-breaking stops it before the quota hits zero, and the queueing mechanism lets the remaining work move smoothly to another upstream.

---

## Quick start

### Windows

1. Download `llm-gateway-v22.1.0-windows-x64-portable.zip` from [Releases](../../releases) and unzip it to a fixed directory (e.g. `D:\llm-gateway`)
2. Double-click `start-gateway.bat`
3. Open `http://127.0.0.1:8999` in a browser

On first run Windows will show a firewall prompt. Allow it on **Private networks**, otherwise other devices on your LAN cannot connect.

If you want the smallest footprint, use the `windows-x64-lite` build; the portable build includes every panel and the benchmark page.

### Docker

```bash
# 1. Edit the config
notepad gateway.env        # at minimum, set TARGETS

# 2. Start
docker compose up -d

# 3. Open
# http://<host-ip>:8999
```

`docker-compose.yml` mounts the source directory, so `docker compose restart` picks up code changes. Use `docker-compose.build.yml` when you need to distribute an image.

---

## Configuration

Everything lives in `gateway.env`. The setting you will touch most is `TARGETS`:

```ini
# Single upstream
TARGETS=deepseek=https://api.deepseek.com

# Multiple upstreams
TARGETS=deepseek=https://api.deepseek.com,zhipu=https://open.bigmodel.cn/api/paas/v4

# Primary and backup endpoints (separated by |, probed automatically)
TARGETS=local=http://127.0.0.1:8000|http://127.0.0.1:8001
```

Upstream API keys are added from the dashboard and stored in `data/upstreams.json` (optionally encrypted via `SECRET_FILE`).

Every other tunable lives in the same file, each with an inline comment: probe interval, request-log retention, queue wait time and queue depth, DNS thread count, upstream idle timeout, balance-gate cache TTL, privacy scan character limit, and so on.

---

## Endpoints

| Path | Purpose |
|---|---|
| `/<upstream>/v1/chat/completions` | OpenAI-compatible chat completions |
| `/<upstream>/v1/models` | Model list |
| `/usage/` | Usage dashboard |
| `/usage/api/health` | Health check |

Clients only need to change `base_url` from `https://api.deepseek.com` to `http://your-gateway:8999/deepseek`. Not a single line of application code changes.

---

## Project layout

```
.
├── app/            # The gateway itself (shared by Windows and Docker)
│   ├── proxy.js    # Main service
│   ├── lib/        # Upstream adapters, alerting, mail, privacy scan, storage
│   ├── usage/      # Usage dashboard frontend
│   └── wb/         # WorkBuddy panel frontend
├── scripts/        # Windows launch chain (launch/guard/preflight)
├── *.bat           # Windows entry points
├── Dockerfile
├── docker-compose.yml
├── docker-compose.build.yml
├── gateway.env     # Configuration
└── data/           # Runtime data (gitignored)
```

---

## Third-party dependency

The WorkBuddy channel (`/workbuddy/v1/*`) depends on the `wb2api.exe` binary compiled from
[`linguo2625469/workbuddy2api-panel`](https://github.com/linguo2625469/workbuddy2api-panel).

**That binary is not included in this repository.** If you need the channel, obtain it yourself and comply with its license. Every other part of the gateway works fully without it.

---

## Caveats

- The dashboard and gateway have **no authentication by default** — do not expose them directly to the public internet
- `data/` and `secrets/` contain credentials and are excluded via `.gitignore`; double-check before committing
- This project is intended for personal self-hosting. Respect the terms of service of each upstream provider

---

## About the author

**Zylas (ZylasZylasin)** — full-stack development · hardware tinkering · applied AI tooling

- GitHub: https://github.com/ZylasZylasin
- Website: https://www.zzoppi.top
- Contact: zylas.zzoppi@outlook.com

Released under the [MIT License](LICENSE).
