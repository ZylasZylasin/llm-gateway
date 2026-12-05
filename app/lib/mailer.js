'use strict';

const tls = require('tls');
const net = require('net');
const dnsNet = require('./net');

/**
 * 极简 SMTP 发送器（仅用 Node 内置模块）。
 * 走 465 端口的 SMTPS：先 TLS 握手，再跑明文 SMTP 会话。
 * 之所以不引第三方库，是为了让整个面板保持「双击即用、零 npm install」。
 */

function b64(s) {
  return Buffer.from(String(s), 'utf8').toString('base64');
}

function mimeWord(s) {
  return '=?UTF-8?B?' + b64(s) + '?=';
}

function wrapB64(s) {
  // 每行不超过 76 字符，避免超长行被某些网关拒绝
  return Buffer.from(String(s), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
}

// 这些错误都是「临时解析不到 / 网络暂时不通」，隔一两秒重试通常就好了
const RETRY_CODES = new Set(['EAI_AGAIN', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND']);
const CONNECT_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1500;

function isRetryableConnectError(e) {
  if (!e) return false;
  if (RETRY_CODES.has(String(e.code || ''))) return true;
  return /getaddrinfo|EAI_AGAIN|ENOTFOUND/i.test(String(e.message || ''));
}

function friendlySmtpError(e, host, attempts) {
  const raw = (e && e.message) || String(e || '未知错误');
  const tail = attempts > 1 ? '（已自动重试 ' + (attempts - 1) + ' 次）' : '';
  if ((e && e.code === 'ENOTFOUND') || /ENOTFOUND/i.test(raw)) {
    const err = new Error('找不到邮件服务器 ' + host + '，请检查地址是否填错' + tail);
    err.code = 'ENOTFOUND';
    err.raw = raw;
    return err;
  }
  if (/EAI_AGAIN|getaddrinfo/i.test(raw)) {
    const err = new Error('解析邮件服务器 ' + host + ' 失败（DNS 临时不可用）' + tail);
    err.code = (e && e.code) || 'EAI_AGAIN';
    err.raw = raw;
    return err;
  }
  return e;
}

function connectOnce(host, port, secure, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    // 交给网关统一的解析器：同域名并发合并 + 排队超过 1s 就并行问公共 DNS，
    // 不再跟余额查询抢 libuv 那 4 个线程池槽（抢不过就是 EAI_AGAIN）
    const opts = { host, port, lookup: dnsNet.lookup };
    const sock = secure ? tls.connect(Object.assign({ servername: host }, opts)) : net.connect(opts);
    sock.setEncoding('utf8');

    const done = (err, s) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        // 连接超时/失败时必须销毁 socket，否则句柄会挂到系统层超时才释放
        try { sock.destroy(); } catch (e) { /* ignore */ }
        reject(err);
      } else {
        s.setTimeout(timeoutMs);
        resolve(s);
      }
    };
    const timer = setTimeout(() => done(new Error('SMTP 连接超时 (' + timeoutMs + 'ms)')), timeoutMs);

    sock.once(secure ? 'secureConnect' : 'connect', () => done(null, sock));
    sock.once('error', (e) => done(e));
  });
}

async function connectSocket(host, port, secure, timeoutMs) {
  // 单次尝试最多 8s，留出重试的余量，整体不超出调用方给的 timeoutMs
  const per = Math.min(Number(timeoutMs) || 20000, 8000);
  let last = null;
  let used = 0;
  for (let i = 0; i < CONNECT_ATTEMPTS; i++) {
    used = i + 1;
    try {
      return await connectOnce(host, port, secure, per);
    } catch (e) {
      last = e;
      if (i === CONNECT_ATTEMPTS - 1 || !isRetryableConnectError(e)) break;
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
  }
  throw friendlySmtpError(last, host, used);
}

class SmtpSession {
  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.buffer = '';
    this.timeoutMs = timeoutMs;
    this.closed = false;
    this.waiters = [];
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      this.drain();
    });
    socket.on('timeout', () => {
      this.failAll(new Error('SMTP 会话超时'));
    });
    socket.on('error', () => { /* 由 failAll 统一处理 */ });
  }

  drain() {
    while (this.waiters.length) {
      // SMTP 响应格式：若干行 "NNN-xxx"，以一行 "NNN yyy" 结束
      let pos = 0;
      let complete = -1;
      while (true) {
        const nl = this.buffer.indexOf('\r\n', pos);
        if (nl < 0) return;               // 还没收到完整的一行，继续等数据
        const line = this.buffer.slice(pos, nl);
        if (!/^\d{3}[ -]/.test(line)) return; // 不是合法的响应行，数据异常或还需等待
        if (line[3] === ' ') { complete = nl + 2; break; }
        pos = nl + 2;
      }
      const block = this.buffer.slice(0, complete);
      const lines = block.split('\r\n').filter(Boolean);
      const last = lines[lines.length - 1];
      const code = parseInt(last.slice(0, 3), 10);
      this.buffer = this.buffer.slice(complete);
      const w = this.waiters.shift();
      w({ code, lines, text: lines.join(' | ') });
    }
  }

  failAll(err) {
    this.closed = true;
    const pending = this.waiters.slice();
    this.waiters = [];
    pending.forEach((w) => w.reject(err));
    try { this.socket.destroy(); } catch (e) { /* noop */ }
  }

  wait(timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.waiters = this.waiters.filter((w) => w.resolve !== resolve);
        reject(new Error('等待 SMTP 响应超时'));
      }, timeoutMs || this.timeoutMs);
      const w = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      w.resolve = resolve;
      w.reject = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      };
      this.waiters.push(w);
      this.drain();
    });
  }

  send(line) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('SMTP 连接已关闭'));
      this.socket.write(line + '\r\n', 'utf8', (err) => (err ? reject(err) : resolve()));
    });
  }

  async cmd(line, expectCodes, timeoutMs) {
    await this.send(line);
    const reply = await this.wait(timeoutMs);
    if (expectCodes && expectCodes.length && !expectCodes.includes(reply.code)) {
      throw new Error('SMTP 响应异常：期望 ' + expectCodes.join('/') + '，实际 ' + reply.code + ' ' + reply.text);
    }
    return reply;
  }

  quit() {
    if (this.closed) return Promise.resolve();
    return this.send('QUIT').catch(() => {}).then(() => {
      this.closed = true;
      try { this.socket.end(); } catch (e) { /* noop */ }
    });
  }
}

/**
 * @param {object} cfg
 * @param {string} cfg.host      SMTP 服务器，如 smtp.163.com
 * @param {number} [cfg.port]    默认 465
 * @param {boolean} [cfg.secure] 默认 true（SMTPS）
 * @param {string} cfg.user      发件邮箱
 * @param {string} cfg.pass      授权码 / 密码
 * @param {string} cfg.from      发件人显示
 * @param {string[]} cfg.to      收件人列表
 * @param {string} cfg.subject   主题
 * @param {string} cfg.html      HTML 正文
 */
async function sendMail(cfg, timeoutMs = 20000) {
  const {
    host,
    port = 465,
    secure = true,
    user,
    pass,
    from,
    to = [],
    subject,
    html,
  } = cfg;

  if (!host) throw new Error('缺少 SMTP 服务器地址');
  if (!user || !pass) throw new Error('缺少发件邮箱或授权码');
  if (!to || !to.length) throw new Error('缺少收件邮箱');

  const recipients = to.map((s) => String(s).trim()).filter(Boolean);
  if (!recipients.length) throw new Error('收件邮箱为空');

  const socket = await connectSocket(host, port, secure !== false, timeoutMs);
  const session = new SmtpSession(socket, timeoutMs);

  try {
    await session.wait();                                   // 220 服务就绪
    await session.cmd('EHLO ai-quota-panel', [250]);
    await session.cmd('AUTH LOGIN', [334]);
    await session.cmd(b64(user), [334]);
    await session.cmd(b64(pass), [235, 250]);

    await session.cmd('MAIL FROM:<' + (from || user) + '>', [250, 251]);
    for (const rcpt of recipients) {
      await session.cmd('RCPT TO:<' + rcpt + '>', [250, 251]);
    }
    await session.cmd('DATA', [354]);

    const boundarySafe = html || '<p>(无内容)</p>';
    const raw =
      'Date: ' + new Date().toUTCString() + '\r\n' +
      'From: ' + mimeWord('AI 用量监控') + ' <' + (from || user) + '>\r\n' +
      'To: ' + recipients.map((r) => '<' + r + '>').join(', ') + '\r\n' +
      'Subject: ' + mimeWord(subject || 'AI 用量告警') + '\r\n' +
      'MIME-Version: 1.0\r\n' +
      'Content-Type: text/html; charset=UTF-8\r\n' +
      'Content-Transfer-Encoding: base64\r\n' +
      '\r\n' +
      wrapB64(boundarySafe) + '\r\n';

    await session.send(raw);
    await session.cmd('.', [250, 251], 30000);
    await session.quit();
    return { ok: true, recipients: recipients.length };
  } catch (e) {
    try { session.failAll(e); } catch (e2) { /* noop */ }
    throw e;
  }
}

module.exports = {
  sendMail,
  __test: { isRetryableConnectError, friendlySmtpError, RETRY_CODES, CONNECT_ATTEMPTS },
};
