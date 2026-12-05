'use strict';
// 进程守护：网关异常退出时自动重启（正常退出不重启）。
// 对应桌面端 exe 原来的 sidecar:start/stop/restart + 崩溃自恢复。
// 用法：双击 start-guard.bat；关掉这个黑窗口即停止守护。
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const LOG_DIR = path.join(ROOT, 'logs');
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) { /* ignore */ }
const LOG_FILE = path.join(LOG_DIR, 'guard.log');

let restarts = 0;
let child = null;
let stopping = false;

function log(msg) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\r\n'); } catch (e) { /* ignore */ }
}

function start() {
  log('启动网关进程…');
  // 必须走 launch.js，而不是直接跑 proxy.js：
  // launch.js 负责读 gateway.env、探测端口、写 PID 文件。
  // 直接 spawn proxy.js 会绕过这些，表现为「守护启动后配置全部失效」。
  child = spawn(process.execPath, [path.join(SCRIPTS, 'launch.js')], {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: false,
  });

  child.on('exit', (code, signal) => {
    if (stopping) return;
    if (code === 0) {
      log('网关正常退出，守护结束。');
      process.exit(0);
    }
    const delay = Math.min(60000, 2000 * Math.pow(2, Math.min(restarts, 4)));
    restarts += 1;
    log(`网关异常退出（code=${code} signal=${signal || '-'}），第 ${restarts} 次重启，${Math.round(delay / 1000)} 秒后…`);
    setTimeout(start, delay);
  });
}

process.on('SIGINT', () => {
  stopping = true;
  log('收到 Ctrl+C，停止守护。');
  if (child) child.kill();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopping = true;
  if (child) child.kill();
  process.exit(0);
});

start();
