'use strict';

/**
 * 阿里云百炼 TTS 适配层
 *
 * 背景：百炼的 OpenAI 兼容口没有 `/v1/audio/speech`（实测 404），
 * 语音合成走原生端点：
 *   POST https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation
 *   { "model": "qwen3-tts-flash", "input": { "text": "...", "voice": "Cherry" } }
 *   → { "output": { "audio": { "url": "https://...wav", "format": "wav" } }, "usage": {...} }
 *
 * 这里把 OpenAI 形状的请求翻译过去，再把音频字节拉回来交给调用方。
 * 只在「上游是百炼」且「路径是 /audio/speech」时启用，其他请求完全不受影响。
 */

const https = require('https');
const http = require('http');
const net = require('./net');

const ENDPOINT = '/api/v1/services/aigc/multimodal-generation/generation';
const DEFAULT_MODEL = 'qwen3-tts-flash';
const DEFAULT_VOICE = 'Cherry';
const MAX_AUDIO = 20 * 1024 * 1024;      // 单个音频上限 20MB
const MAX_TEXT = 6000;                   // 单次合成文本上限（保守值）

// OpenAI 风格音色 → 百炼音色
const VOICE_MAP = {
  alloy: 'Cherry', echo: 'Ethan', fable: 'Chelsie', onyx: 'Ethan', nova: 'Serena', shimmer: 'Serena',
};
const KNOWN_VOICES = ['Cherry', 'Serena', 'Ethan', 'Chelsie', 'Dylan', 'Jada', 'Sunny', 'Nofish'];

// 兼容 OpenAI 的 response_format → Content-Type
const FORMAT_TYPE = {
  mp3: 'audio/mpeg', wav: 'audio/wav', pcm: 'audio/L16', opus: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac',
};

/** 是否 /audio/speech 端点（兼容带不带 /v1） */
function isAudioSpeech(pathname) {
  return /\/audio\/speech\/?$/.test(String(pathname || ''));
}

function isDashScopeHost(hostname) {
  return /(^|\.)dashscope(-intl)?\.aliyuncs\.com$/i.test(String(hostname || ''));
}

/**
 * 该上游是否走百炼 TTS 适配。
 * 优先级：上游显式配置 tts 字段 > 地址域名判断。
 */
function supports(up, cand) {
  if (!up || !cand) return false;
  if (up.tts && up.tts !== 'dashscope') return false;
  if (up.tts === 'dashscope') return true;
  try { return isDashScopeHost(new URL(cand.url).hostname); } catch (e) { return false; }
}

function pickVoice(v) {
  if (!v) return DEFAULT_VOICE;
  if (KNOWN_VOICES.indexOf(v) >= 0) return v;
  return VOICE_MAP[String(v).toLowerCase()] || DEFAULT_VOICE;
}

function textOf(input) {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return input.filter((x) => typeof x === 'string').join('\n');
  return '';
}

/** OpenAI 请求体 → 百炼请求体 */
function buildPayload(body) {
  const b = body || {};
  const text = textOf(b.input);
  const model = (!b.model || /^(tts-1|tts-1-hd|gpt-4o.*tts.*)$/i.test(b.model)) ? DEFAULT_MODEL : b.model;
  return {
    model,
    input: { text: text.slice(0, MAX_TEXT), voice: pickVoice(b.voice) },
    formatHint: b.response_format || '',
    chars: text.length,
  };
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

/** 通用请求（JSON → Buffer），跟随最多 3 次跳转（OSS 签名地址可能 302） */
function request(args) {
  return new Promise((resolve, reject) => {
    const lib = args.protocol === 'http:' ? http : https;
    const req = lib.request({
      hostname: args.hostname,
      port: args.port || (args.protocol === 'http:' ? 80 : 443),
      path: args.path,
      method: args.method || 'GET',
      headers: args.headers || {},
      timeout: args.timeout || 60000,
      rejectUnauthorized: false,
      lookup: net.lookup,
    }, (res) => {
      const code = res.statusCode || 502;
      if (code >= 300 && code < 400 && res.headers.location && (args.redirects || 0) < 3) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, args.protocol + '//' + args.hostname + args.path); } catch (e) {
          return reject(new Error('跳转地址非法'));
        }
        return resolve(request(Object.assign({}, args, {
          protocol: next.protocol, hostname: next.hostname, port: next.port,
          path: next.pathname + next.search, redirects: (args.redirects || 0) + 1,
        })));
      }
      readAll(res, args.maxBytes || MAX_AUDIO)
        .then((buf) => resolve({ status: code, headers: res.headers, body: buf }))
        .catch(reject);
    });
    req.on('timeout', () => req.destroy(new Error('上游超时')));
    req.on('error', reject);
    net.guardConnect(req, { host: args.hostname });
    if (args.body) req.write(args.body);
    req.end();
  });
}

/**
 * 合成语音。
 * @returns {Promise<{ok:boolean, status:number, buffer?:Buffer, contentType?:string,
 *                    chars?:number, message?:string, code?:string}>}
 */
async function synthesize(opts) {
  const up = opts.up || {};
  let cand = opts.cand;
  if (!cand || !cand.url) {
    const c = (up.candidates || [])[0];
    cand = c ? { url: c.url } : null;
  }
  if (!cand || !cand.url) return { ok: false, status: 502, message: '上游没有可用地址', code: 'no_candidate' };

  let base;
  try { base = new URL(cand.url); } catch (e) {
    return { ok: false, status: 502, message: '上游地址非法：' + cand.url, code: 'bad_upstream' };
  }

  const payload = buildPayload(opts.body);
  if (!payload.input.text) {
    return { ok: false, status: 400, message: 'input 不能为空（/audio/speech 需要待合成文本）', code: 'empty_input' };
  }

  const data = Buffer.from(JSON.stringify({ model: payload.model, input: payload.input }));
  let r;
  try {
    r = await request({
      protocol: base.protocol, hostname: base.hostname, port: base.port, path: ENDPOINT, method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
        accept: 'application/json',
        authorization: 'Bearer ' + (up.key || ''),
      },
      body: data, timeout: opts.timeoutMs || 60000, maxBytes: 4 * 1024 * 1024,
    });
  } catch (e) {
    return { ok: false, status: 502, message: '调用百炼失败：' + e.message, code: 'upstream_error' };
  }

  let json = null;
  try { json = JSON.parse(r.body.toString('utf8')); } catch (e) { /* 非 JSON */ }

  if (r.status !== 200) {
    const err = (json && (json.error || json)) || {};
    const msg = err.message || ('百炼返回 ' + r.status);
    const code = err.code || 'upstream_' + r.status;
    const status = /InvalidApiKey|Unauthorized|401/i.test(code + msg) ? 401
      : (r.status === 429 ? 429 : (r.status >= 500 ? 502 : 400));
    return { ok: false, status, message: msg, code };
  }

  const audio = json && json.output && json.output.audio;
  if (!audio) return { ok: false, status: 502, message: '百炼未返回音频（响应缺少 output.audio）', code: 'no_audio' };

  let buffer = null;
  if (audio.data) {
    try { buffer = Buffer.from(audio.data, 'base64'); } catch (e) { buffer = null; }
  }
  if ((!buffer || !buffer.length) && audio.url) {
    let u;
    try { u = new URL(audio.url); } catch (e) {
      return { ok: false, status: 502, message: '音频地址非法', code: 'bad_audio_url' };
    }
    try {
      const got = await request({
        protocol: u.protocol, hostname: u.hostname, port: u.port,
        path: u.pathname + u.search, method: 'GET', timeout: 60000, maxBytes: MAX_AUDIO,
      });
      if (got.status !== 200) {
        return { ok: false, status: 502, message: '下载音频失败 HTTP ' + got.status, code: 'audio_download_failed' };
      }
      buffer = got.body;
    } catch (e) {
      return { ok: false, status: 502, message: '下载音频失败：' + e.message, code: 'audio_download_failed' };
    }
  }
  if (!buffer || !buffer.length) return { ok: false, status: 502, message: '音频内容为空', code: 'empty_audio' };

  const fmt = String(audio.format || payload.formatHint || 'wav').toLowerCase();
  const contentType = FORMAT_TYPE[fmt] || 'audio/wav';

  return {
    ok: true,
    status: 200,
    buffer,
    contentType,
    chars: payload.chars,
    model: payload.model,
    voice: payload.input.voice,
    usage: (json && json.usage) || null,
  };
}

module.exports = { isAudioSpeech, supports, buildPayload, pickVoice, synthesize, DEFAULT_MODEL, DEFAULT_VOICE };
