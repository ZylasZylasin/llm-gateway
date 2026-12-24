'use strict';

/**
 * secret-box（e04）：凭据落盘加密（AES-256-GCM）
 * ------------------------------------------------------------------
 * 两种密钥来源，密文前缀区分：
 *   v1: 来自 SECRET_FILE（与原 proxy.js 的 v1 格式完全一致，老数据可直接解）
 *   v2: 来自本机自动密钥 data/.secret.key（未配置 SECRET_FILE 时使用；
 *       首次需要加密时自动生成 32 字节随机密钥，权限 0600）
 * 目的：扩大凭据落盘加密范围 —— upstreams.json 的 API Key、
 *       data/usage/config.json 里的账号密钥 / SMTP 授权码 / 同步令牌。
 * 说明：v2 是「本机密钥文件 + 数据同目录」，防的是随手打开文件/备份被翻看；
 *       要抗「整个数据目录被拷走」请配置 SECRET_FILE 或环境级密钥。
 *
 * 密文格式：<ver>:<iv-base64>:<tag-base64>:<ciphertext-base64>
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VER_RE = /^v[12]:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

let state = null;

function derive(raw, salt) {
  return crypto.scryptSync(raw, salt, 32);
}

/**
 * 初始化。可重复调用（同参数幂等）。
 * @param {{dataDir?: string, secretFile?: string}} opts
 */
function init(opts) {
  opts = opts || {};
  const dataDir = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  if (state && state.dataDir === dataDir && state.secretFile === (opts.secretFile !== undefined ? opts.secretFile : (process.env.SECRET_FILE || ''))) return state;

  const secretFile = opts.secretFile !== undefined ? String(opts.secretFile || '') : (process.env.SECRET_FILE || '');
  const st = {
    dataDir: dataDir,
    secretFile: secretFile,
    secret: null,
    local: null,
    secretState: 'none',   // none | ok | missing | bad
    localKeyPath: path.join(dataDir, '.secret.key'),
  };

  if (secretFile) {
    try {
      const raw = fs.readFileSync(secretFile, 'utf8').trim();
      if (!raw) { st.secretState = 'bad'; } else { st.secret = derive(raw, 'llm-gateway-key-v1'); st.secretState = 'ok'; }
    } catch (e) {
      st.secretState = 'missing';
    }
  }

  // 本机密钥：只在需要时生成（见 ensureLocal）
  try {
    if (fs.existsSync(st.localKeyPath)) {
      const raw2 = fs.readFileSync(st.localKeyPath, 'utf8').trim();
      if (raw2) st.local = derive(raw2, 'llm-gateway-local-key-v1');
    }
  } catch (e) { /* 读不到就稍后重试生成 */ }

  state = st;
  return state;
}

function getState() {
  if (!state) init();
  return state;
}

function ensureLocal() {
  const st = getState();
  if (st.local) return st.local;
  try {
    fs.mkdirSync(st.dataDir, { recursive: true });
    let raw = '';
    if (fs.existsSync(st.localKeyPath)) raw = fs.readFileSync(st.localKeyPath, 'utf8').trim();
    if (!raw) {
      raw = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(st.localKeyPath, raw + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    st.local = derive(raw, 'llm-gateway-local-key-v1');
  } catch (e) {
    st.local = null;
  }
  return st.local;
}

function seal(ver, key, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ver + ':' + iv.toString('base64') + ':' + c.getAuthTag().toString('base64') + ':' + enc.toString('base64');
}

function open(ver, key, blob) {
  try {
    const parts = String(blob).split(':');
    if (parts.length !== 4 || parts[0] !== ver) return '';
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'base64'));
    d.setAuthTag(Buffer.from(parts[2], 'base64'));
    return Buffer.concat([d.update(Buffer.from(parts[3], 'base64')), d.final()]).toString('utf8');
  } catch (e) {
    return '';
  }
}

/** 是否有可用的加密密钥（v1 或本机 v2 可生成）。 */
function canEncrypt() {
  const st = getState();
  return !!(st.secret || ensureLocal());
}

/** 加密明文 → 密文字符串；plain 为空返回 ''；没有任何密钥可用返回 ''。 */
function encrypt(plain) {
  if (plain === undefined || plain === null || plain === '') return '';
  const st = getState();
  if (st.secret) return seal('v1', st.secret, plain);
  const local = ensureLocal();
  if (local) return seal('v2', local, plain);
  return '';
}

/** 解密：按前缀选用对应密钥；解不开返回 ''。 */
function decrypt(blob) {
  if (!blob) return '';
  const st = getState();
  const s = String(blob);
  if (!VER_RE.test(s)) return '';
  const ver = s.slice(0, 2);
  if (ver === 'v1') return st.secret ? open('v1', st.secret, s) : '';
  if (ver === 'v2') {
    const local = st.local || (fs.existsSync(st.localKeyPath) ? ensureLocal() : null);
    return local ? open('v2', local, s) : '';
  }
  return '';
}

function isEncrypted(v) {
  return typeof v === 'string' && VER_RE.test(v);
}

module.exports = {
  init,
  getState,
  encrypt,
  decrypt,
  isEncrypted,
  canEncrypt,
  __test: { derive },
};
