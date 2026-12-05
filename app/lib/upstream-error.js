'use strict';

/**
 * 从上游错误体里抠出人类可读的原因。
 *
 * 各家形状不统一，只认 OpenAI 的 `error.message` 会让其他厂商的报错变成光秃秃的「HTTP 401」：
 *   OpenAI / Anthropic / 智谱：{ error: { message } }
 *   MiniMax：{ base_resp: { status_code: 1004, status_msg: 'login fail: ...' } }
 *   百度 / 部分国产：{ error_msg } / { errmsg } / { msg }
 *   One-API 之类的中转：{ error: { message } } 或 { message }
 *
 * 只在 HTTP status >= 400 时调用，所以取 `message` / `msg` 不会误伤正常响应。
 */
function upstreamErrorText(j) {
  if (!j || typeof j !== 'object') return '';
  const e = j.error;
  const cands = [
    typeof e === 'string' ? e : (e && (e.message || e.type || e.code)),
    j.base_resp && (j.base_resp.status_msg || j.base_resp.statusMsg || j.base_resp.status_code),
    j.error_msg, j.errmsg, j.err_msg, j.message, j.msg,
    j.data && j.data.error && (j.data.error.message || j.data.error.code),
  ];
  for (const c of cands) {
    if (c === undefined || c === null) continue;
    const s = String(c).trim();
    if (s) return s;
  }
  return '';
}

module.exports = { upstreamErrorText };
