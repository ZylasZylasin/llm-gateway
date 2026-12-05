'use strict';

/**
 * Windows 启动器
 * ------------------------------------------------------------------
 * 把原先写在 BAT 里的全部逻辑（读 gateway.env、启动前检查、写 PID）
 * 搬到 Node 里执行，BAT 只负责两件事：切代码页、启动本文件、pause。
 *
 * 为什么必须这样：
 * BAT 文件只要含非 ASCII 字节，cmd 在 chcp 65001 下按字节偏移解析批处理，
 * 会错位、吞掉 if 块的括号，批处理在 pause 之前就被终止 —— 表现就是
 * 「双击后窗口一闪而过，管理员运行也一样」。BAT 纯 ASCII 即根除。
 *
 * 同时把控制台输出镜像一份到 run\last-launch.log，
 * 万一还是闪退，用户可以把这个文件发出来定位。
 */

process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RUN_DIR = path.join(ROOT, 'run');
const LOG_FILE = path.join(RUN_DIR, 'last-launch.log');

/* ================= 输出镜像 ================= */
try {
  fs.mkdirSync(RUN_DIR, { recursive: true });
} catch (e) { /* ignore */ }

let LOG_FD = -1;
try {
  // 超过 512KB 就重来，避免每次启动都追加导致文件无限增长
  try {
    if (fs.statSync(LOG_FILE).size > 512 * 1024) fs.unlinkSync(LOG_FILE);
  } catch (e) { /* 文件不存在 */ }
  // 用追加模式：重复启动时不会截断正在运行那个实例的日志
  LOG_FD = fs.openSync(LOG_FILE, 'a');
  fs.writeSync(LOG_FD, '\n===== ' + new Date().toLocaleString('zh-CN') + ' =====\n');
} catch (e) { /* 写不了日志不影响启动 */ }

function mirror(kind) {
  const orig = process[kind].write.bind(process[kind]);
  process[kind].write = function (chunk, enc, cb) {
    if (LOG_FD >= 0) {
      try {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8');
        fs.writeSync(LOG_FD, buf);
      } catch (e) { /* ignore */ }
    }
    return orig(chunk, enc, cb);
  };
}
mirror('stdout');
mirror('stderr');

function out(s) {
  process.stdout.write(s + '\n');
}

/* ================= 读配置 ================= */
const envfile = require('./envfile');
const envInfo = envfile.load();
envfile.applyDefaults();

/*
 * 这里刻意不设置 process.title：
 * 它会改写进程名/argv[0]，stop-gateway.bat 判断「这个 PID 是不是 node 进程」
 * 时会认不出来（Linux 上 comm 直接变成中文标题，Windows 上命令行也会变），
 * 结果就是「停止脚本说没有在运行，但端口还被占着」。
 * 窗口标题保持 BAT 里的英文 "LLM Gateway"，不影响使用。
 */

/* ================= 主流程 ================= */
(async function main() {
  const code = await require('./preflight').run();

  if (code !== 0) {
    out('');
    if (code === 2) {
      out('  网关已经在运行，无需重复启动。');
    } else {
      out('  启动已中止，请按上面的提示处理后重试。');
    }
    out('  本次输出已保存到 run\\last-launch.log');
    out('');
    process.exitCode = code;
    return;
  }

  if (envInfo.hadBom) {
    out('  [i] gateway.env 带有 UTF-8 BOM，已自动忽略。');
    out('      建议用记事本另存为「UTF-8」或「ANSI」，避免其他工具读错。');
    out('');
  }
  if (envInfo.skipped.length) {
    out('  [!] gateway.env 里这些行不是合法的「名字=值」形式，已跳过：');
    for (const s of envInfo.skipped) out('      ' + s);
    out('');
  }

  try {
    process.chdir(ROOT);
  } catch (e) { /* ignore */ }

  // 记录 PID，供 stop-gateway.bat 精确结束本进程（不误伤其他 node 程序）
  require('./pid.js');

  // 同一个进程里加载网关：关闭窗口 = 进程终止 = 服务停止
  require('../app/proxy.js');
})().catch((e) => {
  out('');
  out('  [启动失败] ' + ((e && e.stack) || e));
  out('');
  out('  如果把本窗口内容或 run\\last-launch.log 发出来，可以定位问题。');
  out('');
  process.exitCode = 1;
});
