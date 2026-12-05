'use strict';

/**
 * 启动前检查 + 打印访问信息。
 * 由 start-gateway.bat 调用，退出码：
 *   0 = 可以启动
 *   1 = 有问题，不要启动
 *   2 = 网关已经在运行，跳过启动
 *
 * 之所以用 Node 打印中文而不在 BAT 里 echo：
 * BAT 文件在 chcp 65001 下解析多字节中文时按字节偏移，偶发把半个汉字
 * 当成命令执行（表现为 '●' 不是内部或外部命令）。BAT 里保持纯 ASCII
 * 就不会有这个问题。
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const util = require('./winutil');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '8999', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const USAGE_DIR = process.env.USAGE_DATA_DIR || path.join(DATA_DIR, 'usage');
const TARGETS = process.env.TARGETS || '';
const TZ = process.env.TZ || '';

function out(s) {
  process.stdout.write(s + '\n');
}

function listenTest(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err) => {
      if (err.code === 'EADDRINUSE') resolve('busy');
      else if (err.code === 'EACCES') resolve('denied');
      else resolve('error:' + err.code);
    });
    srv.listen(port, '0.0.0.0', () => {
      srv.close(() => resolve('free'));
    });
  });
}

function lanAddresses() {
  const skip = /vEthernet|VMware|VirtualBox|Loopback|WSL|Docker|Tailscale|ZeroTier|Bluetooth|Teredo|isatap/i;
  const found = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    if (skip.test(name)) continue;
    for (const a of ifaces[name] || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (!v4 || a.internal) continue;
      if (String(a.address).startsWith('169.254.')) continue;
      found.push(a.address);
    }
  }
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return Array.from(new Set(found)).sort((a, b) => rank(a) - rank(b));
}

/**
 * 读出「实际生效」的上游。
 * 关键：程序只在首次启动时读 TARGETS，之后以 data\upstreams.json 为准。
 * 之前 banner 只显示 gateway.env 里的 TARGETS，用户改了 env 却看到新值，
 * 实际请求仍走老配置，非常容易误判成"网关坏了"。
 */
function effectiveUpstreams() {
  const file = path.join(DATA_DIR, 'upstreams.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = [];
    for (const name of Object.keys(raw)) {
      const v = raw[name] || {};
      const urls = (Array.isArray(v.candidates) ? v.candidates : [])
        .filter(Boolean).map((u) => String(u));
      if (urls.length) list.push({ name, urls });
    }
    if (list.length) return { list, source: 'data\\upstreams.json（已生成，gateway.env 的 TARGETS 不再生效）', fromFile: true };
  } catch (e) { /* 还没有文件，走 env */ }

  const list = String(TARGETS).split(',').map((s) => s.trim()).filter(Boolean).map((seg) => {
    const i = seg.indexOf('=');
    const name = (i > 0 ? seg.slice(0, i) : seg).trim() || 'local';
    const urls = (i > 0 ? seg.slice(i + 1) : '').split('|').map((u) => u.trim()).filter(Boolean);
    return { name, urls };
  }).filter((u) => u.urls.length);

  return { list, source: 'gateway.env 的 TARGETS（首次启动，将写入 data\\upstreams.json）', fromFile: false };
}

function parseUrl(u) {
  try {
    const x = new URL(u);
    const port = Number(x.port) || (x.protocol === 'https:' ? 443 : 80);
    return { host: x.hostname.replace(/^\[|\]$/g, ''), port };
  } catch (e) {
    return null;
  }
}

/** 只做 TCP 建连探测：能连上说明地址/端口对，连不上就别指望转发 */
function tcpProbe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (ok, why) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) { /* ignore */ }
      resolve({ ok, ms: Date.now() - t0, why });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true, ''));
    sock.once('timeout', () => finish(false, '无响应 ' + timeoutMs + 'ms'));
    sock.once('error', (e) => finish(false, e.code || e.message));
  });
}

async function probeUpstreams(ups) {
  return Promise.all(ups.list.map((u) => Promise.all(u.urls.map((url) => {
    const p = parseUrl(url);
    if (!p) return Promise.resolve({ ok: false, ms: 0, why: '地址格式不对' });
    return tcpProbe(p.host, p.port, 2500);
  }))));
}

function line(ch) {
  out('  ' + String(ch).repeat(58));
}

function printUpstreams(ups, probes) {
  out('    上游连通性');
  if (!ups.list.length) {
    out('      (没有配置任何上游，所有对话请求都会失败)');
    return;
  }

  let total = 0;
  let alive = 0;

  ups.list.forEach((u, i) => {
    u.urls.forEach((url, j) => {
      const p = (probes[i] && probes[i][j]) || { ok: false, ms: 0, why: '未探测' };
      total += 1;
      if (p.ok) alive += 1;
      // 地址最长 46 字符，超了就折到下一行，避免顶破右边框
      const label = '      ' + u.name + ' → ' + url;
      if (label.length <= 54) {
        out(label + (p.ok ? '   可达 ' + p.ms + 'ms' : '   不可达：' + p.why));
      } else {
        out('      ' + u.name + ' →');
        out('        ' + url);
        out('        ' + (p.ok ? '可达 ' + p.ms + 'ms' : '不可达：' + p.why));
      }
    });
  });

  if (alive === 0) {
    out('');
    out('    [!] ' + total + ' 个地址全部不可达。网关本身是正常的，但没有任何上游可以转发，');
    out('        客户端发来的每个请求都会返回 502。');
    out('        改法：浏览器打开 http://127.0.0.1:' + PORT + ' →「+ 添加上游」，');
    out('        或关闭窗口后编辑 data\\upstreams.json 再启动。');
    out('        ' + (ups.fromFile
      ? '注意：upstreams.json 已存在，改 gateway.env 的 TARGETS 不会生效。'
      : '当前还没有 upstreams.json，本次启动会用上面的 TARGETS 生成。'));
  } else if (alive < total) {
    out('');
    out('    [i] ' + (total - alive) + ' 个地址不可达，网关会自动切到可用的那些。');
  }

  // 全部不可达且配置来自文件时，最可能的误会是「改了 gateway.env 却没生效」
  if (alive === 0 && ups.fromFile) {
    const fileUrls = new Set();
    ups.list.forEach((u) => u.urls.forEach((x) => fileUrls.add(x.replace(/\/+$/, ''))));
    const envUrls = String(TARGETS).split(',')
      .map((s) => s.trim()).filter(Boolean)
      .map((seg) => seg.slice(seg.indexOf('=') + 1))
      .join('|').split('|').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
    const onlyInEnv = envUrls.filter((u) => !fileUrls.has(u));
    if (onlyInEnv.length) {
      out('');
      out('    注意：gateway.env 里的 ' + onlyInEnv.join(' , ') + ' 没有出现在 upstreams.json 中，');
      out('    那次修改被配置文件覆盖了。要让它生效：关窗口 → 删除 data\\upstreams.json → 重新启动。');
    }
  }
}

/**
 * 检查 gateway.env 里的值是否真的生效。
 * BOM 已由 scripts\envfile.js 自动剥离，这里只查「写进去的和读到的对不上」，
 * 典型原因是同一变量写了多行、或值里被塞了不可见字符。
 */
function envFileIssues() {
  const f = path.join(ROOT, 'gateway.env');
  let buf;
  try {
    buf = fs.readFileSync(f);
  } catch (e) {
    return [];
  }
  const issues = [];

  const txt = buf.toString('utf8').replace(/^\uFEFF/, '');
  const m = txt.match(/^[ \t]*TARGETS[ \t]*=(.*)$/m);
  if (m) {
    const want = m[1].trim().replace(/\r$/, '');
    if (want && want !== (TARGETS || '')) {
      issues.push('gateway.env 里 TARGETS=' + want + '，但实际传进程序的是「' +
        (TARGETS || '空') + '」，这一行没被读到（多半是编码或多行写法问题）。');
    }
  }
  return issues;
}

function printBanner(ups, probes) {
  out('');
  out('  ============================================================');
  out('    LLM 算力指挥中心 · 网关          Windows 独立版');
  out('  ============================================================');
  out('    运行时     : ' + process.version);
  out('    程序目录   : ' + path.join(ROOT, 'app'));
  out('    数据目录   : ' + DATA_DIR);
  out('    监听端口   : ' + PORT);
  out('    上游配置   : ' + (TARGETS || '(未配置)'));
  out('    生效来源   : ' + ups.source);
  if (TZ) out('    时区       : ' + TZ);
  line('-');
  printUpstreams(ups, probes);
  line('-');
  out('    本机访问（客户端请优先用 127.0.0.1，不要用 localhost）');
  out('      http://127.0.0.1:' + PORT);
  out('      http://localhost:' + PORT + '   ← 部分客户端会先试 IPv6，可能连不上');
  const ips = lanAddresses();
  for (const ip of ips) out('      http://' + ip + ':' + PORT);
  if (!ips.length) out('      (没有检测到局域网 IPv4 地址，其他设备可能连不上)');
  line('-');
  out('    监控首页   http://127.0.0.1:' + PORT + '/');
  out('    用量面板   http://127.0.0.1:' + PORT + '/usage/');
  out('    自检页面   http://127.0.0.1:' + PORT + '/__diag');
  out('  ============================================================');
  out('    本窗口就是服务进程：关闭窗口 = 立即停止服务');
  out('    强制停止：双击 stop-gateway.bat');
  out('    首次运行如弹出防火墙提示，请勾选 专用网络 并允许访问');
  out('  ============================================================');
  out('');
}

function printAlready(pid) {
  out('');
  out('  ============================================================');
  out('    网关已经在运行，PID ' + pid);
  out('  ============================================================');
  out('    直接打开  http://127.0.0.1:' + PORT + '/');
  out('    要停止请双击 stop-gateway.bat，或关掉原来那个启动窗口。');
  out('    如果确认它已经卡死，用 stop-gateway.bat 强杀后再启动。');
  out('  ============================================================');
  out('');
}

function printBusy(owner) {
  out('');
  out('  ============================================================');
  out('    端口 ' + PORT + ' 已被占用，网关无法启动');
  out('  ============================================================');
  if (owner) {
    out('    占用进程   : ' + (owner.name || 'unknown'));
    out('    进程 PID   : ' + owner.pid);
  } else {
    out('    占用进程   : 未能识别（可能权限不足）');
  }
  out('');
  out('    处理办法：');
  out('      1) 若不是网关，关掉那个程序；');
  out('      2) 编辑 gateway.env 把 PORT 改成 9000 之类的值；');
  out('      3) 若是上次残留的网关，双击 stop-gateway.bat 清掉再启动。');
  out('  ============================================================');
  out('');
}

function printNoApp() {
  out('');
  out('  ============================================================');
  out('    app 目录不完整，找不到 app\\proxy.js');
  out('  ============================================================');
  out('    压缩包可能没有解压完整，请重新解压一次（不要只拖出部分文件）。');
  out('    或者检查杀毒软件是否把 app 目录里的 js 文件隔离了。');
  out('  ============================================================');
  out('');
}

async function run() {
  if (!fs.existsSync(path.join(ROOT, 'app', 'proxy.js'))) {
    printNoApp();
    return 1;
  }

  for (const d of [DATA_DIR, USAGE_DIR, path.join(ROOT, 'run')]) {
    try {
      fs.mkdirSync(d, { recursive: true });
    } catch (e) { /* 目录创建失败由后面的程序自己报 */ }
  }

  const state = await listenTest(PORT);

  if (state === 'busy') {
    const saved = util.readPidFile(ROOT);
    const owner = util.whoOwns(PORT);

    // pid 文件里的进程还活着，且端口占用者就是它 → 网关已在运行
    if (saved && util.alive(saved) && (!owner || owner.pid === saved)) {
      printAlready(saved);
      return 2;
    }

    // 端口被别的东西占着，但 pid 文件指向的进程已经没了 → 清理陈旧 pid 文件
    if (saved && !util.alive(saved)) {
      try { fs.unlinkSync(path.join(ROOT, 'run', 'gateway.pid')); } catch (e) { /* ignore */ }
    }

    printBusy(owner);
    return 1;
  }

  if (state === 'denied') {
    out('');
    out('  [错误] 没有权限监听端口 ' + PORT + '。换一个 1024 以上的端口，或用管理员身份运行。');
    out('');
    return 1;
  }

  if (state !== 'free') {
    out('');
    out('  [错误] 端口 ' + PORT + ' 检查失败：' + state);
    out('         可能是网卡/防火墙拦截，试试改 gateway.env 里的 PORT。');
    out('');
    return 1;
  }

  const ups = effectiveUpstreams();
  const probes = await probeUpstreams(ups);
  printBanner(ups, probes);

  const issues = envFileIssues();
  if (issues.length) {
    for (const msg of issues) out('  [!] ' + msg);
    out('');
  }

  return 0;
}

module.exports = { run };

// 仍然支持单独运行：node scripts/preflight.js
if (require.main === module) {
  run().then((code) => process.exit(code)).catch((e) => {
    out('[preflight] ' + ((e && e.stack) || e));
    process.exit(1);
  });
}
