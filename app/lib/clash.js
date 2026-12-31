'use strict';

/**
 * Clash Verge / Clash Meta（Mihomo）External Controller 集成（v22.3.0）
 * ------------------------------------------------------------------
 * 只做三件事：
 *   1. 读取控制器的 Selector 策略组、节点列表与当前选中线路；
 *   2. 通过控制器切换某个 Selector 组的线路；
 *   3. 锁定线路：定时核对，若被 Clash 面板 / 规则重载 / 其它客户端切走，就切回锁定节点。
 *
 * 边界与安全：
 *   - 网关只是控制器的客户端。实际流量仍需把网关「出站代理」指向 Clash 的混合端口
 *     （Clash Verge 常见 127.0.0.1:7897，Clash Meta / Mihomo 常见 127.0.0.1:7890，以客户端显示为准）。
 *   - 只有 Selector 类型策略组能被强制选中；URLTest / Fallback / LoadBalance 由 Clash 自动测速，
 *     不能、也不应该通过 API 改选中项（页面只读展示）。
 *   - 控制器地址与线路名保存在 data/clash.json；Secret 用 secret-box 加密落盘，接口永远不回显明文。
 *   - 控制器返回的错误只暴露 HTTP 状态码；不打印请求头、Secret 或原始响应体。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const defaultSecretBox = require('./secret-box');

const DEFAULT_LOCK_INTERVAL_MS = 15000;
const REQUEST_TIMEOUT_MS = 5000;

function normStr(v) { return String(v == null ? '' : v).trim(); }

function validateControllerUrl(raw) {
  const s = normStr(raw);
  if (!s) return { ok: true, value: '' };
  if (s.length > 512) return { ok: false, error: '控制器地址过长' };
  if (/\s/.test(s)) return { ok: false, error: '控制器地址不能包含空格' };
  let u;
  try { u = new URL(s); } catch (_) { return { ok: false, error: '控制器地址格式不合法，例如 http://127.0.0.1:9097' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: '控制器地址只支持 http:// 或 https://' };
  if (u.username || u.password) return { ok: false, error: '控制器地址不要带账号密码；Secret 请填在单独的输入框里' };
  if (u.search || u.hash) return { ok: false, error: '控制器地址只填 协议://主机:端口，不要带 ? 或 # 后面的内容' };
  const pth = u.pathname || '/';
  if (pth !== '/' && pth !== '') return { ok: false, error: '控制器地址只填 协议://主机:端口（不带路径），例如 http://127.0.0.1:9097' };
  return { ok: true, value: u.protocol + '//' + u.host };
}

function createClash(opts) {
  opts = opts || {};
  const dataDir = opts.dataDir || path.join(__dirname, '..', 'data');
  const configFile = path.join(dataDir, 'clash.json');
  const secretBox = opts.secretBox || defaultSecretBox;
  const requestTimeoutMs = Number(opts.requestTimeoutMs) || REQUEST_TIMEOUT_MS;

  function blank() {
    return { controllerUrl: '', secretEnc: '', secretBroken: false, selected: {}, locks: {}, updatedAt: 0 };
  }

  function load() {
    let obj;
    try { obj = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (_) { return blank(); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return blank();
    const cfg = blank();
    const v = validateControllerUrl(obj.controllerUrl);
    cfg.controllerUrl = v.ok ? v.value : '';
    cfg.secretEnc = typeof obj.secretEnc === 'string' ? obj.secretEnc : '';
    cfg.selected = (obj.selected && typeof obj.selected === 'object' && !Array.isArray(obj.selected)) ? obj.selected : {};
    cfg.locks = (obj.locks && typeof obj.locks === 'object' && !Array.isArray(obj.locks)) ? obj.locks : {};
    cfg.updatedAt = Number(obj.updatedAt) || 0;
    return cfg;
  }

  function save(cfg) {
    fs.mkdirSync(dataDir, { recursive: true });
    cfg.updatedAt = Date.now();
    const tmp = configFile + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.renameSync(tmp, configFile); } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
      throw e;
    }
  }

  function getSecret(cfg) {
    if (!cfg.secretEnc) return '';
    const s = secretBox.decrypt(cfg.secretEnc);
    if (!s) cfg.secretBroken = true;
    return s || '';
  }

  function publicConfig(cfg) {
    cfg = cfg || load();
    if (cfg.secretEnc) getSecret(cfg);
    return {
      ok: true,
      configured: !!cfg.controllerUrl,
      controllerUrl: cfg.controllerUrl,
      secretConfigured: !!cfg.secretEnc,
      secretBroken: !!cfg.secretBroken,
      selected: Object.assign({}, cfg.selected),
      locks: Object.assign({}, cfg.locks),
      updatedAt: cfg.updatedAt || 0,
    };
  }

  function updateConfig(patch) {
    patch = patch || {};
    const cfg = load();
    if (Object.prototype.hasOwnProperty.call(patch, 'controllerUrl')) {
      const r = validateControllerUrl(patch.controllerUrl);
      if (!r.ok) return { ok: false, status: 400, error: r.error };
      if (r.value !== cfg.controllerUrl) {
        // 换控制器后，旧控制器上的线路/锁定不沿用，避免把同名组误切。
        cfg.controllerUrl = r.value;
        cfg.selected = {};
        cfg.locks = {};
      }
    }
    if (patch.clearSecret === true) {
      cfg.secretEnc = '';
    } else if (Object.prototype.hasOwnProperty.call(patch, 'secret')) {
      const sec = normStr(patch.secret);
      if (sec.length > 512) return { ok: false, status: 400, error: '控制器 Secret 过长' };
      if (/[\r\n\0]/.test(sec)) return { ok: false, status: 400, error: '控制器 Secret 含非法字符' };
      if (sec) {
        const enc = secretBox.encrypt(sec);
        if (!enc) return { ok: false, status: 500, error: '无法加密控制器 Secret（本机密钥不可用）' };
        cfg.secretEnc = enc;
      }
    }
    save(cfg);
    return publicConfig(cfg);
  }

  /** 调用控制器 REST API。返回 { status, json }；网络错误抛出已脱敏的 Error。 */
  function apiRequest(cfg, method, apiPath, body) {
    return new Promise(function (resolve, reject) {
      if (!cfg.controllerUrl) { reject(new Error('尚未配置 Clash 控制器地址')); return; }
      let u;
      try { u = new URL(cfg.controllerUrl); } catch (_) { reject(new Error('Clash 控制器地址无效')); return; }
      const secret = getSecret(cfg);
      const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const headers = { accept: 'application/json' };
      if (secret) headers.authorization = 'Bearer ' + secret;
      if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = payload.length; }
      const lib = u.protocol === 'https:' ? https : http;
      const reqOpts = {
        protocol: u.protocol,
        hostname: String(u.hostname || '').replace(/^\[|\]$/g, ''),
        port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
        path: apiPath,
        method,
        headers,
        timeout: requestTimeoutMs,
      };
      const req = lib.request(reqOpts, function (res) {
        const chunks = [];
        let size = 0;
        res.on('data', function (c) { if (size < 4 * 1024 * 1024) { chunks.push(c); size += c.length; } });
        res.on('end', function () {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch (_) { /* ignore */ }
          resolve({ status: res.statusCode, json, text });
        });
        res.on('error', function () { reject(new Error('读取 Clash 控制器响应失败')); });
      });
      req.setTimeout(requestTimeoutMs, function () { req.destroy(new Error('请求超时')); });
      req.on('error', function (e) {
        const msg = (e && e.code === 'ECONNREFUSED') ? '连接被拒绝（Clash 控制器可能没有启动，或端口不对）'
          : (e && e.message ? e.message : '网络错误');
        reject(new Error('无法连接 Clash 控制器 ' + u.protocol + '//' + u.host + '：' + msg));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  function explainStatus(status) {
    if (status === 401 || status === 403) return 'Clash 控制器鉴权失败（HTTP ' + status + '），请检查 Secret';
    if (status === 404) return 'Clash 控制器没有这个接口或策略组（HTTP 404），请确认是 Mihomo / Clash Meta 内核且 External Controller 已启用';
    return 'Clash 控制器返回 HTTP ' + status;
  }

  async function fetchProxies() {
    const cfg = load();
    if (!cfg.controllerUrl) return { ok: false, error: '尚未配置 Clash 控制器地址，请先在下方填写并保存' };
    let r;
    try { r = await apiRequest(cfg, 'GET', '/proxies'); } catch (e) { return { ok: false, error: e.message }; }
    if (r.status < 200 || r.status >= 300) return { ok: false, error: explainStatus(r.status) };
    const all = r.json && r.json.proxies && typeof r.json.proxies === 'object' ? r.json.proxies : null;
    if (!all) return { ok: false, error: 'Clash 控制器返回的不是 /proxies 数据' };
    const groups = [];
    Object.keys(all).forEach(function (name) {
      const p = all[name];
      if (!p || !Array.isArray(p.all)) return;
      const type = String(p.type || '');
      groups.push({
        name: name,
        type: type,
        now: typeof p.now === 'string' ? p.now : '',
        all: p.all.map(String),
        canLock: type === 'Selector',
        locked: !!cfg.locks[name],
        lockedName: cfg.locks[name] ? (cfg.selected[name] || '') : '',
      });
    });
    // Selector 排前面，方便用户先看到可操作的组
    groups.sort(function (a, b) { return (b.canLock ? 1 : 0) - (a.canLock ? 1 : 0); });
    return {
      ok: true,
      groups: groups,
      server: cfg.controllerUrl,
      lockCount: Object.keys(cfg.locks).length,
      secretConfigured: !!cfg.secretEnc,
      updatedAt: Date.now(),
    };
  }

  async function selectNode(group, name) {
    group = normStr(group); name = normStr(name);
    if (!group || !name) return { ok: false, status: 400, error: '缺少策略组或节点名' };
    const cfg = load();
    let r;
    try { r = await apiRequest(cfg, 'GET', '/proxies'); } catch (e) { return { ok: false, status: 502, error: e.message }; }
    if (r.status < 200 || r.status >= 300) return { ok: false, status: 502, error: explainStatus(r.status) };
    const proxies = r.json && r.json.proxies;
    const p = proxies && proxies[group];
    if (!p) return { ok: false, status: 400, error: '控制器里没有策略组「' + group + '」' };
    if (String(p.type || '') !== 'Selector') {
      return { ok: false, status: 400, error: '「' + group + '」是 ' + (p.type || '自动') + ' 类型，由 Clash 自动选择，不能手动指定；请改选 Selector 类型的策略组' };
    }
    if (!Array.isArray(p.all) || p.all.indexOf(name) < 0) {
      return { ok: false, status: 400, error: '策略组「' + group + '」里没有节点「' + name + '」' };
    }
    const put = await apiRequest(cfg, 'PUT', '/proxies/' + encodeURIComponent(group), { name: name });
    if (put.status < 200 || put.status >= 300) return { ok: false, status: 502, error: explainStatus(put.status) };
    cfg.selected[group] = name;
    save(cfg);
    return { ok: true, group: group, name: name, locked: !!cfg.locks[group] };
  }

  async function setLock(group, enabled, name) {
    group = normStr(group); name = normStr(name || '');
    if (!group) return { ok: false, status: 400, error: '缺少策略组名' };
    const cfg = load();
    if (!enabled) {
      delete cfg.locks[group];
      save(cfg);
      return Object.assign({ ok: true, group: group, locked: false }, publicConfig(cfg));
    }
    let r;
    try { r = await apiRequest(cfg, 'GET', '/proxies'); } catch (e) { return { ok: false, status: 502, error: e.message }; }
    if (r.status < 200 || r.status >= 300) return { ok: false, status: 502, error: explainStatus(r.status) };
    const proxies = r.json && r.json.proxies;
    const p = proxies && proxies[group];
    if (!p) return { ok: false, status: 400, error: '控制器里没有策略组「' + group + '」' };
    if (String(p.type || '') !== 'Selector') {
      return { ok: false, status: 400, error: '「' + group + '」是 ' + (p.type || '自动') + ' 类型，不能锁定；只有 Selector 策略组支持锁定' };
    }
    if (!Array.isArray(p.all)) return { ok: false, status: 400, error: '策略组「' + group + '」没有可选节点列表' };
    const target = name || cfg.selected[group] || String(p.now || '');
    if (!target || p.all.indexOf(target) < 0) return { ok: false, status: 400, error: '要锁定的节点不在策略组「' + group + '」的可选列表里' };
    if (String(p.now || '') !== target) {
      const put = await apiRequest(cfg, 'PUT', '/proxies/' + encodeURIComponent(group), { name: target });
      if (put.status < 200 || put.status >= 300) return { ok: false, status: 502, error: explainStatus(put.status) };
    }
    cfg.selected[group] = target;
    cfg.locks[group] = true;
    save(cfg);
    return Object.assign({ ok: true, group: group, name: target, locked: true }, publicConfig(cfg));
  }

  /** 核对一次所有锁定组；被切走则切回锁定节点。 */
  async function checkLocks() {
    const cfg = load();
    const groups = Object.keys(cfg.locks || {}).filter(function (g) { return cfg.locks[g]; });
    if (!cfg.controllerUrl || !groups.length) return { ok: true, checked: groups.length, restored: [], errors: [], at: Date.now() };
    let r;
    try { r = await apiRequest(cfg, 'GET', '/proxies'); } catch (e) { return { ok: false, error: e.message, restored: [], at: Date.now() }; }
    if (r.status < 200 || r.status >= 300) return { ok: false, error: explainStatus(r.status), restored: [], at: Date.now() };
    const proxies = r.json && r.json.proxies;
    if (!proxies) return { ok: false, error: 'Clash 控制器返回的不是 /proxies 数据', restored: [], at: Date.now() };
    const restored = [];
    const errors = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const p = proxies[g];
      const want = String(cfg.selected[g] || '');
      if (!p) { errors.push({ group: g, error: '策略组已不存在' }); continue; }
      if (String(p.type || '') !== 'Selector') { errors.push({ group: g, error: '不再是 Selector 类型，无法强制' }); continue; }
      if (!Array.isArray(p.all) || p.all.indexOf(want) < 0) { errors.push({ group: g, error: '锁定节点已不在可选列表，可能订阅更新后改名' }); continue; }
      if (String(p.now || '') === want) continue;
      const from = String(p.now || '');
      let put;
      try { put = await apiRequest(cfg, 'PUT', '/proxies/' + encodeURIComponent(g), { name: want }); }
      catch (e) { errors.push({ group: g, error: e.message }); continue; }
      if (put.status < 200 || put.status >= 300) { errors.push({ group: g, error: explainStatus(put.status) }); continue; }
      restored.push({ group: g, from: from, to: want });
    }
    return { ok: errors.length === 0, checked: groups.length, restored: restored, errors: errors, at: Date.now() };
  }

  let timer = null;
  let ticking = false;
  let lastWarn = 0;
  function startLockKeeper(intervalMs) {
    if (timer) return timer;
    const ms = Math.max(2000, Number(intervalMs) || Number(opts.intervalMs) || DEFAULT_LOCK_INTERVAL_MS);
    timer = setInterval(function () {
      if (ticking) return;
      const cfg = load();
      if (!cfg.controllerUrl || !Object.keys(cfg.locks || {}).some(function (g) { return cfg.locks[g]; })) return;
      ticking = true;
      checkLocks().then(function (res) {
        if (res.restored && res.restored.length) {
          console.log('[clash] 已恢复被切走的线路：' + res.restored.map(function (x) { return x.group + '→' + x.to; }).join('，'));
        }
        if (res.ok === false && res.error && Date.now() - lastWarn > 60000) {
          lastWarn = Date.now();
          console.warn('[clash] 线路锁定核对失败：' + res.error);
        }
      }).catch(function (e) {
        if (Date.now() - lastWarn > 60000) { lastWarn = Date.now(); console.warn('[clash] 线路锁定核对异常：' + ((e && e.message) || e)); }
      }).then(function () { ticking = false; });
    }, ms);
    if (timer.unref) timer.unref();
    return timer;
  }

  function stopLockKeeper() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return {
    configFile, load, publicConfig, updateConfig,
    fetchProxies, selectNode, setLock, checkLocks, startLockKeeper, stopLockKeeper,
  };
}

module.exports = { createClash, validateControllerUrl };
