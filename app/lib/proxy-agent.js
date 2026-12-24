'use strict';

/**
 * 出站代理：HTTP CONNECT 与 SOCKS5（p01 / p02）
 * ------------------------------------------------------------------
 * 让网关访问上游时先连到代理，再由代理去连上游。
 *   OUTBOUND_PROXY=http://user:pass@127.0.0.1:7890
 *   OUTBOUND_PROXY=socks5://user:pass@127.0.0.1:1080
 * 两种代理都通过 CONNECT / SOCKS5 CONNECT 建立一条到「目标 host:port」的隧道；
 * 目标域名交给代理解析（SOCKS5 用 ATYP=3 域名），本机不需要能解析被墙域名。
 *
 * 约束：
 *   - 不打印、不写日志里的密码；报错只带代理 host:port 与状态码。
 *   - 零 npm 依赖（只用 node 内置 net / tls / http / https）。
 */

const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');

const DEFAULT_TIMEOUT_MS = 15000;

/**
 * 解析代理地址。返回 { protocol, host, port, username, password }。
 * 出错时错误信息里不包含原地址（可能含密码）。
 */
function parseProxyUrl(str) {
  let u;
  try { u = new URL(String(str || '').trim()); } catch (_) { throw new Error('代理地址格式不合法（应为 http:// 或 socks5:// 开头）'); }
  const protocol = String(u.protocol || '').replace(/:$/, '').toLowerCase();
  if (protocol !== 'http' && protocol !== 'https' && protocol !== 'socks5' && protocol !== 'socks5h') {
    throw new Error('不支持的代理协议：' + protocol + '（只支持 http / https / socks5）');
  }
  const port = Number(u.port) || (protocol === 'https' ? 443 : (protocol.indexOf('socks') === 0 ? 1080 : 80));
  if (!u.hostname) throw new Error('代理地址缺主机名');
  return {
    protocol: protocol === 'socks5h' ? 'socks5' : protocol,
    host: u.hostname,
    port: port,
    username: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || ''),
  };
}

function describe(p) {
  return p.protocol + '://' + p.host + ':' + p.port;
}

/* ---------------- HTTP / HTTPS 代理：CONNECT 隧道 ---------------- */

function httpConnect(p, host, port, timeoutMs) {
  return new Promise(function (resolve, reject) {
    // https:// 代理：先和代理本身做 TLS（容忍自签证书），再在隧道里发 CONNECT；http:// 代理就是明文 TCP。
    const sock = p.protocol === 'https'
      ? tls.connect({ host: p.host, port: p.port, servername: p.host, rejectUnauthorized: false })
      : net.connect({ host: p.host, port: p.port });
    let done = false;
    let buf = Buffer.alloc(0);
    function finish(err) {
      if (done) return;
      done = true;
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.setTimeout(0);
      if (err) { try { sock.destroy(); } catch (_) { /* ignore */ } reject(err); return; }
      resolve(sock);
    }
    function onError(e) { finish(new Error('连接代理失败（' + describe(p) + '）：' + e.message)); }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) { if (buf.length > 16384) finish(new Error('代理响应头过大')); return; }
      const head = buf.slice(0, idx).toString('latin1');
      const status = head.split('\r\n')[0] || '';
      if (!/^HTTP\/1\.[01] 2\d\d/.test(status)) {
        finish(new Error('代理 CONNECT 被拒绝：' + status.slice(0, 80)));
        return;
      }
      finish(null);
    }
    sock.setTimeout(timeoutMs || DEFAULT_TIMEOUT_MS, function () { finish(new Error('连接代理超时（' + describe(p) + '）')); });
    sock.on('error', onError);
    sock.on('data', onData);
    const sendConnectRequest = function () {
      const addr = host.indexOf(':') >= 0 ? '[' + host + ']' : host;
      let auth = '';
      if (p.username) {
        auth = 'Proxy-Authorization: Basic ' + Buffer.from(p.username + ':' + p.password, 'utf8').toString('base64') + '\r\n';
      }
      sock.write('CONNECT ' + addr + ':' + port + ' HTTP/1.1\r\nHost: ' + addr + ':' + port + '\r\n' + auth + '\r\n');
    };
    if (p.protocol === 'https') sock.once('secureConnect', sendConnectRequest);
    else sock.once('connect', sendConnectRequest);
  });
}

/* ---------------- SOCKS5：RFC 1928 + RFC 1929（账号密码） ---------------- */

function socks5Connect(p, host, port, timeoutMs) {
  return new Promise(function (resolve, reject) {
    const sock = p.protocol === 'https'
      ? tls.connect({ host: p.host, port: p.port, servername: p.host, rejectUnauthorized: false })
      : net.connect({ host: p.host, port: p.port });
    let done = false;
    let stage = 'greeting';
    let buf = Buffer.alloc(0);

    function finish(err) {
      if (done) return;
      done = true;
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.setTimeout(0);
      if (err) { try { sock.destroy(); } catch (_) { /* ignore */ } reject(err); return; }
      resolve(sock);
    }
    function onError(e) { finish(new Error('连接代理失败（' + describe(p) + '）：' + e.message)); }

    function sendGreeting() {
      const methods = p.username ? [0x00, 0x02] : [0x00];
      sock.write(Buffer.from([0x05, methods.length].concat(methods)));
    }
    function sendAuth() {
      const u = Buffer.from(p.username, 'utf8');
      const pw = Buffer.from(p.password, 'utf8');
      sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([pw.length]), pw]));
    }
    function sendConnect() {
      const hb = Buffer.from(host, 'utf8');
      if (hb.length > 255) return finish(new Error('目标域名过长'));
      const hdr = Buffer.from([0x05, 0x01, 0x00, 0x03, hb.length]);
      const prt = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
      sock.write(Buffer.concat([hdr, hb, prt]));
      stage = 'connect';
    }

    const REP = { 1: '一般性失败', 2: '规则不允许', 3: '网络不可达', 4: '主机不可达', 5: '连接被拒绝', 6: 'TTL 超时', 7: '不支持的命令', 8: '不支持的地址类型' };

    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          if (buf[0] !== 0x05) return finish(new Error('SOCKS5 代理握手失败（版本不符）'));
          const method = buf[1];
          buf = buf.slice(2);
          if (method === 0x00) { sendConnect(); continue; }
          if (method === 0x02) { if (!p.username) return finish(new Error('SOCKS5 代理要求账号密码认证')); sendAuth(); stage = 'auth'; continue; }
          return finish(new Error('SOCKS5 代理不接受可用的认证方式（' + method + '）'));
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const status = buf[1];
          buf = buf.slice(2);
          if (status !== 0x00) return finish(new Error('SOCKS5 账号密码认证失败'));
          sendConnect();
          continue;
        }
        if (stage === 'connect') {
          if (buf.length < 4) return;
          if (buf[0] !== 0x05) return finish(new Error('SOCKS5 代理回应异常'));
          const rep = buf[1];
          const atyp = buf[3];
          let need = 4;
          if (atyp === 0x01) need = 4 + 4 + 2;
          else if (atyp === 0x03) { if (buf.length < 5) return; need = 4 + 1 + buf[4] + 2; }
          else if (atyp === 0x04) need = 4 + 16 + 2;
          else return finish(new Error('SOCKS5 代理回应了未知地址类型（' + atyp + '）'));
          if (buf.length < need) return;
          buf = buf.slice(need);
          if (rep !== 0x00) return finish(new Error('SOCKS5 代理连接目标失败：' + (REP[rep] || ('错误码 ' + rep))));
          finish(null);
          return;
        }
        return;
      }
    }

    sock.setTimeout(timeoutMs || DEFAULT_TIMEOUT_MS, function () { finish(new Error('连接代理超时（' + describe(p) + '）')); });
    sock.on('error', onError);
    sock.on('data', onData);
    if (p.protocol === 'https') sock.once('secureConnect', sendGreeting);
    else sock.once('connect', sendGreeting);
  });
}

/* ---------------- Agent：把隧道套进 http / https 的 Agent ---------------- */

function createProxyAgents(proxyUrl, opts) {
  opts = opts || {};
  const p = parseProxyUrl(proxyUrl);
  const connectFn = p.protocol === 'socks5' ? socks5Connect : httpConnect;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

  class HttpProxyAgent extends http.Agent {
    createConnection(options, cb) {
      const host = options.host || options.hostname;
      const port = Number(options.port) || 80;
      connectFn(p, host, port, timeoutMs).then(function (sock) { cb(null, sock); }, function (e) { cb(e); });
    }
  }
  class HttpsProxyAgent extends https.Agent {
    createConnection(options, cb) {
      const host = options.host || options.hostname;
      const port = Number(options.port) || 443;
      connectFn(p, host, port, timeoutMs).then(function (sock) {
        const t = tls.connect({ socket: sock, servername: options.servername || host, rejectUnauthorized: false });
        t.once('secureConnect', function () { cb(null, t); });
        t.once('error', function (e) { cb(e); });
      }, function (e) { cb(e); });
    }
  }

  const httpAgent = new HttpProxyAgent({ keepAlive: opts.keepAlive !== false, maxSockets: opts.maxHttpSockets || 64 });
  const httpsAgent = new HttpsProxyAgent({ keepAlive: opts.keepAlive !== false, maxSockets: opts.maxHttpsSockets || 32 });
  httpAgent.__proxy = describe(p);
  httpsAgent.__proxy = describe(p);
  return { proxy: p, http: httpAgent, https: httpsAgent };
}

/* ---------------- 全局（按环境变量）单例 ---------------- */

let cached = null;
let cachedUrl = null;

/* ---------------- p04：判断某个上游是不是海外预设（默认策略 auto 用） ---------------- */

const OVERSEAS_NAME_HINTS = ['openai', 'gpt', 'chatgpt', 'anthropic', 'claude', 'gemini', 'google', 'aistudio', 'xai', 'grok', 'mistral', 'groq', 'openrouter', 'novita'];
const OVERSEAS_HOST_RE = /(^|\.)(openai\.com|anthropic\.com|generativelanguage\.googleapis\.com|grok\.com|x\.ai|mistral\.ai|groq\.com|openrouter\.ai|novita\.ai)$/i;

/**
 * 判断上游是否属于「海外预设」：名字命中（openai / claude / gemini / grok …）
 * 或任一候选地址的主机名是已知海外域名。国内预设、自定义、未知上游返回 false（走直连）。
 */
function isOverseasUpstream(up) {
  if (!up) return false;
  const nm = String(up.name || '').toLowerCase().replace(/[\s_-]/g, '');
  if (OVERSEAS_NAME_HINTS.some(function (h) { return nm.indexOf(h) >= 0; })) return true;
  const urls = [];
  if (Array.isArray(up.candidates)) up.candidates.forEach(function (c) { urls.push(c && (c.url || c)); });
  if (Array.isArray(up.urls)) up.urls.forEach(function (u) { urls.push(u); });
  for (let i = 0; i < urls.length; i++) {
    try { if (OVERSEAS_HOST_RE.test(new URL(String(urls[i])).hostname)) return true; } catch (_) { /* ignore */ }
  }
  return false;
}

/** 读 process.env.OUTBOUND_PROXY；没配置返回 null。地址变化会重建 agent。 */
function fromEnv() {
  const url = String(process.env.OUTBOUND_PROXY || '').trim();
  if (!url) return null;
  if (cached && cachedUrl === url) return cached;
  cached = createProxyAgents(url);
  cachedUrl = url;
  return cached;
}

module.exports = {
  parseProxyUrl: parseProxyUrl,
  createProxyAgents: createProxyAgents,
  fromEnv: fromEnv,
  isOverseasUpstream: isOverseasUpstream,
  __test: { httpConnect: httpConnect, socks5Connect: socks5Connect },
};
