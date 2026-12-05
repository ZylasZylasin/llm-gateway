'use strict';

/**
 * Windows 启动辅助模块（不改动 app 目录里的任何代码）
 * ------------------------------------------------------------------
 * 由 start-gateway.bat 通过 `node -r scripts\pid.js app\proxy.js` 预加载，
 * 只做一件事：把自己的 PID 写进 run\gateway.pid，
 * 让 stop-gateway.bat 能精确杀掉“这一个”网关进程，
 * 而不是 taskkill /IM node.exe 把机器上其他 Node 程序一起带走。
 */

const fs = require('fs');
const path = require('path');

const RUN_DIR = path.join(__dirname, '..', 'run');
const PID_FILE = path.join(RUN_DIR, 'gateway.pid');

try {
  if (!fs.existsSync(RUN_DIR)) fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
} catch (e) {
  // 写不了 pid 文件不影响网关工作，stop 脚本还有“按命令行匹配”的兜底
  console.warn('[win] 无法写入 PID 文件：' + e.message);
}

function cleanup() {
  try {
    const cur = fs.readFileSync(PID_FILE, 'utf8').trim();
    if (cur === String(process.pid)) fs.unlinkSync(PID_FILE);
  } catch (e) { /* ignore */ }
}

process.on('exit', cleanup);
// Ctrl+C / 关闭窗口时尽量清掉 pid 文件；即使没清，stop 脚本也会校验进程是否真的存在
['SIGINT', 'SIGTERM', 'SIGBREAK'].forEach((sig) => {
  try {
    process.on(sig, () => {
      cleanup();
      process.exit(0);
    });
  } catch (e) { /* Windows 下部分信号不支持，忽略 */ }
});
