'use strict';

/**
 * 协议转译层（m05 / m07 / m08）
 * ------------------------------------------------------------------
 * 客户端用 Anthropic Messages（POST /v1/messages）或 Google Gemini
 * （POST /v1beta/models/{model}:generateContent）发请求时，网关先把请求
 * 转成 OpenAI Chat Completions 形状发给上游（上游仍是普通 OpenAI 兼容口），
 * 再把上游响应（含 SSE 流式）转回客户端说的协议。
 *
 * 路由：/v1/messages → 第一个上游；/<上游名>/v1/messages → 指定上游。
 * 只做协议形状转换，不改变鉴权、上游地址与密钥来源（仍用网关里配的 Key）。
 */

const http = require('http');
const https = require('https');
const net = require('./net');

const MAX_BODY = 32 * 1024 * 1024;   // 32 MB（与网关其它入口同量级）
const UPSTREAM_TIMEOUT_MS = 600000;  // 10 分钟（思考模型可能很久）

function rid(prefix) {
  return (prefix || '') + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function parseArgs(s) {
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return (v && typeof v === 'object') ? v : { value: v };
  } catch (_) {
    return { raw: String(s) };
  }
}

/* ------------------------------------------------------------------ */
/* 入口识别                                                             */
/* ------------------------------------------------------------------ */

function detect(fwdPath) {
  const p = String(fwdPath || '').split('?')[0];
  if (/^\/v1\/messages\/?$/.test(p) || /^\/messages\/?$/.test(p)) return { proto: 'anthropic' };
  if (/^\/v1\/responses\/?$/.test(p) || /^\/responses\/?$/.test(p)) return { proto: 'responses' };
  const g = /^\/v1(?:beta)?\/models\/([^/:]+):(generateContent|streamGenerateContent)\/?$/.exec(p);
  if (g) return { proto: 'gemini', model: decodeURIComponent(g[1]), stream: g[2] === 'streamGenerateContent' };
  return null;
}

/* ------------------------------------------------------------------ */
/* Anthropic Messages → OpenAI Chat Completions                         */
/* ------------------------------------------------------------------ */

function anthropicToOpenAI(body) {
  if (!body || typeof body !== 'object') throw new Error('请求体不是合法的 JSON 对象');
  const out = { model: String(body.model || ''), messages: [] };

  const sys = body.system;
  if (sys != null) {
    const t = typeof sys === 'string'
      ? sys
      : (Array.isArray(sys) ? sys.map(function (b) { return b && b.type === 'text' ? (b.text || '') : ''; }).join('\n') : '');
    if (t) out.messages.push({ role: 'system', content: t });
  }

  const msgs = Array.isArray(body.messages) ? body.messages : [];
  for (let mi = 0; mi < msgs.length; mi++) {
    const m = msgs[mi] || {};
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const c = m.content;
    if (typeof c === 'string') {
      out.messages.push({ role: role, content: c });
      continue;
    }
    if (!Array.isArray(c)) continue;

    const parts = [];
    const toolCalls = [];
    const toolMsgs = [];
    for (let bi = 0; bi < c.length; bi++) {
      const b = c[bi];
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') {
        parts.push({ type: 'text', text: String(b.text || '') });
      } else if (b.type === 'image') {
        const s = b.source || {};
        if (s.type === 'base64' && s.data) {
          parts.push({ type: 'image_url', image_url: { url: 'data:' + (s.media_type || 'image/png') + ';base64,' + s.data } });
        } else if (s.type === 'url' && s.url) {
          parts.push({ type: 'image_url', image_url: { url: s.url } });
        }
      } else if (b.type === 'tool_use') {
        toolCalls.push({
          id: b.id || rid('toolu_'),
          type: 'function',
          function: { name: String(b.name || ''), arguments: JSON.stringify(b.input || {}) },
        });
      } else if (b.type === 'tool_result') {
        let tc = b.content;
        if (Array.isArray(tc)) tc = tc.map(function (x) { return x && x.type === 'text' ? (x.text || '') : (typeof x === 'string' ? x : JSON.stringify(x)); }).join('\n');
        else if (tc == null) tc = '';
        else if (typeof tc !== 'string') tc = JSON.stringify(tc);
        toolMsgs.push({ role: 'tool', tool_call_id: b.tool_use_id || '', content: tc });
      }
    }

    const hasImage = parts.some(function (p) { return p.type === 'image_url'; });
    const textContent = parts.length ? (hasImage ? parts : parts.map(function (p) { return p.text || ''; }).join('')) : null;

    if (role === 'assistant') {
      if (toolCalls.length) {
        out.messages.push({ role: 'assistant', content: textContent || null, tool_calls: toolCalls });
      } else if (textContent != null && textContent !== '') {
        out.messages.push({ role: 'assistant', content: textContent });
      }
    } else {
      for (let k = 0; k < toolMsgs.length; k++) out.messages.push(toolMsgs[k]);
      if (textContent != null && textContent !== '') out.messages.push({ role: 'user', content: textContent });
    }
  }

  if (body.max_tokens != null) out.max_tokens = body.max_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stream === true) out.stream = true;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map(function (t) {
      return {
        type: 'function',
        function: {
          name: String((t && t.name) || ''),
          description: String((t && t.description) || ''),
          parameters: (t && t.input_schema) || { type: 'object', properties: {} },
        },
      };
    });
  }
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'none') out.tool_choice = 'none';
    else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: String(tc.name) } };
  }
  return out;
}

function finishToAnthropic(fr) {
  if (fr === 'length') return 'max_tokens';
  if (fr === 'tool_calls') return 'tool_use';
  return 'end_turn';
}

function openAIToAnthropic(j, model) {
  j = j || {};
  const ch = (j.choices && j.choices[0]) || {};
  const m = ch.message || {};
  const content = [];
  if (m.reasoning_content) content.push({ type: 'thinking', thinking: String(m.reasoning_content) });
  if (m.content != null && m.content !== '') content.push({ type: 'text', text: String(m.content) });
  if (Array.isArray(m.tool_calls)) {
    for (let i = 0; i < m.tool_calls.length; i++) {
      const tc = m.tool_calls[i] || {};
      content.push({
        type: 'tool_use',
        id: tc.id || rid('toolu_'),
        name: (tc.function && tc.function.name) || '',
        input: parseArgs(tc.function && tc.function.arguments),
      });
    }
  }
  const u = j.usage || {};
  return {
    id: 'msg_' + rid(''),
    type: 'message',
    role: 'assistant',
    model: model || j.model || '',
    content: content,
    stop_reason: finishToAnthropic(ch.finish_reason),
    stop_sequence: null,
    usage: { input_tokens: Number(u.prompt_tokens || 0), output_tokens: Number(u.completion_tokens || 0) },
  };
}

/* ------------------------------------------------------------------ */
/* Gemini generateContent → OpenAI Chat Completions                     */
/* ------------------------------------------------------------------ */

function geminiToOpenAI(body, modelOverride) {
  if (!body || typeof body !== 'object') throw new Error('请求体不是合法的 JSON 对象');
  const out = { model: String(modelOverride || body.model || ''), messages: [] };

  const sys = body.systemInstruction || body.system_instruction;
  if (sys && Array.isArray(sys.parts)) {
    const t = sys.parts.map(function (p) { return (p && p.text) || ''; }).filter(Boolean).join('\n');
    if (t) out.messages.push({ role: 'system', content: t });
  }

  let callSeq = 0;
  const lastCallId = {};
  const contents = Array.isArray(body.contents) ? body.contents : [];
  for (let ci = 0; ci < contents.length; ci++) {
    const c = contents[ci] || {};
    const role = c.role === 'model' ? 'assistant' : 'user';
    const partsIn = Array.isArray(c.parts) ? c.parts : [];
    const parts = [];
    const toolCalls = [];
    const toolMsgs = [];
    for (let pi = 0; pi < partsIn.length; pi++) {
      const p = partsIn[pi];
      if (!p || typeof p !== 'object') continue;
      if (typeof p.text === 'string') {
        parts.push({ type: 'text', text: p.text });
      } else if (p.inline_data || p.inlineData) {
        const d = p.inline_data || p.inlineData;
        if (d && d.data) parts.push({ type: 'image_url', image_url: { url: 'data:' + (d.mime_type || d.mimeType || 'image/png') + ';base64,' + d.data } });
      } else if (p.functionCall) {
        const nm = String(p.functionCall.name || '');
        const id = 'call_' + nm + '_' + (callSeq++);
        lastCallId[nm] = id;
        toolCalls.push({ id: id, type: 'function', function: { name: nm, arguments: JSON.stringify(p.functionCall.args || {}) } });
      } else if (p.functionResponse) {
        const nm = String(p.functionResponse.name || '');
        toolMsgs.push({ role: 'tool', tool_call_id: lastCallId[nm] || ('call_' + nm + '_0'), content: JSON.stringify(p.functionResponse.response || {}) });
      }
    }
    const hasImage = parts.some(function (p) { return p.type === 'image_url'; });
    const textContent = parts.length ? (hasImage ? parts : parts.map(function (p) { return p.text || ''; }).join('')) : null;
    if (role === 'assistant') {
      if (toolCalls.length) out.messages.push({ role: 'assistant', content: textContent || null, tool_calls: toolCalls });
      else if (textContent != null && textContent !== '') out.messages.push({ role: 'assistant', content: textContent });
    } else {
      for (let k = 0; k < toolMsgs.length; k++) out.messages.push(toolMsgs[k]);
      if (textContent != null && textContent !== '') out.messages.push({ role: 'user', content: textContent });
    }
  }

  if (Array.isArray(body.tools)) {
    const fns = [];
    for (let ti = 0; ti < body.tools.length; ti++) {
      const t = body.tools[ti] || {};
      const ds = t.functionDeclarations || t.function_declarations;
      if (!Array.isArray(ds)) continue;
      for (let di = 0; di < ds.length; di++) {
        const d = ds[di] || {};
        fns.push({
          type: 'function',
          function: { name: String(d.name || ''), description: String(d.description || ''), parameters: d.parameters || { type: 'object', properties: {} } },
        });
      }
    }
    if (fns.length) out.tools = fns;
  }

  const gc = body.generationConfig || body.generation_config || {};
  if (gc.temperature != null) out.temperature = gc.temperature;
  if (gc.topP != null) out.top_p = gc.topP;
  if (gc.maxOutputTokens != null) out.max_tokens = gc.maxOutputTokens;
  if (Array.isArray(gc.stopSequences) && gc.stopSequences.length) out.stop = gc.stopSequences;

  const tconf = body.toolConfig || body.tool_config;
  const fcc = tconf && (tconf.functionCallingConfig || tconf.function_calling_config);
  if (fcc && fcc.mode) {
    if (fcc.mode === 'ANY') out.tool_choice = 'required';
    else if (fcc.mode === 'NONE') out.tool_choice = 'none';
    else out.tool_choice = 'auto';
  }
  return out;
}

function finishToGemini(fr) {
  if (fr === 'length') return 'MAX_TOKENS';
  if (fr === 'content_filter') return 'SAFETY';
  return 'STOP';
}

/* ------------------------------------------------------------------ */
/* OpenAI Responses ↔ OpenAI Chat Completions                           */
/* ------------------------------------------------------------------ */

function responsesContentToParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (let i = 0; i < content.length; i++) {
    const p = content[i];
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') {
      parts.push({ type: 'text', text: String(p.text || '') });
    } else if (p.type === 'input_image') {
      let url = p.image_url;
      if (url && typeof url === 'object') url = url.url;
      if (url) parts.push({ type: 'image_url', image_url: { url: String(url) } });
    }
  }
  if (!parts.length) return '';
  const hasImage = parts.some(function (x) { return x.type === 'image_url'; });
  return hasImage ? parts : parts.map(function (x) { return x.text || ''; }).join('');
}

function responsesToOpenAI(body) {
  if (!body || typeof body !== 'object') throw new Error('请求体不是合法的 JSON 对象');
  const out = { model: String(body.model || ''), messages: [] };
  if (body.instructions) out.messages.push({ role: 'system', content: String(body.instructions) });
  const input = body.input;
  if (typeof input === 'string') {
    out.messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      const it = input[i];
      if (!it || typeof it !== 'object') continue;
      if (it.type === 'function_call') {
        out.messages.push({
          role: 'assistant', content: null,
          tool_calls: [{ id: it.call_id || it.id || rid('call_'), type: 'function', function: { name: String(it.name || ''), arguments: String(it.arguments || '{}') } }],
        });
      } else if (it.type === 'function_call_output') {
        out.messages.push({ role: 'tool', tool_call_id: it.call_id || '', content: typeof it.output === 'string' ? it.output : JSON.stringify(it.output) });
      } else if (it.role) {
        const c = responsesContentToParts(it.content);
        if (c !== '') out.messages.push({ role: it.role === 'developer' ? 'system' : String(it.role), content: c });
      }
    }
  }
  if (body.max_output_tokens != null) out.max_tokens = body.max_output_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stream === true) out.stream = true;
  if (Array.isArray(body.tools)) {
    const ts = [];
    for (let i = 0; i < body.tools.length; i++) {
      const t = body.tools[i];
      if (!t || t.type !== 'function') continue;
      const fn = t.function || t;
      ts.push({
        type: 'function',
        function: { name: String(fn.name || ''), description: String(fn.description || ''), parameters: fn.parameters || { type: 'object', properties: {} } },
      });
    }
    if (ts.length) out.tools = ts;
  }
  if (body.tool_choice != null) {
    if (typeof body.tool_choice === 'string') out.tool_choice = body.tool_choice;
    else if (body.tool_choice.type === 'function' && body.tool_choice.name) out.tool_choice = { type: 'function', function: { name: String(body.tool_choice.name) } };
  }
  return out;
}

function openAIToResponses(j, model) {
  j = j || {};
  const ch = (j.choices && j.choices[0]) || {};
  const m = ch.message || {};
  const output = [];
  if (m.reasoning_content) {
    output.push({ type: 'reasoning', id: 'rs_' + rid(''), summary: [{ type: 'summary_text', text: String(m.reasoning_content) }] });
  }
  let text = '';
  if (m.content != null && m.content !== '') {
    text = String(m.content);
    output.push({ type: 'message', id: 'msg_' + rid(''), status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: text, annotations: [] }] });
  }
  if (Array.isArray(m.tool_calls)) {
    for (let i = 0; i < m.tool_calls.length; i++) {
      const tc = m.tool_calls[i] || {};
      output.push({
        type: 'function_call', id: 'fc_' + rid(''), call_id: tc.id || ('call_' + rid('')),
        name: (tc.function && tc.function.name) || '', arguments: (tc.function && tc.function.arguments) || '{}', status: 'completed',
      });
    }
  }
  const u = j.usage || {};
  const pt = Number(u.prompt_tokens || 0);
  const ct = Number(u.completion_tokens || 0);
  const incomplete = ch.finish_reason === 'length';
  return {
    id: 'resp_' + rid(''), object: 'response', created_at: Math.floor(Date.now() / 1000), model: model || j.model || '',
    status: incomplete ? 'incomplete' : 'completed',
    incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null,
    output: output, output_text: text,
    usage: { input_tokens: pt, output_tokens: ct, total_tokens: Number(u.total_tokens || (pt + ct)) },
  };
}

function openAIToGemini(j, model) {
  j = j || {};
  const ch = (j.choices && j.choices[0]) || {};
  const m = ch.message || {};
  const parts = [];
  if (m.reasoning_content) parts.push({ text: String(m.reasoning_content), thought: true });
  if (m.content != null && m.content !== '') parts.push({ text: String(m.content) });
  if (Array.isArray(m.tool_calls)) {
    for (let i = 0; i < m.tool_calls.length; i++) {
      const tc = m.tool_calls[i] || {};
      parts.push({ functionCall: { name: (tc.function && tc.function.name) || '', args: parseArgs(tc.function && tc.function.arguments) } });
    }
  }
  if (!parts.length) parts.push({ text: '' });
  const u = j.usage || {};
  const pt = Number(u.prompt_tokens || 0);
  const ct = Number(u.completion_tokens || 0);
  return {
    candidates: [{ content: { role: 'model', parts: parts }, finishReason: finishToGemini(ch.finish_reason), index: 0 }],
    usageMetadata: { promptTokenCount: pt, candidatesTokenCount: ct, totalTokenCount: Number(u.total_tokens || (pt + ct)) },
    modelVersion: model || j.model || '',
  };
}

/* ------------------------------------------------------------------ */
/* SSE 输出转换器                                                       */
/* ------------------------------------------------------------------ */

function createAnthropicStream(res, model) {
  let started = false;
  let ended = false;
  let nextIndex = 0;
  let cur = null;
  const tools = {};
  let stopReason = 'end_turn';
  let inTokens = 0;
  let outTokens = 0;
  const id = 'msg_' + rid('');

  function ev(name, obj) {
    try { res.write('event: ' + name + '\ndata: ' + JSON.stringify(obj) + '\n\n'); } catch (_) { /* ignore */ }
  }
  function start() {
    if (started) return;
    started = true;
    ev('message_start', {
      type: 'message_start',
      message: { id: id, type: 'message', role: 'assistant', model: model || '', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  }
  function close() {
    if (cur) { ev('content_block_stop', { type: 'content_block_stop', index: cur.index }); cur = null; }
  }
  function open(type, block) {
    close();
    const i = nextIndex++;
    cur = { type: type, index: i };
    ev('content_block_start', { type: 'content_block_start', index: i, content_block: block });
    return i;
  }
  function chunk(j) {
    start();
    if (j && j.error) {
      ev('error', { type: 'error', error: { type: 'api_error', message: (j.error && j.error.message) || JSON.stringify(j.error) } });
      return;
    }
    const u = j && j.usage;
    if (u) {
      if (u.prompt_tokens != null) inTokens = u.prompt_tokens;
      if (u.completion_tokens != null) outTokens = u.completion_tokens;
    }
    const ch = j && j.choices && j.choices[0];
    if (!ch) return;
    const d = ch.delta || {};
    if (d.reasoning_content) {
      if (!cur || cur.type !== 'thinking') open('thinking', { type: 'thinking', thinking: '' });
      ev('content_block_delta', { type: 'content_block_delta', index: cur.index, delta: { type: 'thinking_delta', thinking: String(d.reasoning_content) } });
    }
    if (d.content) {
      if (!cur || cur.type !== 'text') open('text', { type: 'text', text: '' });
      ev('content_block_delta', { type: 'content_block_delta', index: cur.index, delta: { type: 'text_delta', text: String(d.content) } });
    }
    if (Array.isArray(d.tool_calls)) {
      for (let i = 0; i < d.tool_calls.length; i++) {
        const tc = d.tool_calls[i] || {};
        const k = typeof tc.index === 'number' ? tc.index : i;
        let t = tools[k];
        if (!t) {
          const bi = open('tool', { type: 'tool_use', id: tc.id || ('toolu_' + rid('')), name: (tc.function && tc.function.name) || '', input: {} });
          t = tools[k] = { index: bi };
        } else if (!cur || cur.index !== t.index) {
          cur = { type: 'tool', index: t.index };
        }
        const args = tc.function && tc.function.arguments;
        if (args) ev('content_block_delta', { type: 'content_block_delta', index: t.index, delta: { type: 'input_json_delta', partial_json: String(args) } });
      }
    }
    if (ch.finish_reason) stopReason = finishToAnthropic(ch.finish_reason);
  }
  function end() {
    if (ended) return;
    ended = true;
    start();
    close();
    ev('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outTokens } });
    ev('message_stop', { type: 'message_stop' });
  }
  return { chunk: chunk, end: end, start: start };
}

function createGeminiStream(res, model) {
  let ended = false;
  let finish = 'STOP';
  let inTokens = 0;
  let outTokens = 0;
  const toolAcc = [];
  function send(obj) {
    try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (_) { /* ignore */ }
  }
  function chunk(j) {
    if (j && j.error) { send(j); return; }
    const u = j && j.usage;
    if (u) {
      if (u.prompt_tokens != null) inTokens = u.prompt_tokens;
      if (u.completion_tokens != null) outTokens = u.completion_tokens;
    }
    const ch = j && j.choices && j.choices[0];
    if (!ch) return;
    const d = ch.delta || {};
    const parts = [];
    if (d.reasoning_content) parts.push({ text: String(d.reasoning_content), thought: true });
    if (d.content) parts.push({ text: String(d.content) });
    if (Array.isArray(d.tool_calls)) {
      for (let i = 0; i < d.tool_calls.length; i++) {
        const tc = d.tool_calls[i] || {};
        const k = typeof tc.index === 'number' ? tc.index : i;
        const a = toolAcc[k] || (toolAcc[k] = { name: '', args: '' });
        if (tc.function && tc.function.name) a.name = tc.function.name;
        if (tc.function && tc.function.arguments) a.args += tc.function.arguments;
      }
    }
    if (ch.finish_reason) finish = finishToGemini(ch.finish_reason);
    if (parts.length) send({ candidates: [{ content: { parts: parts, role: 'model' }, index: 0 }], modelVersion: model || '' });
  }
  function end() {
    if (ended) return;
    ended = true;
    const fns = toolAcc.filter(Boolean).map(function (a) { return { functionCall: { name: a.name, args: parseArgs(a.args) } }; });
    send({
      candidates: [{ content: { parts: fns, role: 'model' }, finishReason: finish, index: 0 }],
      usageMetadata: { promptTokenCount: inTokens, candidatesTokenCount: outTokens, totalTokenCount: inTokens + outTokens },
      modelVersion: model || '',
    });
  }
  return { chunk: chunk, end: end };
}

function createResponsesStream(res, model) {
  let started = false;
  let ended = false;
  let textOpen = false;
  let text = '';
  let finish = 'stop';
  let inTokens = 0;
  let outTokens = 0;
  const id = 'resp_' + rid('');
  const msgId = 'msg_' + rid('');

  function ev(name, obj) {
    try { res.write('event: ' + name + '\ndata: ' + JSON.stringify(obj) + '\n\n'); } catch (_) { /* ignore */ }
  }
  function start() {
    if (started) return;
    started = true;
    ev('response.created', { type: 'response.created', response: { id: id, object: 'response', status: 'in_progress', model: model || '', output: [] } });
    ev('response.in_progress', { type: 'response.in_progress', response: { id: id, object: 'response', status: 'in_progress', model: model || '', output: [] } });
  }
  function chunk(j) {
    start();
    if (j && j.error) {
      ev('error', { type: 'error', error: { type: 'api_error', message: (j.error && j.error.message) || JSON.stringify(j.error) } });
      return;
    }
    const u = j && j.usage;
    if (u) {
      if (u.prompt_tokens != null) inTokens = u.prompt_tokens;
      if (u.completion_tokens != null) outTokens = u.completion_tokens;
    }
    const ch = j && j.choices && j.choices[0];
    if (!ch) return;
    const d = ch.delta || {};
    if (d.content) {
      if (!textOpen) {
        textOpen = true;
        ev('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: msgId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
        ev('response.content_part.added', { type: 'response.content_part.added', item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      }
      text += String(d.content);
      ev('response.output_text.delta', { type: 'response.output_text.delta', item_id: msgId, output_index: 0, content_index: 0, delta: String(d.content) });
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  }
  function end() {
    if (ended) return;
    ended = true;
    start();
    const item = { id: msgId, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: text, annotations: [] }] };
    if (textOpen) {
      ev('response.output_text.done', { type: 'response.output_text.done', item_id: msgId, output_index: 0, content_index: 0, text: text });
      ev('response.content_part.done', { type: 'response.content_part.done', item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: text, annotations: [] } });
      ev('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: item });
    }
    ev('response.completed', {
      type: 'response.completed',
      response: {
        id: id, object: 'response', status: finish === 'length' ? 'incomplete' : 'completed', model: model || '',
        output: textOpen ? [item] : [], output_text: text,
        usage: { input_tokens: inTokens, output_tokens: outTokens, total_tokens: inTokens + outTokens },
      },
    });
  }
  return { chunk: chunk, end: end, start: start };
}

/* ------------------------------------------------------------------ */
/* 错误输出                                                             */
/* ------------------------------------------------------------------ */

function sendError(res, proto, status, message) {
  if (res.headersSent) { try { res.end(); } catch (_) { /* ignore */ } return; }
  let body;
  if (proto === 'anthropic') body = { type: 'error', error: { type: status === 400 ? 'invalid_request_error' : 'api_error', message: String(message) } };
  else if (proto === 'gemini') body = { error: { code: status, message: String(message), status: status === 400 ? 'INVALID_ARGUMENT' : 'INTERNAL' } };
  else body = { error: { message: String(message), type: 'invalid_request_error', code: 'invalid_request' } };
  const text = JSON.stringify(body);
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'access-control-allow-origin': '*' });
    res.end(text);
  } catch (_) { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* 读取请求体 + 发上游                                                   */
/* ------------------------------------------------------------------ */

function readBody(req) {
  return new Promise(function (resolve) {
    const bufs = [];
    let n = 0;
    req.on('data', function (c) { n += c.length; if (n <= MAX_BODY) bufs.push(c); });
    req.on('end', function () { resolve(Buffer.concat(bufs)); });
    req.on('error', function () { resolve(Buffer.concat(bufs)); });
  });
}

function targetPathFor(base) {
  const basePath = base.pathname.replace(/\/+$/, '');
  const fwd = '/v1/chat/completions';
  if (basePath && basePath !== '/' && !fwd.startsWith(basePath + '/')) {
    return basePath + fwd.replace(/^\/v1(?=\/)/, '');
  }
  return fwd;
}

/**
 * 把 OpenAI 形状的 payload 发给上游，回调 (err, upRes)。
 * 返回可中断的 req 对象（调用方可用 destroy 取消）。
 */
function postUpstream(up, cand, payload, done) {
  let base;
  try { base = new URL(cand.url); } catch (e) { done(new Error('上游地址非法：' + cand.url)); return null; }
  const isHttps = base.protocol === 'https:';
  const lib = isHttps ? https : http;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    host: base.host,
    'content-type': 'application/json',
    'content-length': body.length,
    accept: payload.stream ? 'text/event-stream' : 'application/json',
    'accept-encoding': 'identity',
  };
  if (up.key) headers.authorization = 'Bearer ' + up.key;

  const upReq = lib.request({
    hostname: base.hostname,
    port: base.port || (isHttps ? 443 : 80),
    method: 'POST',
    path: targetPathFor(base),
    headers: headers,
    timeout: UPSTREAM_TIMEOUT_MS,
    rejectUnauthorized: false,
    lookup: net.lookup,
  }, function (upRes) {
    done(null, upRes);
  });
  upReq.on('timeout', function () { upReq.destroy(new Error('上游超时 (' + UPSTREAM_TIMEOUT_MS + 'ms)')); });
  upReq.on('error', function (e) { done(e); });
  upReq.end(body);
  return upReq;
}

/* ------------------------------------------------------------------ */
/* 主入口                                                               */
/* ------------------------------------------------------------------ */

/**
 * @param {{proto:string, model?:string, stream?:boolean}} hit  detect() 的返回值
 * @param {object} req
 * @param {object} res
 * @param {{up:object, pickCandidate:function}} ctx
 */
async function handle(hit, req, res, ctx) {
  const proto = hit.proto;
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw.toString('utf8') || '{}'); }
  catch (e) { sendError(res, proto, 400, '请求体不是合法 JSON'); return; }

  let payload;
  let model = hit.model || '';
  try {
    if (proto === 'anthropic') {
      payload = anthropicToOpenAI(body);
      model = payload.model;
    } else if (proto === 'responses') {
      payload = responsesToOpenAI(body);
      model = payload.model;
    } else {
      payload = geminiToOpenAI(body, model);
      model = payload.model;
    }
  } catch (e) {
    sendError(res, proto, 400, (e && e.message) || String(e));
    return;
  }

  const cand = (typeof ctx.pickCandidate === 'function') ? ctx.pickCandidate(ctx.up) : (ctx.up.candidates && ctx.up.candidates[0]);
  if (!cand || !cand.url) { sendError(res, proto, 502, '上游未配置可用地址'); return; }

  const wantStream = proto === 'gemini' ? (hit.stream === true) : (body.stream === true);
  if (wantStream) payload.stream = true;

  let finished = false;
  const finishOnce = function () { if (!finished) { finished = true; try { res.end(); } catch (_) { /* ignore */ } } };

  let upReq = null;
  upReq = postUpstream(ctx.up, cand, payload, function (err, upRes) {
    if (err) { sendError(res, proto, 502, '上游请求失败：' + ((err && err.message) || err)); finishOnce(); return; }

    const status = upRes.statusCode || 502;
    const ctype = String(upRes.headers['content-type'] || '');
    const isSse = ctype.indexOf('text/event-stream') >= 0;

    if (status >= 400) {
      const chunks = [];
      upRes.on('data', function (c) { chunks.push(c); });
      upRes.on('end', function () {
        let detail = Buffer.concat(chunks).toString('utf8').slice(0, 500);
        try { const j = JSON.parse(detail); detail = (j.error && (j.error.message || j.error)) || detail; } catch (_) { /* keep raw */ }
        sendError(res, proto, status, '上游返回 ' + status + '：' + detail);
        finishOnce();
      });
      return;
    }

    if (wantStream && isSse) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
        'access-control-allow-origin': '*',
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      const conv = proto === 'anthropic' ? createAnthropicStream(res, model)
        : (proto === 'responses' ? createResponsesStream(res, model) : createGeminiStream(res, model));
      let buf = '';
      upRes.setEncoding('utf8');
      upRes.on('data', function (chunk) {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line.indexOf('data:') !== 0) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === '[DONE]') { conv.end(); continue; }
          let j;
          try { j = JSON.parse(data); } catch (_) { continue; }
          conv.chunk(j);
        }
      });
      upRes.on('end', function () { conv.end(); finishOnce(); });
      upRes.on('error', function () { try { conv.end(); } catch (_) { /* ignore */ } finishOnce(); });
      res.on('close', function () { if (!res.writableEnded) { try { upReq.destroy(); } catch (_) {} } });
      return;
    }

    // 非流式（或上游不理 stream 直接回 JSON）
    const chunks = [];
    upRes.on('data', function (c) { chunks.push(c); });
    upRes.on('end', function () {
      let j;
      try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { j = null; }
      if (!j) { sendError(res, proto, 502, '上游返回的不是合法 JSON'); finishOnce(); return; }
      let out;
      try {
        out = proto === 'anthropic' ? openAIToAnthropic(j, model)
          : (proto === 'responses' ? openAIToResponses(j, model) : openAIToGemini(j, model));
      } catch (e) { sendError(res, proto, 502, '响应转译失败：' + ((e && e.message) || e)); finishOnce(); return; }
      const text = JSON.stringify(out);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'access-control-allow-origin': '*' });
      res.end(text);
      finishOnce();
    });
    upRes.on('error', function () { sendError(res, proto, 502, '上游响应中断'); finishOnce(); });
  });

  res.on('close', function () { if (!res.writableEnded) { try { if (upReq) upReq.destroy(); } catch (_) {} } });
}

module.exports = {
  detect: detect,
  handle: handle,
  __test: {
    anthropicToOpenAI: anthropicToOpenAI,
    openAIToAnthropic: openAIToAnthropic,
    geminiToOpenAI: geminiToOpenAI,
    openAIToGemini: openAIToGemini,
    responsesToOpenAI: responsesToOpenAI,
    openAIToResponses: openAIToResponses,
    createAnthropicStream: createAnthropicStream,
    createGeminiStream: createGeminiStream,
    createResponsesStream: createResponsesStream,
    targetPathFor: targetPathFor,
  },
};
