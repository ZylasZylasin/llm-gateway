#!/usr/bin/env node
/**
 * LLM 算力指挥中心 · 网关（P1）
 * ------------------------------------------------------------------
 * 一个常驻的本地网关：多上游路由 + 流式转发 + 请求观测 + SSE 推送 + 静态托管
 *
 * 环境变量：
 *   PORT=8999
 *   TARGETS=local=http://127.0.0.1:8000|http://127.0.0.1:8001,deepseek=https://api.deepseek.com
 *   PROBE_INTERVAL=15          上游探活间隔（秒）
 *   LOG_RETENTION_DAYS=7       请求日志保留天数
 *   LOG_MAX_MEMORY=500         内存中保留的条数
 *   DATA_DIR=./data            数据目录（upstreams.json / requests-*.jsonl）
 *   SECRET_FILE=/run/secrets/llm   密钥文件（挂载进来）；配置后 Key 以 AES-256-GCM 存储
 *   QUEUE_WAIT_MS=8000         并发满时单个请求最长排队时间
 *   QUEUE_MAX=8                等待队列长度上限，超过直接 429
 *
 * 路由：
 *   /local/v1/chat/completions   → 名为 local 的上游
 *   /v1/chat/completions         → 第一个上游（兼容旧用法）
 *
 * 首次启动会用 TARGETS 生成 data/upstreams.json，之后以该文件为准（可在页面里改）。
 * ------------------------------------------------------------------
 */

'use strict';

const http = require('http');
const https = require('https');
const netSocket = require('net');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { StringDecoder } = require('string_decoder');
const crypto = require('crypto');

// P2 隐私检测引擎（规则层，纯函数）
const { detect, sessionKeyFor, maskText, RULES } = require('./lib/privacy');
const tts = require('./lib/tts-dashscope');
const asr = require('./lib/asr-dashscope');
// 出站网络：DNS 缓存/超时 + 建连超时（防 DNS 挂死导致请求卡满 120s）
const net = require('./lib/net');
// 上游错误体五花八门（MiniMax 用 base_resp.status_msg），统一抠出一句人话
const { upstreamErrorText } = require('./lib/upstream-error');
// 协议转译：Anthropic Messages / Google Gemini generateContent → OpenAI Chat Completions
const protoAdapt = require('./lib/proto-adapt');
const endpointCaps = require('./lib/endpoint-capabilities');
const realtimeProxy = require('./lib/realtime-proxy');

// 用量面板（合并自独立项目，挂载在 /usage）
//
// 这里原来是一次性 require + 一个只打一行日志的 catch。后果很坏：
// 只要有一处加载失败（文件没补齐、旧版 store 缺新函数、/data 不可写），
// usageHandler 就永久是 null，请求落到下面的静态服务，回一句
// 「404 Not Found: /usage/」——看起来像前端文件丢了，实际是后端没起来。
// 现在改成「懒加载 + 记住失败原因」，并且把原因直接显示在 /usage/ 上。
let usageHandler = null;
let usageLoadError = null;
let usageLoadAt = 0;
let getBalanceGate = () => ({});

function loadUsageRouter(force) {
  if (usageHandler) return usageHandler;
  const now = Date.now();
  // 失败后 5 秒内不重复尝试：避免每个请求都把 require 重跑一遍
  if (!force && usageLoadAt && now - usageLoadAt < 5000) return null;
  usageLoadAt = now;
  try {
    const usageRouter = require('./usage-router');
    if (typeof usageRouter.getBalanceGate === 'function') getBalanceGate = usageRouter.getBalanceGate;
    usageHandler = usageRouter.createRouter({
      getUpstreams: () => upstreams.map((u) => ({
        name: u.name,
        kind: u.kind || 'local',
        key: u.key || '',
        urls: u.candidates.map((c) => c.url),
      })),
      // 用函数取值：DATA_DIR 在下方才初始化，这里立即求值会踩 TDZ
      getDataDir: () => DATA_DIR,
    });
    usageLoadError = null;
    if (force) console.log('[usage] 用量面板已挂载：/usage/');
  } catch (e) {
    usageLoadError = e;
    console.error('[usage] 用量面板加载失败：' + ((e && e.stack) || e));
  }
  return usageHandler;
}

/* ============================================================
 * 配置
 * ============================================================ */
const PORT = parseInt(process.env.PORT || '8999', 10);
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PROBE_INTERVAL = Math.max(5, parseInt(process.env.PROBE_INTERVAL || '15', 10)) * 1000;
const LOG_RETENTION_DAYS = Math.max(1, parseInt(process.env.LOG_RETENTION_DAYS || '7', 10));
const LOG_MAX_MEMORY = Math.max(50, parseInt(process.env.LOG_MAX_MEMORY || '500', 10));
// 为「隐私检测 / 模型名提取」保留的请求体副本上限（字节）。
// 默认 4MB，覆盖 1080x2400 截图 base64 后约 620KB 的大头；超出部分只转发不留副本。
// 注意：这是「副本上限」，不是「请求体上限」——任何大小的请求都应正常转发。
const BODY_INSPECT_MAX = Math.max(262144, parseInt(process.env.BODY_INSPECT_MAX || '4194304', 10) || 0);
// 隐私扫描的文本上限（字符）。超出部分不参与正则匹配，只保留头尾。
// 目的是防止几 MB 的粘贴文本让正则扫上百毫秒、把事件循环卡住（并发请求一起等）。
const PRIVACY_SCAN_MAX = Math.max(4096, parseInt(process.env.PRIVACY_SCAN_MAX || '65536', 10) || 0);
// 余额熔断快照有效期：超过该时长未刷新则放行（避免余额接口长期故障导致永久锁死）
// 默认 30 分钟；可用 BALANCE_GATE_TTL_MS 调整
const BALANCE_GATE_TTL_MS = Math.max(60000, parseInt(process.env.BALANCE_GATE_TTL_MS || '1800000', 10) || 0);
// 请求/响应正文采集上限（字符），0 = 关闭。落盘前统一 maskText 脱敏。
// 用于监控页「详情」查看完整对话；默认 8000 字，够看一轮多模态文本。
const CONTENT_CAPTURE_MAX = Math.max(0, parseInt(process.env.CONTENT_CAPTURE_MAX || '8000', 10) || 0);
const TARGETS_ENV = process.env.TARGETS || 'local=http://127.0.0.1:8000';

// 两端共用同一份 app/，提示文案按运行平台切换：
// 否则 Docker 用户会看到「双击 start-gateway.bat」，Windows 用户会看到 docker 命令。
const IS_WIN = process.platform === 'win32';
const HINT_RESTART = IS_WIN
  ? '重新双击 start-gateway.bat'
  : '重启容器（docker compose restart）';

/* ============================================================
 * 自检
 * 部署在 NAS 上，日志很难看（要 SSH 或翻容器日志）。所以：
 *   - 启动时把「目录里缺哪些文件」直接打到日志；
 *   - 运行中随时开 /__diag 看同一份清单 + 面板加载失败原因。
 * 这比让用户对着 404 猜文件丢没丢快得多。
 * ============================================================ */
const REQUIRED_FILES = [
  'llm-bench.html', 'proxy.js', 'usage-router.js',
  'lib/store.js', 'lib/providers.js', 'lib/alert.js', 'lib/mailer.js',
  'lib/http.js', 'lib/net.js', 'lib/upstream-error.js', 'lib/privacy.js',
  'lib/tcloud.js', 'lib/asr-dashscope.js', 'lib/tts-dashscope.js', 'lib/settings-center.js',
  'lib/proxy-agent.js', 'lib/clash.js',
  'usage/index.html', 'usage/app.js', 'usage/styles.css',
  'usage/manifest.webmanifest', 'usage/icon.svg',
];

function checkAppFiles() {
  return REQUIRED_FILES.map((rel) => {
    const p = path.join(ROOT, rel);
    try {
      const st = fs.statSync(p);
      return { rel, ok: st.size > 0, size: st.size };
    } catch (e) {
      return { rel, ok: false, size: 0, err: (e && e.code) || 'ERR' };
    }
  });
}

function selfCheck(log) {
  const files = checkAppFiles();
  const bad = files.filter((f) => !f.ok);
  if (log && bad.length) {
    console.warn('[selfcheck] 代码目录不完整，缺 ' + bad.length + ' 个文件（用量面板会直接打不开）：');
    bad.forEach((f) => console.warn('[selfcheck]   缺 ' + f.rel + (f.err ? '  (' + f.err + ')' : '')));
    console.warn('[selfcheck] 把完整的 app 目录补齐后' + HINT_RESTART + '即可；浏览器开 /__diag 可复查');
  } else if (log) {
    console.log('[selfcheck] 代码目录完整（' + files.length + ' 个文件）');
  }
  return files;
}

// 启动即挂载面板并自检；失败不再静默，日志里会写清缺哪个文件
loadUsageRouter(true);
selfCheck(true);
const SECRET_FILE = process.env.SECRET_FILE || '';
const QUEUE_WAIT_MS = Math.max(0, parseInt(process.env.QUEUE_WAIT_MS || '8000', 10));
const QUEUE_MAX = Math.max(1, parseInt(process.env.QUEUE_MAX || '8', 10));
// 上游空闲超时：已建连后多久没有新数据算卡死（流式生成期间数据持续流动，不会触发）
const UPSTREAM_IDLE_MS = Math.max(10000, parseInt(process.env.UPSTREAM_IDLE_MS || '120000', 10) || 0);

// v22.2.0 设置中心：白名单读写 gateway.env；代理两项支持热生效，其余运行参数重启后生效。
// 配置文件放在网关根目录（app 的上一级）；备份写到数据目录下的 settings-backups。
const settingsCenter = require('./lib/settings-center').createSettingsCenter({
  // Windows 包：gateway.env 在 app 的上一级；Docker compose 用 GATEWAY_ENV_FILE 指向挂载进容器的配置文件
  envFile: process.env.GATEWAY_ENV_FILE || path.join(ROOT, '..', 'gateway.env'),
  backupDir: path.join(DATA_DIR, 'settings-backups'),
});
const maskProxyUrl = require('./lib/settings-center').maskProxyUrl;
const clash = require('./lib/clash').createClash({ dataDir: DATA_DIR });

/* ============================================================
 * 进程级兜底：任何漏网异常都不允许带走整个网关
 * ------------------------------------------------------------
 * Node 15+ 的 unhandledRejection 默认等同于抛异常 → 进程退出。
 * 网关是所有客户端的单点，一个坏请求不能让它整体不可用。
 * 兜底后行为：记 crash.log + 控制台，进程继续服务；
 * 出问题的那个请求由它自己的 error 处理回 502/500。
 * ============================================================ */
let crashBytes = 0;
let crashAt = [];      // 记录崩溃时间点，用于「连续崩溃就放弃自愈」判定

function logCrash(kind, err) {
  const when = new Date().toISOString();
  const detail = (err && (err.stack || err.message)) || String(err);
  const line = '[' + when + '] ' + kind + ' ' + detail + '\n';
  console.error('[crash] ' + kind + '：' + ((err && err.message) || err));
  try {
    const file = path.join(DATA_DIR, 'crash.log');
    // 超过 1MB 就滚动一次，防止异常风暴写满磁盘
    if (crashBytes > 1048576) {
      try { fs.renameSync(file, file + '.1'); } catch (e) { /* ignore */ }
      crashBytes = 0;
    }
    fs.appendFileSync(file, line);
    crashBytes += Buffer.byteLength(line);
  } catch (e) { /* 日志失败不影响服务 */ }

  // 偶发异常：吞掉继续服务。但如果 60 秒内连崩 5 次，说明进程状态已经不可信，
  // 主动退出交给 restart: unless-stopped 拉一个干净的起来，比带病运行好。
  if (kind === 'uncaughtException') {
    const now = Date.now();
    crashAt = crashAt.filter((t) => now - t < 60000);
    crashAt.push(now);
    if (crashAt.length >= 5) {
      console.error('[crash] 60 秒内已发生 ' + crashAt.length + ' 次未捕获异常，主动退出（'
        + (IS_WIN ? 'Windows 版没有自动重启，请' + HINT_RESTART : '容器会按 restart 策略自动拉起，也可 docker compose restart') + '）');
      process.exit(1);
    }
  }
}

process.on('uncaughtException', (err) => { logCrash('uncaughtException', err); });
process.on('unhandledRejection', (err) => { logCrash('unhandledRejection', err); });


// 连接复用：避免每个请求都重新握手（Docker NAT 下握手开销更明显）
// timeout 让池中空闲 socket 到点自动淘汰，减少「复用到半死连接 → 空等」的概率
// 出站代理（p01–p05）：只有显式设置了 OUTBOUND_PROXY 才走代理；默认关闭 = 全部直连。
const proxyAgentLib = require('./lib/proxy-agent');
let outboundProxy = null;
try { outboundProxy = proxyAgentLib.fromEnv(); } catch (e) { console.warn('[proxy] OUTBOUND_PROXY 无效：' + ((e && e.message) || e)); }
if (outboundProxy) console.log('[proxy] 出站代理已启用：' + outboundProxy.http.__proxy + '（HTTP CONNECT / SOCKS5 隧道）');
// v22.2.0：设置中心保存代理后立即写 process.env；这里每次取当前值（fromEnv 按地址缓存并自动重建），
// 所以不用重启就能让后续请求走上新代理 / 恢复直连。地址无效时按直连处理。
function currentOutboundProxy() {
  try { return proxyAgentLib.fromEnv(); } catch (e) { return null; }
}
// 直连 Agent（「强制直连」与未启用代理时用）
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000, timeout: UPSTREAM_IDLE_MS });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000, timeout: UPSTREAM_IDLE_MS });

// 每个上游用哪个 Agent（p04 默认策略 + p05 每上游覆盖）：
//   up.proxy = 'direct'        → 强制直连
//   up.proxy = 'global'        → 强制走全局 OUTBOUND_PROXY（v22.3.0；没配全局代理时直连）
//   up.proxy = 'custom'        → 用 up.proxyUrl 这条代理
//   up.proxy = 'default'/未填   → 跟随默认策略：没设 OUTBOUND_PROXY → 直连；
//                                 OUTBOUND_PROXY_SCOPE=all → 全部走 OUTBOUND_PROXY；
//                                 否则（默认 auto）→ 海外预设走代理，国内预设 / 自定义 / 未知上游直连。
const customProxyAgents = new Map();
function agentsFor(up) {
  const mode = String((up && up.proxy) || 'default').toLowerCase();
  if (mode === 'direct') return { http: httpAgent, https: httpsAgent };
  if (mode === 'global') {
    const opGlobal = currentOutboundProxy();
    return opGlobal ? { http: opGlobal.http, https: opGlobal.https } : { http: httpAgent, https: httpsAgent };
  }
  if (mode === 'custom') {
    const url = String((up && up.proxyUrl) || '').trim();
    if (url) {
      let pa = customProxyAgents.get(url);
      if (!pa) {
        try { pa = proxyAgentLib.createProxyAgents(url); customProxyAgents.set(url, pa); } catch (e) {
          console.warn('[proxy] 上游 ' + (up && up.name) + ' 的自定义代理无效：' + ((e && e.message) || e));
          pa = null;
        }
      }
      if (pa) return { http: pa.http, https: pa.https };
    }
    return { http: httpAgent, https: httpsAgent };   // 自定义代理没填或无效 → 直连（不静默借默认代理）
  }
  const op = currentOutboundProxy();
  if (!op) return { http: httpAgent, https: httpsAgent };
  if (String(process.env.OUTBOUND_PROXY_SCOPE || 'auto').toLowerCase() === 'all') return { http: op.http, https: op.https };
  return proxyAgentLib.isOverseasUpstream(up) ? { http: op.http, https: op.https } : { http: httpAgent, https: httpsAgent };
}

/* ============================================================
 * 密钥与加密
 * ============================================================ */
let SECRET = null;
let secretState = 'none';   // none | ok | missing | bad

// e04：凭据落盘加密统一走 lib/secret-box.js
//   v1: = SECRET_FILE 派生的密钥（原格式，兼容老数据）
//   v2: = 未配置 SECRET_FILE 时自动生成的本机密钥 data/.secret.key
const secretBox = require('./lib/secret-box');

function loadSecret() {
  const st = secretBox.init({ dataDir: DATA_DIR, secretFile: SECRET_FILE });
  SECRET = st.secret;
  secretState = st.secretState;
  if (secretState === 'none') {
    // 没有 SECRET_FILE：用本机密钥（首次加密时生成 .secret.key）
    secretState = secretBox.canEncrypt() ? 'local' : 'none';
  }
}

function encryptKey(plain) {
  if (!plain) return '';
  return secretBox.encrypt(plain);
}

function decryptKey(blob) {
  if (!blob) return '';
  return secretBox.decrypt(blob);
}

/* ============================================================
 * 上游
 * ============================================================ */
let upstreams = [];
let seq = 0;
const active = new Map();   // 在途请求 id → 开始时间
const waitQueue = [];       // 并发满时的等待队列 { up, cb, timer }
const rpmHits = new Map();  // 上游名 → 最近 60 秒的请求时间戳

function countActiveFor(name) {
  let n = 0;
  for (const t of active.values()) {
    if (!t.done && t.upstream === name) n++;
  }
  return n;
}

function rpmAllows(up) {
  const limit = (up.limit && up.limit.rpm) || 0;
  if (!limit) return { ok: true };
  const now = Date.now();
  let hits = rpmHits.get(up.name);
  if (!hits) { hits = []; rpmHits.set(up.name, hits); }
  while (hits.length && now - hits[0] > 60000) hits.shift();
  if (hits.length >= limit) {
    const wait = Math.max(1, Math.ceil((60000 - (now - hits[0])) / 1000));
    return { ok: false, retryAfter: Math.min(wait, 60) };
  }
  hits.push(now);
  return { ok: true };
}

function releaseSlot(name) {
  for (let i = 0; i < waitQueue.length; i++) {
    if (waitQueue[i].up === name) {
      const job = waitQueue.splice(i, 1)[0];
      clearTimeout(job.timer);
      job.cb(null);
      return;
    }
  }
}

function defaultLimit(kind) {
  return kind === 'cloud'
    ? { concurrent: 4, rpm: 60 }
    : { concurrent: 2, rpm: 0 };
}

function normLimit(raw, kind) {
  const d = defaultLimit(kind);
  const l = (raw && typeof raw === 'object') ? raw : {};
  const c = parseInt(l.concurrent, 10);
  const r = (l.rpm === 0 || l.rpm === '0') ? 0 : parseInt(l.rpm, 10);
  return {
    concurrent: Number.isFinite(c) ? Math.max(1, Math.min(64, c)) : d.concurrent,
    rpm: Number.isFinite(r) ? Math.max(0, Math.min(100000, r)) : d.rpm,
  };
}

/* 熔断转移配置：{ enabled, to, model }
   to     = 目标上游名（必须是已存在的另一条上游）
   model  = 转移时把请求体里的 model 换成它；留空表示不改（只适用于同名模型的两条上游）
   配置非法（没有 to / 指向自己）时直接丢弃，避免运行期反复判空。 */
function normFailover(f) {
  if (!f || typeof f !== 'object') return null;
  const to = String(f.to || '').trim();
  if (!to) return null;
  return {
    enabled: !!f.enabled,
    to,
    model: String(f.model || '').trim(),
  };
}

function parseTargets(str) {  return String(str).split(',').map((s) => s.trim()).filter(Boolean).map((seg) => {
    const i = seg.indexOf('=');
    const name = (i > 0 ? seg.slice(0, i) : seg).trim();
    const urls = (i > 0 ? seg.slice(i + 1) : '').split('|').map((u) => u.trim()).filter(Boolean);
    return {
      name: name || 'local',
      key: '',
      kind: 'local',
      limit: defaultLimit('local'),
      candidates: urls.map((u) => ({ url: u.replace(/\/+$/, ''), alive: true, latency: null, fails: 0 })),
    };
  }).filter((u) => u.candidates.length);
}

function loadUpstreams() {
  const file = path.join(DATA_DIR, 'upstreams.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Object.keys(raw).map((name) => {
      const v = raw[name] || {};
      const cands = Array.isArray(v.candidates) ? v.candidates : [];
      const kind = v.kind === 'cloud' ? 'cloud' : 'local';
      const keyEnc = v.keyEnc || '';
      // 密钥文件缺失时解密必然失败，保留密文本身，避免下次保存把它抹掉
      const broken = !!(keyEnc && !decryptKey(keyEnc));
      return {
        name,
        key: keyEnc ? decryptKey(keyEnc) : (v.key || ''),
        keyEnc: keyEnc,
        keyBroken: broken,
        kind,
        // 可选：显式指定适配器（如 tts: 'dashscope'），不填则按地址域名自动判断
        tts: v.tts || '',
        // 余额熔断后临时改投另一条上游；余额恢复后自动回切（每次请求实时判 gate）
        failover: normFailover(v.failover),
        limit: normLimit(v.limit, kind),
        // 出站代理覆盖（p05 / v22.3.0）：default 跟随默认策略 / direct 强制直连 / global 强制走全局代理 / custom 用 proxyUrl
        // 注意：读取磁盘时也必须认识 global，否则重启后「强制走全局代理」会悄悄退回 default。
        proxy: (v.proxy === 'direct' || v.proxy === 'custom' || v.proxy === 'global') ? v.proxy : 'default',
        proxyUrl: typeof v.proxyUrl === 'string' ? v.proxyUrl : '',
        candidates: cands.filter(Boolean).map((u) => ({
          url: String(u).replace(/\/+$/, ''), alive: true, latency: null, fails: 0,
        })),
      };
    }).filter((u) => u.candidates.length);
    if (list.length) { upstreams = list; return; }
  } catch (e) { /* 首次运行，无文件 */ }
  upstreams = parseTargets(TARGETS_ENV);
  saveUpstreams();
}

function saveUpstreams() {
  const obj = {};
  upstreams.forEach((u) => {
    const rec = {
      candidates: u.candidates.map((c) => c.url),
      kind: u.kind || 'local',
      limit: u.limit || defaultLimit(u.kind),
    };
    if (u.tts) rec.tts = u.tts;
    if (u.failover && u.failover.to) rec.failover = u.failover;
    if (u.proxy && u.proxy !== 'default') rec.proxy = u.proxy;
    if (u.proxyUrl) rec.proxyUrl = u.proxyUrl;
    if (u.keyBroken && u.keyEnc) {
      rec.keyEnc = u.keyEnc;            // 解不开就原样留着，别弄丢
    } else if (u.key) {
      const enc = encryptKey(u.key);
      if (enc) rec.keyEnc = enc;        // v1（SECRET_FILE）或 v2（本机密钥）
      else rec.key = u.key;             // 两种密钥都不可用时才退化为明文
    }
    obj[u.name] = rec;
  });
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'upstreams.json'), JSON.stringify(obj, null, 2), { mode: 0o600 });
  } catch (e) {
    console.error('[warn] upstreams.json 写入失败：' + e.message);
  }
}

function pickCandidate(u) {
  const alive = u.candidates.filter((c) => c.alive);
  const pool = alive.length ? alive : u.candidates;
  return pool.slice().sort((a, b) => {
    const la = a.latency === null ? 99999 : a.latency;
    const lb = b.latency === null ? 99999 : b.latency;
    return la - lb;
  })[0];
}

function probeOne(cand, up) {
  let base;
  try { base = new URL('/health', cand.url); } catch (e) { cand.alive = false; return; }
  const lib = base.protocol === 'https:' ? https : http;
  const t0 = Date.now();
  const ag = agentsFor(up);
  const req = lib.request({
    hostname: base.hostname,
    port: base.port || (base.protocol === 'https:' ? 443 : 80),
    path: base.pathname + base.search,
    method: 'GET',
    timeout: 8000,
    rejectUnauthorized: false,
    agent: base.protocol === 'https:' ? ag.https : ag.http,
    lookup: net.lookup,
  }, (res) => {
    res.resume();
    cand.latency = Date.now() - t0;
    // 5xx 视为不可用；404/401 说明主机可达，算存活
    cand.alive = res.statusCode < 500;
    if (cand.alive) cand.fails = 0;
  });
  req.on('timeout', () => { cand.alive = false; req.destroy(); });
  req.on('error', () => { cand.alive = false; cand.fails = (cand.fails || 0) + 1; });
  net.guardConnect(req, { host: base.hostname });
  req.end();
}

function probeAll() {
  upstreams.forEach((u) => u.candidates.forEach((c) => probeOne(c, u)));
}

/* ============================================================
 * 请求日志
 * ============================================================ */
let logBuffer = [];
const sseClients = new Set();
const PRIVACY_FB_FILE = path.join(DATA_DIR, 'privacy-feedback.jsonl');

function findRecord(id) {
  for (let i = logBuffer.length - 1; i >= 0; i--) {
    if (logBuffer[i].id === id) return logBuffer[i];
  }
  return null;
}

function appendPrivacyFb(rec) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFile(PRIVACY_FB_FILE, JSON.stringify(rec) + '\n', () => {});
  } catch (e) { /* 落盘失败不影响主流程 */ }
}

function todayFile() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return path.join(DATA_DIR, 'requests-' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '.jsonl');
}

function appendLog(rec) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFile(todayFile(), JSON.stringify(rec) + '\n', () => {});
  } catch (e) { /* 落盘失败不影响转发 */ }
}

/* 今日请求总数（自然日，按落盘文件计行）。
   为什么不用前端拿到的记录数：内存环形缓冲只留 LOG_MAX_MEMORY 条、
   SSE hello 曾经只发最近 60 条，导致刷新后「今日请求」永远停在 60。
   这里维护一个与文件一致的独立计数，跨天自动归零重数。 */
let dayFile = '';
let dayCount = 0;

function countLines(file) {
  try {
    const s = fs.readFileSync(file, 'utf8');
    if (!s) return 0;
    let n = 0;
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
    if (s.charCodeAt(s.length - 1) !== 10) n++;
    return n;
  } catch (e) { return 0; }
}

function initDayCount() {
  dayFile = todayFile();
  dayCount = countLines(dayFile);
}

function bumpDayCount() {
  const f = todayFile();
  if (f !== dayFile) { dayFile = f; dayCount = countLines(f); }
  dayCount++;
}

function loadRecentLogs() {
  try {
    const files = fs.readdirSync(DATA_DIR)
      .filter((f) => /^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort().slice(-2);
    const out = [];
    files.forEach((f) => {
      const lines = fs.readFileSync(path.join(DATA_DIR, f), 'utf8').split('\n').filter(Boolean);
      lines.slice(-LOG_MAX_MEMORY).forEach((l) => {
        try { out.push(JSON.parse(l)); } catch (e) { /* 跳过坏行 */ }
      });
    });
    return out.slice(-LOG_MAX_MEMORY);
  } catch (e) { return []; }
}

function cleanupLogs() {
  try {
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 86400000;
    fs.readdirSync(DATA_DIR).forEach((f) => {
      const m = f.match(/^requests-(\d{4}-\d{2}-\d{2})\.jsonl$/);
      if (m && new Date(m[1]).getTime() < cutoff) {
        try { fs.unlinkSync(path.join(DATA_DIR, f)); } catch (e) { /* ignore */ }
      }
    });
  } catch (e) { /* ignore */ }
}

function broadcast(ev) {
  const payload = 'data: ' + JSON.stringify(ev) + '\n\n';
  for (const res of sseClients) {
    try { res.write(payload); } catch (e) { sseClients.delete(res); }
  }
}

function record(rec) {
  logBuffer.push(rec);
  if (logBuffer.length > LOG_MAX_MEMORY) logBuffer.shift();
  appendLog(rec);
  bumpDayCount();
  broadcast(Object.assign({ type: 'req' }, rec));
}

/* ============================================================
 * 实时进度推送（进行中的请求）
 * ============================================================ */
function buildLiveItems() {
  const now = Date.now();
  const items = [];
  for (const t of active.values()) {
    if (t.done) continue;
    let tps = 0;
    if (t.ttft !== null && t.lastTokenAt) {
      const genMs = Math.max(t.lastTokenAt - t.t - t.ttft, 1);
      // 样本太小时算出来会虚高（首个 token 能到 200+ t/s），
      // 至少 300ms 且 3 个 token 才给读数
      if (genMs >= 300 && t.tokens >= 3) tps = t.tokens / (genMs / 1000);
    }
    items.push({
      id: t.id,
      upstream: t.upstream,
      model: t.model,
      tool: t.tool || '',
      tokens: t.tokens,
      ttft: t.ttft,
      elapsed: now - t.t,
      tps: Math.round(tps * 10) / 10,
      promptPreview: t.promptPreview,
      status: t.status,
    });
  }
  return items;
}

/** 主动推一次（请求进入、首字到达时调用，不必等周期） */
function pushLive() {
  const items = buildLiveItems();
  if (items.length) broadcast({ type: 'live', items });
}

setInterval(pushLive, 200);

/* ============================================================
 * 工具
 * ============================================================ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function lowerHeaders(h) {
  const out = {};
  Object.keys(h).forEach((k) => { out[k.toLowerCase()] = h[k]; });
  return out;
}

function shortText(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) : t;
}

/** 保留换行地截断正文，用于详情查看 */
function capText(s, max) {
  const t = String(s || '');
  if (!max || t.length <= max) return t;
  return t.slice(0, max) + '\n…（已截断，共 ' + t.length + ' 字）';
}

/**
 * DeepSeek 的网页搜索 / 抓取（POST /v1/tools/search、/v1/tools/fetch）。
 *
 * 这两个不是 chat：请求里没有 model，响应里没有 choices 和 usage.tokens，
 * 计费按「成功请求次数」而不是 token。网关本来就是纯透传，能转发；
 * 但监控页原来会显示「(未指定模型) / 0 TOK / 0.0 TPS」，
 * 看着像请求没生效。这里识别出来，改成单独标注与统计（结果条数 / 正文字数）。
 */
function toolEndpoint(p) {
  const s = String(p || '').split('?')[0];
  if (/\/tools\/search\/?$/.test(s)) return 'search';
  if (/\/tools\/fetch\/?$/.test(s)) return 'fetch';
  return '';
}

/**
 * 语音端点识别（TTS / STT / 音乐 / 音色克隆）。
 *
 * 原来只认 `/audio/`，漏掉了 MiniMax 的原生语音接口——`/v1/t2a_v2` 才是它真正的
 * 合成端点（OpenAI 兼容口没有 /audio/speech）。漏判的后果不只是少一个标签：
 *   · t2a_v2 成功时返回 `data.audio`（hex 音频），没有 choices，页面显示「(无内容)」
 *   · 失败时 MiniMax 仍回 **HTTP 200**，把错误塞在 `base_resp.status_code`，
 *     于是 4 次重试在页面上全是绿色 200 + 0 TOK，看不出哪一步不对
 */
function audioEndpoint(p) {
  const s = String(p || '').split('?')[0];
  if (/\/audio\/(transcriptions|translations)\/?$/.test(s)) return 'stt';
  if (/\/audio\/speech\/?$/.test(s)) return 'tts';
  // MiniMax 原生：同步/异步语音合成、音乐生成、音色克隆与设计
  if (/\/t2a(_async)?(_v2)?\/?$/.test(s)) return 'tts';
  if (/\/music_generation\/?$/.test(s)) return 'music';
  if (/\/voice_(clone|design)\/?$/.test(s)) return 'voice';
  return '';
}

const AUDIO_LABEL = { tts: '语音合成', stt: '语音识别', music: '音乐生成', voice: '音色处理' };

/**
 * 把「HTTP 200 但业务失败」认出来。
 *
 * MiniMax 全系接口都用 `{ base_resp: { status_code, status_msg } }` 表达业务结果，
 * 失败时 HTTP 状态码依然是 200。只看 HTTP 会把「Key 无效 / 限流 / 参数错」当成成功，
 * 监控里就是一片绿色 200 + 0 输出。
 */
function bizFailure(j) {
  if (!j || typeof j !== 'object') return null;
  const br = j.base_resp || j.baseResp;
  if (!br) return null;
  const code = Number(br.status_code == null ? br.statusCode : br.status_code);
  if (!Number.isFinite(code) || code === 0) return null;
  return { code, msg: String(br.status_msg || br.statusMsg || '').trim() };
}

/** MiniMax 业务码 → 人话（只列最常见的几个，其余原样带出） */
function bizHint(code) {
  const m = {
    1002: '触发限流（并发或 QPS 超了，稍后重试）',
    1004: '鉴权失败（Key 不对，或与所选站点不匹配：国内站 minimaxi.com / 国际站 minimax.io）',
    1008: '余额不足（充值后再试）',
    1013: '请求参数不合法（音色 ID、文本长度、模型名等）',
    2013: '输入格式错误（多为 JSON 字段名写错）',
  };
  return m[code] || ('业务码 ' + code);
}

/**
 * 搜索/抓取失败时，把状态码翻译成人话。
 *
 * 这两个端点失败时上游经常只给一个状态码、响应体是空的（尤其是被目标站拒的情况），
 * 页面上就只剩一个红色方块，完全看不出该改什么。这里按文档语义补齐：
 *   - 429：每账号 5 QPS（所有 Key 合计），并发批量抓取时必踩
 *   - 403：目标站拒绝（要登录 / 有反爬），不是 Key 的问题
 *   - 404：搜索是「该地址没实现这两个端点」，抓取是「目标页不存在」
 *   - 5xx：DeepSeek 侧或目标站侧异常，可重试
 */
function toolFailHint(tool, status) {
  const what = tool === 'search' ? '搜索' : '抓取';
  if (status === 401) return '上游 401：Key 无效，或这把 Key 没开通' + what;
  if (status === 402) return '上游 402：账号余额/额度不足';
  if (status === 403) {
    return tool === 'fetch'
      ? '上游 403：目标站拒绝抓取（多数是需要登录或开了反爬，换公开页面再试）'
      : '上游 403：账号被风控或没有搜索权限';
  }
  if (status === 404) {
    return tool === 'fetch'
      ? '上游 404：目标页不存在，或被目标站拒绝'
      : '上游 404：该地址不支持搜索/抓取（中转站多数没实现），请换成 api.deepseek.com 官方地址';
  }
  if (status === 429) {
    return '上游 429：' + what + '每个账号每秒最多 5 次（所有 Key 合计），批量调用要排队';
  }
  if (status === 400) {
    return '上游 400：请求参数不合法（' + (tool === 'fetch' ? 'URL 格式' : 'query 长度/内容') + '）';
  }
  if (status >= 500) return '上游 ' + status + '：' + what + '服务异常，稍后重试';
  return '上游返回 ' + status + '，没有响应体';
}


/**
 * 隐私扫描前的文本截断：保留头 3/4 + 尾 1/4。
 * 头尾都留是因为敏感信息既可能出现在开头的自我介绍，也可能在结尾的追问里。
 * 返回值的长度即判定是否被截断的依据。
 */
function capForScan(s) {
  const t = String(s || '');
  if (!PRIVACY_SCAN_MAX || t.length <= PRIVACY_SCAN_MAX) return t;
  const head = Math.floor(PRIVACY_SCAN_MAX * 0.75);
  const tail = PRIVACY_SCAN_MAX - head;
  return t.slice(0, head) + '\n…（中间已省略）…\n' + t.slice(-tail);
}

/* 把消息数组拆成「当前消息」和「历史」，并取出首条/末条 user 文本。
   current  = 最后一条 user 及其之后所有消息（含 assistant / tool 结果，里面可能有密钥）
   history  = 其余全部（只跑 A/B 强规则，C/D 弱信号在历史里无判定价值）
   firstUser/lastUser 用于会话指纹与摘要脱敏 */
function msgText(m) {
  if (!m || m.role === 'system') return '';
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    // 多模态：content 是 [{type:'text',text:...}, {type:'image_url',...}]，只取文本段
    return c.map((p) => (p && p.type === 'text' && typeof p.text === 'string') ? p.text : '').join('');
  }
  return '';
}

function extractText(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  let lastUser = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i] && msgs[i].role === 'user') { lastUser = i; break; }
  }
  if (lastUser < 0) {
    const all = msgs.map(msgText).join('\n');
    return { current: '', history: all, firstUser: '', lastUser: '' };
  }
  let firstUser = 0;
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i] && msgs[i].role === 'user') { firstUser = i; break; }
  }
  return {
    current: msgs.slice(lastUser).map(msgText).join('\n'),
    history: msgs.slice(0, lastUser).map(msgText).join('\n'),
    firstUser: msgText(msgs[firstUser]),
    lastUser: msgText(msgs[lastUser]),
  };
}

/* ============================================================
 * 监控接口
 * ============================================================ */
function handleMonitor(req, res, u) {
  const p = u.pathname;

  // 上游卡片要标「已熔断」：这里把 gate 结论一起发下去，
  // 免得用户只在上游管理页看到「在线」，实际请求全被 402 拦住。
  const gateOf = (name) => {
    let g = null;
    try { g = (getBalanceGate() || {})[name]; } catch (e) { g = null; }
    if (!g || !g.blocked) return null;
    if (Date.now() - (g.at || 0) > BALANCE_GATE_TTL_MS) return null;
    return {
      blocked: true,
      remaining: g.remaining,
      threshold: g.threshold,
      warnThreshold: g.warnThreshold,
      unit: g.unit || '',
      estimated: !!g.estimated,
      at: g.at,
      accountName: g.name || '',
    };
  };

  // p08/p09：出站代理状态（前端用来提示「海外上游但代理未开」）
  if (p === '/__monitor/proxy') {
    const rt = settingsCenter.runtimeProxy();
    return sendJson(res, 200, {
      enabled: !!rt.enabled,
      scope: String(process.env.OUTBOUND_PROXY_SCOPE || 'auto').toLowerCase(),
      // 兼容旧字段：proxy 仍是 host:port（日志安全）；display 是保留路径/查询结构的全掩码显示。
      proxy: rt.display || '',
      display: rt.displayFull || rt.display || '',
      invalid: !!rt.invalid,
      configured: !!rt.configured,
    });
  }

  // v22.3.0：真实拨测出站代理（HTTP / HTTPS / SOCKS5 隧道握手），不再只看 URL 能否解析。
  // 测试输入可以是尚未保存的地址；body 为空则测试当前已生效的 OUTBOUND_PROXY。
  // 返回/日志都不含原始地址、账号、密码或 token。
  if (p === '/__monitor/proxy/test' && req.method === 'POST') {
    collectBody(req, 64 * 1024).then((buf) => {
      let body = {};
      try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (_) { return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); }
      const input = String((body && body.proxyUrl) || '').trim();
      if (input.indexOf('***') >= 0) return sendJson(res, 400, { ok: false, error: '测试需要填写完整地址（页面上的 *** 是掩码，不能直接提交）' });
      const raw = input || String(process.env.OUTBOUND_PROXY || '').trim();
      if (!raw) return sendJson(res, 400, { ok: false, error: '尚未填写或保存代理地址' });
      try {
        proxyAgentLib.parseProxyUrl(raw);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e && e.message) || '代理地址不合法') });
      }
      const display = maskProxyUrl(raw).display;
      proxyAgentLib.testProxyConnection(raw, { timeoutMs: 5000 }).then((r) => {
        sendJson(res, 200, Object.assign({ display: display }, r));
      }).catch((e) => sendJson(res, 200, { ok: false, display: display, error: String((e && e.message) || '测试失败') }));
    }).catch(() => sendJson(res, 400, { ok: false, error: '读取请求体失败' }));
    return;
  }

  // v22.3.0：独立出口中继（scripts/outbound-relay.js）只读状态，供设置中心说明与引导。
  if (p === '/__monitor/relay') {
    const relayHost = String(process.env.OUTBOUND_RELAY_HOST || '127.0.0.1').trim();
    const relayPort = parseInt(process.env.OUTBOUND_RELAY_PORT || '19080', 10) || 19080;
    let pointsHere = false;
    try {
      const eu = new URL(String(process.env.OUTBOUND_PROXY || '').trim());
      pointsHere = (eu.hostname === relayHost || eu.hostname === 'localhost' || relayHost === '0.0.0.0') && Number(eu.port || (eu.protocol === 'https:' ? 443 : 80)) === relayPort;
    } catch (_) { /* ignore */ }
    const started = Date.now();
    const done = (running, detail) => sendJson(res, 200, {
      ok: true, running: running, host: relayHost, port: relayPort,
      address: 'http://' + relayHost + ':' + relayPort,
      usedByGlobalProxy: pointsHere, ms: Date.now() - started,
      note: detail || '',
    });
    let settled = false;
    const finish = (running, detail) => { if (settled) return; settled = true; done(running, detail); };
    const sock = netSocket.connect({ host: relayHost, port: relayPort });
    sock.setTimeout(900, () => { try { sock.destroy(); } catch (_) { /* ignore */ } finish(false, '连接超时'); });
    sock.once('connect', () => { try { sock.destroy(); } catch (_) { /* ignore */ } finish(true, ''); });
    sock.once('error', (e) => finish(false, (e && e.code) || '未启动'));
    return;
  }

  // v22.3.0：Clash Verge / Clash Meta（Mihomo）控制器集成：配置、列组/节点、选线路、锁定、立即核对。
  if (p === '/__monitor/clash/config') {
    if (req.method === 'GET') {
      try { return sendJson(res, 200, clash.publicConfig()); }
      catch (e) { return sendJson(res, 500, { ok: false, error: '读取 Clash 配置失败：' + ((e && e.message) || e) }); }
    }
    if (req.method === 'POST') {
      collectBody(req, 64 * 1024).then((buf) => {
        let body;
        try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (_) { return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); }
        try {
          const r = clash.updateConfig(body);
          return sendJson(res, r.ok ? 200 : (r.status || 400), r);
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: '保存 Clash 配置失败：' + ((e && e.message) || e) });
        }
      }).catch(() => sendJson(res, 400, { ok: false, error: '读取请求体失败' }));
      return;
    }
    return sendJson(res, 405, { ok: false, error: '只支持 GET / POST' });
  }
  if (p === '/__monitor/clash/proxies' && req.method === 'GET') {
    return clash.fetchProxies().then((r) => sendJson(res, r.ok ? 200 : 502, r));
  }
  if (p === '/__monitor/clash/select' && req.method === 'POST') {
    collectBody(req, 64 * 1024).then((buf) => {
      let body;
      try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (_) { return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); }
      return clash.selectNode(body.group, body.name).then((r) => sendJson(res, r.ok ? 200 : (r.status || 400), r));
    }).catch(() => sendJson(res, 400, { ok: false, error: '读取请求体失败' }));
    return;
  }
  if (p === '/__monitor/clash/lock' && req.method === 'POST') {
    collectBody(req, 64 * 1024).then((buf) => {
      let body;
      try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (_) { return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); }
      return clash.setLock(body.group, body.enabled !== false, body.name).then((r) => sendJson(res, r.ok ? 200 : (r.status || 400), r));
    }).catch(() => sendJson(res, 400, { ok: false, error: '读取请求体失败' }));
    return;
  }
  if (p === '/__monitor/clash/check' && req.method === 'POST') {
    return clash.checkLocks().then((r) => sendJson(res, 200, r));
  }

  // v22.2.0 设置中心：统一读写 gateway.env 的白名单设置（代理两项热生效，其余需重启）
  if (p === '/__monitor/settings') {
    if (req.method === 'GET') {
      try {
        const st = settingsCenter.read();
        st.proxyRuntime = settingsCenter.runtimeProxy();
        return sendJson(res, 200, st);
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: '读取设置失败：' + ((e && e.message) || e) });
      }
    }
    if (req.method === 'POST') {
      collectBody(req, 64 * 1024).then((buf) => {
        let body;
        try {
          body = JSON.parse(buf.toString('utf8') || '{}');
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        }
        let r;
        try {
          r = settingsCenter.save(body && body.values);
        } catch (e) {
          console.error('[settings] 写入 gateway.env 失败：' + ((e && e.message) || e));
          return sendJson(res, 500, { ok: false, error: '写入 gateway.env 失败：' + ((e && e.message) || e) });
        }
        if (!r.ok) return sendJson(res, r.status || 400, { ok: false, error: r.error, errors: r.errors || [] });
        r.proxyRuntime = settingsCenter.runtimeProxy();
        if (r.hotApplied && r.hotApplied.length) {
          const pa = r.proxyRuntime;
          if (pa.invalid) console.warn('[settings] 出站代理已更新但地址无效，当前按直连处理');
          else if (pa.enabled) console.log('[settings] 出站代理已热更新：' + pa.display + '（策略 ' + String(process.env.OUTBOUND_PROXY_SCOPE || 'auto').toLowerCase() + '）');
          else console.log('[settings] 出站代理已关闭，恢复直连');
        }
        if (r.changed && r.changed.length) {
          console.log('[settings] 已保存到 gateway.env：' + r.changed.join(', ')
            + (r.needsRestart ? '（部分设置需重启后生效）' : '（即时生效）'));
        }
        return sendJson(res, 200, r);
      }).catch(() => sendJson(res, 400, { ok: false, error: '读取请求体失败' }));
      return;
    }
    return sendJson(res, 405, { ok: false, error: '只支持 GET / POST' });
  }

  if (p === '/__monitor/ping') {
    return sendJson(res, 200, {
      ok: true,
      count: logBuffer.length,
      today: dayCount,
      inflight: active.size,
      queued: waitQueue.length,
      secret: secretState,
      upstreams: upstreams.map((x) => ({
        name: x.name,
        key: x.key ? '已配置' : '',
        kind: x.kind || 'local',
        limit: x.limit || defaultLimit(x.kind),
        failover: x.failover || null,
        proxy: x.proxy || 'default',
        proxyUrl: x.proxyUrl || '',
        active: pickCandidate(x).url,
        gate: gateOf(x.name),
        candidates: x.candidates.map((c) => ({ url: c.url, alive: c.alive, latency: c.latency })),
      })),
    });
  }

  if (p === '/__monitor/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    // 首屏历史：给足 200 条（原来只有 60 条，刷新后「今日请求」就卡在 60）。
    // 今日真实总数走 today 字段，不依赖这批明细的条数。
    res.write('data: ' + JSON.stringify({
      type: 'hello',
      log: logBuffer.slice(-200),
      today: dayCount,
    }) + '\n\n');
    sseClients.add(res);
    const ka = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* ignore */ } }, 25000);
    req.on('close', () => { clearInterval(ka); sseClients.delete(res); });
    return;
  }

  // 连接测试：由网关代发，绕过浏览器 CORS，也避免暴露 key 到前端日志
  if (p === '/__monitor/test' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 1e5) req.destroy(); });
    req.on('end', () => {
      let o = {};
      try { o = JSON.parse(body); } catch (e) { return sendJson(res, 400, { error: 'bad json' }); }

      // 编辑时前端拿不到明文 key，按名称回退到已保存的那份
      let testKey = String(o.key || '').trim();
      if ((!testKey || testKey === '****') && o.name) {
        const saved = upstreams.find((x) => x.name === o.name);
        if (saved && saved.key) testKey = saved.key;
      }

      const raw = String(o.url || '').trim().replace(/\/+$/, '');
      if (!raw) return sendJson(res, 400, { error: '缺少地址' });

      let base;
      try { base = new URL(raw); } catch (e) { return sendJson(res, 400, { error: '地址格式不对' }); }
      if (!/^https?:$/.test(base.protocol)) return sendJson(res, 400, { error: '只支持 http / https' });

      const isHttps = base.protocol === 'https:';
      const lib = isHttps ? https : http;
      const basePath = base.pathname.replace(/\/+$/, '');
      // 已经带 /v1 的地址不要再拼一层
      const paths = basePath.endsWith('/v1')
        ? [basePath + '/models']
        : [basePath + '/v1/models', basePath + '/models'];

      const t0 = Date.now();
      let idx = 0;

      const attempt = () => {
        if (idx >= paths.length) {
          return sendJson(res, 200, { ok: false, status: 0, ms: Date.now() - t0, error: '两个探测路径都不可用' });
        }
        const pth = paths[idx];
        const rq = lib.request({
          hostname: base.hostname,
          port: base.port || (isHttps ? 443 : 80),
          path: pth,
          method: 'GET',
          headers: testKey ? { authorization: 'Bearer ' + testKey } : {},
          timeout: 8000,
          rejectUnauthorized: false,
        }, (up) => {
          let buf = '';
          up.on('data', (d) => { buf += d; if (buf.length > 1.2e5) up.destroy(); });
          up.on('end', () => {
            const ms = Date.now() - t0;
            if (up.statusCode >= 200 && up.statusCode < 300) {
              let models = [];
              try {
                const j = JSON.parse(buf);
                models = (j.data || j.models || [])
                  .map((m) => (typeof m === 'string' ? m : (m.id || m.name)))
                  .filter(Boolean).slice(0, 30);
              } catch (e) { /* 非 JSON，仍算连通 */ }
              return sendJson(res, 200, { ok: true, status: up.statusCode, ms: ms, models: models, path: pth });
            }
            if (up.statusCode === 404) { idx++; return attempt(); }
            let msg = 'HTTP ' + up.statusCode;
            try {
              const j = JSON.parse(buf);
              const detail = upstreamErrorText(j);
              if (detail) msg = detail;
            } catch (e) {
              const t = buf.trim();
              if (t) msg = t.slice(0, 160);
            }
            sendJson(res, 200, { ok: false, status: up.statusCode, ms: ms, error: msg, path: pth });
          });
        });
        rq.on('timeout', () => rq.destroy(new Error('连接超时')));
        rq.on('error', (e) => {
          sendJson(res, 200, { ok: false, status: 0, ms: Date.now() - t0, error: e.message, path: pth });
        });
        rq.end();
      };

      attempt();
    });
    return;
  }

  if (p === '/__monitor/probe') {
    const target = u.searchParams.get('url');
    if (!target) return sendJson(res, 400, { error: 'missing url' });
    let tu;
    try { tu = new URL(target); } catch (e) { return sendJson(res, 400, { error: 'bad url' }); }
    const lib = tu.protocol === 'https:' ? https : http;
    const pr = lib.request({
      hostname: tu.hostname,
      port: tu.port || (tu.protocol === 'https:' ? 443 : 80),
      path: tu.pathname + tu.search,
      method: 'GET',
      timeout: 8000,
      rejectUnauthorized: false,
    }, (up) => {
      const chunks = [];
      let size = 0;
      up.on('data', (d) => { if (size < 2e6) { chunks.push(d); size += d.length; } });
      up.on('end', () => sendJson(res, 200, {
        status: up.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    pr.on('timeout', () => pr.destroy(new Error('timeout')));
    pr.on('error', (e) => sendJson(res, 200, { status: 0, body: '', error: e.message }));
    pr.end();
    return;
  }

  if (p === '/__monitor/upstreams') {
    if (req.method === 'GET') {
      return sendJson(res, 200, {
        upstreams: upstreams.map((x) => ({
          name: x.name,
          key: x.key ? '****' : '',
          kind: x.kind || 'local',
          limit: x.limit || defaultLimit(x.kind),
          failover: x.failover || null,
          proxy: x.proxy || 'default',
          proxyUrl: x.proxyUrl || '',
          candidates: x.candidates.map((c) => ({ url: c.url, alive: c.alive, latency: c.latency })),
        })),
      });
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (d) => { if (body.length < 1e6) body += d; });
      req.on('end', () => {
        try {
          const next = JSON.parse(body);
          if (!Array.isArray(next.upstreams) || !next.upstreams.length) throw new Error('upstreams 不能为空');

          // 前端回传的 key 是脱敏值或空，这两种情况沿用原有 key
          const oldKey = {};
          const oldKind = {};
          upstreams.forEach((x) => { oldKey[x.name] = x.key || ''; oldKind[x.name] = x.kind || 'local'; });

          upstreams = next.upstreams.map((x) => {
            const kind = (x.kind === 'cloud' || x.kind === 'local') ? x.kind : (oldKind[x.name] || 'local');
            const prev = upstreams.find((u) => u.name === x.name);
            return {
              name: String(x.name || 'local').trim(),
              key: (x.key && x.key !== '****') ? String(x.key) : (oldKey[x.name] || ''),
              kind: kind,
              limit: normLimit(x.limit !== undefined ? x.limit : (prev && prev.limit), kind),
              keyEnc: prev ? prev.keyEnc : '',
              keyBroken: false,
              failover: normFailover(x.failover),
              // v22.3.0：新增 global（强制走全局代理）；旧值 default / direct / custom 行为不变。
              proxy: (x.proxy === 'direct' || x.proxy === 'custom' || x.proxy === 'global') ? x.proxy : 'default',
              proxyUrl: typeof x.proxyUrl === 'string' ? x.proxyUrl : '',
              candidates: (x.candidates || []).filter(Boolean).map((c) => ({
                url: String(c.url || c).trim().replace(/\/+$/, ''), alive: true, latency: null, fails: 0,
              })),
            };
          }).filter((x) => x.candidates.length);

          if (!upstreams.length) throw new Error('至少保留一个有效地址');

          saveUpstreams();
          probeAll();
          sendJson(res, 200, { ok: true, count: upstreams.length });
        } catch (e) {
          sendJson(res, 400, { error: e.message });
        }
      });
      return;
    }
  }

  if (p === '/__monitor/clear') {
    logBuffer = [];
    dayCount = 0;          // 面板「清空」同时归零今日计数，与列表保持一致
    broadcast({ type: 'clear' });
    return sendJson(res, 200, { ok: true });
  }

  // 误报反馈：只收 { id, rule }，后端按 id 回查校验 rule 确实命中过，不信任前端 snippet
  if (p === '/__monitor/privacy/fb' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { if (body.length < 1e4) body += d; });
    req.on('end', () => {
      let o = {};
      try { o = JSON.parse(body); } catch (e) { return sendJson(res, 400, { error: 'bad json' }); }
      const id = parseInt(o.id, 10);
      const rule = String(o.rule || '');
      if (!Number.isFinite(id) || !rule) return sendJson(res, 400, { error: '缺少 id 或 rule' });
      const rec = findRecord(id);
      const known = RULES.map((r) => r.id);
      if (rec) {
        if (!rec.privacy || (rec.privacy.rules || []).indexOf(rule) < 0) {
          return sendJson(res, 400, { error: '该记录未命中此规则' });
        }
      } else if (known.indexOf(rule) < 0) {
        return sendJson(res, 400, { error: '未知规则' });
      }
      const hit = rec && rec.privacy && rec.privacy.hits.find((h) => h.rule === rule);
      appendPrivacyFb({ t: Date.now(), id, rule, type: (hit && hit.type) || '' });
      return sendJson(res, 200, { ok: true });
    });
    return;
  }

  // 隐私观测统计：累计命中与误报率（按 hit 计，见 README P2）
  if (p === '/__monitor/privacy/stats') {
    const hitByRule = {};
    let totalHits = 0;
    for (const rec of logBuffer) {
      if (!rec.privacy || !rec.privacy.hits) continue;
      for (const h of rec.privacy.hits) {
        if (h.repeat) continue;
        totalHits++;
        hitByRule[h.rule] = (hitByRule[h.rule] || 0) + 1;
      }
    }
    const fbByRule = {};
    let fb = 0;
    try {
      const raw = fs.readFileSync(PRIVACY_FB_FILE, 'utf8').split('\n').filter(Boolean);
      raw.forEach((l) => {
        try { const j = JSON.parse(l); fb++; fbByRule[j.rule] = (fbByRule[j.rule] || 0) + 1; } catch (e) { /* 坏行跳过 */ }
      });
    } catch (e) { /* 无反馈文件 */ }
    const byRule = {};
    const allRules = new Set([...Object.keys(hitByRule), ...Object.keys(fbByRule)]);
    for (const r of allRules) byRule[r] = { hits: hitByRule[r] || 0, fb: fbByRule[r] || 0 };
    const rate = totalHits ? Math.round((fb / totalHits) * 1000) / 10 : 0;
    return sendJson(res, 200, { totalHits, feedback: fb, rate, byRule });
  }

  return sendJson(res, 404, { error: 'not found' });
}

/* ============================================================
 * 代理转发
 * ============================================================ */
/* 被限流的请求也记一笔，方便在监控页看到「有多少被挡在门外」 */
function noteRejected(up, msg, status) {
  const cand = pickCandidate(up);
  record({
    id: ++seq,
    t: Date.now(),
    upstream: up.name,
    node: cand ? cand.url : '',
    model: '',
    stream: false,
    promptChars: 0,
    promptPreview: '',
    status: status,
    connectMs: null,
    bodyMs: null,
    respMs: 0,
    upstreamTtfb: null,
    ttft: null,
    tokens: 0,
    promptTokens: 0,
    dur: 0,
    tps: 0,
    bytes: 0,
    privacy: null,
    done: true,
    error: msg,
  });
}

function rejectRate(res, up, reason, retryAfter) {
  const rpmLimit = (up.limit && up.limit.rpm) || 0;
  const msg = reason === 'rpm'
    ? '上游 RPM 已达上限（' + rpmLimit + ' 次/分）'
    : reason === 'queue_full'
      ? '等待队列已满（' + QUEUE_MAX + '），请稍后重试'
      : '上游并发已满，排队 ' + Math.round(QUEUE_WAIT_MS / 1000) + ' 秒仍未轮到';

  noteRejected(up, msg, 429);
  if (res.headersSent) { try { res.end(); } catch (e) { /* ignore */ } return; }

  res.writeHead(429, {
    'Content-Type': 'application/json; charset=utf-8',
    'Retry-After': String(retryAfter || 3),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify({ error: { code: 429, message: msg, type: 'rate_limit' } }));
}

/* 余额熔断：余额 ≤ 提醒阈值 × blockRatio 时直接 402，不发往上游 */
function rejectBalance(res, up, gate, hint) {
  const unit = gate.unit || '';
  const msg = '上游 ' + up.name + ' 余额 ' + gate.remaining + ' ' + unit +
    ' 已低于熔断阈值 ' + gate.threshold + '，已暂停使用' +
    // 搜索/抓取全站只有 DeepSeek 提供，没有第二家能顶，所以不排队等、不切节点，
    // 直接把 402 回给调用方，让它自己决定降级（改用普通 chat 或提示用户）。
    (hint === 'tool-no-fallback' ? '（网页搜索/抓取仅此一家，不会自动切换其他上游）'
      : hint === 'failover-body-too-big' ? '（请求体超过 64 MB，未做转移，避免网关内存被打满）'
      : hint === 'failover-unavailable' ? '（已配置转移，但目标上游不可用、或同样在熔断中）'
      : '');

  noteRejected(up, msg, 402);
  if (res.headersSent) { try { res.end(); } catch (e) { /* ignore */ } return; }

  res.writeHead(402, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'X-LLM-Gateway-Blocked': 'balance_low',
  });
  res.end(JSON.stringify({
    error: {
      code: 'balance_low',
      type: 'insufficient_balance',
      message: msg,
      upstream: up.name,
      remaining: gate.remaining,
      threshold: gate.threshold,
      warnThreshold: gate.warnThreshold,
      unit,
      since: gate.at,
    },
  }));
  console.warn('[blocked] ' + up.name + ' balance=' + gate.remaining + ' <= ' + gate.threshold);
}

/* ============================================================
 * 熔断转移（failover）
 *
 * 场景：DeepSeek 余额见底被熔断，但手头还有智谱/百炼可用。
 * 以前只能回 402 让客户端自己降级；现在可以配一条「转移上游」，
 * 熔断期间自动把请求改投过去，余额恢复后 gate 自然解除、请求回到原上游。
 *
 * 两条硬约束：
 *   1. 只允许一跳（A→B），不做链式/环路。B 自己也熔断就按原来的 402 处理。
 *   2. 搜索/抓取不转移：这两个端点全站只有 DeepSeek 实现，换一家必然 404。
 * ============================================================ */
function resolveFailover(up) {
  const f = up.failover;
  if (!f || !f.enabled || !f.to || f.to === up.name) return null;
  const to = upstreams.find((x) => x.name === f.to);
  if (!to || !to.candidates.length) return null;
  // 目标一个可用地址都没有：转过去也是 502，不如老实回 402
  if (!to.candidates.some((c) => c.alive)) return null;
  const g = getBalanceGate()[to.name];
  if (g && g.blocked && Date.now() - (g.at || 0) <= BALANCE_GATE_TTL_MS) return null;
  return { to, model: f.model || '' };
}

// 转移需要先收齐请求体（要改 model 字段），上限按 DeepSeek 图片请求的 48 MiB 留余量
const FAILOVER_BODY_MAX = 64 * 1024 * 1024;

function beginFailover(req, res, from, fo, named, pathname, search) {
  const chunks = [];
  let n = 0;
  let over = false;
  req.on('data', (c) => {
    n += c.length;
    if (n <= FAILOVER_BODY_MAX) chunks.push(c); else over = true;
  });
  req.on('error', () => { /* 客户端中途断开，end 不会触发，交给超时 */ });
  req.on('end', () => {
    if (over) {
      return rejectBalance(res, from, getBalanceGate()[from.name] || {}, 'failover-body-too-big');
    }
    let buf = Buffer.concat(chunks);
    let model = fo.model;
    let stream = false;
    let promptChars = 0;
    let preview = '';
    try {
      const j = JSON.parse(buf.toString('utf8'));
      if (j && typeof j === 'object') {
        stream = !!j.stream;
        const ex = extractText(j.messages);
        promptChars = ex.current.length + ex.history.length;
        preview = shortText(maskText(ex.lastUser || ex.current || ''), 160);
        if (model && j.model) {
          j.model = model;                    // 换模型只改这一个字段，其余原样保留
          buf = Buffer.from(JSON.stringify(j));
        }
      }
    } catch (e) { /* 非 JSON（语音/表单）：原样转发，模型名无从替换 */ }

    console.log('[failover] ' + from.name + ' 余额熔断 → ' + fo.to.name +
      (model ? ' · ' + model : '') + ' · ' + buf.length + 'B');
    beginProxy(req, res, fo.to, named, pathname, search, 0, {
      body: buf,
      failoverFrom: from.name,
      model: model || '',
      stream: stream,
      promptChars: promptChars,
      preview: preview,
    });
  });
}

function handleProxy(req, res, pathname, search) {
  const seg = pathname.split('/')[1] || '';
  const named = upstreams.find((x) => x.name === seg);
  const fwdPath0 = named ? ('/' + pathname.split('/').slice(2).join('/')) : pathname;

  // m14：端点能力表 —— 网关不支持的端点本地直接报错（含支持列表），不静默转发给上游换 404。
  //   只校验 /v1/... 与 /v1beta/...（此时已去掉 /<上游名> 前缀）；Realtime 走 WebSocket 升级，不经过这里。
  if (/^\/(v1|v1beta)\//.test(fwdPath0)) {
    const cap = endpointCaps.classify(req.method, fwdPath0);
    if (!cap.supported) return sendJson(res, cap.status, endpointCaps.errorBody(cap));
  }

  // 网页搜索 / 抓取：全站只有 DeepSeek 有这两个端点，用的是同一把 Key、同一份余额。
  // 客户端常常直接用 /v1/tools/search（不带 /deepseek 前缀），若不处理会落到
  // upstreams[0]（本地节点或别的厂商），白挨一个 404。这里按名称/地址把请求钉到 DeepSeek。
  const tool = toolEndpoint(fwdPath0);
  let toolUp = null;
  if (tool && !named) {
    toolUp = upstreams.find((x) => /deepseek/i.test(x.name) ||
      (x.candidates[0] && /api\.deepseek\.com/i.test(x.candidates[0].url))) || null;
  }

  const up = named || toolUp || upstreams[0];
  if (!up) return sendJson(res, 502, { error: '未配置任何上游' });

  // 协议转译入口（m05 / m07 / m08）：POST /v1/messages（Anthropic Messages）与
  // /v1beta/models/{model}:generateContent（Gemini）先转成 OpenAI Chat Completions 再发上游。
  // 路由与普通请求相同：/v1/... 走第一个上游，/<上游名>/v1/... 走指定上游。
  if (req.method === 'POST') {
    const protoHit = protoAdapt.detect(fwdPath0);
    if (protoHit) return protoAdapt.handle(protoHit, req, res, { up: up, pickCandidate: pickCandidate });
  }

  // 0) 余额熔断：快照有效期内拦截，过期不拦（避免陈旧数据误杀）
  //    配了熔断转移就先转给备用上游；备用也不可用时才回 402。
  //    恢复是自动的：gate 每次余额刷新都会重算，blocked=false 后请求自然回到本上游。
  const gate = getBalanceGate()[up.name];
  if (gate && gate.blocked && Date.now() - (gate.at || 0) <= BALANCE_GATE_TTL_MS) {
    if (!tool) {
      const fo = resolveFailover(up);
      if (fo) return beginFailover(req, res, up, fo, named, pathname, search);
      if (up.failover && up.failover.enabled) {
        return rejectBalance(res, up, gate, 'failover-unavailable');
      }
    }
    return rejectBalance(res, up, gate, tool ? 'tool-no-fallback' : '');
  }

  // 1) 每分钟请求数：超了排队也没用，直接 429
  const rpm = rpmAllows(up);
  if (!rpm.ok) return rejectRate(res, up, 'rpm', rpm.retryAfter);

  // 2) 语音合成：百炼的兼容口没有 /audio/speech，走适配层翻译成原生 TTS 请求
  //    （单独一路，不占用聊天并发槽位；仍受上面的 RPM 与余额熔断约束）
  if (tts.isAudioSpeech(fwdPath0) && tts.supports(up, pickCandidate(up))) {
    return adaptTts(req, res, up, fwdPath0);
  }
  // 语音识别：Whisper 形状的 multipart 请求 → 百炼 chat/completions + input_audio
  if (asr.isTranscriptions(fwdPath0) && asr.supports(up, pickCandidate(up))) {
    return adaptAsr(req, res, up, fwdPath0);
  }

  // 3) 并发槽位：有空位直接走，满了排队
  const go = (waited) => beginProxy(req, res, up, named, pathname, search, waited || 0);
  const cap = (up.limit && up.limit.concurrent) || 1;
  if (countActiveFor(up.name) < cap) return go(0);

  if (waitQueue.filter((j) => j.up === up.name).length >= QUEUE_MAX) {
    return rejectRate(res, up, 'queue_full', 3);
  }

  const job = { up: up.name, cb: null, timer: null, at: Date.now() };
  const settle = (err) => {
    if (err) return rejectRate(res, up, err.reason, 3);
    go(Date.now() - job.at);
  };
  job.cb = settle;
  job.timer = setTimeout(() => {
    const i = waitQueue.indexOf(job);
    if (i >= 0) waitQueue.splice(i, 1);
    settle({ reason: 'queue_timeout' });
  }, QUEUE_WAIT_MS);
  waitQueue.push(job);
}

/* ============================================================
 * 语音合成适配：OpenAI /audio/speech → 百炼原生 TTS
 * ============================================================ */
function collectBody(req, max) {
  return new Promise((resolve) => {
    const bufs = [];
    let n = 0;
    req.on('data', (c) => { n += c.length; if (n <= max) bufs.push(c); });
    req.on('end', () => resolve(Buffer.concat(bufs)));
    req.on('error', () => resolve(Buffer.concat(bufs)));
  });
}

function adaptTts(req, res, up, fwdPath) {
  const t0 = Date.now();
  const cand = pickCandidate(up);
  const track = {
    id: ++seq,
    t: t0,
    upstream: up.name,
    node: cand && cand.url,
    model: '',
    stream: false,
    promptChars: 0,
    promptPreview: '',
    status: 0,
    queuedMs: 0,
    connectMs: null,
    bodyMs: null,
    respMs: null,
    upstreamTtfb: null,
    ttft: null,
    tokens: 0,
    promptTokens: 0,
    dur: 0,
    tps: 0,
    bytes: 0,
    audio: true,
    audioKind: 'tts',
    endpoint: fwdPath,
    privacy: null,
    done: false,
  };
  active.set(track.id, track);
  pushLive();

  collectBody(req, 2 * 1024 * 1024).then(async (buf) => {
    track.bodyMs = Date.now() - t0;
    let body = {};
    try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (e) { body = {}; }

    const text = typeof body.input === 'string' ? body.input
      : (Array.isArray(body.input) ? body.input.filter((x) => typeof x === 'string').join('\n') : '');
    track.model = body.model || '';
    track.promptChars = text.length;
    if (text) {
      track.promptPreview = shortText(maskText(text), 160);
      if (CONTENT_CAPTURE_MAX) track.reqText = maskText(capText(text, CONTENT_CAPTURE_MAX));
    }
    // 超长文本只扫头尾，避免正则扫几 MB 把事件循环卡住
    const scanText = capForScan(text);
    if (scanText.length !== text.length) track.scanTruncated = true;
    track.privacy = detect({ current: scanText, history: '', sessionKey: sessionKeyFor(text) });

    const r = await tts.synthesize({ up, cand, body });
    if (!r.ok) {
      track.status = r.status || 502;
      track.error = r.message;
      console.error('[tts] ' + up.name + ' 合成失败：' + r.message);
      if (!res.headersSent) {
        sendJson(res, track.status, {
          error: { message: r.message, type: 'tts_error', code: r.code || 'tts_failed' },
        });
      }
      finish(track, t0);
      return;
    }

    track.status = 200;
    track.respMs = Date.now() - t0;
    track.bytes = r.buffer.length;
    track.ttft = track.respMs;      // 语音没有逐字首字概念，整段返回即首字
    if (!res.headersSent) {
      res.writeHead(200, {
        'content-type': r.contentType,
        'content-length': r.buffer.length,
        'cache-control': 'no-cache',
        'access-control-allow-origin': '*',
        'x-tts-model': r.model || '',
        'x-tts-voice': r.voice || '',
      });
      res.end(r.buffer);
    }
    console.log('[tts] ' + up.name + ' ' + (r.model || '') + ' ' + track.bytes + 'B ' + track.dur + 'ms');
    finish(track, t0);
  });
}

/* ============================================================
 * 语音识别适配：OpenAI /audio/transcriptions → 百炼 chat/completions
 * ============================================================ */
function adaptAsr(req, res, up, fwdPath) {
  const t0 = Date.now();
  const cand = pickCandidate(up);
  const track = {
    id: ++seq,
    t: t0,
    upstream: up.name,
    node: cand && cand.url,
    model: '',
    stream: false,
    promptChars: 0,
    promptPreview: '',
    status: 0,
    queuedMs: 0,
    connectMs: null,
    bodyMs: null,
    respMs: null,
    upstreamTtfb: null,
    ttft: null,
    tokens: 0,
    promptTokens: 0,
    dur: 0,
    tps: 0,
    bytes: 0,
    audio: true,
    audioKind: 'stt',
    endpoint: fwdPath,
    privacy: null,
    done: false,
  };
  active.set(track.id, track);
  pushLive();

  collectBody(req, 24 * 1024 * 1024).then(async (buf) => {
    track.bodyMs = Date.now() - t0;
    track.promptChars = buf.length;

    const r = await asr.transcribe({
      up, cand, raw: buf, contentType: req.headers['content-type'] || '',
    });

    if (!r.ok) {
      track.status = r.status || 502;
      track.error = r.message;
      console.error('[asr] ' + up.name + ' 识别失败：' + r.message);
      if (!res.headersSent) {
        sendJson(res, track.status, {
          error: { message: r.message, type: 'asr_error', code: r.code || 'asr_failed' },
        });
      }
      finish(track, t0);
      return;
    }

    track.status = 200;
    track.model = r.model;
    track.respMs = Date.now() - t0;
    track.ttft = track.respMs;
    track.bytes = r.bytes;
    track.promptPreview = '[语音识别] ' + (r.filename || 'audio') +
      ' · ' + (r.bytes / 1024).toFixed(0) + 'KB' + (r.language ? ' · ' + r.language : '');
    if (r.usage && r.usage.completion_tokens) track.tokens = r.usage.completion_tokens;
    if (r.usage && r.usage.prompt_tokens) track.promptTokens = r.usage.prompt_tokens;
    if (CONTENT_CAPTURE_MAX) track.respText = maskText(capText(r.text || '', CONTENT_CAPTURE_MAX));

    if (!res.headersSent) {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
        'access-control-allow-origin': '*',
        'x-asr-model': r.model,
        'x-asr-bytes': String(r.bytes),
      });
      res.end(JSON.stringify({ text: r.text || '' }));
    }
    console.log('[asr] ' + up.name + ' ' + r.model + ' ' + track.bytes + 'B → ' +
      String(r.text || '').length + ' 字 ' + track.dur + 'ms');
    finish(track, t0);
  });
}

function beginProxy(req, res, up, named, pathname, search, queuedMs, opts) {
  const fwdPath = named ? ('/' + pathname.split('/').slice(2).join('/')) : pathname;
  // 熔断转移时请求体已经在 beginFailover 里收齐并改写过，这里直接写上游，不再读 req
  const preBody = (opts && opts.body) || null;
  const audioKind = audioEndpoint(fwdPath);
  const isAudio = !!audioKind;
  // 网页搜索 / 抓取：不是 chat，没有 model 与 token 统计
  const tool = toolEndpoint(fwdPath);
  const cand = pickCandidate(up);

  let base;
  try { base = new URL(cand.url); } catch (e) {
    return sendJson(res, 502, { error: '上游地址非法：' + cand.url });
  }

  const basePath = base.pathname.replace(/\/+$/, '');
  let targetPath = fwdPath;
  if (basePath && basePath !== '/' && !fwdPath.startsWith(basePath + '/')) {
    // 上游 base 自带路径（如 /api/paas/v4、/compatible-mode/v1）时，
    // 客户端统一按 /{name}/v1/** 调用：剥掉 /v1 前缀再拼接，避免双重前缀 404
    targetPath = basePath + fwdPath.replace(/^\/v1(?=\/)/, '');
  }

  const headers = lowerHeaders(req.headers);
  headers.host = base.host;
  if (up.key) headers.authorization = 'Bearer ' + up.key;
  delete headers.origin;
  delete headers.referer;
  delete headers['accept-encoding'];
  if (preBody) {
    // 换模型后 JSON 长度会变（也可能变短），原 content-length 必须同步
    headers['content-length'] = String(preBody.length);
    delete headers['transfer-encoding'];
  }

  const isHttps = base.protocol === 'https:';
  const lib = isHttps ? https : http;
  const t0 = Date.now();

  const track = {
    id: ++seq,
    t: t0,
    upstream: up.name,
    node: cand.url,
    model: '',
    stream: false,
    promptChars: 0,
    promptPreview: '',
    status: 0,
    queuedMs: queuedMs || 0,
    connectMs: null,
    bodyMs: null,
    respMs: null,
    upstreamTtfb: null,
    ttft: null,
    tokens: 0,
    promptTokens: 0,
    dur: 0,
    tps: 0,
    bytes: 0,
    audio: false,          // TTS / STT / 音乐：响应多为二进制或 hex 音频
    audioKind: audioKind || '',
    audioMs: null,         // 合成音频时长（MiniMax extra_info.audio_length）
    audioBytes: null,      // 音频字节数（extra_info.audio_size，或 data.audio 长度 / 2）
    audioChars: null,      // 计费字符数（MiniMax extra_info.usage_characters）
    bizCode: null,         // HTTP 200 但业务失败时的厂商业务码
    tool: tool || '',      // 'search' / 'fetch'：网页搜索与抓取（DeepSeek /v1/tools/*）
    failoverFrom: (opts && opts.failoverFrom) || '',   // 非空表示这条是熔断转移过来的
    // 转移请求没有经过目标上游的排队逻辑，结束时不能去唤醒它的等待队列，
    // 否则会让目标上游凭空多跑一个并发（长时间转移会把本地小模型压垮）
    holdsSlot: !(opts && opts.failoverFrom),
    privacy: null,
    done: false,
  };
  track.audio = isAudio;
  if (tool) track.model = 'tools/' + tool;
  if (opts && opts.failoverFrom) {
    // 模型名/流式标记已经由 beginFailover 解析过，这里直接用，省一次 JSON.parse
    track.model = opts.model || '';
    track.stream = !!opts.stream;
    track.promptChars = opts.promptChars || 0;
    track.promptPreview = opts.preview || '';
  }
  active.set(track.id, track);
  pushLive();          // 让页面立刻出现「进行中」卡片，不等 200ms 周期

  const agForUp = agentsFor(up);
  const options = {
    hostname: base.hostname,
    port: base.port || (isHttps ? 443 : 80),
    method: req.method,
    path: targetPath + search,
    headers,
    agent: isHttps ? agForUp.https : agForUp.http,
    rejectUnauthorized: false,
    // DNS 带 4s 超时 + 60s 缓存：宿主 DNS 挂掉时不再整段卡死
    lookup: net.lookup,
  };

  let clientGone = false;      // 客户端是否已主动断开（区分「客户端取消」与「上游故障」）
  const upstream = lib.request(options, (upRes) => {
    track.respMs = Date.now() - t0;

    const h = lowerHeaders(upRes.headers);
    h['access-control-allow-origin'] = '*';
    h['access-control-expose-headers'] = '*';
    h['x-accel-buffering'] = 'no';
    h['cache-control'] = 'no-cache, no-transform';
    delete h['content-length'];

    track.status = upRes.statusCode || 502;
    res.writeHead(upRes.statusCode || 502, h);
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const isSSE = String(h['content-type'] || '').indexOf('text/event-stream') >= 0;
    const decoder = new StringDecoder('utf8');
    let sseBuf = '';
    const rawChunks = [];
    let rawSize = 0;
    let respBuf = '';            // 流式响应正文（脱敏后进详情）

    upRes.on('data', (chunk) => {
      if (track.upstreamTtfb === null) track.upstreamTtfb = Date.now() - t0;
      track.bytes += chunk.length;

      const ok = res.write(chunk);
      if (!ok) { upRes.pause(); res.once('drain', () => upRes.resume()); }

      if (!isSSE && rawSize < 2e6) { rawChunks.push(chunk); rawSize += chunk.length; }
      if (!isSSE) return;

      sseBuf += decoder.write(chunk);
      let nl;
      while ((nl = sseBuf.indexOf('\n')) >= 0) {
        const line = sseBuf.slice(0, nl).replace(/\r$/, '').trim();
        sseBuf = sseBuf.slice(nl + 1);
        if (line.indexOf('data:') !== 0) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let j;
        try { j = JSON.parse(payload); } catch (e) { continue; }
        const d = j.choices && j.choices[0] && j.choices[0].delta;
        // 兼容思考模型：部分上游只给 reasoning_content / reasoning
        const delta = d && (d.content || d.reasoning_content || d.reasoning);
        if (delta) {
          if (CONTENT_CAPTURE_MAX && typeof delta === 'string' && respBuf.length < CONTENT_CAPTURE_MAX) {
            respBuf += delta;
          }
          track.tokens++;
          const now = Date.now();
          if (track.ttft === null) {
            track.ttft = now - t0;
            pushLive();    // TTFT 落地立刻显示，不等周期
          }
          track.lastTokenAt = now;
        }
        if (j.usage && j.usage.completion_tokens) track.tokens = j.usage.completion_tokens;
        if (j.usage && j.usage.prompt_tokens) track.promptTokens = j.usage.prompt_tokens;
      }
    });

    upRes.on('end', () => {
      res.end();
      if (!isSSE && rawChunks.length) {
        try {
          const j = JSON.parse(Buffer.concat(rawChunks).toString('utf8'));
          if (j.usage && j.usage.completion_tokens) track.tokens = j.usage.completion_tokens;
          if (j.usage && j.usage.prompt_tokens) track.promptTokens = j.usage.prompt_tokens;
          if (tool) {
            // 搜索返回 results[]（无匹配时是空数组，也算成功）；抓取返回 title + content
            if (tool === 'search') {
              const arr = Array.isArray(j.results) ? j.results : [];
              track.results = arr.length;
              if (CONTENT_CAPTURE_MAX && !track.respText && arr.length) {
                track.respText = maskText(capText(arr.slice(0, 10).map((r, i) => {
                  const head = (i + 1) + '. ' + (r.title || '(无标题)');
                  const url = r.url ? '\n   ' + r.url : '';
                  const sum = r.summary ? '\n   ' + r.summary : (r.snippet ? '\n   ' + r.snippet : '');
                  return head + url + sum;
                }).join('\n\n'), CONTENT_CAPTURE_MAX));
              }
            } else {
              const content = typeof j.content === 'string' ? j.content : '';
              track.respChars = content.length;
              if (CONTENT_CAPTURE_MAX && !track.respText) {
                track.respText = maskText(capText((j.title ? j.title + '\n\n' : '') + content, CONTENT_CAPTURE_MAX));
              }
            }
          }
          if (CONTENT_CAPTURE_MAX && !track.respText) {
            const msg = j.choices && j.choices[0] && j.choices[0].message;
            const content = msg && (msg.content != null ? msg.content : msg.reasoning_content);
            if (typeof content === 'string' && content) {
              track.respText = maskText(capText(content, CONTENT_CAPTURE_MAX));
            }
          }
          // 语音：MiniMax 把音频塞在 data.audio（hex），extra_info 里才是人看的数字。
          // 音频本体绝不进 respText——一段 10 秒的 mp3 转 hex 有几十万字符，页面会卡死。
          if (isAudio) {
            const info = j.extra_info || j.extraInfo || {};
            const size = Number(info.audio_size || info.audioSize);
            const len = Number(info.audio_length || info.audioLength);
            const chars = Number(info.usage_characters || info.usageCharacters);
            const hex = j.data && typeof j.data.audio === 'string' ? j.data.audio : '';
            if (Number.isFinite(size) && size > 0) track.audioBytes = size;
            else if (hex) track.audioBytes = Math.floor(hex.length / 2);
            if (Number.isFinite(len) && len > 0) track.audioMs = len;
            if (Number.isFinite(chars) && chars > 0) track.audioChars = chars;
            if (CONTENT_CAPTURE_MAX && !track.respText) {
              const bits = [];
              if (track.audioMs) bits.push((track.audioMs / 1000).toFixed(1) + ' 秒');
              if (track.audioBytes) bits.push(Math.round(track.audioBytes / 1024) + ' KB');
              if (track.audioChars) bits.push(track.audioChars + ' 字');
              track.respText = maskText('[' + (AUDIO_LABEL[audioKind] || '语音') + '] ' +
                (bits.length ? bits.join(' / ') : (hex ? '已返回音频' : '上游未返回音频')) +
                (hex ? '\n音频以 hex 返回，不采集正文（长度 ' + hex.length + ' 字符）' : ''));
            }
          }
          // 非流式没有「首字」概念，不伪造 ttft；吞吐在 finish() 里按 tokens / 总耗时计算
          // 上游返回错误体时把原因提取出来，前端才能显示「为什么失败」
          // （MiniMax 把原因放在 base_resp.status_msg，只认 error.message 会显示成空）
          if (track.status >= 400 && j) {
            const msg = upstreamErrorText(j);
            if (msg) track.error = String(msg).slice(0, 300);
          }
          // HTTP 200 也可能是失败：MiniMax 用 base_resp.status_code 表达业务结果，
          // 鉴权错、限流、余额不足全是 200。不认出来就会显示成「绿色 200 + 0 输出」。
          const biz = bizFailure(j);
          if (biz) {
            track.bizCode = biz.code;
            if (!track.error) {
              track.error = (track.audio ? (AUDIO_LABEL[audioKind] || '语音') + '失败：' : '') +
                biz.code + ' ' + bizHint(biz.code) + (biz.msg ? '（' + biz.msg + '）' : '');
            }
          }
          // 200、业务码 0，却没有音频：多半是请求被上游静默丢弃（音色 ID 不存在等），
          // 不写一句会让人以为是网关没转发。
          if (isAudio && track.status === 200 && !track.error && track.audioBytes === null &&
              !(j.data && j.data.audio)) {
            track.error = (AUDIO_LABEL[audioKind] || '语音') + '返回 200 但没有音频数据，检查音色 ID 与文本是否为空';
          }
          // 响应体很短又解析不出任何内容（既不是 chat、也不是工具、也不是 JSON 音频）：
          // 把原文留下来。否则页面上只有「(无内容)」，74 字节里写的是什么完全看不到。
          if (CONTENT_CAPTURE_MAX && !track.respText && !track.error) {
            const raw = Buffer.concat(rawChunks).toString('utf8').trim();
            if (raw && raw.length <= 1024) track.respText = maskText(raw);
          }
          // 搜索/抓取是 2026-10 才开放的新端点，多数中转站还没实现，会直接 404。
          // 只说「HTTP 404」会让人以为是网关拼错了路径，这里把可能的真相写清楚。
          if (tool && track.status === 404 && !track.error) {
            track.error = '上游不认识 /v1/tools/' + tool +
              '：该地址大概率不支持搜索/抓取（中转站多数未实现），请换成 https://api.deepseek.com 官方地址';
          }
        } catch (e) {
          if (track.status >= 400 && !track.error) {
            const txt = Buffer.concat(rawChunks).toString('utf8').trim();
            if (txt) track.error = txt.slice(0, 200);
          }
        }
      }
      if (isSSE && CONTENT_CAPTURE_MAX && !track.respText && respBuf) {
        track.respText = maskText(capText(respBuf, CONTENT_CAPTURE_MAX));
      }
      // 失败但响应体为空：页面上只有一个红色状态码，看不出该改什么，这里补齐原因
      if (track.status >= 400 && !track.error && track.bytes === 0) {
        track.error = tool ? toolFailHint(tool, track.status)
          : '上游返回 ' + track.status + '，没有响应体';
      } else if (tool && track.status >= 400 && !track.error) {
        track.error = toolFailHint(tool, track.status);
      }
      finish(track, t0);
    });

    upRes.on('error', () => {
      if (!track.done) { track.status = track.status || 502; finish(track, t0); }
      try { res.end(); } catch (e) { /* ignore */ }
    });

    // 上游中途断连（手机关服务/拔网线）时 end 不会触发，这里兜底
    upRes.on('close', () => {
      if (!track.done) {
        if (CONTENT_CAPTURE_MAX && !track.respText && respBuf) {
          track.respText = maskText(capText(respBuf, CONTENT_CAPTURE_MAX));
        }
        track.status = track.status || 499;
        track.error = 'upstream closed';
        finish(track, t0);
        try { res.end(); } catch (e) { /* ignore */ }
      }
    });
  });

  // 连接建立耗时（复用 keep-alive 连接时为 0）
  // 空闲超时只在建连成功后才启用：连接阶段由 net.guardConnect 负责 8s 硬超时。
  // 早先整请求共用 120s，DNS 挂死时请求会卡满两分钟，还会与客户端超时撞车，
  // 最后被记成「499 client aborted」，彻底掩盖真实原因。
  //
  // 注意：socket 会被 keep-alive 池复用，直接 sock.on('timeout', fn) 会在每次
  // 复用后累积监听器（旧请求的闭包永远不释放）。这里只绑一次，回调存到
  // socket 上，每次请求替换指针。
  const onIdle = () => {
    if (track.done) return;
    track.status = track.status || 504;
    track.error = 'upstream idle timeout（已建连但 ' + Math.round(UPSTREAM_IDLE_MS / 1000) + 's 无数据）';
    finish(track, t0);
    upstream.destroy(new Error('upstream idle timeout'));
  };

  let sockRef = null;
  upstream.on('socket', (sock) => {
    sockRef = sock;
    try { sock.setNoDelay(true); } catch (e) { /* ignore */ }
    if (!sock.__gwIdleBound) {
      sock.__gwIdleBound = true;
      sock.on('timeout', () => {
        const fn = sock.__gwIdleCb;
        if (typeof fn === 'function') fn();
      });
    }
    sock.__gwIdleCb = onIdle;
    if (!sock.connecting) {
      track.connectMs = Date.now() - t0;
      sock.setTimeout(UPSTREAM_IDLE_MS);
    } else {
      sock.once('connect', () => {
        track.connectMs = Date.now() - t0;
        sock.setTimeout(UPSTREAM_IDLE_MS);
      });
    }
  });

  upstream.on('close', () => {
    if (sockRef && sockRef.__gwIdleCb === onIdle) sockRef.__gwIdleCb = null;
  });

  // 建连阶段硬超时：DNS 4s + TCP 握手，总预算 8s
  net.guardConnect(upstream, { host: base.hostname });

  upstream.on('error', (e) => {
    // 客户端主动取消（关页面 / 客户端超时）会让我们 destroy 上游，
    // 由此产生的 ECONNRESET 不代表上游有问题，不能把它标记成不可用，
    // 否则一次取消就会让整条上游被降级。
    if (!clientGone) {
      cand.alive = false;
      cand.fails = (cand.fails || 0) + 1;
    }
    // 带上 errno/code（ECONNRESET / ETIMEDOUT / ENOTFOUND…），否则只剩一句
    // "socket hang up" 无法定位是网络、超时还是对端拒绝
    const code = e.code || (e.errno != null ? String(e.errno) : '');
    const sent = 'body=' + bodyTotal + 'B' + (declared ? '/' + declared + 'B' : '');
    // 建连阶段的失败单独标注，下次一眼能分清是 DNS、握手还是上游返回
    const phase = track.connectMs === null ? 'connect' : 'transfer';
    console.error('[upstream] ' + up.name + ' → ' + phase + ' ' + (code ? code + ' ' : '') +
      e.message + ' (' + sent + ')');
    if (!res.headersSent) {
      sendJson(res, 502, {
        error: '上游不可达：' + cand.url,
        detail: net.explain(e),
        phase,
        sent,
        hint: /^DNS_|^ENOTFOUND|^EAI_/.test(code)
          ? (IS_WIN
            ? '解析不到域名：检查本机 DNS 设置（ipconfig /all 看 DNS 服务器）是否可用'
            : '解析不到域名：检查容器 DNS（/etc/resolv.conf，或 compose 的 dns 段）是否可用')
          : (up.kind === 'cloud' || /^https:/i.test(cand.url))
            ? '云端上游：检查 NAS 出口网络/代理是否放行，或稍后重试；错误码已记录在网关日志'
            : '检查手机端服务是否在运行、IP 是否变化',
      });
    } else {
      try { res.end(); } catch (err) { /* ignore */ }
    }
    track.status = track.status || 502;
    track.error = net.explain(e);
    finish(track, t0);
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;          // 标记：后续 upstream error 是这次取消引起的
      upstream.destroy();
      track.status = track.status || 499;
      track.error = 'client aborted';
      finish(track, t0);
    }
  });

  // 手动转发请求体：一份数据同时写上游和留副本，
  // 避免 pipe 与 data 监听并存时可能出现的竞态（body 不完整→上游等超时）
  //
  // bodyTotal：实际收到的字节数，用于完整性校验——必须无上限累加
  // bodyKept ：为隐私检测保留的副本字节数——有上限，防止大图请求吃内存
  // 二者必须分开计数。早先合用一个 bodySize，超过副本上限后计数停涨，
  // 导致 620KB 这类大请求被误判「未完整接收」，网关主动 destroy 上游 → 502 socket hang up。
  const bodyChunks = [];
  let bodyKept = 0;
  let bodyTotal = preBody ? preBody.length : 0;
  let declared = parseInt(req.headers['content-length'] || '0', 10);

  if (preBody) {
    // 转移请求：body 已收齐，直接写；隐私检测在 beginFailover 前不重复跑
    declared = preBody.length;
    track.bodyMs = Date.now() - t0;
    const ok = upstream.write(preBody);
    if (!ok) upstream.once('drain', () => upstream.end());
    else upstream.end();
  } else {
  req.on('data', (chunk) => {
    bodyTotal += chunk.length;
    if (bodyKept < BODY_INSPECT_MAX) { bodyChunks.push(chunk); bodyKept += chunk.length; }
    const ok = upstream.write(chunk);
    if (!ok) { req.pause(); upstream.once('drain', () => req.resume()); }
  });

  req.on('end', () => {
    track.bodyMs = Date.now() - t0;
    if (declared && bodyTotal < declared) {
      // 请求体没有完整转发，上游会一直等——直接失败，不让它挂到超时
      track.status = 400;
      track.error = 'body incomplete ' + bodyTotal + '/' + declared;
      console.error('[warn] ' + track.error);
      upstream.destroy();
      if (!res.headersSent) sendJson(res, 400, { error: '请求体未完整接收，请重试' });
      finish(track, t0);
      return;
    }
    upstream.end();

    if (bodyKept) {
      if (bodyTotal > bodyKept) {
        // 副本被上限截断，JSON 无法解析：跳过检测，但转发不受影响
        track.inspectSkipped = true;
        console.warn('[warn] 请求体 ' + bodyTotal + 'B 超出检测上限 ' + BODY_INSPECT_MAX + 'B，已跳过隐私检测');
      } else {
        try {
          const j = JSON.parse(Buffer.concat(bodyChunks).toString('utf8'));
          if (tool) {
            // 搜索 / 抓取：没有 model、没有 messages，正文在 query / url 里
            track.model = j.model || ('tools/' + tool);
            const q = tool === 'search'
              ? (typeof j.query === 'string' ? j.query : '')
              : (typeof j.url === 'string' ? j.url : '');
            track.query = q;
            track.promptChars = q.length;
            track.promptPreview = shortText(maskText(q), 160);
            if (CONTENT_CAPTURE_MAX) {
              const lines = tool === 'search'
                ? ['搜索词：' + q,
                   '条数：' + (j.count == null ? 10 : j.count),
                   '要正文：' + (j.need_content ? '是' : '否')]
                : ['抓取网址：' + q];
              if (tool === 'search' && typeof j.ori_question === 'string' && j.ori_question) {
                lines.push('原始问题：' + j.ori_question);
              }
              track.reqText = maskText(capText(lines.join('\n'), CONTENT_CAPTURE_MAX));
            }
            const scanTool = capForScan(q);
            if (scanTool.length !== q.length) track.scanTruncated = true;
            track.privacy = detect({ current: scanTool, history: '', sessionKey: sessionKeyFor(q) });
            pushLive();
            return;
          }
          track.model = j.model || '';
          track.stream = !!j.stream;
          const ex = extractText(j.messages);
          // /audio/speech 等非 chat 端点：待朗读文本在顶层 input（字符串或字符串数组）
          const speechInput = typeof j.input === 'string'
            ? j.input
            : (Array.isArray(j.input) ? j.input.filter((x) => typeof x === 'string').join('\n') : '');
          // MiniMax t2a_v2 没有 messages / input，待朗读文本就叫 text
          const ttsText = (isAudio && typeof j.text === 'string') ? j.text : '';
          const said = speechInput || ttsText;
          if (said) {
            track.audio = true;
            ex.current = ex.current ? (ex.current + '\n' + said) : said;
            if (!ex.lastUser) ex.lastUser = said;
            if (!ex.firstUser) ex.firstUser = said;
          }
          track.promptChars = ex.current.length + ex.history.length;
          if (CONTENT_CAPTURE_MAX) {
            const full = ex.current + (ex.history ? '\n\n--- 历史上下文 ---\n' + ex.history : '');
            track.reqText = maskText(capText(full, CONTENT_CAPTURE_MAX));
          }
          // 摘要：取最后一条 user 的前 160 字，且脱敏（A/B 组真敏感信息打码，C/D 弱信号留在摘要不影响安全）
          const previewSrc = ex.lastUser || ex.current || '';
          track.promptPreview = shortText(maskText(previewSrc), 160);
          // 隐私检测：current 跑全规则，history 只跑 A/B 强规则；结果进入落盘与 SSE
          // 超长文本只扫头尾（sessionKey 仍用首条 user 原文，保证同一会话的键稳定）
          const sk = sessionKeyFor(ex.firstUser);
          const scanCur = capForScan(ex.current);
          const scanHis = capForScan(ex.history);
          if (scanCur.length !== ex.current.length || scanHis.length !== ex.history.length) {
            track.scanTruncated = true;
          }
          track.privacy = detect({ current: scanCur, history: scanHis, sessionKey: sk });
          pushLive();
        } catch (e) { /* 非 JSON 请求体，忽略 */ }
      }
    }
  });

  req.on('error', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
  }
}

function finish(track, t0) {
  if (track.done) return;
  track.done = true;
  active.delete(track.id);
  if (track.holdsSlot !== false) releaseSlot(track.upstream);   // 让排队中的下一个请求顶上
  track.dur = Date.now() - t0;
  if (track.ttft !== null && track.lastTokenAt) {
    const genMs = Math.max(track.lastTokenAt - t0 - track.ttft, 1);
    track.tps = Math.round((track.tokens / (genMs / 1000)) * 10) / 10;
  } else if (track.tokens > 0 && track.dur > 0) {
    // 非流式（无逐字数据）：吞吐 = tokens / 总耗时
    track.tps = Math.round((track.tokens / (track.dur / 1000)) * 10) / 10;
  }
  delete track.lastTokenAt;
  if (track.connectMs !== null && track.connectMs > 1000) {
    console.warn('[slow] 建连耗时 ' + track.connectMs + 'ms → ' + track.node);
  }
  record(track);
  if (!active.size) broadcast({ type: 'live', items: [] });
  // 搜索/抓取没有 token，语音没有 token 也没有首字，日志里换成各自的计量，免得看起来像 0 输出
  let tail;
  if (track.tool) {
    tail = track.tool === 'search'
      ? ' results=' + (track.results == null ? '-' : track.results)
      : ' chars=' + (track.respChars == null ? '-' : track.respChars);
  } else if (track.audio) {
    tail = ' chars=' + (track.audioChars == null ? '-' : track.audioChars) +
      ' audio=' + (track.audioMs == null ? '-' : (track.audioMs / 1000).toFixed(1) + 's') +
      '/' + (track.audioBytes == null ? '-' : Math.round(track.audioBytes / 1024) + 'KB');
  } else {
    tail = ' tokens=' + track.tokens + ' tps=' + track.tps;
  }
  if (track.bizCode) tail += ' biz=' + track.bizCode;
  console.log('[' + track.upstream + '] #' + track.id + ' ' + track.status +
    ' ttft=' + (track.ttft === null ? '-' : track.ttft) + 'ms' + tail);
}

/* ============================================================
 * 诊断：/__diag
 * 返回一份 JSON，说明「代码目录齐不齐、用量面板为什么没起来」。
 * 手机浏览器直接打开就能看，不用 SSH。
 * ============================================================ */
function handleDiag(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('method not allowed');
  }
  const files = checkAppFiles();
  const body = {
    time: new Date().toISOString(),
    node: process.version,
    uptimeSec: Math.round(process.uptime()),
    appDir: ROOT,
    dataDir: DATA_DIR,
    usageDataDir: process.env.USAGE_DATA_DIR || '(未设置，回落到 app/data)',
    port: PORT,
    threadpool: process.env.UV_THREADPOOL_SIZE || '(默认 4)',
    usage: {
      mounted: !!usageHandler,
      error: usageLoadError ? String((usageLoadError && usageLoadError.stack) || usageLoadError) : null,
    },
    missing: files.filter((f) => !f.ok).map((f) => f.rel),
    files,
  };
  const text = JSON.stringify(body, null, 2);
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * 用量面板加载失败时的兜底页。
 * 关键是别再返回 404：404 会让人以为「前端文件没了」，
 * 而真正的原因是后端模块没加载起来（大多是文件没补齐或数据目录不可写）。
 */
function serveUsageDown(res, pathname) {
  const err = usageLoadError;
  const msg = err ? String(err.message || err) : '用量面板未就绪';
  const stack = err ? String(err.stack || '') : '';

  if (pathname.startsWith('/usage/api/')) {
    const body = JSON.stringify({
      ok: false,
      error: 'usage_router_unavailable',
      message: msg,
      hint: '代码目录可能不完整，或 /data 不可写；打开 /__diag 查看缺失文件',
    });
    res.writeHead(503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    return res.end(body);
  }

  const bad = checkAppFiles().filter((f) => !f.ok);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const list = bad.length
    ? '<ul>' + bad.map((f) => '<li><code>' + esc(f.rel) + '</code>' +
        (f.err ? ' <i>' + esc(f.err) + '</i>' : '') + '</li>').join('') + '</ul>'
    : '<p>文件清单是齐的，那么问题多半在数据目录权限或模块本身。</p>';

  const html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>用量面板没起来</title></head>' +
    '<body style="margin:0;padding:18px;background:#0b0d14;color:#e6e8ef;' +
    'font:14px/1.7 -apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif">' +
    '<h2 style="margin:0 0 6px;font-size:17px">用量面板没起来</h2>' +
    '<p style="margin:0 0 14px;color:#9aa3b5">网关本身在正常工作，只是 /usage 这个模块加载失败了。' +
    '下面是真实原因，不是「文件 404」。</p>' +
    '<div style="background:#1a1020;border:1px solid #4a2338;border-radius:10px;padding:12px;' +
    'margin-bottom:14px"><div style="color:#ff8fa3;font-weight:600;margin-bottom:6px">错误</div>' +
    '<div style="word-break:break-all">' + esc(msg) + '</div></div>' +
    '<div style="background:#141824;border:1px solid #23304a;border-radius:10px;padding:12px">' +
    '<div style="font-weight:600;margin-bottom:6px">缺失文件（' + bad.length + ' 个）</div>' +
    list + '</div>' +
    '<p style="color:#9aa3b5;margin-top:14px">修法：把完整的 app 目录覆盖到'
    + (IS_WIN ? '安装目录' : '挂载目录') + '，然后'
    + (IS_WIN
      ? '关闭本窗口，重新双击 <code>start-gateway.bat</code>'
      : '执行 <code>docker compose restart</code>') + '。' +
    '复查：打开 <a href="/__diag" style="color:#7aa2ff">/__diag</a>。</p>' +
    (stack ? '<details style="margin-top:10px"><summary style="color:#9aa3b5;cursor:pointer">' +
      '完整堆栈</summary><pre style="white-space:pre-wrap;color:#8b93a7;font-size:12px">' +
      esc(stack) + '</pre></details>' : '') +
    '</body></html>';

  res.writeHead(503, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

/* ============================================================
 * 静态文件
 * ============================================================ */
function serveStatic(req, res, pathname) {
  let p = pathname === '/' ? '/llm-bench.html' : pathname;
  try { p = decodeURIComponent(p); } catch (e) { /* ignore */ }
  const file = path.join(ROOT, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('Forbidden'); }

  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found: ' + p);
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

/* ============================================================
 * 入口
 * ============================================================ */
const server = http.createServer((req, res) => {
  const raw = req.url || '/';
  const pathname = raw.split('?')[0];
  const search = raw.indexOf('?') >= 0 ? raw.slice(raw.indexOf('?')) : '';
  const u = new URL(raw, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
      'Access-Control-Max-Age': '86400',
    });
    return res.end();
  }

  if (pathname.startsWith('/__monitor/')) return handleMonitor(req, res, u);
  if (pathname === '/__diag') return handleDiag(req, res);

  if (pathname === '/usage' || pathname.startsWith('/usage/')) {
    // 懒加载 + 失败可见：以前这里只在启动时试一次，失败后就是永远的 404
    const h = loadUsageRouter(false);
    if (!h) return serveUsageDown(res, pathname);
    if (pathname === '/usage') {
      res.writeHead(302, { Location: '/usage/' });
      return res.end();
    }
    return h(req, res, pathname.slice(6), search);
  }

  // WorkBuddy 账号池：/wb/ 原生页、/wb/api/* 接口、/panel/* 面板原界面、/workbuddy/* 模型通道
  if (pathname === '/wb' || pathname.startsWith('/wb/')) {
    return require('./wb-router')(req, res, pathname.slice(3) || '/', search);
  }
  if (pathname === '/panel' || pathname.startsWith('/panel/')) {
    return require('./wb-router').panelSite(req, res, pathname, search);
  }
  if (pathname.startsWith('/workbuddy/')) {
    return require('./wb-router').model(req, res, pathname, search);
  }

  const isApi = req.method !== 'GET' && req.method !== 'HEAD'
    ? true
    : /\/(v1|api|chat)\//.test(pathname);
  if (isApi) return handleProxy(req, res, pathname, search);

  return serveStatic(req, res, pathname);
});

server.on('connection', (socket) => {
  try { socket.setNoDelay(true); } catch (e) { /* ignore */ }
});

// m12：Realtime 语音走 WebSocket 升级（ws:// 或 wss://.../v1/realtime），在 upgrade 事件里透传给上游。
server.on('upgrade', (req, socket, head) => {
  realtimeProxy.handleUpgrade(req, socket, head, { upstreams: upstreams, pickCandidate: pickCandidate });
});

// 清理异常挂在表里的僵尸计数（正常路径都会 finish）
setInterval(() => {
  const now = Date.now();
  for (const [id, t] of active) {
    if (now - (t.t || now) > 15 * 60 * 1000) active.delete(id);
  }
}, 60000);

// 启动预热：主动建立一次连接，避免首个真实请求承担握手开销
function warmup() {
  upstreams.forEach((u) => {
    const c = pickCandidate(u);
    let base;
    try { base = new URL(c.url); } catch (e) { return; }
    const isHttps = base.protocol === 'https:';
    const lib = isHttps ? https : http;
    const basePath = base.pathname.replace(/\/+$/, '');
    const headers = { host: base.host };
    if (u.key) headers.authorization = 'Bearer ' + u.key;
    const t = Date.now();

    const agWarm = agentsFor(u);
    const req = lib.request({
      hostname: base.hostname,
      port: base.port || (isHttps ? 443 : 80),
      path: basePath + '/v1/models',
      method: 'GET',
      headers,
      agent: isHttps ? agWarm.https : agWarm.http,
      timeout: 25000,
      rejectUnauthorized: false,
      lookup: net.lookup,
    }, (res) => {
      res.resume();
      res.on('end', () => {
        console.log('[warmup] ' + u.name + ' ' + res.statusCode + ' · ' + (Date.now() - t) + 'ms');
      });
    });
    req.on('timeout', () => { req.destroy(new Error('warmup timeout')); });
    req.on('error', (e) => {
      console.log('[warmup] ' + u.name + ' 失败：' + net.explain(e) + ' · ' + (Date.now() - t) + 'ms');
    });
    net.guardConnect(req, { host: base.hostname });
    req.end();
  });
}

/* ============================================================
 * e05：单实例锁 —— 同一个 DATA_DIR 只允许一个网关实例
 * 防止两个实例同时写 data/wb/config.json、data/usage/config.json 互相覆盖。
 * 锁文件：<DATA_DIR>/.gateway.lock（内容 {pid, port}）；进程退出/被终止后由下次启动清理陈旧锁。
 * ============================================================ */
const LOCK_FILE = path.join(DATA_DIR, '.gateway.lock');
function readLockPid() {
  try { return Number(JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')).pid) || null; } catch (e) { return null; }
}
function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function acquireDataDirLock() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* 交给下面 open 报错 */ }
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, port: PORT, startedAt: new Date().toISOString() }));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = readLockPid();
      if (pidAlive(pid)) {
        console.error('[lock] 另一个网关实例（PID ' + pid + '）正在使用同一数据目录：' + DATA_DIR);
        console.error('[lock] 为避免互相覆盖 data/usage/config.json、data/wb/config.json，本实例退出；如需并行请给另一个实例设不同的 DATA_DIR。');
        return false;
      }
      try { fs.rmSync(LOCK_FILE, { force: true }); } catch (_) { /* ignore */ }
    }
  }
  return false;
}
function releaseDataDirLock() {
  if (readLockPid() === process.pid) { try { fs.rmSync(LOCK_FILE, { force: true }); } catch (_) { /* ignore */ } }
}
process.on('exit', releaseDataDirLock);
process.on('SIGINT', () => { releaseDataDirLock(); process.exit(0); });
process.on('SIGTERM', () => { releaseDataDirLock(); process.exit(0); });

if (!acquireDataDirLock()) process.exit(1);

loadSecret();
loadUpstreams();
logBuffer = loadRecentLogs();
initDayCount();
// v22.3.0：Clash 线路锁定守护（只有存在锁定组且配置了控制器时才真正发请求；默认每 15 秒核对一次）。
clash.startLockKeeper(15000);

if (secretState === 'ok') {
  const broken = upstreams.filter((u) => u.keyBroken).length;
  console.log('[key] 已加载密钥文件，Key 以 AES-256-GCM 存储');
  if (broken) console.error('[key] 有 ' + broken + ' 个上游的 Key 无法解密，请检查密钥文件是否与配置匹配');
} else if (secretState === 'local') {
  const broken = upstreams.filter((u) => u.keyBroken).length;
  console.log('[key] 未配置 SECRET_FILE，已使用本机密钥加密（data/.secret.key）');
  if (broken) console.error('[key] 有 ' + broken + ' 个上游的 Key 无法解密（本机密钥与配置不匹配）');
} else if (secretState === 'missing') {
  console.error('[key] 密钥文件不存在：' + SECRET_FILE + '，已保存的加密 Key 将不可用');
} else if (secretState === 'bad') {
  console.error('[key] 密钥文件为空：' + SECRET_FILE);
} else {
  console.log('[key] 没有可用的加密密钥，Key 将以明文存储');
}
cleanupLogs();
probeAll();
setTimeout(warmup, 1000);
setInterval(probeAll, PROBE_INTERVAL);
setInterval(cleanupLogs, 3600000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  LLM 算力指挥中心 · 网关');
  console.log('  ─────────────────────────────────────────────');
  console.log('  地址     : http://localhost:' + PORT);
  console.log('  数据目录 : ' + DATA_DIR);
  console.log('  上游     :');
  upstreams.forEach((x) => {
    console.log('    ' + x.name + ' → ' + x.candidates.map((c) => c.url).join(' , ') +
      (x.key ? '  [key 已配置]' : ''));
  });
  console.log('  ─────────────────────────────────────────────');
  console.log('  页面路由 : /' + upstreams[0].name + '/v1/... 或 /v1/...');
  console.log('  WorkBuddy: /wb/（账号池 / 签到 / 登录）');
  console.log('');

  // 面板是独立进程，首个 /wb/ 请求再拉起会让页面空等十几秒，这里后台预热。
  // 找不到 exe 时 ensure() 只记一行状态，不会影响网关本身。
  setTimeout(() => {
    try {
      require('./lib/wb-panel').ensure().catch((e) => console.warn('[wb] 预热失败:', e.message));
    } catch (e) {
      console.warn('[wb] 面板模块加载失败:', e.message);
    }
  }, 1200);

  // 国际版（realm=global）签到补全：wb2api 自带的签到排程只处理 CN 账号。
  // 这里启动网关侧检查器，只在 wb2api.exe 存在时生效；Docker 无 exe 时自动跳过。
  setTimeout(() => {
    try {
      require('./lib/wb-intl-checkin').start();
    } catch (e) {
      console.warn('[wb-intl-checkin] 启动失败:', (e && e.message) || e);
    }
  }, 2500);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error('[error] 端口 ' + PORT + ' 已被占用，换 PORT=8999 之外的值');
  else console.error('[error] ' + e.message);
  process.exit(1);
});
