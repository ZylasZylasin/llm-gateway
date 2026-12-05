'use strict';

/**
 * Windows 下的小工具：找端口占用者、读命令行、判断进程存活。
 * preflight.js 和 stop.js 共用。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readPidFile(root) {
  try {
    const v = parseInt(fs.readFileSync(path.join(root, 'run', 'gateway.pid'), 'utf8').trim(), 10);
    return Number.isFinite(v) && v > 0 ? v : 0;
  } catch (e) {
    return 0;
  }
}

/**
 * netstat / tasklist 的输出编码随控制台代码页走：
 * 中文 Windows 默认是 GBK(936)，BAT 里 chcp 65001 之后才是 UTF-8。
 * 直接按 utf8 解会把中文进程名变成 U+FFFD，正则 ^"([^"]+)" 就取不到名字。
 */
function decodeOutput(buf) {
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch (e) {
    return utf8;
  }
}

function run(cmd, args) {
  try {
    const buf = execFileSync(cmd, args, {
      encoding: 'buffer',
      windowsHide: true,
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return buf && buf.length ? decodeOutput(buf) : '';
  } catch (e) {
    return '';
  }
}

/** 找出监听指定端口的进程 { pid, name }；拿不到返回 null */
function whoOwns(port) {
  if (!IS_WIN) return null;
  const out = run('netstat', ['-ano']);
  for (const row of out.split(/\r?\n/)) {
    if (!/LISTENING/i.test(row)) continue;
    const cols = row.trim().split(/\s+/);
    if (cols.length < 5) continue;
    if (!cols[1].endsWith(':' + port)) continue;
    const pid = parseInt(cols[cols.length - 1], 10);
    if (!pid) continue;
    let name = '';
    const tl = run('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH']);
    const m = tl.match(/^"([^"]+)"/m);
    if (m) name = m[1];
    return { pid, name };
  }
  return null;
}

/** 取进程命令行；拿不到返回空串（权限不足或进程已退出） */
function cmdlineOf(pid) {
  if (!pid) return '';
  if (!IS_WIN) {
    try {
      return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' ');
    } catch (e) {
      return '';
    }
  }
  const ps = run('powershell', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    '$p=Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '" -ErrorAction SilentlyContinue; if($p){[string]$p.CommandLine}',
  ]);
  return ps.trim();
}

/** 是否确实是这个网关（命令行含 proxy.js，或经 launch.js 拉起） */
function looksLikeGateway(pid) {
  const cl = cmdlineOf(pid);
  if (cl) return /proxy\.js|scripts[\\/]launch\.js/i.test(cl);
  return false;
}

/** 取进程名（不含路径），拿不到返回空串 */
function nameOf(pid) {
  if (!pid) return '';
  if (!IS_WIN) {
    try {
      return fs.readFileSync('/proc/' + pid + '/comm', 'utf8').trim();
    } catch (e) {
      return '';
    }
  }
  const tl = run('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH']);
  const m = tl.match(/^"([^"]+)"/m);
  return m ? m[1] : '';
}

module.exports = { IS_WIN, alive, readPidFile, whoOwns, cmdlineOf, looksLikeGateway, nameOf };
