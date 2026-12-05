'use strict';

/**
 * WorkBuddy 账号池面板（wb2api.exe）的进程管理。
 * ------------------------------------------------------------------
 * 这个模块解决一件事：把安装包里那个 wb2api.exe 变成网关的一部分。
 *
 * 它负责：
 *   1. 找到 exe（runtime/wb2api.exe，可用 WB2A_EXE 覆盖）
 *   2. 挑一个空闲端口启动，数据全部落在 data/wb/ 下（auths / data / config.json）
 *   3. 等 /healthz 就绪，从 config.json 读 api_key
 *   4. 崩了按指数退避拉起（10 分钟内最多 5 次）
 *   5. 给上层提供两个口子：api() 走 JSON，forward()/stream() 走原始转发
 *
 * 刻意不做的事：
 *   - 不接管账号逻辑，签到/余额/登录全部由面板自己实现，网关只做入口
 *   - 不把 api_key 透给浏览器：转发时在服务端注入 Authorization
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const WB_DIR = path.join(DATA_DIR, 'wb');
const LOG_FILE = path.join(WB_DIR, 'panel.log');
const PID_FILE = path.join(WB_DIR, 'panel.pid.json');
const CFG_FILE = path.join(WB_DIR, 'config.json');

const PREFERRED_PORT = Number(process.env.WB_PANEL_PORT) || 7893;
const PORT_TRIES = 12;
const READY_TIMEOUT_MS = 45_000;
const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 10 * 60_000;

const state = {
  status: 'stopped', // stopped | starting | ready | crashed | failed | missing
  port: 0,
  exe: '',
  pid: 0,
  error: '',
  startedAt: 0,
  restarts: 0,
  lastExit: null,
};

let child = null;
let key = '';
let starting = null;
let stopping = false;
let restartTimes = [];
let restartTimer = null;

/* ---------------- 小工具 ---------------- */

function ensureDir() {
  try { fs.mkdirSync(WB_DIR, { recursive: true }); } catch (_) { /* ignore */ }
}

function log(line) {
  const text = `[wb] ${line}`;
  console.log(text);
  try {
    ensureDir();
    try {
      if (fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    } catch (_) { /* 文件不存在 */ }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch (_) { /* 日志写不进去不影响主流程 */ }
}

function findExe() {
  const list = [
    process.env.WB2A_EXE,
    path.join(ROOT, 'runtime', 'wb2api.exe'),
    path.join(ROOT, 'runtime', 'wb2api', 'wb2api.exe'),
    path.join(ROOT, 'wb2api.exe'),
  ].filter(Boolean);
  for (const p of list) {
    try { if (fs.existsSync(p)) return p; } catch (_) { /* ignore */ }
  }
  return '';
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/* ---------------- 端口 ---------------- */

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

function healthz(port, timeout = 1200) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(j && j.service === 'workbuddy2api' ? j : null);
        } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/* ---------------- 密钥 ---------------- */

function loadKey() {
  const cfg = readJson(CFG_FILE);
  key = cfg && typeof cfg.api_key === 'string' ? cfg.api_key : '';
  return key;
}

function getKey() { return key; }

/** 面板界面改了 api_key 之后调用，重新读盘，避免后续转发还在用旧值 */
function refreshKey() {
  loadKey();
  return key;
}

/* ---------------- 生命周期 ---------------- */

async function adopt() {
  // 上次网关被强杀时子进程可能还活着：PID 在、端口健康，就直接接管，
  // 否则会起第二个面板，两个进程写同一份 auths，账号池会互相踩。
  const meta = readJson(PID_FILE);
  if (!meta || !meta.pid) return false;
  if (!isAlive(meta.pid)) return false;
  const h = await healthz(meta.port);
  if (!h) return false;
  state.pid = meta.pid;
  state.port = meta.port;
  loadKey();
  state.status = 'ready';
  state.startedAt = meta.startedAt || Date.now();
  log(`接管已在运行的面板 pid=${meta.pid} port=${meta.port}`);
  return true;
}

function pickPort() {
  return (async () => {
    for (let i = 0; i < PORT_TRIES; i++) {
      const p = PREFERRED_PORT + i;
      if (await portFree(p)) return p;
    }
    return 0;
  })();
}

function startChild() {
  return new Promise(async (resolve) => {
    const exe = findExe();
    if (!exe) {
      state.status = 'missing';
      state.error = '未找到 runtime/wb2api.exe';
      return resolve(false);
    }
    const port = await pickPort();
    if (!port) {
      state.status = 'failed';
      state.error = `端口 ${PREFERRED_PORT}–${PREFERRED_PORT + PORT_TRIES - 1} 全被占用`;
      return resolve(false);
    }

    state.exe = exe;
    state.port = port;
    state.status = 'starting';
    state.error = '';
    stopping = false;
    ensureDir();

    const env = Object.assign({}, process.env, {
      WB2A_LISTEN: `127.0.0.1:${port}`,
      WB2A_AUTH_DIR: path.join(WB_DIR, 'auths'),
      WB2A_STATE_FILE: path.join(WB_DIR, 'data', 'state.json'),
      TZ: process.env.TZ || 'Asia/Shanghai',
    });

    let proc;
    try {
      proc = spawn(exe, [], { cwd: WB_DIR, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      state.status = 'failed';
      state.error = `启动失败：${e.message}`;
      return resolve(false);
    }
    child = proc;
    state.pid = proc.pid || 0;
    log(`启动 ${exe} pid=${proc.pid} port=${port}`);

    const pipe = (stream, tag) => {
      let buf = '';
      stream.on('data', (c) => {
        buf += c.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const l of lines) if (l.trim()) console.log(`[wb:${tag}] ${l.trim()}`);
      });
    };
    pipe(proc.stdout, 'out');
    pipe(proc.stderr, 'err');

    let spawnFailed = false;
    proc.on('error', (e) => {
      spawnFailed = true;
      child = null;
      state.status = 'failed';
      state.error = `无法运行面板：${e.message}`;
      log(state.error);
      resolve(false);
    });

    proc.on('exit', (code, signal) => {
      if (spawnFailed) return;
      const wasReady = state.status === 'ready' || state.status === 'starting';
      child = null;
      state.pid = 0;
      state.lastExit = { code, signal, at: Date.now() };
      if (stopping) { state.status = 'stopped'; return; }
      state.status = 'crashed';
      log(`面板退出 code=${code} signal=${signal}`);
      if (wasReady) scheduleRestart();
    });

    // 等就绪
    const deadline = Date.now() + READY_TIMEOUT_MS;
    const tick = async () => {
      if (!child) return resolve(false);
      const h = await healthz(port);
      if (h) {
        state.status = 'ready';
        state.startedAt = Date.now();
        // config.json 是面板首次启动时写的，给一点落盘时间
        for (let i = 0; i < 20 && !loadKey(); i++) await new Promise((r) => setTimeout(r, 150));
        try {
          fs.writeFileSync(PID_FILE, JSON.stringify({ pid: state.pid, port, startedAt: state.startedAt }), 'utf8');
        } catch (_) { /* ignore */ }
        log(`就绪 http://127.0.0.1:${port}/panel/（api_key ${key ? '已加载' : '为空'}）`);
        return resolve(true);
      }
      if (Date.now() > deadline) {
        state.status = 'failed';
        state.error = `面板启动超时（${READY_TIMEOUT_MS / 1000}s），详见 data/wb/panel.log`;
        log(state.error);
        return resolve(false);
      }
      setTimeout(tick, 350);
    };
    setTimeout(tick, 300);
  });
}

function scheduleRestart() {
  const now = Date.now();
  restartTimes = restartTimes.filter((t) => now - t < RESTART_WINDOW_MS);
  if (restartTimes.length >= MAX_RESTARTS) {
    state.status = 'failed';
    state.error = `10 分钟内已重启 ${MAX_RESTARTS} 次，停止自动重启`;
    log(state.error);
    return;
  }
  const delay = Math.min(1000 * 2 ** restartTimes.length, 16_000);
  restartTimes.push(now);
  state.restarts += 1;
  clearTimeout(restartTimer);
  // 不要清 starting：如果此时正好有请求在拉起面板，复用它，
  // 否则 force 路径会再 spawn 一个，两个进程抢同一份 auths。
  restartTimer = setTimeout(() => { ensure().catch(() => {}); }, delay);
  log(`${delay}ms 后重启面板（第 ${restartTimes.length} 次）`);
}

/**
 * 保证面板在跑。并发调用只会真正启动一次。
 * @param {boolean} force 忽略已有启动流程，用于「重试」按钮
 */
function ensure(force) {
  if (state.status === 'ready' && child) return Promise.resolve(true);
  if (starting && !force) return starting;
  starting = (async () => {
    if (!force && (await adopt())) return true;
    if (child) return true;
    return startChild();
  })().finally(() => { starting = null; });
  return starting;
}

function stop() {
  stopping = true;
  clearTimeout(restartTimer);
  if (child) {
    try { child.kill(); } catch (_) { /* ignore */ }
    state.status = 'stopped';
  }
  try { fs.unlinkSync(PID_FILE); } catch (_) { /* ignore */ }
}

/* ---------------- 请求 ---------------- */

function request(method, target, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    if (body && body.length) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = body.length;
    }
    const req = http.request(
      { host: '127.0.0.1', port: state.port, path: target, method, headers, timeout: timeoutMs || 20_000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('面板响应超时')));
    req.on('error', reject);
    if (body && body.length) req.write(body);
    req.end();
  });
}

/**
 * 调用面板 JSON 接口，返回解析后的对象。
 * 路径写成 '/panel/api/overview' 这种完整形式。
 */
async function api(target, opts) {
  const o = opts || {};
  if (state.status !== 'ready') await ensure();
  if (state.status !== 'ready') throw new Error(state.error || 'WorkBuddy 面板未就绪');
  const body = o.body == null ? null : Buffer.from(typeof o.body === 'string' ? o.body : JSON.stringify(o.body), 'utf8');
  const r = await request(o.method || 'GET', target, body, o.timeoutMs);
  const text = r.body.toString('utf8');
  let data;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text }; }
  if (r.status >= 400) {
    const msg = (data && (data.error || data.message)) || `HTTP ${r.status}`;
    const err = new Error(msg);
    err.status = r.status;
    err.body = data;
    throw err;
  }
  return data;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > (limit || 32 * 1024 * 1024)) { reject(new Error('请求体过大')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'host', 'authorization', 'content-length']);

/**
 * 把浏览器请求原样转给面板，服务端注入鉴权头。
 * 用于 /panel/api/*、/panel/* 静态页、以及 /workbuddy/* 的非流式请求。
 */
async function forward(req, res, target, opts) {
  const o = opts || {};
  try {
    if (state.status !== 'ready') await ensure();
    if (state.status !== 'ready') return sendError(res, 503, state.error || 'WorkBuddy 面板未就绪');
    const body = await readBody(req, o.limit);
    const headers = { Accept: req.headers.accept || 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    if (body.length) headers['Content-Length'] = body.length;

    const r = await new Promise((resolve, reject) => {
      const rq = http.request(
        { host: '127.0.0.1', port: state.port, path: target, method: req.method, headers, timeout: o.timeoutMs || 20_000 },
        (rs) => {
          const chunks = [];
          rs.on('data', (c) => chunks.push(c));
          rs.on('end', () => resolve({ status: rs.statusCode, headers: rs.headers, body: Buffer.concat(chunks) }));
        },
      );
      rq.on('timeout', () => rq.destroy(new Error('面板响应超时')));
      rq.on('error', reject);
      if (body.length) rq.write(body);
      rq.end();
    });

    let out = r.body;
    const ct = r.headers['content-type'] || '';
    if (o.redact && /json/.test(ct)) {
      try { out = Buffer.from(JSON.stringify(o.redact(JSON.parse(out.toString('utf8')))), 'utf8'); } catch (_) { /* 原样返回 */ }
    }
    const h = {};
    for (const [k, v] of Object.entries(r.headers)) {
      if (HOP.has(k.toLowerCase())) continue;
      h[k] = v;
    }
    if (out !== r.body) h['content-length'] = out.length;
    h['cache-control'] = 'no-store';
    res.writeHead(r.status, h);
    res.end(out);
    if (r.status < 400 && typeof o.onDone === 'function') {
      try { o.onDone(); } catch (_) { /* ignore */ }
    }
  } catch (e) {
    sendError(res, 502, `WorkBuddy 面板请求失败：${e.message}`);
  }
}

/**
 * 流式转发（聊天补全）。不做整体缓冲，边收边发。
 */
function stream(req, res, target, opts) {
  const o = opts || {};
  const go = (body) => {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
    if (key) headers.Authorization = `Bearer ${key}`;
    if (body && body.length) headers['Content-Length'] = body.length;
    else delete headers['content-length'];

    const rq = http.request(
      { host: '127.0.0.1', port: state.port, path: target, method: req.method, headers },
      (rs) => {
        const h = {};
        for (const [k, v] of Object.entries(rs.headers)) {
          if (HOP.has(k.toLowerCase())) continue;
          h[k] = v;
        }
        res.writeHead(rs.statusCode, h);
        rs.pipe(res);
        rs.on('error', () => { try { res.end(); } catch (_) { /* ignore */ } });
      },
    );
    rq.on('error', (e) => sendError(res, 502, `WorkBuddy 上游失败：${e.message}`));
    if (body && body.length) rq.write(body);
    rq.end();
    req.on('aborted', () => { try { rq.destroy(); } catch (_) { /* ignore */ } });
  };

  if (o.passthroughBody) return go(null);
  readBody(req, o.limit).then(go).catch((e) => sendError(res, 400, e.message));
}

function sendError(res, status, msg) {
  if (res.headersSent) { try { res.end(); } catch (_) { /* ignore */ } return; }
  const body = JSON.stringify({ ok: false, error: msg });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function status() {
  return {
    status: state.status,
    port: state.port,
    pid: state.pid,
    exe: state.exe || findExe(),
    error: state.error,
    uptimeSec: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
    restarts: state.restarts,
    lastExit: state.lastExit,
    hasKey: !!key,
  };
}

/* 网关退出时顺手收掉子进程，避免下一个实例抢端口 / 双写账号池 */
process.on('exit', () => {
  if (child && child.pid) { try { child.kill(); } catch (_) { /* ignore */ } }
});

module.exports = { ensure, stop, api, forward, stream, status, getKey, refreshKey, readBody, WB_DIR };
