'use strict';

/**
 * 独立出口中继（p10）
 * ------------------------------------------------------------------
 * 给「只支持按应用/进程分流的 VPN」用的一个独立进程：
 *   - 监听 127.0.0.1:19080（可用 OUTBOUND_RELAY_PORT 改）的 HTTP CONNECT 代理；
 *   - 把 runtime\node.exe 复制成 runtime\outbound-relay.exe 来跑本脚本，
 *     这样 VPN 的「按进程分流」里能单独勾中 outbound-relay.exe；
 *   - 网关里设置 OUTBOUND_PROXY=http://127.0.0.1:19080（或在某上游里选「自定义代理」填这个地址），
 *     只有启用代理的海外上游的请求会经过这个进程。
 *
 * 只在本机回环监听；不鉴权（只服务本机网关）；不打印凭据（本来也不存凭据）。
 * 零 npm 依赖。
 */

const http = require('http');
const net = require('net');

const PORT = parseInt(process.env.OUTBOUND_RELAY_PORT || '19080', 10);
const HOST = process.env.OUTBOUND_RELAY_HOST || '127.0.0.1';

let conns = 0;
let active = 0;

const server = http.createServer(function (req, res) {
  // 普通 HTTP 请求（不走 CONNECT）：给一句说明即可。
  res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('outbound-relay: 这是 HTTP CONNECT 代理（给网关 OUTBOUND_PROXY 用），不支持普通 HTTP 请求。\n');
});

server.on('connect', function (req, clientSocket, head) {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(String(req.url || ''));
  if (!m) {
    try { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) { /* ignore */ }
    return;
  }
  const host = m[1];
  const port = Number(m[2]) || 443;
  conns += 1;
  active += 1;
  const up = net.connect(port, host, function () {
    try { clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch (_) { /* ignore */ }
    if (head && head.length) up.write(head);
    up.pipe(clientSocket);
    clientSocket.pipe(up);
  });
  let closed = false;
  function done() {
    if (closed) return;
    closed = true;
    active -= 1;
    try { up.destroy(); } catch (_) { /* ignore */ }
    try { clientSocket.destroy(); } catch (_) { /* ignore */ }
  }
  up.on('error', function () {
    try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (_) { /* ignore */ }
    done();
  });
  clientSocket.on('error', done);
  up.on('close', done);
  clientSocket.on('close', done);
  console.log('[outbound-relay] CONNECT ' + host + ':' + port + '  (连接数 ' + conns + '，进行中 ' + active + ')');
});

server.on('error', function (e) {
  if (e.code === 'EADDRINUSE') console.error('[outbound-relay] 端口 ' + PORT + ' 已被占用，设置 OUTBOUND_RELAY_PORT 换一个');
  else console.error('[outbound-relay] ' + e.message);
  process.exit(1);
});

server.listen(PORT, HOST, function () {
  console.log('');
  console.log('  独立出口中继（outbound-relay）已启动');
  console.log('  监听 : ' + HOST + ':' + PORT);
  console.log('  用法 : 在 gateway.env 里设置 OUTBOUND_PROXY=http://' + HOST + ':' + PORT);
  console.log('  提示 : 把本进程（outbound-relay.exe）加入 VPN 的「按进程分流」名单即可');
  console.log('');
});

process.on('SIGINT', function () { try { server.close(); } catch (_) { /* ignore */ } process.exit(0); });
process.on('SIGTERM', function () { try { server.close(); } catch (_) { /* ignore */ } process.exit(0); });
