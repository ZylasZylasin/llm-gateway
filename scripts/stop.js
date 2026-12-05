'use strict';

/**
 * 强制停止网关。由 stop-gateway.bat 调用。
 *
 * 安全性：不会 taskkill /IM node.exe 一把梭，只处理
 *   ① run\gateway.pid 里记录的进程（本网关自己写的）
 *   ② 监听本网关端口的 node 进程，且命令行里确实有 proxy.js
 * 机器上其他 Node 程序不会被动到。
 */

const fs = require('fs');
const path = require('path');
const util = require('./winutil');

const envfile = require('./envfile');

const ROOT = path.join(__dirname, '..');
envfile.load();
envfile.applyDefaults();

const PORT = parseInt(process.env.PORT || '8999', 10);
const PID_FILE = path.join(ROOT, 'run', 'gateway.pid');

function out(s) {
  process.stdout.write(s + '\n');
}

function line(ch) {
  out('  ' + String(ch).repeat(58));
}

function sleep(ms) {
  // 同步阻塞，避免把整个脚本改成异步
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function killAndWait(pid) {
  try {
    process.kill(pid);
  } catch (e) {
    if (e.code !== 'ESRCH') return false;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!util.alive(pid)) return true;
    sleep(100);
  }
  return !util.alive(pid);
}

const saved = util.readPidFile(ROOT);
const owner = util.whoOwns(PORT);

const targets = [];
const seen = new Set();

// ① pid 文件 → 必须是 node 进程；端口空着或占用者就是它时直接认定，不必查命令行
if (saved && util.alive(saved)) {
  const name = util.nameOf(saved);
  if (/^node(\.exe)?$/i.test(name) || !name) {
    const trusted = !owner || owner.pid === saved;
    const cl = trusted ? '' : util.cmdlineOf(saved);
    if (trusted || !cl || /proxy\.js|launch\.js/i.test(cl)) {
      targets.push({ pid: saved, name: name || 'node.exe', from: 'pidfile' });
      seen.add(saved);
    }
  }
}

// ② 端口占用者 → 必须是 node 且命令行含 proxy.js
if (owner && owner.pid && !seen.has(owner.pid)) {
  if (/^node(\.exe)?$/i.test(owner.name || '')) {
    const cl = util.cmdlineOf(owner.pid);
    if (/proxy\.js|launch\.js/i.test(cl)) {
      targets.push({ pid: owner.pid, name: owner.name, from: 'port' });
      seen.add(owner.pid);
    }
  }
}

out('');
out('  ============================================================');
out('    强制停止 LLM 网关');
out('  ============================================================');
out('');

let stopped = 0;
let failed = 0;

if (!targets.length) {
  out('    没有发现正在运行的网关进程。');
} else {
  for (const t of targets) {
    if (killAndWait(t.pid)) {
      out('    已强制结束进程 PID ' + t.pid + '  (' + t.name + ')');
      stopped += 1;
    } else {
      out('    进程 PID ' + t.pid + ' 结束失败，请右键以管理员身份运行本文件重试');
      failed += 1;
    }
  }
}

try {
  if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
} catch (e) { /* ignore */ }

// WorkBuddy 面板是网关拉起的子进程，Windows 上结束父进程不会带走它。
// 这里按它自己写的 pid 文件收尾，避免下次启动多一个抢端口的孤儿进程。
try {
  const wbPidFile = path.join(process.env.DATA_DIR || path.join(ROOT, 'data'), 'wb', 'panel.pid.json');
  if (fs.existsSync(wbPidFile)) {
    const meta = JSON.parse(fs.readFileSync(wbPidFile, 'utf8'));
    if (meta && meta.pid && util.alive(meta.pid)) {
      if (killAndWait(meta.pid)) out('    已结束 WorkBuddy 面板进程 PID ' + meta.pid);
    }
    fs.unlinkSync(wbPidFile);
  }
} catch (e) { /* 面板没跑过就算了 */ }

line('-');
if (failed) {
  out('    有进程没有结束，端口可能仍被占用。');
} else if (stopped) {
  out('    端口 ' + PORT + ' 已释放，可以重新启动。');
} else if (owner && !/^node(\.exe)?$/i.test(owner.name || '')) {
  out('    注意：端口 ' + PORT + ' 被 ' + (owner.name || '其他程序') + ' 占用（PID ' + owner.pid + '），那不是网关。');
} else {
  out('    端口 ' + PORT + ' 当前没有程序监听。');
}
out('  ============================================================');
out('');

process.exit(failed ? 1 : 0);
