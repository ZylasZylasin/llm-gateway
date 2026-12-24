'use strict';

/**
 * 国际版（realm=global）WorkBuddy 账号签到补全。
 *
 * 背景（对 wb2api 1.13.0-panel / commit 73a7560 的核对）：
 *   - wb2api 的自动签到 scheduler.RunCheckinNow 和它背后的 checkin_all
 *     会显式跳过 realm=global 的账号（“global 无签到体系”门控）；
 *   - 但面板的单账号接口 POST /panel/api/accounts/{uid}/checkin 对国际版
 *     实际可用，并且会正常写入 checkin_done / 积分 / 额度历史。
 *
 * 本模块只做「补全」，不修改 wb2api.exe，也不重复实现签到逻辑：
 *   1. 手动“全部签到”触发后，补调用国际版账号的单账号签到接口；
 *   2. 网关自己的定时器按 wb2api 的 schedule 配置检查，在最新一个已到的
 *      签到时段补签仍未签到的国际版账号（启动晚了也能补做；同一时段每个
 *      账号最多尝试一次，失败留到下一个签到时段重试）；
 *   3. 结果写入网关自己的日志缓冲，并合并到 /wb/api/logs 与
 *      /panel/api/logs，页面日志里能看到。
 *
 * 范围边界：只处理签到。活跃上报、token 保活、余额刷新在 wb2api 里已覆盖
 * 国际版；猫猫旅行、夜猫子、连登兑换、成长任务/补领清扫在 wb2api 里按
 * 设计只面向 CN 个人账号，国际版没有对应任务体系，不在此模块补。
 *
 * 所有对面板的调用都走本机回环的 wb-panel.api（自动带上内部 api_key），
 * 不打印、不落盘任何 token / Cookie / api_key。
 */

const fs = require('fs');
const path = require('path');
const panel = require('./wb-panel');

const POLL_MS = 20 * 1000;
const FIRST_TICK_MS = 5000;
const RING_MAX = 100;
const LOG_MAX_BYTES = 512 * 1024;
const OVERVIEW_TIMEOUT_MS = 20000;
const CHECKIN_TIMEOUT_MS = 180 * 1000;

const ring = [];
let timer = null;
let firstTimer = null;
let started = false;
let pending = Promise.resolve();
let active = 0;

// 自动签到的“同一时点只尝试一次”记录：slotKey -> uid 集合
let attemptedSlot = '';
let attemptedUids = new Set();
// 面板单账号接口对“企业账号无签到体系”的返回是 ok=true、checkin_done=false，
// 且不会把 checkin_done 置真。记住这类 uid，本轮进程内不再重复尝试。
const enterpriseUids = new Set();

/* ---------------- 日志 ---------------- */

function writeLogFile(line) {
  try {
    const dir = panel.WB_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'intl-checkin.log');
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, file + '.1');
    } catch (_) { /* 文件不存在或改名失败都不影响 */ }
    fs.appendFileSync(file, line + '\n', 'utf8');
  } catch (_) { /* 日志写不进不影响签到 */ }
}

function logLine(text) {
  const ts = new Date().toISOString();
  let clean = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (clean.length > 320) clean = clean.slice(0, 317) + '...';
  const textWithPrefix = '[国际版补签] ' + clean;
  ring.push({ ts, ch: 'task', text: textWithPrefix });
  while (ring.length > RING_MAX) ring.shift();
  try { console.log('[wb-intl-checkin] ' + clean); } catch (_) { /* ignore */ }
  writeLogFile(ts + ' ' + textWithPrefix);
}

/** 返回给 wb-router 合并进面板日志的条目副本（时间升序由调用方统一排序）。 */
function logEntries() {
  return ring.map(function (e) { return { ts: e.ts, ch: e.ch, text: e.text }; });
}

/* ---------------- 配置与时点 ---------------- */

function readSchedule() {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(panel.WB_DIR, 'config.json'), 'utf8'));
  } catch (_) {
    return null;
  }
  const s = (cfg && cfg.schedule && typeof cfg.schedule === 'object') ? cfg.schedule : {};
  const rawHours = Array.isArray(s.checkin_hours) ? s.checkin_hours : [];
  let hours = rawHours.map(Number).filter(function (h) { return Number.isInteger(h) && h >= 0 && h <= 23; });
  hours = Array.from(new Set(hours)).sort(function (a, b) { return a - b; });
  return {
    enabled: s.checkin_enabled !== false,
    hours: hours.length ? hours : [9, 21],
    includeDisabled: s.include_disabled_in_tasks === true,
  };
}

/**
 * 返回 now 所属“最新一个已到达的签到时段”的 key；今天还没到第一个时段则返回 ''。
 * 例：hours=[9,21]，08:59 → ''，09:00–20:59 → 当天 9 点，21:00 后 → 当天 21 点。
 * 用本地时间，与 wb2api 调度器（本地整点）同一口径。
 */
function latestSlotKey(now, hours) {
  const list = (hours || []).map(Number).filter(function (h) { return Number.isInteger(h) && h >= 0 && h <= 23; });
  const d = now instanceof Date ? now : new Date(now);
  let latest = null;
  for (let i = 0; i < list.length; i++) {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), list[i], 0, 0, 0);
    if (t.getTime() <= d.getTime()) latest = t;
  }
  if (!latest) return '';
  const p = function (n) { return String(n).padStart(2, '0'); };
  return latest.getFullYear() + '-' + p(latest.getMonth() + 1) + '-' + p(latest.getDate()) + 'T' + p(latest.getHours()) + ':00';
}

/* ---------------- 选择与执行 ---------------- */

function accountLabel(a) {
  const uid = String((a && a.uid) || '');
  const short = uid.slice(0, 8) || 'unknown';
  const nick = a && a.nickname ? String(a.nickname).replace(/\s+/g, ' ').trim().slice(0, 24) : '';
  return nick ? nick + '(' + short + ')' : '(' + short + ')';
}

function isGlobalAccount(a) {
  return !!a && String(a.realm || '').toLowerCase() === 'global';
}

/** 只挑：国际版、今日尚未签到、且未被禁用（除非配置允许对禁用号也保号）。 */
function pickCandidates(accounts, includeDisabled) {
  return (Array.isArray(accounts) ? accounts : []).filter(function (a) {
    if (!isGlobalAccount(a)) return false;
    if (a.checkin_done === true) return false;
    if (enterpriseUids.has(a.uid)) return false;
    if (a.disabled === true && !includeDisabled) return false;
    return true;
  });
}

function enqueue(task) {
  active += 1;
  const next = pending.then(task, task);
  pending = next.then(function () {}, function () {});
  next.then(function () { active -= 1; }, function () { active -= 1; });
  return next;
}

async function performCheckin(reason, slotKey, schedule) {
  const label = reason === 'manual' ? '手动全部签到' : '自动签到';
  let ov;
  try {
    ov = await panel.api('/panel/api/overview', { timeoutMs: OVERVIEW_TIMEOUT_MS });
  } catch (e) {
    if (reason === 'manual') logLine(label + '：读取面板总览失败，跳过国际版补签：' + ((e && e.message) || e));
    return { attempted: 0, ok: 0, skipped: 0, failed: 0, error: (e && e.message) || String(e) };
  }

  const accounts = Array.isArray(ov && ov.accounts) ? ov.accounts : [];
  const includeDisabled = !!(schedule && schedule.includeDisabled);
  const globalAccounts = accounts.filter(isGlobalAccount);
  let candidates = pickCandidates(accounts, includeDisabled);

  if (slotKey) {
    if (attemptedSlot !== slotKey) {
      attemptedSlot = slotKey;
      attemptedUids = new Set();
    }
    candidates = candidates.filter(function (a) { return !attemptedUids.has(a.uid); });
  }

  if (!candidates.length) {
    if (reason === 'manual') {
      if (!globalAccounts.length) logLine(label + '：没有国际版账号，无需补签');
      else logLine(label + '：国际版账号今日均已签到，无需补签（' + globalAccounts.length + ' 个）');
    }
    return { attempted: 0, ok: 0, skipped: 0, failed: 0 };
  }

  logLine(label + '：开始补签国际版账号 ' + candidates.length + ' 个');
  let ok = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < candidates.length; i++) {
    const a = candidates[i];
    const who = accountLabel(a);
    if (slotKey) {
      if (attemptedSlot !== slotKey) {
        attemptedSlot = slotKey;
        attemptedUids = new Set();
      }
      attemptedUids.add(a.uid);
    }
    let res;
    try {
      res = await panel.api('/panel/api/accounts/' + encodeURIComponent(a.uid) + '/checkin', {
        method: 'POST',
        timeoutMs: CHECKIN_TIMEOUT_MS,
      });
    } catch (e) {
      failed += 1;
      logLine('补签失败 ' + who + '：' + ((e && e.message) || e));
      continue;
    }
    const msg = res && res.checkin_message ? String(res.checkin_message) : '';
    if (res && (res.enterprise === true || msg.indexOf('企业账号无签到体系') >= 0)) {
      skipped += 1;
      enterpriseUids.add(a.uid);
      logLine('跳过 ' + who + '：' + (msg || '企业账号无签到体系'));
      continue;
    }
    if (res && res.checkin_done === true) {
      ok += 1;
      const bal = (res.credits != null)
        ? '，积分 ' + res.credits + (res.credits_total != null ? '/' + res.credits_total : '')
        : '';
      if (msg && /已签到/.test(msg)) logLine('今日已签到（幂等） ' + who + bal);
      else logLine('签到成功 ' + who + bal);
    } else {
      failed += 1;
      const why = msg || (res && res.balance_error) || '面板未返回 checkin_done=true';
      logLine('未能确认签到 ' + who + '：' + why);
    }
  }

  logLine('补签结束（' + label + '）：成功 ' + ok + '，跳过 ' + skipped + '，失败 ' + failed);
  return { attempted: candidates.length, ok: ok, skipped: skipped, failed: failed };
}

/**
 * 手动“全部签到”的补全入口。不检查签到时段，只要求账号今日 checkin_done 不是 true。
 * 返回的 Promise 不会 reject（错误在内部转为日志）；调用方可不 await。
 */
function triggerManual() {
  const schedule = readSchedule() || { includeDisabled: false };
  const p = enqueue(function () {
    return performCheckin('manual', '', schedule);
  });
  p.catch(function (e) { logLine('手动补签异常：' + ((e && e.message) || e)); });
  return p;
}

/**
 * 自动检查一次（可注入 now 供测试）。
 * 只有 wb2api 存在且面板未缺失时才运行；同一时刻只跑一个补签任务。
 */
async function tick(now) {
  let st;
  try { st = panel.status(); } catch (_) { st = null; }
  if (!st || st.status === 'missing' || !st.exe) return { attempted: 0, skipped: 'no-panel' };
  const schedule = readSchedule();
  if (!schedule || !schedule.enabled) return { attempted: 0, skipped: 'disabled' };
  const slotKey = latestSlotKey(now || new Date(), schedule.hours);
  if (!slotKey) return { attempted: 0, skipped: 'before-slot' };
  if (active > 0) return { attempted: 0, skipped: 'busy' };
  return enqueue(function () {
    return performCheckin('auto', slotKey, schedule);
  });
}

function start(opts) {
  if (started) return;
  started = true;
  const pollMs = (opts && Number(opts.pollMs)) || Number(process.env.WB_INTL_CHECKIN_POLL_MS) || POLL_MS;
  const safeTick = function () {
    tick().catch(function (e) { logLine('自动检查异常：' + ((e && e.message) || e)); });
  };
  timer = setInterval(safeTick, Math.max(5000, pollMs));
  if (timer.unref) timer.unref();
  firstTimer = setTimeout(safeTick, FIRST_TICK_MS);
  if (firstTimer.unref) firstTimer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  if (firstTimer) clearTimeout(firstTimer);
  timer = null;
  firstTimer = null;
  started = false;
}

module.exports = {
  start,
  stop,
  triggerManual,
  tick,
  logEntries,
  // 供离线测试用；生产代码不依赖这些内部函数
  __test: {
    latestSlotKey,
    pickCandidates,
    readSchedule,
    isGlobalAccount,
    resetState: function () {
      attemptedSlot = '';
      attemptedUids = new Set();
      ring.length = 0;
      enterpriseUids.clear();
    },
  },
};
