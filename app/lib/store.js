'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 合并进网关后由外部注入；独立运行时回落到项目根/data
const DATA_DIR = process.env.USAGE_DATA_DIR || path.join(__dirname, '..', 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

// e04：账号密钥 / SMTP 授权码 / 同步令牌 在 config.json 里落盘加密
//   配置了 SECRET_FILE → v1（与网关上游 Key 同一把密钥）；否则用本机密钥 v2（data/.secret.key）。
//   内存里的 state 始终是明文；只有写盘那一刻加密。
const secretBox = require('./secret-box');
// 与网关（proxy.js）共用同一把本机密钥：在网关进程里 process.env.DATA_DIR 是根数据目录
// （USAGE_DATA_DIR 是它下面的 usage 子目录）。单独运行 store 测试/脚本且没有 DATA_DIR 时回落到 USAGE_DATA_DIR。
// 若不统一，proxy.js 后一次 init 会把单例状态切到根目录，与 store 早先的 init 不一致，重启后可能解不开已加密的字段。
const SECRET_KEY_DIR = process.env.DATA_DIR || DATA_DIR;
secretBox.init({ dataDir: SECRET_KEY_DIR, secretFile: process.env.SECRET_FILE || '' });

function encryptField(v) {
  if (typeof v !== 'string' || !v) return v;
  if (secretBox.isEncrypted(v)) return v;
  return secretBox.encrypt(v) || v;
}

function decryptField(v) {
  if (typeof v !== 'string' || !v) return v;
  if (!secretBox.isEncrypted(v)) return v;
  return secretBox.decrypt(v);
}

/** 把内存状态转成「落盘形态」：敏感字段加密；不修改内存对象。 */
function toDiskConfig(s) {
  const out = {
    settings: Object.assign({}, s.settings),
    alert: Object.assign({}, s.alert),
    alertStates: s.alertStates,
    alertLog: s.alertLog.slice(-200),
    accounts: (s.accounts || []).map((a) => {
      if (!a.credential) return a;
      const cred = {};
      Object.keys(a.credential).forEach((k) => { cred[k] = encryptField(a.credential[k]); });
      return Object.assign({}, a, { credential: cred });
    }),
  };
  if (out.settings.syncToken) out.settings.syncToken = encryptField(out.settings.syncToken);
  if (out.alert.smtpPass) out.alert.smtpPass = encryptField(String(out.alert.smtpPass));
  return out;
}

const MAX_POINTS_PER_ACCOUNT = 20000;
const KEEP_DAYS = 30;
// 收件邮箱上限：只是防误配置导致的发信风暴，正常用量远达不到
const MAX_ALERT_TO = 20;
const MAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.warn('[store] 读取失败，使用默认值:', file, e.message);
    return fallback;
  }
}

// 每个文件各用一个定时器。
// 原来所有文件共用一个 writeTimer，saveConfig() 紧接着 saveHistory() 时，
// 后一次会把前一次的定时器 clearTimeout 掉，config.json 永远落不了盘
// （表现为：删掉的账号重启后复活、告警状态回滚）。
const writeTimers = new Map();
// 待写内容按文件记住最新一份：退出时用它补写，避免 400ms 窗口内丢数据
const pendingWrites = new Map();

function writeJsonThrottled(file, obj) {
  pendingWrites.set(file, obj);
  clearTimeout(writeTimers.get(file));
  writeTimers.set(file, setTimeout(() => {
    writeTimers.delete(file);
    const data = pendingWrites.get(file);
    pendingWrites.delete(file);
    try {
      writeJsonNow(file, data);
    } catch (e) {
      // 写盘失败不能把服务带走（Windows 上杀软/OneDrive 锁文件时会报 EPERM）
      console.warn('[store] 写入失败，已跳过本次：' + file + ' · ' + e.message);
    }
  }, 400));
}

// 把还没落盘的写入立刻执行掉。告警去重完全依赖 alertStates 落盘，
// 丢一次就会在重启后把旧告警重新发一遍，所以退出前必须 flush。
function flushPendingWrites() {
  for (const [file, obj] of pendingWrites) {
    clearTimeout(writeTimers.get(file));
    writeTimers.delete(file);
    try {
      writeJsonNow(file, obj);
    } catch (e) {
      console.warn('[store] 退出前写入失败：' + file + ' · ' + e.message);
    }
  }
  pendingWrites.clear();
}

process.on('exit', flushPendingWrites);
// SIGINT / SIGTERM 的默认行为不触发 exit 钩子，只能自己接管后再退出。
// 注册监听器会取消默认终止，因此这里 flush 完必须显式 process.exit。
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    flushPendingWrites();
    process.exit(0);
  });
}

function writeJsonNow(file, obj) {
  ensureDir();
  // tmp 带 pid：多开或上一轮残留的 .tmp 不会互相覆盖
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // POSIX 允许 rename 覆盖正被打开的文件，Windows 报 EPERM/EBUSY。
    // 先删除目标再改名，这是 Windows 上唯一稳定的写法。
    try { fs.rmSync(file, { force: true }); } catch (_) { /* ignore */ }
    fs.renameSync(tmp, file);
  }
}

let state = null;

function load() {
  if (state) return state;
  ensureDir();
  const cfg = readJson(CONFIG_FILE, null) || {};
  // e04：把落盘的密文解回内存明文（老数据是明文则原样保留）
  if (cfg.settings && typeof cfg.settings.syncToken === 'string' && cfg.settings.syncToken) cfg.settings.syncToken = decryptField(cfg.settings.syncToken);
  if (cfg.alert && typeof cfg.alert.smtpPass === 'string' && cfg.alert.smtpPass) cfg.alert.smtpPass = decryptField(cfg.alert.smtpPass);
  if (Array.isArray(cfg.accounts)) {
    cfg.accounts.forEach((a) => {
      if (!a || !a.credential) return;
      Object.keys(a.credential).forEach((k) => { if (typeof a.credential[k] === 'string') a.credential[k] = decryptField(a.credential[k]); });
    });
  }
  state = {
    settings: Object.assign(
      {
        port: Number(process.env.PORT) || 8780,
        autoRefresh: true,
        refreshIntervalSec: 300,
        openBrowser: true,
        compactMode: false,
        // 安卓 App 同步用令牌；留空则不校验（仅建议在内网使用）
        syncToken: '',
      },
      cfg.settings || {},
    ),
    // 邮件告警配置：SMTP + 收件人 + 全局阈值
    alert: Object.assign(
      {
        enabled: true,
        // 发件通道留空：首次使用请在「用量 → 设置」里填自己的 SMTP 账号与授权码。
        // 这里绝对不能写默认账号——发布包会被任何人解压，等于把邮箱送出去。
        smtpHost: 'smtp.163.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: '',
        smtpPass: '',
        fromName: 'AI 用量监控',
        to: [],
        globalThreshold: 10,
        criticalRatio: 0.2,
        // 余额熔断：剩余 ≤ 提醒阈值 × blockRatio 时暂停该上游并返回 402
        blockEnabled: true,
        blockRatio: 0.5,
        // 平台查不到真实余额时，是否用「基准余额 − 网关消耗 × 单价」的估算值参与熔断
        // 默认开：DeepSeek 用中转 Key 时余额接口必然失败，不估算等于没熔断
        blockUseEstimate: true,
        notifyOnBlock: true,
        // 熔断解除单独开关：和普通「余额恢复通知」分开，关掉余额提醒也不必丢掉熔断恢复
        notifyOnUnblock: true,
        remindIntervalMin: 180,
        notifyOnRecover: true,
        // 桌面端搬过来的三条：按消耗速度预警、全池不可用、余额查询失败
        etaDays: 3,
        notifyOnPoolDown: true,
        notifyOnProbeFail: true,
        // 每日用量日报（默认关闭，开启后每天 reportHour 点后发一封）
        reportEnabled: false,
        reportHour: 9,
      },
      cfg.alert || {},
    ),
    accounts: Array.isArray(cfg.accounts) ? cfg.accounts : [],
    history: readJson(HISTORY_FILE, {}) || {},
    alertStates: cfg.alertStates || {},
    alertLog: Array.isArray(cfg.alertLog) ? cfg.alertLog.slice(-200) : [],
  };
  return state;
}

function saveConfig() {
  const s = load();
  writeJsonThrottled(CONFIG_FILE, toDiskConfig(s));
}

function saveHistory() {
  const s = load();
  writeJsonThrottled(HISTORY_FILE, s.history);
}

function newId() {
  return 'acc_' + crypto.randomBytes(4).toString('hex');
}

function getAccounts() {
  return load().accounts;
}

function getAccount(id) {
  return load().accounts.find((a) => a.id === id);
}

function upsertAccount(input) {
  const s = load();
  const now = Date.now();
  const existing = input.id && s.accounts.find((a) => a.id === input.id);

  const base = existing || {
    id: newId(),
    createdAt: now,
  };

  const merged = Object.assign({}, base, {
    name: input.name || (existing && existing.name) || '未命名',
    provider: input.provider || base.provider,
    enabled: input.enabled === undefined ? (base.enabled === undefined ? true : base.enabled) : !!input.enabled,
    options: Object.assign({}, base.options || {}, input.options || {}),
    credential: input.credential ? Object.assign({}, base.credential || {}, input.credential) : (base.credential || {}),
    warnThreshold: input.warnThreshold === undefined ? base.warnThreshold : input.warnThreshold,
    // 绑定到网关上游名（如 deepseek / qwen）；留空则按 provider 自动匹配
    upstream: input.upstream === undefined ? (base.upstream || '') : String(input.upstream || '').trim(),
    // 余额低于熔断阈值时仍强制放行（人工覆盖）
    forceAllow: input.forceAllow === undefined ? !!base.forceAllow : !!input.forceAllow,
    updatedAt: now,
  });

  if (existing) {
    s.accounts[s.accounts.indexOf(existing)] = merged;
  } else {
    s.accounts.push(merged);
  }
  saveConfig();
  return maskAccount(merged);
}

function removeAccount(id) {
  const s = load();
  const idx = s.accounts.findIndex((a) => a.id === id);
  if (idx >= 0) s.accounts.splice(idx, 1);
  delete s.history[id];
  saveConfig();
  saveHistory();
}

function moveAccount(id, dir) {
  const s = load();
  const idx = s.accounts.findIndex((a) => a.id === id);
  if (idx < 0) return null;
  const target = idx + dir;
  if (target < 0 || target >= s.accounts.length) return null;
  const tmp = s.accounts[idx];
  s.accounts[idx] = s.accounts[target];
  s.accounts[target] = tmp;
  saveConfig();
  return true;
}

function maskSecret(v) {
  const s = String(v == null ? '' : v);
  if (!s) return '';
  if (s.length <= 8) return s.slice(0, 2) + '***';
  return s.slice(0, 4) + '***' + s.slice(-4);
}

/** 对外输出账号时不带明文密钥 */
function maskAccount(a) {
  const cred = {};
  Object.keys(a.credential || {}).forEach((k) => {
    cred[k] = maskSecret(a.credential[k]);
  });
  return {
    id: a.id,
    name: a.name,
    provider: a.provider,
    enabled: a.enabled !== false,
    options: a.options || {},
    warnThreshold: a.warnThreshold,
    upstream: a.upstream || '',
    forceAllow: !!a.forceAllow,
    hasCredential: Object.keys(a.credential || {}).length > 0,
    masked: cred,
    updatedAt: a.updatedAt,
  };
}

function getSettings() {
  return load().settings;
}

function updateSettings(patch) {
  const s = load();
  // 只写入明确给出的字段，避免 undefined 覆盖掉已有配置（如 syncToken）
  Object.keys(patch || {}).forEach((k) => {
    if (patch[k] !== undefined) s.settings[k] = patch[k];
  });
  saveConfig();
  return s.settings;
}

/* ---------------- 告警 ---------------- */

function getAlertConfig() {
  return load().alert;
}

function updateAlertConfig(patch) {
  const s = load();
  s.alert = Object.assign({}, s.alert, patch || {});
  // 兼容手改配置：逗号/分号/空白分隔的字符串也当成列表
  if (typeof s.alert.to === 'string') {
    s.alert.to = s.alert.to.split(/[,;，；\s]+/);
  }
  if (Array.isArray(s.alert.to)) {
    const seen = new Set();
    s.alert.to = s.alert.to
      .map((x) => String(x == null ? '' : x).trim())
      .filter((x) => MAIL_RE.test(x))
      .filter((x) => {
        const k = x.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, MAX_ALERT_TO);
  }
  saveConfig();
  const masked = Object.assign({}, s.alert);
  if (masked.smtpPass) masked.smtpPass = maskSecret(masked.smtpPass);
  return masked;
}

function getAlertState(id) {
  return load().alertStates[id] || { level: 0, lastSentAt: 0, lastLevel: 0 };
}

function setAlertState(id, patch) {
  const s = load();
  s.alertStates[id] = Object.assign({}, s.alertStates[id] || { level: 0, lastSentAt: 0, lastLevel: 0 }, patch);
  saveConfig();
  return s.alertStates[id];
}

function pushAlertLog(entry) {
  const s = load();
  s.alertLog.push(Object.assign({ at: Date.now() }, entry));
  if (s.alertLog.length > 200) s.alertLog = s.alertLog.slice(-200);
  saveConfig();
  return s.alertLog;
}

function getAlertLog() {
  return load().alertLog.slice().reverse();
}

/* ---------------- 历史与统计 ---------------- */

function appendPoint(accountId, value, unit) {
  if (value == null || !Number.isFinite(value)) return;
  const s = load();
  const arr = s.history[accountId] || (s.history[accountId] = []);
  const last = arr[arr.length - 1];
  const now = Date.now();
  if (last) {
    // 值没变且间隔很短 -> 只移动时间戳，避免文件膨胀
    if (last.v === value && now - last.t < 10 * 60 * 1000) {
      last.t = now;
      return;
    }
    if (now - last.t < 15 * 1000) return; // 高频抖动保护
  }
  arr.push({ t: now, v: value, u: unit });
  if (arr.length > MAX_POINTS_PER_ACCOUNT) arr.splice(0, arr.length - MAX_POINTS_PER_ACCOUNT);
  trim(arr);
  saveHistory();
}

function trim(arr) {
  const cutoff = Date.now() - KEEP_DAYS * 86400000;
  let cut = 0;
  while (cut < arr.length && arr[cut].t < cutoff) cut++;
  if (cut > 0) arr.splice(0, cut);
}

function getHistory(accountId, sinceMs) {
  const s = load();
  const arr = s.history[accountId] || [];
  const since = sinceMs || 0;
  return arr.filter((p) => p.t >= since);
}

/**
 * 根据本地快照推算消耗：
 * 只累加「下降」的相邻差值，这样中途充值导致的上涨不会被算成负消耗。
 */
function sumDrops(points) {
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1].v;
    const cur = points[i].v;
    if (Number.isFinite(prev) && Number.isFinite(cur) && prev > cur) sum += prev - cur;
  }
  return sum;
}

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function stats(accountId) {
  const s = load();
  const arr = (s.history[accountId] || []).slice();
  const now = Date.now();
  const dayStart = startOfDay(now);
  const weekStart = now - 7 * 86400000;

  const todayPts = arr.filter((p) => p.t >= dayStart);
  const weekPts = arr.filter((p) => p.t >= weekStart);

  const todaySpent = sumDrops(todayPts);
  const weekSpent = sumDrops(weekPts);

  // 日均：至少要有一小时的样本才估算，否则偏得太离谱
  const span = weekPts.length >= 2 ? (weekPts[weekPts.length - 1].t - weekPts[0].t) : 0;
  let dailyRate = null;
  if (span >= 3600000) {
    dailyRate = (weekSpent / span) * 86400000;
  }

  const latest = arr.length ? arr[arr.length - 1] : null;

  // 相邻点上涨 = 充值（余额接口不会因为用量回涨）。
  // 阈值取 0.01 与 0.1% 的较大者，滤掉浮点抖动和两位小数四舍五入。
  const charges = [];
  for (let i = 1; i < arr.length; i++) {
    const d = arr[i].v - arr[i - 1].v;
    if (Number.isFinite(d) && d > Math.max(0.01, Math.abs(arr[i - 1].v) * 0.001)) {
      charges.push({ t: arr[i].t, amount: d, before: arr[i - 1].v, after: arr[i].v, unit: arr[i].u || null });
    }
  }
  const charge24h = charges.filter((c) => c.t >= now - 86400000);
  const lastCharge = charges.length ? charges[charges.length - 1] : null;
  const charged24h = charge24h.reduce((a, c) => a + c.amount, 0);

  let daysLeft = null;
  if (latest && dailyRate && dailyRate > 0) {
    daysLeft = latest.v / dailyRate;
  }

  // 日均口径：充值会把一段消耗史切成两截。
  // 用「最后一次充值之后」的点算速率，预测才反映当前的实际花钱速度；
  // 但刚充值后的一小段样本噪声极大（几毛钱波动就能把 dailyRate 翻倍，daysLeft 在预警线附近抖动，
  // 导致提醒/恢复邮件来回发）。v22.1.1 起要求充值后至少 4 小时样本才用新窗口，否则退回全窗口。
  const MIN_RATE_SPAN_MS = 4 * 3600 * 1000;
  let rateSince = null;
  if (lastCharge && weekPts.length >= 2) {
    const after = weekPts.filter((p) => p.t >= lastCharge.t);
    if (after.length >= 2 && after[after.length - 1].t - after[0].t >= MIN_RATE_SPAN_MS) {
      const span2 = after[after.length - 1].t - after[0].t;
      const spent2 = sumDrops(after);
      if (spent2 > 0) {
        dailyRate = (spent2 / span2) * 86400000;
        rateSince = lastCharge.t;
        if (latest) daysLeft = latest.v / dailyRate;
      }
    }
  }

  return {
    todaySpent,
    weekSpent,
    dailyRate,
    daysLeft,
    // 充值识别结果：前端用来把「余额上涨」标成充值，而不是当成异常波动
    charges: charges.slice(-20),
    lastChargeAt: lastCharge ? lastCharge.t : null,
    lastChargeAmount: lastCharge ? lastCharge.amount : null,
    charged24h,
    rateSince,
    pointCount: arr.length,
    firstTrackedAt: arr.length ? arr[0].t : null,
    unit: latest ? latest.u : null,
    /** 消耗是本地推算出来的，不是平台给的账单 */
    source: 'local',
  };
}


/**
 * 清理重复账号：同一 provider +（绑定上游或账号名）只保留一个。
 * 优先保留带 credential 的，合并阈值 / 强制放行 / options。
 * 用于修复历史重复导入留下的多张相同卡片。
 */
function dedupeAccounts() {
  const s = load();
  if (!Array.isArray(s.accounts) || s.accounts.length < 2) return 0;
  const hasCred = (a) => !!(a.credential && Object.keys(a.credential).length);
  const byKey = new Map();
  const out = [];
  let removed = 0;

  for (const a of s.accounts) {
    const credKey = a.credential && String(a.credential.apiKey || '').trim();
    const key = credKey
      ? 'k:' + String(a.provider || '') + ':' + credKey
      : String(a.provider || '') + '|' + String(a.upstream || a.name || '');
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, a); out.push(a); continue; }

    const keep = hasCred(prev) ? prev : (hasCred(a) ? a : prev);
    const drop = keep === prev ? a : prev;

    keep.credential = Object.assign({}, drop.credential || {}, keep.credential || {});
    if (keep.warnThreshold == null) keep.warnThreshold = drop.warnThreshold;
    if (keep.forceAllow == null) keep.forceAllow = drop.forceAllow;
    if (!keep.upstream) keep.upstream = drop.upstream;
    if (!keep.options || !Object.keys(keep.options).length) {
      keep.options = Object.assign({}, drop.options || {});
    }
    if (keep === a && keep !== prev) {
      const idx = out.indexOf(prev);
      if (idx >= 0) out[idx] = keep;
    }
    byKey.set(key, keep);
    removed++;
  }

  if (removed) {
    s.accounts = out;
    saveConfig();
    console.log('[store] 已清理重复账号 ' + removed + ' 个，剩余 ' + out.length + ' 个');
  }
  return removed;
}

module.exports = {
  load,
  saveConfig,
  saveHistory,
  getAccounts,
  getAccount,
  upsertAccount,
  removeAccount,
  moveAccount,
  maskAccount,
  maskSecret,
  getSettings,
  updateSettings,
  getAlertConfig,
  updateAlertConfig,
  getAlertState,
  setAlertState,
  pushAlertLog,
  getAlertLog,
  appendPoint,
  getHistory,
  stats,
  dedupeAccounts,
  flushPendingWrites,
  DATA_DIR,
};
