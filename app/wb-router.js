'use strict';

/**
 * WorkBuddy 账号池路由
 * ------------------------------------------------------------------
 * /wb/            原生页面（账号池 / 签到 / 登录 / 余额）
 * /wb/api/*       面板 JSON 接口，服务端注入 api_key
 * /panel/*        面板自带完整界面（静态 + API 一起转发）
 * /workbuddy/*    OpenAI 兼容端点，映射到面板的 /v1/*
 *
 * 三个前缀共用同一个 wb2api 进程，所以「网关 + 账号池」只有一个入口。
 */

const fs = require('fs');
const path = require('path');
const panel = require('./lib/wb-panel');
const intlCheckin = require('./lib/wb-intl-checkin');

const PUBLIC_DIR = path.join(__dirname, 'wb');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

/* 这些操作要等上游逐个账号跑完，默认 20 秒不够 */
function timeoutFor(p) {
  if (/\/balance_all|\/checkin_all|\/travel_all|\/compensation_all|\/tasks\/(auto|accept)/.test(p)) return 180_000;
  if (/\/login\//.test(p)) return 30_000;
  if (/\/balance$|\/checkin$|\/tasks$/.test(p)) return 60_000;
  return 20_000;
}

/* 面板配置里有 api_key、设备令牌、Upstash token，一律不进浏览器 */
function redactConfig(j) {
  if (!j || typeof j !== 'object') return j;
  if (j.config) {
    delete j.config.api_key;
    if (j.config.upstream) delete j.config.upstream.device_token;
    if (j.config.upstash) { delete j.config.upstash.token; delete j.config.upstash.url; }
  }
  if (typeof j.path === 'string') j.path = 'config.json';
  return j;
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function serveFile(res, name) {
  const file = path.join(PUBLIC_DIR, name);
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('404 ' + name);
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(buf);
  });
}

/**
 * /wb 下的入口。rest 是去掉 /wb 之后的路径（'/api/overview' 等）。
 */
async function handle(req, res, rest, search) {
  const p = rest || '/';

  if (p === '/' || p === '/index.html' || p === '') return serveFile(res, 'index.html');
  if (p === '/app.js') return serveFile(res, 'app.js');
  if (p === '/styles.css') return serveFile(res, 'styles.css');

  // 网关自己的状态口：面板没起来时页面也要能显示原因
  if (p === '/api/panel/status') return json(res, 200, panel.status());
  if (p === '/api/panel/start' && req.method === 'POST') {
    await panel.ensure(true).catch(() => {});
    return json(res, 200, panel.status());
  }

  // 国际版签到补全：wb2api 的 checkin_all / 自动签到只处理 CN 账号；
  // 在原有触发成功后（onDone），由网关补调国际版单账号签到接口。
  if (p === '/api/checkin_all' && req.method === 'POST') {
    return panel.forward(req, res, '/panel/api/checkin_all' + (search || ''), {
      timeoutMs: timeoutFor(p),
      onDone: function () { intlCheckin.triggerManual(); },
    });
  }

  // 日志接口：把网关补签的日志条目合并到 wb2api 的面板日志里。
  if (p === '/api/logs' && req.method === 'GET') {
    return forwardLogs(req, res, '/panel/api/logs' + (search || ''));
  }

  if (p.startsWith('/api/')) {
    const target = '/panel/api/' + p.slice(5) + (search || '');
    const isConfig = p === '/api/config';
    if (req.method === 'POST' && isConfig) {
      // 面板界面允许改 api_key；改完必须重新读盘，否则下一次转发还在用旧值
      return panel.forward(req, res, target, { timeoutMs: 20_000, onDone: () => panel.refreshKey() });
    }
    return panel.forward(req, res, target, {
      timeoutMs: timeoutFor(p),
      redact: isConfig ? redactConfig : undefined,
    });
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('404 ' + p);
}

/** /panel/* —— 面板自带界面，静态与 API 都直通（API 注入鉴权） */
function panelSite(req, res, pathname, search) {
  const target = (pathname === '/panel' ? '/panel/' : pathname) + (search || '');
  const isConfig = pathname === '/panel/api/config';
  if (pathname === '/panel/api/logs' && req.method === 'GET') {
    return forwardLogs(req, res, target);
  }
  let onDone;
  if (isConfig && req.method === 'POST') onDone = () => panel.refreshKey();
  else if (pathname === '/panel/api/checkin_all' && req.method === 'POST') onDone = () => intlCheckin.triggerManual();
  return panel.forward(req, res, target, {
    timeoutMs: timeoutFor(pathname),
    redact: isConfig ? redactConfig : undefined,
    onDone,
  });
}

/**
 * 合并日志：wb2api 的日志缓冲 + 网关侧国际版补签日志，按时间升序返回。
 * 失败时回落到原来的纯转发行为，不因补签日志影响面板原有功能。
 */
async function forwardLogs(req, res, target) {
  let d;
  try {
    d = await panel.api(target, { timeoutMs: 20000 });
  } catch (_) {
    return panel.forward(req, res, target, { timeoutMs: 20000 });
  }
  if (!d || typeof d !== 'object' || !Array.isArray(d.entries)) {
    return panel.forward(req, res, target, { timeoutMs: 20000 });
  }
  try {
    const entries = d.entries.concat(intlCheckin.logEntries());
    entries.sort(function (a, b) {
      const ta = Date.parse((a && a.ts) || '') || 0;
      const tb = Date.parse((b && b.ts) || '') || 0;
      return ta - tb;
    });
    const body = JSON.stringify({ entries });
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch (_) {
    try { panel.forward(req, res, target, { timeoutMs: 20000 }); } catch (_) { /* ignore */ }
  }
}

/** /workbuddy/* —— 映射到面板的 /v1/*，让 WorkBuddy 成为网关的一个模型通道 */
function model(req, res, pathname, search) {
  const target = pathname.slice('/workbuddy'.length) + (search || '');
  return panel.stream(req, res, target, { limit: 32 * 1024 * 1024 });
}

module.exports = handle;
module.exports.handle = handle;
module.exports.panelSite = panelSite;
module.exports.model = model;
