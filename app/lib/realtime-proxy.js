'use strict';

/**
 * m12：Realtime 语音 WebSocket 透传
 * ------------------------------------------------------------------
 * 客户端用 ws / wss 连接网关的 /v1/realtime（或 /<上游名>/v1/realtime?model=...），
 * 网关在同一条 TCP/TLS 连接上把 Upgrade 握手原样转给上游（只改写 Host 与 Authorization），
 * 之后双向字节流透传。不解析 WebSocket 帧、不改写内容。
 *
 * 约束：
 *   - 只处理路径 /v1/realtime 及其子路径；其它 WebSocket 升级请求返回 404 JSON 并关闭。
 *   - 上游 base 自带路径时按 beginProxy 的规则拼接（避免 /v1 重复）。
 *   - 不经过余额熔断/排队/请求日志/出站代理（与 HTTP 转译入口同类限制，文档已说明）。
 *   - 零 npm 依赖（net / tls）。
 */

const net = require('net');
const tls = require('tls');

const CONNECT_TIMEOUT_MS = 30000;

function sendError(socket, status, code, message) {
  const body = JSON.stringify({ error: { message: message, type: 'invalid_request_error', code: code || 'realtime_error', gateway: 'llm-gateway' } });
  try {
    socket.write('HTTP/1.1 ' + status + ' ' + (status === 404 ? 'Not Found' : status === 400 ? 'Bad Request' : status === 504 ? 'Gateway Timeout' : 'Bad Gateway') +
      '\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\nConnection: close\r\n\r\n' + body);
  } catch (_) { /* ignore */ }
  try { socket.destroy(); } catch (_) { /* ignore */ }
}

function handleUpgrade(req, clientSocket, head, ctx) {
  ctx = ctx || {};
  const upstreams = ctx.upstreams || [];
  const rawUrl = String(req.url || '/');
  const qIdx = rawUrl.indexOf('?');
  const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const search = qIdx >= 0 ? rawUrl.slice(qIdx) : '';

  const segs = pathname.split('/');
  const seg = segs[1] || '';
  const named = upstreams.find(function (x) { return x.name === seg; }) || null;
  const up = named || upstreams[0] || null;
  const fwdPath = named ? ('/' + segs.slice(2).join('/')) : pathname;

  // 只接 Realtime 路径；其它升级请求直接给出明确错误，不转到任何上游。
  if (!/^\/v1\/realtime(\/|$)/.test(fwdPath)) {
    return sendError(clientSocket, 404, 'unsupported_endpoint', '网关只支持 WebSocket 升级到 /v1/realtime（或 /<上游名>/v1/realtime）；收到路径：' + pathname);
  }
  if (!up) return sendError(clientSocket, 502, 'no_upstream', '未配置任何上游');
  let cand = null;
  try { cand = typeof ctx.pickCandidate === 'function' ? ctx.pickCandidate(up) : null; } catch (_) { cand = null; }
  if (!cand) cand = (up.candidates || [])[0];
  if (!cand || !cand.url) return sendError(clientSocket, 502, 'no_upstream', '上游「' + up.name + '」没有可用地址');
  let base;
  try { base = new URL(cand.url); } catch (e) { return sendError(clientSocket, 502, 'bad_upstream', '上游地址无效'); }
  const isTls = base.protocol === 'https:';
  const port = Number(base.port) || (isTls ? 443 : 80);
  const basePath = base.pathname.replace(/\/+$/, '');
  let targetPath = fwdPath;
  if (basePath && basePath !== '/' && !fwdPath.startsWith(basePath + '/')) {
    targetPath = basePath + fwdPath.replace(/^\/v1(?=\/)/, '');
  }
  targetPath += search;

  // 复制握手请求头（小写键），改写 Host / Authorization
  const headers = {};
  Object.keys(req.headers || {}).forEach(function (k) { headers[String(k).toLowerCase()] = req.headers[k]; });
  headers.host = base.host;
  if (up.key) headers.authorization = 'Bearer ' + up.key;
  delete headers.origin;
  delete headers.referer;
  const lines = [];
  Object.keys(headers).forEach(function (k) {
    const v = headers[k];
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) { v.forEach(function (x) { lines.push(k + ': ' + x); }); } else lines.push(k + ': ' + v);
  });
  const handshake = (req.method || 'GET') + ' ' + targetPath + ' HTTP/1.1\r\n' + lines.join('\r\n') + '\r\n\r\n';

  try { clientSocket.pause(); } catch (_) { /* ignore */ }
  const upstream = isTls
    ? tls.connect({ host: base.hostname, port: port, servername: base.hostname, rejectUnauthorized: false })
    : net.connect({ host: base.hostname, port: port });

  let done = false;
  function destroyBoth() {
    if (done) return;
    done = true;
    try { upstream.destroy(); } catch (_) { /* ignore */ }
    try { clientSocket.destroy(); } catch (_) { /* ignore */ }
  }

  upstream.setTimeout(CONNECT_TIMEOUT_MS, function () {
    if (done) return;
    sendError(clientSocket, 504, 'realtime_timeout', '连接上游 Realtime 端点超时（' + CONNECT_TIMEOUT_MS + 'ms）：' + up.name + ' ' + base.host);
    try { upstream.destroy(); } catch (_) { /* ignore */ }
  });

  const onConnected = function () {
    if (done) return;
    try { upstream.setTimeout(0); } catch (_) { /* ignore */ }
    try {
      upstream.write(handshake);
      if (head && head.length) upstream.write(head);
    } catch (e) { destroyBoth(); return; }
    // 上游 → 客户端：把上游的 101 响应与后续 WebSocket 帧原样送回
    upstream.on('data', function (chunk) { try { clientSocket.write(chunk); } catch (_) { destroyBoth(); } });
    upstream.on('end', function () { try { clientSocket.end(); } catch (_) { /* ignore */ } });
    // 客户端 → 上游
    clientSocket.on('data', function (chunk) { try { upstream.write(chunk); } catch (_) { destroyBoth(); } });
    clientSocket.on('end', function () { try { upstream.end(); } catch (_) { /* ignore */ } });
    try { clientSocket.resume(); } catch (_) { /* ignore */ }
  };

  upstream.once(isTls ? 'secureConnect' : 'connect', onConnected);
  upstream.on('error', function (e) {
    if (done) return;
    if (!upstream.destroyed && clientSocket.writable && !clientSocket.destroyed) {
      sendError(clientSocket, 502, 'realtime_upstream_error', '连接上游 Realtime 端点失败（' + up.name + '）：' + ((e && e.message) || e));
    }
    destroyBoth();
  });
  clientSocket.on('error', function () { destroyBoth(); });
  clientSocket.on('close', function () { destroyBoth(); });
  upstream.on('close', function () { if (!done) { done = true; try { clientSocket.end(); } catch (_) { /* ignore */ } } });
}

module.exports = { handleUpgrade: handleUpgrade };
