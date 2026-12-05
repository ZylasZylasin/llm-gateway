'use strict';

/**
 * 阿里云百炼 语音识别（STT）适配层
 *
 * 背景：
 *   - 百炼的 OpenAI 兼容口**没有** `/v1/audio/transcriptions`（实测 404）
 *   - 它支持用 **chat/completions + input_audio** 做识别：
 *       POST /compatible-mode/v1/chat/completions
 *       { model:"qwen3-asr-flash",
 *         messages:[{role:"user",content:[{type:"input_audio",
 *                    input_audio:{data:"<公网URL 或 data:audio/wav;base64,...>"}}]}] }
 *     → choices[0].message.content 即识别文本
 *
 * 这里补一层：把 Whisper 形状的 multipart 请求（file=@x.wav）翻译成上面那种，
 * 让任何 OpenAI 兼容客户端都能直接用。
 */

const https = require('https');
const net = require('./net');
const http = require('http');

const DEFAULT_MODEL = 'qwen3-asr-flash';
const MAX_BASE64 = 10 * 1024 * 1024;      // 百炼限制：base64 后 ≤ 10MB
const MAX_RAW = Math.floor(MAX_BASE64 * 0.72);

const MIME_BY_EXT = {
  wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4',
  ogg: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm', flac: 'audio/flac',
  aac: 'audio/aac', amr: 'audio/amr', wma: 'audio/x-ms-wma', pcm: 'audio/L16',
};

const LANGS = ['zh', 'yue', 'en', 'ja', 'de', 'ko', 'ru', 'fr', 'pt', 'ar', 'it', 'es',
  'hi', 'id', 'th', 'tr', 'uk', 'vi', 'cs', 'da', 'fil', 'fi', 'is', 'ms', 'no', 'pl', 'sv'];

/** 是否 /audio/transcriptions（Whisper 形状的转写端点） */
function isTranscriptions(pathname) {
  return /\/audio\/transcriptions\/?$/.test(String(pathname || ''));
}

function isDashScopeHost(hostname) {
  return /(^|\.)dashscope(-intl)?\.aliyuncs\.com$/i.test(String(hostname || ''));
}

function supports(up, cand) {
  if (!up || !cand) return false;
  if (up.tts && up.tts !== 'dashscope') return false;
  if (up.tts === 'dashscope') return true;
  try { return isDashScopeHost(new URL(cand.url).hostname); } catch (e) { return false; }
}

function pickModel(m) {
  if (!m) return DEFAULT_MODEL;
  if (/^(whisper-1|whisper|gpt-4o.*transcribe.*)$/i.test(m)) return DEFAULT_MODEL;
  return m;
}

function pickLang(v) {
  if (!v) return '';
  const k = String(v).toLowerCase().split(/[-_]/)[0];
  return LANGS.indexOf(k) >= 0 ? k : '';
}

function mimeOf(part) {
  if (part.mime) return part.mime;
  const ext = String(part.filename || '').split('.').pop().toLowerCase();
  return MIME_BY_EXT[ext] || 'audio/wav';
}

/** 极简 multipart 解析（够用即可：文件 + 普通字段） */
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  const boundary = m && (m[1] || m[2] || '').trim();
  if (!boundary) return null;

  const delim = Buffer.from('--' + boundary);
  const parts = [];
  let idx = buf.indexOf(delim);
  if (idx < 0) return null;

  while (idx >= 0) {
    let start = idx + delim.length;
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break;   // 结束标记 "--"
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;

    const next = buf.indexOf(delim, start);
    if (next < 0) break;

    let end = next;
    if (buf[end - 2] === 0x0d && buf[end - 1] === 0x0a) end -= 2;

    const part = buf.slice(start, end);
    const hEnd = part.indexOf('\r\n\r\n');
    if (hEnd > 0) {
      const head = part.slice(0, hEnd).toString('utf8');
      const name = /name="([^"]*)"/i.exec(head);
      const filename = /filename="([^"]*)"/i.exec(head);
      const ctype = /content-type:\s*([^\r\n]+)/i.exec(head);
      parts.push({
        name: name ? name[1] : '',
        filename: filename ? filename[1] : '',
        mime: ctype ? ctype[1].trim() : '',
        data: part.slice(hEnd + 4),
      });
    }
    idx = next;
  }
  return parts.length ? parts : null;
}

function readAll(stream, max) {
  return new Promise((resolve, reject) => {
    const bufs = [];
    let n = 0;
    stream.on('data', (d) => {
      n += d.length;
      if (n > max) { reject(new Error('响应超过上限')); stream.destroy(); return; }
      bufs.push(d);
    });
    stream.on('end', () => resolve(Buffer.concat(bufs)));
    stream.on('error', reject);
  });
}

function postJson(args) {
  return new Promise((resolve, reject) => {
    const lib = args.protocol === 'http:' ? http : https;
    const req = lib.request({
      hostname: args.hostname, port: args.port, path: args.path, method: 'POST',
      headers: args.headers, timeout: args.timeout || 60000, rejectUnauthorized: false,
      lookup: net.lookup,
    }, (res) => {
      readAll(res, args.maxBytes || 2 * 1024 * 1024)
        .then((body) => resolve({ status: res.statusCode || 502, body }))
        .catch(reject);
    });
    req.on('timeout', () => req.destroy(new Error('上游超时')));
    req.on('error', reject);
    net.guardConnect(req, { host: args.hostname });
    req.write(args.body);
    req.end();
  });
}

function fail(status, message, code) {
  return { ok: false, status, message, code };
}

/**
 * 把 multipart 转写请求翻译成百炼 chat/completions。
 * @param {{up:object, cand:object, raw:Buffer, contentType:string, timeoutMs?:number}} opts
 */
async function transcribe(opts) {
  const up = opts.up || {};
  let cand = opts.cand;
  if (!cand || !cand.url) {
    const c = (up.candidates || [])[0];
    cand = c ? { url: c.url } : null;
  }
  if (!cand || !cand.url) return fail(502, '上游没有可用地址', 'no_candidate');

  let base;
  try { base = new URL(cand.url); } catch (e) {
    return fail(502, '上游地址非法：' + cand.url, 'bad_upstream');
  }

  const parts = parseMultipart(opts.raw, opts.contentType);
  if (!parts) return fail(400, '请求不是合法的 multipart/form-data', 'bad_multipart');

  const filePart = parts.filter((p) => p.filename).sort((a, b) => b.data.length - a.data.length)[0]
    || parts.filter((p) => p.name === 'file')[0];
  if (!filePart || !filePart.data || !filePart.data.length) {
    return fail(400, '缺少音频文件：请在 multipart 里用 file 字段上传', 'no_file');
  }

  const fields = {};
  for (const p of parts) {
    if (!p.filename && p.name) fields[p.name] = p.data.toString('utf8');
  }

  if (filePart.data.length > MAX_RAW) {
    return fail(413,
      '音频太大：base64 后不能超过 10MB（当前约 ' + (filePart.data.length / 1048576).toFixed(1) + 'MB 原始文件）。' +
      '请压缩为 mp3 或切成短片段', 'audio_too_large');
  }

  const mime = mimeOf(filePart);
  const dataUrl = 'data:' + mime + ';base64,' + filePart.data.toString('base64');
  const model = pickModel(fields.model);
  const lang = pickLang(fields.language);

  const payload = {
    model,
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUrl } }] }],
    stream: false,
  };
  if (lang) payload.asr_options = { language: lang };

  const data = Buffer.from(JSON.stringify(payload));

  // 上游 base 可能是 .../compatible-mode/v1 或 .../compatible-mode/v1/
  const basePath = base.pathname.replace(/\/+$/, '');
  const path = (basePath && /\/v\d+$/.test(basePath)) ? basePath + '/chat/completions'
    : (basePath ? basePath + '/v1/chat/completions' : '/v1/chat/completions');

  let r;
  try {
    r = await postJson({
      protocol: base.protocol, hostname: base.hostname, port: base.port,
      path, timeout: opts.timeoutMs || 90000, maxBytes: 4 * 1024 * 1024,
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
        accept: 'application/json',
        authorization: 'Bearer ' + (up.key || ''),
      },
      body: data,
    });
  } catch (e) {
    return fail(502, '调用百炼识别失败：' + e.message, 'upstream_error');
  }

  let json = null;
  try { json = JSON.parse(r.body.toString('utf8')); } catch (e) { /* 非 JSON */ }

  if (r.status !== 200) {
    const err = (json && (json.error || json)) || {};
    const msg = err.message || ('百炼返回 ' + r.status);
    const code = err.code || 'upstream_' + r.status;
    const status = /InvalidApiKey|Unauthorized|401/i.test(code + msg) ? 401
      : (r.status === 429 ? 429 : (r.status >= 500 ? 502 : 400));
    return fail(status, msg, code);
  }

  const ch = json && json.choices && json.choices[0];
  let text = '';
  if (ch && ch.message) {
    const c = ch.message.content;
    text = typeof c === 'string' ? c
      : (Array.isArray(c) ? c.map((x) => (x && (x.text || x.content)) || '').join('') : '');
  }
  if (!text && json && json.output && typeof json.output.text === 'string') {
    text = json.output.text;      // 兼容 DashScope 原生返回结构
  }

  return {
    ok: true,
    status: 200,
    text,
    model,
    language: lang || '',
    filename: filePart.filename || '',
    bytes: filePart.data.length,
    usage: (json && json.usage) || null,
  };
}

module.exports = { isTranscriptions, supports, parseMultipart, transcribe, pickModel, pickLang, DEFAULT_MODEL, MAX_RAW };
