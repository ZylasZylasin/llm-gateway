'use strict';

/**
 * AI API 用量面板 —— 本地服务端
 * 唯一使用的东西是 Node 内置模块：无需 npm install，用 node 直接跑即可。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');

const store = require('./lib/store');
const providers = require('./lib/providers');
const alertMod = require('./lib/alert');

const PUBLIC_DIR = path.join(__dirname, 'usage');

/* ---------------- 工具 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

function json(res, obj, status) {
  const body = JSON.stringify(obj);
  res.writeHead(status || 200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('请求体过大')); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function localUrls(port) {
  const urls = ['http://127.0.0.1:' + port];
  const ifaces = os.networkInterfaces();
  Object.keys(ifaces).forEach((name) => {
    (ifaces[name] || []).forEach((i) => {
      if (i.family === 'IPv4' && !i.internal) urls.push('http://' + i.address + ':' + port);
    });
  });
  return urls;
}

/* ---------------- 查询核心 ---------------- */

const rawCache = new Map(); // accountId -> 最近一次原始响应

// createRouter 时注入的运行时上下文（getDataDir 等）
let ctx = {};

function resolveConsoleUrl(provider, options) {
  const v = provider.consoleUrl;
  if (typeof v === 'function') {
    try { return v(options || {}) || ''; } catch (e) { return ''; }
  }
  return v || '';
}

function buildSnapshotBase(account) {
  const provider = providers.getProvider(account.provider) || providers.getProvider('custom');
  return {
    accountId: account.id,
    name: account.name,
    providerId: account.provider,
    providerName: provider.name,
    vendor: provider.vendor,
    color: provider.color,
    icon: provider.icon,
    modelsHint: provider.modelsHint || '',
    freshness: provider.freshness || [],
    consoleUrl: resolveConsoleUrl(provider, account.options),
    consoleLabel: provider.consoleLabel || '打开控制台',
    canEstimate: !!provider.estimate,
    warnThreshold: account.warnThreshold,
    enabled: account.enabled !== false,
    hasCredential: !!(String((account.credential || {}).apiKey || (account.credential || {}).token || '').trim()),
  };
}

/* ---------------- 余额估算（平台无公开余额接口时） ----------------
 * 口径：估算余额 = 用户填的基准余额 − 网关记录的 token 消耗 × 单价
 * 只在账号里填了「基准余额」的才生效；结果一律标注为估算值。
 */

const gwUsageCache = new Map(); // 30 秒缓存，避免每次刷新都扫日志

function logFiles(dataDir) {
  try {
    return fs.readdirSync(dataDir)
      .filter((f) => /^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort();
  } catch (e) { return []; }
}

function readGatewayTokens(dataDir, sinceMs, prefixes) {
  const key = dataDir + '|' + Math.floor(sinceMs / 60000) + '|' + (prefixes || []).join(',');
  const hit = gwUsageCache.get(key);
  if (hit && Date.now() - hit.at < 30000) return hit.data;

  const out = {
    promptTokens: 0, completionTokens: 0, requests: 0,
    today: { promptTokens: 0, completionTokens: 0 },
    week: { promptTokens: 0, completionTokens: 0 },
    from: null, to: null, logFrom: null,
  };

  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const todayStart = dayStart.getTime();
  const weekStart = Date.now() - 7 * 86400000;
  const files = logFiles(dataDir);
  if (files.length) {
    const firstDay = files[0].slice(9, 19);           // requests-YYYY-MM-DD
    const t = new Date(firstDay + 'T00:00:00').getTime();
    if (Number.isFinite(t)) out.logFrom = t;
  }

  const lower = (prefixes || []).map((x) => String(x).toLowerCase()).filter(Boolean);
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(dataDir, f), 'utf8'); } catch (e) { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let r;
      try { r = JSON.parse(line); } catch (e) { continue; }
      if (!r || typeof r.t !== 'number' || r.t < sinceMs) continue;
      if (r.status >= 400) continue;                   // 被上游拒绝的请求不计费
      const model = String(r.model || '').toLowerCase();
      if (lower.length && !lower.some((p) => model.startsWith(p))) continue;
      const pt = Number(r.promptTokens) || 0;
      const ct = Number(r.tokens) || 0;
      if (!pt && !ct) continue;
      out.promptTokens += pt;
      out.completionTokens += ct;
      out.requests++;
      if (r.t >= todayStart) { out.today.promptTokens += pt; out.today.completionTokens += ct; }
      if (r.t >= weekStart) { out.week.promptTokens += pt; out.week.completionTokens += ct; }
      if (!out.from || r.t < out.from) out.from = r.t;
      if (!out.to || r.t > out.to) out.to = r.t;
    }
  }

  gwUsageCache.set(key, { at: Date.now(), data: out });
  return out;
}

function applyEstimate(snap, account) {
  const provider = providers.getProvider(account.provider) || providers.getProvider('custom');
  const meta = provider.estimate;
  if (!meta) return snap;

  const o = account.options || {};
  const base = Number(o.estBase);
  if (!Number.isFinite(base) || base <= 0) return snap;   // 没填基准就不估算

  const priceIn = Number(o.estPriceIn) || 0;
  const priceOut = Number(o.estPriceOut) || 0;
  const since = Number(o.estBaseAt) || account.updatedAt || Date.now();
  const typed = String(o.estModels || '').split(',').map((s) => s.trim()).filter(Boolean);
  const models = typed.length ? typed : (meta.prefixes || []);

  const dataDir = (typeof ctx.getDataDir === 'function' ? ctx.getDataDir() : '') || '';
  const u = dataDir
    ? readGatewayTokens(dataDir, since, models)
    : { promptTokens: 0, completionTokens: 0, requests: 0, from: null, to: null, logFrom: null };

  const spent = (u.promptTokens / 1e6) * priceIn + (u.completionTokens / 1e6) * priceOut;
  const money = (x) => ((x.promptTokens || 0) / 1e6) * priceIn + ((x.completionTokens || 0) / 1e6) * priceOut;
  const todaySpent = money(u.today || {});
  const weekSpent = money(u.week || {});
  const dailyRate = weekSpent > 0 ? weekSpent / 7 : (todaySpent || 0);

  snap.estimated = {
    unit: meta.unit || 'CNY',
    base,
    spent,
    remaining: Math.max(0, base - spent),
    promptTokens: u.promptTokens,
    completionTokens: u.completionTokens,
    requests: u.requests,
    priceIn,
    priceOut,
    models,
    since,
    from: u.from,
    to: u.to,
    priced: priceIn > 0 || priceOut > 0,
    todaySpent,
    weekSpent,
    dailyRate,
    daysLeft: dailyRate > 0 ? Math.max(0, (base - spent) / dailyRate) : null,
    // 基准时间早于日志保留起点 → 中间有缺口，标注为「不完整」
    partial: !!(u.logFrom && since < u.logFrom),
    logFrom: u.logFrom,
  };
  return snap;
}

async function queryAccount(account) {
  const provider = providers.getProvider(account.provider) || providers.getProvider('custom');
  const base = buildSnapshotBase(account);
  const started = Date.now();

  // 云端账号没有 Key 时不要发请求，直接给出可操作的提示
  const cred = account.credential || {};
  if (provider.kind === 'bearer' && !String(cred.apiKey || cred.token || '').trim()) {
    return applyEstimate(Object.assign({}, base, {
      ok: false,
      error: '未配置 API Key：点卡片右上角「编辑」填写，或回到网关「上游管理」确认该上游的 Key，再点总览「从上游导入」自动补全',
      latencyMs: 0,
      updatedAt: Date.now(),
      unit: null,
      remaining: null,
      emptyBreakdown: true,
      breakdown: [],
      quotas: [],
      extra: [],
      topModels: [],
      stats: store.stats(account.id),
    }), account);
  }

  try {
    const r = await provider.resolve(account.credential || {}, account.options || {});
    const latency = Date.now() - started;
    rawCache.set(account.id, { at: Date.now(), raw: r.raw || null });

    const unit = r.unit || 'CNY';
    if (Number.isFinite(r.remaining) && r.remaining != null) {
      store.appendPoint(account.id, r.remaining, unit);
    }

    const st = store.stats(account.id);
    return applyEstimate(Object.assign({}, base, {
      ok: true,
      latencyMs: latency,
      updatedAt: Date.now(),
      unit,
      remaining: r.remaining,
      total: r.total != null ? r.total : null,
      used: r.used != null ? r.used : null,
      granted: r.granted,
      topped: r.topped,
      breakdown: r.breakdown || [],
      quotas: r.quotas || [],
      extra: r.extra || [],
      usage: r.usage || null,
      topModels: r.topModels || [],
      available: r.available !== false,
      stats: st,
    }), account);
  } catch (e) {
    console.error('[usage] 查询失败 ' + (account && account.name) + ': ' + String(e.stack || e.message).split('\n').slice(0, 3).join(' | '));
    return applyEstimate(Object.assign({}, base, {
      ok: false,
      error: e.message || String(e),
      latencyMs: Date.now() - started,
      updatedAt: Date.now(),
      unit: null,
      remaining: null,
      emptyBreakdown: true,
      breakdown: [],
      quotas: [],
      extra: [],
      topModels: [],
      stats: store.stats(account.id),
    }), account);
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/* ---------------- 余额熔断 ---------------- */

// 用量账号的 provider → 网关上游名。账号里显式填了 upstream 时优先生效。
const PROVIDER_UPSTREAM = {
  deepseek: 'deepseek',
  zhipu: 'zhipu',
  moonshot: 'kimi',
  stepfun: 'stepfun',
  baichuan: 'baichuan',
  minimax: 'minimax',
  bailian: 'qwen',
};

let balanceGate = {};
/** 诊断：每个账号的上游名是否真的对上了网关里的上游（对不上 = 熔断静默失效） */
let gateDiag = [];

/** 平台 ↔ 网关上游名的常见叫法。用户自建上游时名字很可能不是预设名。 */
const UPSTREAM_ALIASES = {
  deepseek: ['deepseek', 'ds', 'deepseekai', 'deepseek-v4', 'deepseek-api'],
  bailian: ['qwen', 'bailian', 'qianwen', 'dashscope', 'aliyun', 'tongyi'],
  moonshot: ['kimi', 'moonshot', 'moonshotai'],
  zhipu: ['zhipu', 'glm', 'bigmodel', 'chatglm'],
  baichuan: ['baichuan', 'bc'],
  minimax: ['minimax', 'minimaxi', 'mm', 'hailuo', 'abab', 'minimax-m3'],
  stepfun: ['stepfun', 'step'],
  openai: ['openai', 'gpt', 'chatgpt'],
  anthropic: ['anthropic', 'claude'],
  gemini: ['gemini', 'google', 'googleai', 'aistudio'],
  xai: ['xai', 'grok'],
  mistral: ['mistral', 'mistralai'],
  groq: ['groq'],
  volcengine: ['volcengine', 'volc', 'ark', 'doubao', 'huoshan', 'fangzhou'],
  qianfan: ['qianfan', 'baidu', 'ernie', 'wenxin'],
  spark: ['spark', 'xfyun', 'xunfei', 'iflytek', 'xinghuo'],
};

/** 上游名 → 平台 id（key 就是 provider id） */
function providerOfUpstreamName(name) {
  const k = String(name || '').toLowerCase().replace(/[\s_-]/g, '');
  if (!k) return '';
  for (const pid of Object.keys(UPSTREAM_ALIASES)) {
    if (UPSTREAM_ALIASES[pid].some((a) => a.toLowerCase().replace(/[\s_-]/g, '') === k)) return pid;
  }
  return '';
}

function gatewayUpstreamNames() {
  try {
    const list = (typeof ctx.getUpstreams === 'function' ? ctx.getUpstreams() : []) || [];
    return list.map((u) => String((u && u.name) || '')).filter(Boolean);
  } catch (e) {
    return [];
  }
}

/**
 * 把账号映射出的上游名对齐到网关真实存在的上游名。
 *
 * 为什么需要：gate 以「网关上游名」为键，proxy 用 up.name 查。
 * 只要名字差一个字母（ds / deepseek-chat / DeepSeek），gate 就查不到，
 * 表现是「余额明明见底，请求照常发出去，日志里一个字都没有」。
 *
 * 匹配顺序：精确同名（忽略大小写）→ 别名表 → 双向包含。
 * 全不中返回 matched:false，调用方据此在页面给出明确提示，不再静默。
 */
function resolveGatewayUpstream(raw, namesIn) {
  const names = Array.isArray(namesIn) ? namesIn : gatewayUpstreamNames();
  const src = String(raw || '').trim();
  if (!src) return { name: '', matched: false, actual: '', available: names };

  const lower = (s) => String(s).toLowerCase().replace(/[\s_-]/g, '');
  const key = lower(src);

  // 1) 精确同名
  let hit = names.find((n) => n === src) || names.find((n) => lower(n) === key);

  // 2) 别名表：拿 src 所在平台的全部叫法去比对网关名
  if (!hit) {
    for (const pid of Object.keys(UPSTREAM_ALIASES)) {
      const group = UPSTREAM_ALIASES[pid];
      if (!group.some((a) => lower(a) === key)) continue;
      hit = names.find((n) => group.some((a) => lower(a) === lower(n)));
      if (hit) break;
    }
  }

  // 3) 双向包含（deepseek-chat ↔ deepseek），要求长度 ≥3 防止误配
  if (!hit && key.length >= 3) {
    hit = names.find((n) => {
      const k = lower(n);
      return k.length >= 3 && (k.includes(key) || key.includes(k));
    });
  }

  if (!hit) return { name: src, matched: false, actual: '', available: names };
  return { name: hit, matched: hit !== src, actual: hit, available: names };
}

function upstreamForAccount(account) {
  if (!account) return '';
  const explicit = String(account.upstream || '').trim();
  if (explicit) return explicit;
  return PROVIDER_UPSTREAM[account.provider] || String(account.provider || '').trim();
}

/** 备用上游建议（无本地模型，全部云端） */
function gateSuggestions(blockedUpstream) {
  const meta = {
    qwen: { model: 'qwen3.8-flash', note: '首选：模型全、支持图片、可用性高' },
    zhipu: { model: 'glm-5.3-flash', note: '便宜快，支持图片（强制思考）' },
    kimi: { model: 'kimi-k3.1-pro', note: '长上下文、支持图片（强制思考）' },
    stepfun: { model: 'step-3.7-flash', note: '低延迟，思考可调' },
    baichuan: { model: 'Baichuan4-Turbo', note: '纯文本备用（模型名大小写敏感）' },
    deepseek: { model: 'deepseek-flash', note: '恢复后可切回；支持图片、思考可切' },
  };
  return ['qwen', 'zhipu', 'kimi', 'stepfun', 'baichuan', 'deepseek']
    .filter((x) => x !== blockedUpstream)
    .map((x) => Object.assign({ upstream: x }, meta[x] || {}));
}

function buildGate(snapshots, prevGate) {
  const cfg = store.getAlertConfig();
  if (cfg.blockEnabled === false) {
    gateDiag = [];
    return {};
  }
  const ratio = Number(cfg.blockRatio);
  const br = Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? ratio : 0.5;
  // 估算余额是否当作真钱参与熔断（默认开：DeepSeek 这类查不到真实余额的，不估算就等于没熔断）
  const useEstimate = cfg.blockUseEstimate !== false;

  const gate = {};
  const invalid = new Set();   // 本次查询失败的上游：沿用上次状态
  const names = gatewayUpstreamNames();
  const diag = [];
  for (const s of snapshots || []) {
    if (!s) continue;
    const acct = store.getAccount(s.accountId);
    if (!acct || acct.enabled === false) continue;
    const rawUp = upstreamForAccount(acct);
    if (!rawUp) continue;

    // 网关上游名未必等于平台名（ds / deepseek-chat / DeepSeek…）：
    // 对不上时 gate 键名与 proxy 的 up.name 就永远不相等，熔断等于没做。
    const r = names.length ? resolveGatewayUpstream(rawUp) : { name: rawUp, matched: false, actual: '' };
    if (!r.actual && names.length) {
      diag.push({ accountId: acct.id, name: acct.name, upstream: rawUp, gatewayName: '',
        found: false, available: names, reason: 'not_found' });
      console.warn('[gate] 账号「' + acct.name + '」映射的上游「' + rawUp +
        '」在网关里不存在（现有：' + names.join(', ') + '），熔断不会生效');
      continue;
    }
    const upstream = r.name;

    // 余额来源：优先平台返回的真实余额；查不到时，按开关决定要不要拿估算值顶上。
    // 以前这里只要 s.ok=false 或 remaining 为空就跳过，结果是「开了熔断、余额见底、
    // 请求照发」——DeepSeek 用中转 Key 时余额接口必然失败，而估算值本来就只依赖
    // 网关日志、不依赖平台接口，没理由跟着一起作废。
    let remaining = s.remaining;
    let unit = s.unit || 'CNY';
    let fromEstimate = false;
    if (remaining == null || !Number.isFinite(remaining)) {
      const est = s.estimated;
      if (useEstimate && est && Number.isFinite(est.remaining)) {
        remaining = est.remaining;
        unit = est.unit || 'CNY';
        fromEstimate = true;
      }
    }
    diag.push({ accountId: acct.id, name: acct.name, upstream: rawUp, gatewayName: upstream,
      found: true, available: names, reason: r.matched ? 'renamed' : 'ok',
      estimated: fromEstimate, useEstimate, queryOk: s.ok !== false });

    if (remaining == null || !Number.isFinite(remaining)) {
      // 既没有真实余额、也没有可用估算 → 这一路根本没有可判断的数据
      const d = diag[diag.length - 1];
      if (d && d.accountId === acct.id) d.noBalance = true;
      invalid.add(upstream);
      continue;
    }
    // 百分比与 token 额度都不是钱，跟「提醒阈值（元）」没法比大小，
    // 拿去比只会得出「永远不熔断」的假结论，直接跳过
    if (!fromEstimate && ['PERCENT', 'TOKEN'].includes(String(unit).toUpperCase())) continue;

    const warn = Number(s.warnThreshold != null ? s.warnThreshold : cfg.globalThreshold);
    if (!Number.isFinite(warn) || warn <= 0) continue;
    const threshold = warn * br;

    const blocked = remaining <= threshold && acct.forceAllow !== true;
    const prev = gate[upstream];
    if (!prev) {
      gate[upstream] = {
        blocked,
        remaining,
        threshold,
        warnThreshold: warn,
        unit,
        accountId: s.accountId,
        name: s.name,
        at: Date.now(),
        estimated: fromEstimate,
        source: fromEstimate ? 'estimate' : 'real',
      };
    } else {
      // 同一上游绑定多个账号：任一账号触发即熔断。
      // 展示哪个余额有讲究——真实余额永远比估算可信，不能为了「更低」把估算顶上去。
      const wasBlocked = prev.blocked;
      prev.blocked = wasBlocked || blocked;
      if (prev.estimated && !fromEstimate) {
        // 之前只有估算、现在拿到了真实余额：以真实为准，但已下的熔断结论不撤销
        if (wasBlocked) prev.blockedByEstimate = true;
        prev.remaining = remaining;
        prev.unit = unit;
        prev.accountId = s.accountId;
        prev.name = s.name;
        prev.estimated = false;
        prev.source = 'real';
      } else if (prev.estimated === fromEstimate && remaining < prev.remaining) {
        prev.remaining = remaining;
        prev.unit = unit;
        prev.accountId = s.accountId;
        prev.name = s.name;
      }
    }
  }

  // 余额查询失败：沿用上次结论（保留原 at，超过有效期后由 proxy 侧 TTL 自动放行）
  if (prevGate) {
    for (const up of Object.keys(prevGate)) {
      if (!gate[up] && invalid.has(up)) gate[up] = prevGate[up];
    }
  }

  // 网关里有这个上游、但没有任何启用账号覆盖它 → 该路根本没有余额数据，熔断无从谈起
  for (const n of names) {
    if (diag.some((d) => d.found && d.gatewayName === n)) continue;
    diag.push({ upstream: n, gatewayName: n, found: true, available: names, reason: 'no_account', name: '', estimated: false });
  }
  gateDiag = diag;
  return gate;
}

/**
 * 账号级状态变化 → 上游级通知（纯函数，便于单测）。
 * 同一上游绑定多个账号时合并成一封，避免内容一模一样的邮件发两遍。
 * @param {Array}    accounts 账号列表
 * @param {Object}   gate     上游名 → 熔断条目
 * @param {Function} stateOf  (accountId) => alertState
 * @param {Function} resolve  (rawUpstream) => 网关上游名
 */
function collectGateTransitions(accounts, gate, stateOf, resolve) {
  const now = Date.now();
  const buckets = new Map();
  const stateWrites = [];

  for (const acct of accounts) {
    const rawUp = upstreamForAccount(acct);
    if (!rawUp) continue;
    const upstream = resolve ? resolve(rawUp) : rawUp;
    if (!upstream) continue;

    const g = gate[upstream];
    // 余额查询失败 / 该账号被跳过时 gate 里没有条目：保持原状态，不能误判为「已恢复」
    if (!g) continue;

    const st = stateOf(acct.id) || {};
    const wasBlocked = !!st.blocked;
    const nowBlocked = !!g.blocked;
    if (nowBlocked === wasBlocked) continue;

    stateWrites.push({
      id: acct.id,
      patch: nowBlocked
        ? { blocked: true, blockAt: now, blockNotifiedAt: now }
        : { blocked: false, blockAt: null, blockNotifiedAt: now, unblockedAt: now },
    });

    let b = buckets.get(upstream);
    if (!b) {
      b = { upstream, blocked: nowBlocked, entry: g, accounts: [] };
      buckets.set(upstream, b);
    }
    // 同一上游的多个账号理论上不会同时出现熔断与解除；真遇上以熔断为准
    if (nowBlocked) b.blocked = true;
    b.accounts.push(acct.name);
  }

  return { transitions: Array.from(buckets.values()), stateWrites };
}

/** 熔断/恢复的边际变化 → 邮件。状态落在 alertStates 里，重启不会重复发。 */
async function notifyGateTransitions(gate, panelUrl) {
  const accounts = store.getAccounts();
  const { transitions, stateWrites } = collectGateTransitions(
    accounts,
    gate,
    (id) => store.getAlertState(id),
    (raw) => (gatewayUpstreamNames().length ? resolveGatewayUpstream(raw).name : raw),
  );

  // 先落状态：即使邮件发送失败，也不会下一轮重复轰炸
  for (const w of stateWrites) store.setAlertState(w.id, w.patch);

  for (const t of transitions) {
    const label = t.accounts.length === 1
      ? t.accounts[0]
      : t.accounts[0] + ' 等 ' + t.accounts.length + ' 个账号';
    try {
      const r = await alertMod.notifyBlock(
        Object.assign({}, t.entry, {
          upstream: t.upstream,
          name: label,
          accounts: t.accounts,
          suggestions: t.blocked ? gateSuggestions(t.upstream) : [],
        }),
        { panelUrl },
        !t.blocked,
      );
      if (r && r.sent) console.log('[alert] ' + (t.blocked ? '熔断' : '解除') + '通知已发：' + t.upstream + ' · ' + r.subject);
      else if (r && r.reason) console.log('[alert] ' + t.upstream + ' 通知跳过：' + r.reason);
    } catch (e) {
      console.error('[alert] 熔断通知失败:', e.message);
    }
  }
}

async function refreshAll(fromSchedule) {
  const accounts = store.getAccounts().filter((a) => a.enabled !== false);
  const snapshots = await mapLimit(accounts, 4, (a) => queryAccount(a));

  const disabled = store.getAccounts()
    .filter((a) => a.enabled === false)
    .map((a) => Object.assign(buildSnapshotBase(a), {
      ok: null,
      skipped: true,
      updatedAt: Date.now(),
      stats: store.stats(a.id),
    }));

  const all = snapshots.concat(disabled);

  const panelUrl = localUrls(store.getSettings().port)[0];

  try {
    const gateCfg = store.getAlertConfig();
    balanceGate = buildGate(snapshots, balanceGate);
    // 关掉熔断后不能留旧状态：否则重新打开时 alertStates 里还写着「已熔断」，
    // 第一次真正触发会被当成「没有变化」，熔断邮件就永远不发。
    if (gateCfg.blockEnabled === false) {
      for (const acct of store.getAccounts()) {
        if (store.getAlertState(acct.id).blocked) {
          store.setAlertState(acct.id, { blocked: false, blockAt: null });
        }
      }
    }
    for (const s of all) {
      const acct = store.getAccount(s.accountId);
      const rawUp = upstreamForAccount(acct);
      const d = gateDiag.find((x) => x.accountId === s.accountId) || null;
      const upstream = d ? (d.gatewayName || d.upstream) : rawUp;
      const g = balanceGate[upstream];
      s.upstream = upstream;
      s.upstreamRaw = rawUp;
      s.gateMatched = d ? d.found : null;      // null = 该账号被停用 / 未参与
      s.gateReason = d ? d.reason : null;      // ok | renamed | not_found | no_account
      s.gateUpstreams = d ? (d.available || []) : [];
      s.blocked = !!(g && g.blocked);
      s.blockThreshold = g ? g.threshold : null;
      s.blockRemaining = g ? g.remaining : null;
      s.blockUnit = g ? (g.unit || s.unit || null) : null;
      // 余额本身是不是估算出来的 / 熔断结论是不是估算触发的——两种都要在页面上说清楚
      s.blockedEstimated = !!(g && g.estimated);
      s.blockedByEstimate = !!(g && (g.blockedByEstimate || (g.blocked && g.estimated)));
    }
    await notifyGateTransitions(balanceGate, panelUrl);
  } catch (e) {
    console.error('[gate] 熔断计算失败:', e.message);
  }

  // 普通余额告警放在熔断之后：被熔断的账号已由熔断邮件通知，
  // entries 里带上 blocked 标记，evaluate 会跳过它们，同一轮不再重复发一封提醒。
  try {
    const entries = snapshots
      .filter((s) => s.ok && s.remaining != null)
      .map((s) => ({
        accountId: s.accountId,
        name: s.name,
        providerName: s.providerName,
        unit: s.unit,
        remaining: s.remaining,
        warnThreshold: s.warnThreshold,
        todaySpent: (s.usage && s.usage.today != null) ? s.usage.today : s.stats.todaySpent,
        weekSpent: (s.usage && s.usage.week != null) ? s.usage.week : s.stats.weekSpent,
        dailyRate: s.stats.dailyRate,
        daysLeft: s.stats.daysLeft,
        blocked: !!s.blocked,
        ok: true,
      }));
    const mailRes = await alertMod.maybeNotify(entries, { panelUrl });
    // 池级（全挂 / 查询失败）单独一轮，桌面端原本在本地做，现在由网关自己发
    const poolRes = await alertMod.notifyAnomalies(all, { panelUrl });
    await alertMod.maybeDailyReport(all, { panelUrl });
    // 把本轮告警推给前端，页面开着就能弹系统通知（替代桌面端 exe 的托盘提醒）
    const alertEvents = [].concat(
      (mailRes && mailRes.events) || [],
      (poolRes && poolRes.events) || [],
    );
    if (alertEvents.length) {
      broadcast({
        type: 'alert',
        at: Date.now(),
        data: alertEvents.map((e) => ({
          name: e.name || '',
          level: e.level || 0,
          remaining: e.remaining,
          unit: e.unit || '',
          note: e.note || '',
          daysLeft: e.daysLeft,
        })),
      });
    }
  } catch (e) {
    console.error('[alert] 处理告警时出错:', e.message);
  }

  broadcast({ type: 'snapshot', data: all, gateDiag, at: Date.now(), fromSchedule: !!fromSchedule });
  lastSnapshots = all;
  // 熔断期间缩短下一次刷新间隔，并同步给前端倒计时
  resetSchedule();
  broadcast({ type: 'tick', nextRefreshAt });
  return all;
}

let lastSnapshots = [];

/* ---------------- SSE ---------------- */

const sseClients = new Set();

function broadcast(payload) {
  const msg = 'data: ' + JSON.stringify(payload) + '\n\n';
  sseClients.forEach((res) => {
    try { res.write(msg); } catch (e) { sseClients.delete(res); }
  });
}

/* ---------------- 路由 ---------------- */

async function handleApi(req, res, urlObj, opts) {
  const pathname = urlObj.pathname;
  const method = req.method;

  const send = (obj, status) => json(res, obj, status);

  try {
    // 轻量健康检查：前端用它判断「面板是否可达」，用于离线提示与自动重连
    if (pathname === '/api/health' && method === 'GET') {
      return send({ ok: true, at: Date.now(), uptime: Math.round(process.uptime()) });
    }

    if (pathname === '/api/bootstrap' && method === 'GET') {
      const settings = store.getSettings();
      // v22.3.0：同步令牌只写不读。旧实现在 bootstrap 里把 syncToken 明文回给浏览器，现统一掩码。
      const settingsOut = Object.assign({}, settings);
      settingsOut.syncTokenSet = !!settingsOut.syncToken;
      if (settingsOut.syncToken) settingsOut.syncToken = '******';
      const alertCfg = Object.assign({}, store.getAlertConfig());
      if (alertCfg.smtpPass) alertCfg.smtpPass = '******';
      return send({
        ok: true,
        providers: providers.listMeta(),
        accounts: store.getAccounts().map(store.maskAccount),
        settings: settingsOut,
        alert: alertCfg,
        snapshots: lastSnapshots,
        gateDiag,
        alertStates: store.load().alertStates,
        urls: localUrls(settings.port),
        versions: { node: process.version, platform: process.platform },
      });
    }

    // 从网关的上游配置一键导入云端账号
    if (pathname === '/api/import-upstreams' && method === 'POST') {
      const map = {
        deepseek: 'deepseek', zhipu: 'zhipu', moonshot: 'moonshot',
        baichuan: 'baichuan', qwen: 'bailian', stepfun: 'stepfun',
        minimax: 'minimax',
      };
      const list = (typeof opts.getUpstreams === 'function' ? opts.getUpstreams() : []) || [];
      const existing = store.getAccounts();
      const added = [];
      const skipped = [];

      list.forEach((u) => {
        // 先用别名反查平台（ds / deepseek-chat / qwen 这些自建名也认），再回落到预设名
        const pid = providerOfUpstreamName(u.name) || map[u.name];
        // 名字能识别成知名云平台时，即使被标成 local（自建中转）也允许导入
        if (u.kind !== 'cloud' && !pid) { skipped.push({ name: u.name, why: '本地节点无需余额查询' }); return; }
        if (!u.key) { skipped.push({ name: u.name, why: '未配置 Key' }); return; }
        if (!pid) { skipped.push({ name: u.name, why: '平台未识别' }); return; }
        const found = existing.find((a) => (a.upstream && a.upstream === u.name) ||
          (a.provider === pid && a.name === u.name));
        if (found) {
          const hasKey = !!(found.credential && String(found.credential.apiKey || '').trim());
          if (!hasKey && u.key) {
            store.upsertAccount({ id: found.id, credential: { apiKey: u.key } });
            added.push(u.name + '（补 Key）');
          } else {
            skipped.push({ name: u.name, why: '已存在' });
          }
          return;
        }
        store.upsertAccount({
          name: u.name,
          provider: pid,
          upstream: u.name,   // 绑定网关上游名，熔断时精确定位
          credential: { apiKey: u.key },
          enabled: true,
        });
        added.push(u.name);
      });

      console.log('[usage] 从上游导入 ' + added.length + ' 个账号: ' + added.join(', '));
      return send({ ok: true, added: added, skipped: skipped });
    }

    if (pathname === '/api/providers' && method === 'GET') {
      return send({ ok: true, providers: providers.listMeta() });
    }

    if (pathname === '/api/accounts' && method === 'GET') {
      return send({ ok: true, accounts: store.getAccounts().map(store.maskAccount) });
    }

// 供安卓 App 同步账号配置（含密钥）。
// e03：导出内容含上游 API Key 原文，必须始终鉴权 —— 未设置 syncToken 时直接拒绝，
// 不再「留空就放行」；已设置时用常量时间比较（?token= 或 X-Sync-Token 头）。
if (pathname === '/api/accounts/export' && method === 'GET') {
  const s = store.getSettings();
  const token = urlObj.searchParams.get('token') || String(req.headers['x-sync-token'] || '');
  const expect = String(s.syncToken || '');
  if (!expect) {
    return send({ ok: false, error: '未设置同步令牌，已拒绝导出账号凭据；请先在设置中设置 syncToken 后携带 ?token= 重试' }, 403);
  }
  const crypto = require('crypto');
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(expect, 'utf8');
  const same = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!same) {
    return send({ ok: false, error: '同步令牌不正确' }, 401);
  }
  return send({ ok: true, accounts: store.getAccounts() });
}

    if (pathname === '/api/accounts' && method === 'POST') {
      const body = await readBody(req);
      // 估算基准变了就重置基准时间，否则沿用上次的，避免每次保存都把窗口往后推
      if (body.options && body.options.estBase !== undefined) {
        const prev = body.id ? store.getAccount(body.id) : null;
        const oldBase = prev && prev.options ? prev.options.estBase : undefined;
        const changed = String(body.options.estBase) !== String(oldBase == null ? '' : oldBase);
        if (changed) body.options.estBaseAt = Date.now();
        else if (prev && prev.options && prev.options.estBaseAt) body.options.estBaseAt = prev.options.estBaseAt;
      }
      const saved = store.upsertAccount(body);
      broadcast({ type: 'accounts', accounts: store.getAccounts().map(store.maskAccount) });
      return send({ ok: true, account: saved, accounts: store.getAccounts().map(store.maskAccount) });
    }

    let m = pathname.match(/^\/api\/accounts\/([^/]+)\/delete$/);
    if (m && method === 'POST') {
      store.removeAccount(m[1]);
      rawCache.delete(m[1]);
      // 快照缓存也要同步剔除，否则前端 reload 拿到旧数据，卡片会一直留着
      lastSnapshots = lastSnapshots.filter((s) => s.accountId !== m[1]);
      broadcast({ type: 'accounts', accounts: store.getAccounts().map(store.maskAccount) });
      broadcast({ type: 'snapshot', data: lastSnapshots, at: Date.now() });
      return send({ ok: true });
    }

    m = pathname.match(/^\/api\/accounts\/([^/]+)\/toggle$/);
    if (m && method === 'POST') {
      const acc = store.getAccount(m[1]);
      if (!acc) return send({ ok: false, error: '账号不存在' }, 404);
      const next = !(acc.enabled !== false);
      store.upsertAccount({ id: acc.id, enabled: next });
      // 快照里的 enabled 同步改掉，否则要等下一轮刷新卡片才变灰
      lastSnapshots = lastSnapshots.map((s) => (
        s.accountId === acc.id
          ? Object.assign({}, s, { enabled: next, ok: next ? s.ok : null, skipped: !next })
          : s
      ));
      broadcast({ type: 'snapshot', data: lastSnapshots, at: Date.now() });
      return send({ ok: true, accounts: store.getAccounts().map(store.maskAccount) });
    }

    m = pathname.match(/^\/api\/accounts\/([^/]+)\/move$/);
    if (m && method === 'POST') {
      const body = await readBody(req);
      store.moveAccount(m[1], body.dir === 'up' ? -1 : 1);
      return send({ ok: true, accounts: store.getAccounts().map(store.maskAccount) });
    }

    m = pathname.match(/^\/api\/accounts\/([^/]+)\/history$/);
    if (m && method === 'GET') {
      const range = urlObj.searchParams.get('range') || '24h';
      const map = { '6h': 6, '24h': 24, '7d': 168, '30d': 720 };
      const hours = map[range] || 24;
      const since = Date.now() - hours * 3600000;
      const pts = store.getHistory(m[1], since);
      return send({ ok: true, points: pts, range });
    }

    m = pathname.match(/^\/api\/accounts\/([^/]+)\/clear-history$/);
    if (m && method === 'POST') {
      const s = store.load();
      if (s.history[m[1]]) s.history[m[1]] = [];
      store.saveHistory();
      return send({ ok: true });
    }

    if (pathname === '/api/refresh' && method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      if (body.id) {
        const acc = store.getAccount(body.id);
        if (!acc) return send({ ok: false, error: '账号不存在' }, 404);
        const snap = await queryAccount(acc);
        broadcast({ type: 'account', data: snap });
        return send({ ok: true, snapshot: snap, gateDiag });
      }
      const all = await refreshAll(false);
      return send({ ok: true, snapshots: all, gateDiag });
    }

    m = pathname.match(/^\/api\/accounts\/([^/]+)\/raw$/);
    if (m && method === 'GET') {
      const cached = rawCache.get(m[1]);
      return send({ ok: true, raw: cached ? cached.raw : null, at: cached ? cached.at : null });
    }

    if (pathname === '/api/settings' && method === 'POST') {
      const body = await readBody(req);
      const patch = {
        autoRefresh: body.autoRefresh,
        refreshIntervalSec: body.refreshIntervalSec,
        compactMode: body.compactMode,
        openBrowser: body.openBrowser,
      };
      // syncToken 语义：非空字符串＝设置新令牌；******＝保持不变；clearSyncToken:true＝清空；
      // 留空且未要求清空＝保持不变（避免误清导致导出失效）。只写不读，响应里永远只有掩码。
      if (typeof body.syncToken === 'string') {
        const t = body.syncToken.trim();
        if (t && t !== '******') {
          if (t.length > 256 || /[\r\n\0]/.test(t)) return send({ ok: false, error: '同步令牌不合法（最长 256 字符，不能含换行或控制字符）' }, 400);
          patch.syncToken = t;
        }
      }
      if (body.clearSyncToken === true) patch.syncToken = '';
      const settings = store.updateSettings(patch);
      const settingsOut = Object.assign({}, settings);
      settingsOut.syncTokenSet = !!settingsOut.syncToken;
      if (settingsOut.syncToken) settingsOut.syncToken = '******';
      broadcast({ type: 'settings', settings: settingsOut });
      return send({ ok: true, settings: settingsOut });
    }

    if (pathname === '/api/alert' && method === 'POST') {
      const body = await readBody(req);
      // 前端拿不到明文授权码时用 ****** 表示「保持不变」
      if (body.smtpPass === '******') delete body.smtpPass;
      const cfg = store.updateAlertConfig(body);
      return send({ ok: true, alert: cfg });
    }

    if (pathname === '/api/alert/test' && method === 'POST') {
      const r = await alertMod.sendTestMail();
      store.pushAlertLog({ ok: true, type: 'test', accounts: ['测试'], recipients: r.recipients, subject: '[测试]' });
      return send({ ok: true, result: r });
    }

    if (pathname === '/api/alert/log' && method === 'GET') {
      return send({ ok: true, log: store.getAlertLog() });
    }

    if (pathname === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      res.write('data: ' + JSON.stringify({ type: 'hello', at: Date.now() }) + '\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    return send({ ok: false, error: '接口不存在: ' + pathname }, 404);
  } catch (e) {
    return send({ ok: false, error: e.message || String(e) }, 500);
  }
}

function serveStatic(req, res, urlObj) {
  let rel = decodeURIComponent(urlObj.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([.][.][/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      // SPA fallback
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, buf2) => {
        if (e2) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        res.end(buf2);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      // 本地服务随时可能升级，静态资源一律要求回源校验，
      // 避免手机浏览器拿旧 CSS/JS 渲染出新版页面（布局错乱假象）。
      'cache-control': 'no-cache, no-transform',
    });
    res.end(buf);
  });
}

/* ---------------- 合并进网关：导出路由 ---------------- */

let nextRefreshAt = 0;
let timerStarted = false;

function resetSchedule() {
  const s = store.getSettings();
  const base = Math.max(10, Number(s.refreshIntervalSec) || 60);
  // 有上游处于熔断时，最多 60 秒刷一次余额：充值后能尽快自动恢复
  const blocked = Object.keys(balanceGate).some((k) => balanceGate[k] && balanceGate[k].blocked);
  const sec = blocked ? Math.min(base, 60) : base;
  nextRefreshAt = Date.now() + sec * 1000;
}

function startTimers() {
  if (timerStarted) return;
  timerStarted = true;
  resetSchedule();
  setInterval(() => {
    const s = store.getSettings();
    if (s.autoRefresh === false) return;
    if (Date.now() < nextRefreshAt) return;
    resetSchedule();
    refreshAll(true).catch((e) => console.error('[usage] 刷新失败:', e.message));
    broadcast({ type: 'tick', nextRefreshAt });
  }, 2000);
}

/**
 * 返回一个 (req, res, pathname, search) => void 的处理函数。
 * pathname 是去掉 /usage 前缀后的路径，例如 /api/bootstrap、/、/app.js
 */
function createRouter(opts) {
  opts = opts || {};
  ctx = opts;
  try { store.dedupeAccounts(); } catch (e) { console.error('[usage] 清理重复账号失败:', e.message); }
  startTimers();
  // 首次拉取放在后台，不阻塞网关启动
  setTimeout(() => {
    refreshAll(false).catch((e) => console.error('[usage] 首次查询失败:', e.stack || e.message));
  }, 1200);

  return function handleUsage(req, res, pathname, search) {
    const urlObj = new URL((pathname || '/') + (search || ''), 'http://usage.local');
    if (urlObj.pathname.startsWith('/api/')) {
      handleApi(req, res, urlObj, opts);
    } else {
      serveStatic(req, res, urlObj);
    }
  };
}

module.exports = {
  createRouter,
  getBalanceGate: () => balanceGate,
  DATA_DIR: store.DATA_DIR,
  // 仅测试用：熔断是最后一道闸，阈值/别名这些分支必须能被单测覆盖
  __test: { buildGate, resolveGatewayUpstream, providerOfUpstreamName, upstreamForAccount, collectGateTransitions },
};
