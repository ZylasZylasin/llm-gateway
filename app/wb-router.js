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
  return panel.forward(req, res, target, {
    timeoutMs: timeoutFor(pathname),
    redact: isConfig ? redactConfig : undefined,
    onDone: isConfig && req.method === 'POST' ? () => panel.refreshKey() : undefined,
  });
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
