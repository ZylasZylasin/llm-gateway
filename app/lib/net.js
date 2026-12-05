'use strict';

/**
 * 出站网络工具：DNS 缓存 + 解析超时 + 建连超时
 * ------------------------------------------------------------------
 * 事故背景（2026-10-29 01:14~01:18）：
 *   聊天请求大量卡在「耗时 120.0s / 499 / 连接时间 null / 0 字节」。
 *   连接时间 null 说明 socket 始终处于 connecting，从未连上——
 *   即 DNS 或 TCP 建连阶段挂死，而不是上游响应慢。
 *
 * 成因：容器内 DNS 走 127.0.0.11（Docker 内嵌解析器），再转发到宿主
 *   resolv.conf。宿主 DNS 一旦不可用（例如指向已停用的 AdGuard），
 *   dns.lookup 会一直挂着，TCP 永远 connect 不上，请求卡满 120s
 *   后由客户端先断开，日志里只剩一句「client aborted」，把真相掩盖。
 *
 * 这里做三件事：
 *   1. 解析超过 1s 就并行问公共 DNS 加速；有旧缓存可降级；12s 硬上限才报 DNS_TIMEOUT
 *   2. 成功结果缓存 60s，常规请求不再反复问 DNS
 *   3. 建连超时 8s，连不上立刻失败并给出明确错误码
 *
 * 全部可用环境变量调整：DNS_TTL_MS / DNS_TIMEOUT_MS / CONNECT_TIMEOUT_MS
 */

const dns = require('dns');

function intEnv(name, def, min) {
  const n = parseInt(process.env[name] || '', 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, n);
}

const DNS_TTL_MS = intEnv('DNS_TTL_MS', 60000, 0);
const DNS_TIMEOUT_MS = intEnv('DNS_TIMEOUT_MS', 1000, 300);
const CONNECT_TIMEOUT_MS = intEnv('CONNECT_TIMEOUT_MS', 8000, 500);

/**
 * 公共 DNS 兜底（c-ares，不走 libuv 线程池）。
 * 2026-11-01 20:26 全站「DNS 解析超时（4000ms）」复盘：NAS 的 DNS 一直是好的，
 * 空闲解析同一域名只要 6ms。真正的原因在解析器自己身上——
 *   ① dns.lookup 走 getaddrinfo，占 libuv 线程池（默认 4 个槽）。余额刷新、
 *      聊天转发、日志落盘并发时，解析请求排队，实测排到 4012ms 就撞上 4s 软超时；
 *   ② 同一域名的并发解析没有合并，5 个并发就真发 5 次，排队更严重。
 * 现在：并发合并 + 软超时只做「并行加速」不判死 + 硬超时 12s 才报错。
 * 可用 DNS_FALLBACK 覆盖（逗号分隔），设成空字符串可关闭。
 */
const FALLBACK_SERVERS = String(process.env.DNS_FALLBACK != null ? process.env.DNS_FALLBACK : '223.5.5.5,119.29.29.29')
  .split(',').map((s) => s.trim()).filter(Boolean);
const FALLBACK_TIMEOUT_MS = intEnv('DNS_FALLBACK_TIMEOUT_MS', 3000, 300);

const cache = new Map();          // 'host|family' → { list, exp }
const pending = new Map();        // 'host|family' → 在途解析（并发合并）
let inFlightSys = 0;              // 正在占 libuv 线程池的系统解析数

const stat = {
  hits: 0, misses: 0, coalesced: 0,
  slowQueue: 0, hardTimeouts: 0, degraded: 0,
  fallbackUsed: 0, fallbackOk: 0, fallbackFail: 0,
};
let fbResolver = null;
let fbWarnAt = 0;

/**
 * dns.lookup 走 getaddrinfo，每次都要占一个 libuv 线程池槽位，而默认只有 4 个。
 * 余额刷新、聊天转发、日志落盘同时进行时，解析请求会排在队列里等好几秒——
 * 此时 DNS 服务器可能 5ms 就答了，报「DNS 超时」纯属冤枉。
 * 所以在途数一多就不等软超时，直接并行问公共 DNS（c-ares 不走线程池）。
 */
const PARALLEL_THRESHOLD = intEnv('DNS_PARALLEL_THRESHOLD', 4, 1);
const DNS_HARD_TIMEOUT_MS = intEnv('DNS_HARD_TIMEOUT_MS', 12000, DNS_TIMEOUT_MS);

function deliver(list, all, callback) {
  const done = () => {
    if (all) {
      callback(null, list.map((x) => ({ address: x.address, family: x.family })));
      return;
    }
    // Node 17+ 起 dns.lookup 默认不再把 IPv4 排前面（verbatim=true）。
    // NAS 若没有可用的 IPv6 出口，连到 AAAA 记录会直接失败，
    // 所以这里显式优先 IPv4，找不到才回退 IPv6。
    const pick = list.find((x) => x.family === 4) || list[0];
    callback(null, pick.address, pick.family);
  };
  process.nextTick(done);
}

function degrade(hostname, reason) {
  stat.degraded += 1;
  console.warn('[dns] ' + hostname + ' ' + reason + '，改用过期缓存');
}

function fallbackResolver() {
  if (fbResolver || !FALLBACK_SERVERS.length) return fbResolver;
  try {
    fbResolver = new dns.Resolver();
    fbResolver.setServers(FALLBACK_SERVERS);
  } catch (e) {
    console.warn('[dns] 公共 DNS 初始化失败：' + e.message);
    fbResolver = null;
  }
  return fbResolver;
}

/** 用公共 DNS 解析；失败或超时一律返回空数组，不抛错 */
function resolveFallback(hostname, family, timeoutMs) {
  const r = fallbackResolver();
  if (!r) return Promise.resolve([]);
  const families = family === 4 ? [4] : family === 6 ? [6] : [4, 6];
  const ask = (f) => new Promise((resolve) => {
    try {
      r[f === 4 ? 'resolve4' : 'resolve6'](hostname, (err, addrs) => {
        if (err || !addrs || !addrs.length) return resolve([]);
        resolve(addrs.map((a) => ({ address: a, family: f })));
      });
    } catch (e) {
      resolve([]);
    }
  });
  const both = Promise.all(families.map(ask)).then((groups) => [].concat.apply([], groups));
  return Promise.race([
    both,
    new Promise((resolve) => setTimeout(() => resolve([]), timeoutMs || FALLBACK_TIMEOUT_MS)),
  ]);
}

function remember(key, list) {
  if (DNS_TTL_MS > 0) {
    if (cache.size >= 256) cache.delete(cache.keys().next().value);
    cache.set(key, { list, exp: Date.now() + DNS_TTL_MS });
  }
}

function makeTimeoutErr(hostname) {
  const err = new Error('DNS 解析超时（排队 ' + DNS_TIMEOUT_MS + 'ms，总上限 ' +
    DNS_HARD_TIMEOUT_MS + 'ms）：' + hostname);
  err.code = 'DNS_TIMEOUT';
  err.hostname = hostname;
  return err;
}

/** 兜底日志：区分「排队慢」和「解析真失败」，别再一句话都说成 DNS 坏了 */
function noteFallback(why, hostname) {
  if (Date.now() - fbWarnAt < 300000) return;
  fbWarnAt = Date.now();
  if (why === 'queue' || why === 'concurrency') {
    console.warn('[dns] ' + hostname + ' 解析排队超过 ' + DNS_TIMEOUT_MS +
      'ms（线程池繁忙），已并行用公共 DNS 加速；这不代表 DNS 服务器有问题');
    return;
  }
  console.warn('[dns] 系统解析失败，已改用公共 DNS（' + FALLBACK_SERVERS.join(',') + '）：' + hostname);
}

/** 一条在途解析结束：清定时器、出队列、把结果发给所有等待者 */
function settle(entry, err, list) {
  if (entry.settled) return;
  entry.settled = true;
  if (entry.softTimer) clearTimeout(entry.softTimer);
  if (entry.hardTimer) clearTimeout(entry.hardTimer);
  pending.delete(entry.key);

  const waits = entry.waits;
  entry.waits = [];
  for (const w of waits) {
    if (err) w.callback(err);
    else deliver(list, w.all, w.callback);
  }
}

/**
 * 内网域名（单段主机名、.local/.lan/.internal、IP 字面量）只认系统解析：
 * c-ares 不读 /etc/hosts，也不认路由器下发的主机名，问公共 DNS 纯属浪费。
 */
function isPublicHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || /^[0-9.]+$/.test(h) || h.includes(':')) return false;
  if (h.indexOf('.') < 0) return false;
  if (/\.(local|lan|internal|home|home\.arpa|localdomain|corp|intra|test)$/.test(h)) return false;
  return true;
}

/** 并行问公共 DNS：先答的算数，不阻塞系统解析继续跑 */
function startFallback(entry, why) {
  if (entry.fallback) return entry.fallback;
  if (!isPublicHost(entry.hostname)) {
    entry.fallback = Promise.resolve(null);
    return entry.fallback;
  }
  stat.fallbackUsed += 1;
  entry.fallback = resolveFallback(entry.hostname, entry.family).then((list) => {
    if (entry.settled) return null;
    if (list && list.length) {
      stat.fallbackOk += 1;
      remember(entry.key, list);
      noteFallback(why, entry.hostname);
      settle(entry, null, list);
      return list;
    }
    stat.fallbackFail += 1;
    return null;
  });
  return entry.fallback;
}

/** 系统解析失败（或返回空）：有旧缓存就降级，否则靠兜底，兜底也输才报错 */
function failSystem(entry, err) {
  if (entry.settled) return;
  if (!err.code) err.code = 'ENOTFOUND';
  err.hostname = err.hostname || entry.hostname;

  if (entry.stale) {
    degrade(entry.hostname, '解析失败(' + err.code + ')');
    return settle(entry, null, entry.stale);
  }

  startFallback(entry, 'error').then(() => {
    if (!entry.settled) settle(entry, err);
  });
}

/**
 * 传给 http.request / https.request 的 lookup。
 * 与系统 dns.lookup 签名一致，可直接塞进 options.lookup。
 */
function lookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const opts = options || {};
  const family = Number(opts.family) || 0;
  const all = !!opts.all;
  const key = hostname + '|' + family;
  const now = Date.now();
  const hit = cache.get(key);

  // 命中未过期缓存：直接返回，不碰 DNS
  if (hit && hit.exp > now) {
    stat.hits += 1;
    return deliver(hit.list, all, callback);
  }

  // 同一域名并发解析：只发一次，其余挂在同一条在途记录上
  const running = pending.get(key);
  if (running) {
    stat.coalesced += 1;
    running.waits.push({ all, callback });
    return;
  }

  stat.misses += 1;
  const entry = {
    key,
    hostname,
    family,
    waits: [{ all, callback }],
    stale: (hit && hit.list && hit.list.length) ? hit.list : null,
    fallback: null,
    softTimer: null,
    hardTimer: null,
    settled: false,
  };
  pending.set(key, entry);

  // 线程池已经排队了，就别再傻等 4s：直接并行问公共 DNS
  if (inFlightSys >= PARALLEL_THRESHOLD) startFallback(entry, 'concurrency');

  // 软超时：只用来触发并行加速，不再判死
  entry.softTimer = setTimeout(() => {
    if (entry.settled) return;
    stat.slowQueue += 1;
    startFallback(entry, 'queue');
  }, DNS_TIMEOUT_MS);
  if (entry.softTimer.unref) entry.softTimer.unref();

  // 硬超时：真的什么都没回来，才报错
  entry.hardTimer = setTimeout(() => {
    if (entry.settled) return;
    stat.hardTimeouts += 1;
    settle(entry, makeTimeoutErr(hostname));
  }, DNS_HARD_TIMEOUT_MS);
  if (entry.hardTimer.unref) entry.hardTimer.unref();

  inFlightSys += 1;
  dns.lookup(hostname, { family, all: true }, (err, addresses) => {
    inFlightSys -= 1;
    if (entry.settled) return;

    if (err) return failSystem(entry, err);

    const list = (addresses || [])
      .map((a) => ({ address: a.address, family: a.family }))
      .filter((a) => a.address);

    if (!list.length) {
      const e = new Error('DNS 没有返回地址：' + hostname);
      e.code = 'ENOTFOUND';
      return failSystem(entry, e);
    }

    remember(key, list);
    settle(entry, null, list);
  });
}

/**
 * 给请求挂「建连超时」。
 * request.setTimeout 只有在 socket 连上之后才开始计时，覆盖不到 DNS / TCP 握手，
 * 所以必须单独在 socket 处于 connecting 时计时。
 * 复用 keep-alive 连接时 sock.connecting 为 false，不会误触发。
 */
/** 这个域名是不是还在解析中（含其它 family 的在途请求） */
function isResolving(host) {
  const h = String(host || '').replace(/:\d+$/, '');
  if (!h) return false;
  return pending.has(h + '|0') || pending.has(h + '|4') || pending.has(h + '|6');
}

function guardConnect(req, opts) {
  const connectMs = (opts && opts.connectMs) || CONNECT_TIMEOUT_MS;
  const host = (opts && opts.host) || '';
  let connected = false;
  let timer = null;

  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };

  const arm = () => {
    timer = setTimeout(() => {
      if (connected) return;
      // DNS 还没解析完：这是解析排队，不是 TCP 连不上。顺延一轮，别写出误导的结论。
      if (isResolving(host)) { arm(); return; }
      const err = new Error('建连超时（' + connectMs + 'ms）：' + host);
      err.code = 'CONNECT_TIMEOUT';
      // destroy 会触发 req 的 error 事件，由调用方统一处理
      req.destroy(err);
    }, connectMs);
    if (timer.unref) timer.unref();
  };

  req.on('socket', (sock) => {
    if (!sock.connecting) { connected = true; return; }
    arm();

    sock.once('connect', () => { connected = true; clear(); });
    sock.once('close', clear);
    sock.once('error', clear);
  });

  req.on('close', clear);
  return req;
}

/** 把底层错误翻译成人话，直接写进请求详情 */
function explain(err) {
  if (!err) return '未知错误';
  const code = err.code || '';
  if (code === 'DNS_TIMEOUT') return 'DNS 解析超时：解析请求排队太久没回来（多半是线程池繁忙，不一定是 DNS 服务器故障）';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'DNS 解析失败：域名找不到（' + (err.hostname || '') + '）';
  if (code === 'CONNECT_TIMEOUT') return 'TCP 建连超时：能解析但连不上，检查出口网络/防火墙/代理';
  if (code === 'ECONNREFUSED') return '连接被拒绝：对端端口没监听，或代理拦了';
  if (code === 'ECONNRESET') return '连接被重置：对端或中间设备主动断开';
  if (code === 'ETIMEDOUT') return '网络超时：链路不通';
  if (code === 'CERT_HAS_EXPIRED') return '证书过期';
  return (code ? code + ': ' : '') + err.message;
}

function stats() {
  return Object.assign({
    cacheSize: cache.size, ttlMs: DNS_TTL_MS,
    pending: pending.size, inFlightSys,
    parallelThreshold: PARALLEL_THRESHOLD, hardTimeoutMs: DNS_HARD_TIMEOUT_MS,
    fallbackServers: FALLBACK_SERVERS.slice(),
  }, stat);
}

module.exports = {
  lookup,
  guardConnect,
  explain,
  stats,
  __test: {
    resolveFallback, FALLBACK_SERVERS, FALLBACK_TIMEOUT_MS,
    clearCache: () => { cache.clear(); },
    isPublicHost,
  },
  DNS_TTL_MS,
  DNS_TIMEOUT_MS,
  DNS_HARD_TIMEOUT_MS,
  CONNECT_TIMEOUT_MS,
};
