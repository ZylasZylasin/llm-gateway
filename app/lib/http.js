'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const net = require('./net');
const proxyAgent = require('./proxy-agent');

/**
 * 极简 HTTP 客户端：只做本项目需要的事，不引入任何第三方依赖。
 */
function request(targetUrl, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeout = 15000,
    followRedirect = true,
    maxRedirects = 3,
  } = opts;

  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(targetUrl);
    } catch (e) {
      reject(new Error('URL 不合法: ' + targetUrl));
      return;
    }

    const mod = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null
      : (typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8'));

    const finalHeaders = Object.assign({}, headers);
    if (payload && finalHeaders['content-length'] == null) {
      finalHeaders['content-length'] = payload.length;
    }

    const started = Date.now();
    // 出站代理：这里的余额 / 用量查询也必须遵守策略。
    // v22.3.0 修复：旧实现配了 OUTBOUND_PROXY 就把所有查询无条件塞进代理，
    // 导致国内账号的余额查询在代理异常时全部失败刷屏。现在：
    //   auto → 只有明确海外域名走全局代理；国内 / 未知域名直连；
    //   all  → 全部走全局代理；
    //   opts.proxy === true/false 可显式覆盖；地址无效时按直连。
    let pa = null;
    if (opts.proxy !== false) {
      try { pa = proxyAgent.fromEnv(); } catch (_) { pa = null; }
    }
    const useProxy = !!pa && (opts.proxy === true || proxyAgent.shouldProxyHost(u.hostname));
    const reqOpts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: finalHeaders,
      timeout,
      // DNS 带 4s 超时 + 60s 缓存；宿主 DNS 抽风时不会整段挂死
      lookup: net.lookup,
    };
    if (useProxy) reqOpts.agent = u.protocol === 'https:' ? pa.https : pa.http;
    const req = mod.request(
      reqOpts,
      (res) => {
        const status = res.statusCode;

        // 重定向
        if (followRedirect && status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (opts._redirects >= maxRedirects) {
            reject(new Error('重定向次数过多'));
            return;
          }
          const next = new URL(res.headers.location, u).toString();
          request(next, Object.assign({}, opts, { _redirects: (opts._redirects || 0) + 1 })).then(resolve, reject);
          return;
        }

        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let text = null;
          const enc = String(res.headers['content-encoding'] || '');
          try {
            if (enc.includes('gzip')) text = zlib.gunzipSync(buf).toString('utf8');
            else if (enc.includes('deflate')) text = zlib.inflateSync(buf).toString('utf8');
            else if (enc.includes('br')) text = zlib.brotliDecompressSync(buf).toString('utf8');
            else text = buf.toString('utf8');
          } catch (e) {
            text = buf.toString('utf8');
          }
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: res.headers,
            text,
            latencyMs: Date.now() - started,
          });
        });
        res.on('error', reject);
      },
    );

    // 连接阶段硬超时：options.timeout 覆盖不到 DNS 与 TCP 握手
    net.guardConnect(req, { host: u.hostname });
    req.setTimeout(timeout, () => {
      req.destroy(new Error('请求超时 (' + timeout + 'ms)'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 请求并尝试解析 JSON；解析失败时保留原文到 rawText */
function requestJson(targetUrl, opts = {}) {
  return request(targetUrl, opts).then((res) => {
    let json = null;
    try {
      json = res.text ? JSON.parse(res.text) : null;
    } catch (e) {
      /* noop */
    }
    return Object.assign({}, res, { data: json, rawText: res.text });
  });
}

/**
 * 按 "a.b.0.c" 形式的路径取值，支持数组下标。
 */
function pick(obj, path) {
  if (!path) return undefined;
  let cur = obj;
  for (const key of String(path).split('.')) {
    if (cur == null) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(key);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = cur[key];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** 在一组候选路径里挑第一个有值的 */
function pickFirst(obj, paths = []) {
  for (const p of paths) {
    const v = pick(obj, p);
    if (v !== undefined && v !== null && v !== '') return { value: v, path: p };
  }
  return null;
}

/** 尽量把各种形态的数据转成数字：字符串、"1,234.56"、布尔都不怕 */
function toNum(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const s = String(v).replace(/,/g, '').replace(/[^\d.\-+eE]/g, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

module.exports = { request, requestJson, pick, pickFirst, toNum };
