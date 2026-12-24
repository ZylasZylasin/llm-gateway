'use strict';

/**
 * m14：网关端点能力表
 * ------------------------------------------------------------------
 * 目的：模型/上游不支持的端点，网关在本地就给出明确报错，不把请求静默转发给上游
 *       换回一个可能让人误解的 404（例如以为前端文件丢了、或上游「模型不存在」）。
 * 范围：只校验 /v1/... 与 /v1beta/... 开头的 API 路径（去掉 /<上游名> 前缀后判断）。
 *       其它路径（如 /usage、/wb、静态文件）不走这里。
 */

const SUPPORTED = [
  { method: 'POST', re: /^\/v1\/chat\/completions$/, name: 'Chat Completions' },
  { method: 'POST', re: /^\/v1\/completions$/, name: 'Completions（旧式文本补全）' },
  { method: 'POST', re: /^\/v1\/embeddings$/, name: 'Embeddings 向量' },
  { method: 'POST', re: /^\/v1\/rerank$/, name: 'Rerank 重排' },
  { method: 'POST', re: /^\/v1\/images\/generations$/, name: '图像生成' },
  { method: 'POST', re: /^\/v1\/audio\/speech$/, name: '语音合成 TTS' },
  { method: 'POST', re: /^\/v1\/audio\/transcriptions$/, name: '语音识别 STT（Whisper 形状）' },
  { method: 'POST', re: /^\/v1\/video\/generations$/, name: '视频生成' },
  { method: 'POST', re: /^\/v1\/messages$/, name: 'Anthropic Messages（转译）' },
  { method: 'POST', re: /^\/v1\/responses$/, name: 'OpenAI Responses（转译）' },
  { method: 'POST', re: /^\/v1beta\/models\/[^/]+:generateContent$/, name: 'Gemini generateContent（转译）' },
  { method: 'POST', re: /^\/v1beta\/models\/[^/]+:streamGenerateContent$/, name: 'Gemini streamGenerateContent（转译）' },
  { method: 'POST', re: /^\/v1\/tools\/(search|fetch)$/, name: '网页搜索 / 抓取' },
  { method: 'POST', re: /^\/v1\/t2a_v2$/, name: 'MiniMax 原生 TTS' },
  { method: 'GET', re: /^\/v1\/models$/, name: '模型列表' },
  { method: 'GET', re: /^\/v1\/models\/[^/]+$/, name: '模型详情' },
];

// 已知但本版本没实现（或协议不对）的端点 → 更具体的提示与状态码
const KNOWN_UNSUPPORTED = [
  { re: /^\/v1\/realtime(\/.*)?$/, status: 426, reason: 'Realtime 需要 WebSocket 升级（ws:// 或 wss:// 地址 + Upgrade: websocket 头，路径 /v1/realtime 或 /<上游名>/v1/realtime）；用普通 HTTP POST 不能建立实时会话' },
  { re: /^\/v1\/images\/(edits|variations)$/, status: 501, reason: '该图像端点网关未实现（仅支持 POST /v1/images/generations）' },
  { re: /^\/v1\/audio\/translations$/, status: 501, reason: '语音翻译端点网关未实现（仅支持 /v1/audio/transcriptions 与 /v1/audio/speech）' },
  { re: /^\/v1\/(batches|files|uploads|fine_tuning|assistants|threads|moderations|vector_stores)(\/.*)?$/, status: 501, reason: '该 OpenAI 平台端点网关未实现（v22.1.0 不代理这些管理类接口）' },
];

function supportedList() {
  return SUPPORTED.map(function (x) { return x.method + ' ' + x.name; });
}

/**
 * @param {string} method
 * @param {string} fwdPath 去掉 /<上游名> 前缀后的路径（不含 query）
 * @returns {{supported:boolean, status?:number, code?:string, message?:string, name?:string, kind?:string}}
 */
function classify(method, fwdPath) {
  const m = String(method || 'GET').toUpperCase();
  let p = String(fwdPath || '');
  p = p.split('?')[0];
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (!/^\/(v1|v1beta)\//.test(p)) return { supported: true, name: 'gateway' };

  for (let i = 0; i < SUPPORTED.length; i++) {
    const e = SUPPORTED[i];
    if (e.method === m && e.re.test(p)) return { supported: true, name: e.name };
  }
  for (let i = 0; i < KNOWN_UNSUPPORTED.length; i++) {
    const k = KNOWN_UNSUPPORTED[i];
    if (k.re.test(p)) {
      return {
        supported: false, kind: 'known-unsupported', status: k.status, code: 'unsupported_endpoint',
        message: '网关（v22.1.0）不支持该端点：' + m + ' ' + p + '。原因：' + k.reason + '。',
      };
    }
  }
  return {
    supported: false, kind: 'unknown', status: 404, code: 'unsupported_endpoint',
    message: '网关（v22.1.0）不支持该端点：' + m + ' ' + p + '。请求未转发给上游。支持的端点见 supported_endpoints。',
  };
}

/** 生成给客户端的统一错误体（OpenAI 错误形状）。 */
function errorBody(cap) {
  return {
    error: {
      message: cap.message,
      type: 'invalid_request_error',
      param: null,
      code: cap.code || 'unsupported_endpoint',
      gateway: 'llm-gateway',
      gateway_version: 'v22.1.0',
      supported_endpoints: supportedList(),
    },
  };
}

module.exports = { classify, errorBody, supportedList, SUPPORTED, KNOWN_UNSUPPORTED };
