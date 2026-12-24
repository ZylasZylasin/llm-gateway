# LLM Gateway 发布说明 — v22.0.1

- 发布日期：2026-12-24
- 适用：Windows x64 全量版、Windows x64 精简版、Docker 部署版、源码包
- 版本规则：本版为缺陷修复，按语义化版本递增修订号（v22.0.0 → v22.0.1）
- 第三方二进制 `runtime\wb2api.exe` 未改动

## 一、本版修了什么

**WorkBuddy 国际版（`realm=global`，`www.workbuddy.ai`）账号在“全部签到”和自动签到中被跳过。**

### 根因（已对照 wb2api 上游源码确认）

1. wb2api 的自动签到入口 `scheduler.RunCheckinNow` 对 `realm=global` 账号显式 `continue`；
   `panel.checkinAll`（`POST /panel/api/checkin_all`）内部调用的正是它，所以“全部签到”
   和自动计划都只处理国内版账号。
2. 但单账号接口 `POST /panel/api/accounts/{uid}/checkin`（`panel.accountCheckin`）并没有
   跳过国际版；上游的 `DailyCheckin` 对国际版实际可用，会正常记 `checkin_done`、发积分
   并刷新额度。
3. 运行日志同样印证：自动签到和手动“全部签到”只有国内版账号的签到记录，国际版没有任何
   尝试；国际版单账号签到则成功并各 +25 积分。

### 修复方式（网关侧补全，不改 wb2api.exe）

新增 `app\lib\wb-intl-checkin.js`，并修改 `app\wb-router.js`、`app\proxy.js`：

1. **手动“全部签到”补全**
   - 网关原生入口 `POST /wb/api/checkin_all` 与完整面板入口 `POST /panel/api/checkin_all`
     在原有 wb2api 触发成功后（HTTP 成功响应已返回后），网关再异步补调国际版账号的
     单账号签到接口。
   - 只处理 `realm=global`、`checkin_done` 不是 `true` 的账号；`disabled` 账号默认跳过，
     只有 wb2api 配置 `schedule.include_disabled_in_tasks=true` 时才纳入（与国内版语义一致）；
     冷却中的账号照常尝试（签到的目的之一就是解冻 / 恢复）。
   - 企业账号（单账号接口返回 `enterprise=true` 或“企业账号无签到体系”）记为跳过，
     并在当前进程内记住，不再反复尝试。
2. **自动签到补全**
   - 网关启动后运行一个轻量检查器（默认每 20 秒轮询一次，仅当检测到 `wb2api.exe` 时工作；
     Docker 无该文件时自动跳过）。
   - 读取 `data\wb\config.json` 的 `schedule.checkin_enabled`、`schedule.checkin_hours`、
     `schedule.include_disabled_in_tasks`。
   - `checkin_enabled=false` 时不自动补签（手动“全部签到”仍可触发）。
   - 在当天最新一个已到达的签到时段之后，若国际版账号仍未签到，则补调单账号签到接口；
     启动时已过时段也会补做。
   - 同一时段每个账号最多尝试一次；失败留到下一个签到时段重试；跨天 / 新增时段自动重新计算。
3. **日志可见**
   - 补签结果以 `[国际版补签]` 开头写入网关日志缓冲，并合并进 `GET /wb/api/logs` 与
     `GET /panel/api/logs`（按时间升序）。
   - 同时追加到 `data\wb\intl-checkin.log`（512 KB 轮换为 `.1`）。日志只包含时间、
     账号昵称 / uid 前 8 位、结果与积分，不包含 token、Cookie 或 api_key。
4. **不重复处理**
   - 模块内用串行队列避免手动 / 自动两次补签并发；自动 tick 在已有补签执行时直接跳过本轮。
   - wb2api 的国内版流程完全保留不变，本模块只补国际版。

## 二、为什么其他批量 / 自动任务没有改

对照 wb2api 上游源码核对结果：

| 任务 | 国际版是否覆盖 | 处理 |
|---|---|---|
| 自动签到 / 全部签到 | 否（显式跳过 global） | **本版网关侧补全** |
| 活跃上报 `RunActivityNow` / `activity_all` | 是 | 不改 |
| token 保活 `RunKeepaliveNow` / `keepalive_all` | 是 | 不改 |
| 余额刷新 `RunBalanceRefreshNow` / `balance_all` | 是 | 不改 |
| 手动 / 自动补偿 | 查询与领取循环覆盖全部账号；国际版当前无补偿活动 | 不改 |
| 猫猫旅行 `RunTravelNow` / `travel_all` | 否（国际版无对应任务体系） | 上游不支持，不硬补 |
| 夜猫子 `RunBlackcatNow` | 否 | 上游不支持，不硬补 |
| 连登兑换 / 抽奖 `RunStreakBonusNow` | 否 | 上游不支持，不硬补 |
| 成长任务队列 / 任务补领清扫 | 否（国际版任务列表是另一套引导任务） | 上游不支持，不硬补 |

结论：国际版有签到体系但 wb2api 的批量 / 自动签到漏接；其余国内个人版成长类任务在国际版
没有对应体系，属于产品范围差异，不是网关漏调。本版不强行对这些任务发上游请求。

## 三、测试与验证

- 语法检查：`node --check` 对 `wb-intl-checkin.js`、`wb-router.js`、`proxy.js` 均通过。
- 模块离线测试：28 项断言全部通过（时点判定、手动只补未签到的国际版、已签 / 禁用跳过、
  冷却参与、企业号只试一次、include_disabled 配置、自动时段门控、启动晚补做、同段只试一次、
  失败下段重试、跨天重试、禁用开关、并发互斥、面板缺失跳过、日志格式）。
- 路由离线测试：23 项断言全部通过（两个 `checkin_all` 入口成功后触发、失败不触发、
  GET 不触发、其他接口原样转发、日志合并升序、失败回落）。
- 重启幂等离线测试：7 项断言通过（独立子进程模拟重启：首次 09:00 自动补签两号各 +25；
  重启后同一时段不再发任何 POST、积分不变、日志不增加；再次重启仍幂等）。
- 沙箱内集成冒烟：网关进程可正常启动，`/usage/api/health` 200、`/wb/` 200；沙箱内由 Node
  拉起 `wb2api.exe` 被环境拒绝（`spawn EPERM`），因此端到端在真实 Windows 环境验证。
- 真实环境幂等探针：国际版单账号签到 `POST` 返回 HTTP 200、`checkin_done=true`，对已签到
  账号返回上游 10001“今天已签到”，积分不变，响应形状与模块预期一致。
- **真实环境自动补签验证（2026-12-24 09:00 窗口，已通过）**：实际运行的网关自动补签两个
  国际版账号。`data\wb\intl-checkin.log` 记录（UTC）：
  `01:00:02.571Z` 开始补签 2 个 → `01:00:03.563Z`、`01:00:04.442Z` 两条 `签到成功` →
  `01:00:04.443Z` 补签结束“成功 2，跳过 0，失败 0”。`/wb/api/logs` 合并结果一致；
  `/wb/api/overview` 显示两个国际版账号 `checkin_done=true`、`credits=50`、`credits_total=545`
  （较前一日 25/545 各 +25），未禁用、未冷却。

## 四、四个包怎么选

| 包 | 内容 | 适合 |
|---|---|---|
| `llm-gateway-v22.0.1-windows-x64-portable.zip` | Windows 全量版：内置 Node 运行时和 `wb2api.exe`，解压双击 `start-gateway.bat` 就能跑 | 自己用、需要 WorkBuddy 账号池 |
| `llm-gateway-v22.0.1-windows-x64-lite.zip` | Windows 精简版：与全量版只差 `wb2api.exe` | 公开发布、不需要账号池 |
| `llm-gateway-v22.0.1-docker.zip` | Docker 部署版：`docker compose up -d --build`，或双击 `start-docker.bat` | 服务器 / NAS 部署 |
| `llm-gateway-repo-v22.0.1.zip` | 源码包：`app/`、`scripts/`、Dockerfile、compose、示例配置、README、MIT LICENSE；不含 exe 与运行数据 | 开发、改代码、GitHub 仓库 |

## 五、安装、升级与回滚

**Windows 全量版 / 精简版**

1. 解压到本地英文路径，例如 `D:\llm-gateway`
2. 双击 `start-gateway.bat`，窗口保持打开就是服务在跑
3. 浏览器访问 `http://127.0.0.1:8999`
4. 旧版升级：先停旧网关（`stop-gateway.bat`），把旧目录的 `data\` 整个复制到新目录，
   再启动新目录的 `start-gateway.bat`；不要覆盖新目录的 `app\`、`runtime\`

**Docker 部署版**

```
docker compose up -d --build
```

或双击 `start-docker.bat`（Windows）/ 执行 `./start-docker.sh`（Linux、macOS）。
镜像标签 `llm-gateway:v22.0.1`。

**源码包**

```
cp gateway.env gateway.local.env
node app/proxy.js
```

**回滚**：停掉新网关 / 新容器，重新启动旧版本目录或旧镜像即可；旧目录与 `data\` 不受影响。

## 六、已知限制

- `wb2api.exe` 上游已停维护，若对方接口变更，该组上游会失效；其余上游不受影响
- 精简版不含 `wb2api.exe`，对应的 workbuddy2api 上游不可用；按 `runtime\README-missing-wb2api.txt` 自行补入
- 国际版没有国内个人版的猫猫旅行、夜猫子、连登兑换、成长任务与任务补领清扫体系
- 冷却中的国际版账号仍会尝试签到（与 wb2api 国内版语义一致）；企业账号不做签到
- 流式请求一旦上游返回 200 并开始输出，当次请求无法换号
- 同时运行两个网关实例会互相覆盖 `config.json`
- Windows 包仅 x64，需要 Windows 10 / 11
- Docker 包要求本机已安装 Docker 与 Compose v2；本版 Docker 包随 Windows 同源出包，未单独部署验证
- 端口默认 8999，被占用时改 `gateway.env` 的 `PORT`

## 七、第三方依赖与许可

- **Node.js**（`runtime/node.exe`）：MIT，来源 https://nodejs.org ，许可证全文见 `runtime\LICENSE-node.txt`
- **workbuddy2api-panel**（`runtime/wb2api.exe`，仅全量版）：MIT，来源
  https://github.com/linguo2625469/workbuddy2api-panel ；本地编译版基于 commit `73a7560`，
  修复内容与 diff 见 `docs\WB2API-PATCH.md`；原作者声明禁止二次打包，公开发布请用精简版
- 程序本体无 npm 依赖，`app\` 全部使用 Node 标准库
- 详细声明见包内 `THIRD-PARTY-NOTICES.txt`

本包自身代码：MIT License，Copyright (c) 2026 Zylas (ZylasZylasin)。

## 八、关于作者

- 作者：Zylas
- GitHub：https://github.com/ZylasZylasin
- 个人站：https://www.zzoppi.top
- 联系：zylas.zzoppi@outlook.com
