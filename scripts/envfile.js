'use strict';

/**
 * 解析同目录的 gateway.env，写入 process.env。
 *
 * 为什么不在 BAT 里用 for /f 读：
 * BAT 文件一旦含中文，cmd 在 chcp 65001 下按字节偏移解析批处理，
 * 极易错位并吞掉 if 块的括号，导致脚本在 pause 之前就被终止（窗口一闪而过）。
 * 把解析交给 Node，BAT 就能保持纯 ASCII。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const DEFAULTS = {
  PORT: '8999',
  TARGETS: 'local=http://127.0.0.1:8000',
  PROBE_INTERVAL: '15',
  LOG_RETENTION_DAYS: '7',
  LOG_MAX_MEMORY: '500',
  QUEUE_WAIT_MS: '8000',
  QUEUE_MAX: '8',
  TZ: 'Asia/Shanghai',
};

/** 判断是不是 Windows 绝对路径（C:\ 或 \\server\share） */
function isAbsWin(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || p.slice(0, 2) === '\\\\';
}

/**
 * 读 gateway.env → process.env
 * @returns {{found:boolean, hadBom:boolean, applied:number, skipped:string[]}}
 */
function load() {
  const file = path.join(ROOT, 'gateway.env');
  const info = { found: false, hadBom: false, applied: 0, skipped: [] };

  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    return info;
  }
  info.found = true;

  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    info.hadBom = true;
    buf = buf.slice(3);
  }

  for (const raw of buf.toString('utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.charAt(0) === '#') continue;

    const eq = line.indexOf('=');
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();

    // 允许 TARGETS="..." 这种带引号的写法
    if (val.length >= 2) {
      const q = val.charAt(0);
      if ((q === '"' || q === "'") && val.charAt(val.length - 1) === q) {
        val = val.slice(1, -1);
      }
    }

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      info.skipped.push(line.slice(0, 40));
      continue;
    }

    process.env[key] = val;
    info.applied += 1;
  }

  return info;
}

/** 补齐默认值与派生路径，必须在 load() 之后调用 */
function applyDefaults() {
  for (const k of Object.keys(DEFAULTS)) {
    if (!process.env[k]) process.env[k] = DEFAULTS[k];
  }

  if (!process.env.DATA_DIR) process.env.DATA_DIR = path.join(ROOT, 'data');
  if (!process.env.USAGE_DATA_DIR) {
    process.env.USAGE_DATA_DIR = path.join(process.env.DATA_DIR, 'usage');
  }

  // SECRET_FILE 允许相对写法（secrets\secret.txt），补成绝对路径
  const sf = process.env.SECRET_FILE;
  if (sf && !isAbsWin(sf)) {
    process.env.SECRET_FILE = path.join(ROOT, sf);
  }
}

module.exports = { ROOT, DEFAULTS, load, applyDefaults, isAbsWin };
