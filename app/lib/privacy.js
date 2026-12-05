'use strict';

/**
 * 隐私检测规则引擎（P2：只标记，不改请求）
 *
 * 纯函数：字符串进，结果出。不读文件、不发网络、不依赖时间以外的全局状态。
 * 唯一的模块级状态是「会话重复检测」的 LRU，用来给 hit 打 repeat 标记。
 *
 * 接口：
 *   detect({ current, history, sessionKey })
 *     current    最后一条 user 及其之后的所有消息（含 assistant / tool）
 *     history    更早的全部消息
 *     sessionKey 会话指纹，用于判断同一处隐私是否已在前几轮出现过
 *
 * 返回 { level, rules, hits, costMs, scanned, truncated }
 *   level  0–3，0 表示未命中
 *   hits   已脱敏，不含原文和位置偏移
 */

const crypto = require('crypto');

/* ============================================================
 * 常量
 * ============================================================ */

const MAX_SCAN = 32000;          // 单次细扫上限（字符）
const MAX_HITS = 24;             // 单条请求最多保留的命中数
const CONTEXT_WINDOW = 60;       // 共现 / 上下文判定的窗口（字符）
const MAX_PER_RULE = 6;          // 同一条规则最多记几次

const REPEAT_TTL = 30 * 60 * 1000;      // 会话指纹保留 30 分钟
const REPEAT_MAX_SESSIONS = 2000;

const SENTENCE_END = /[。！？!?\n\r]/;

/* ============================================================
 * 工具
 * ============================================================ */

function hasAny(text, list) {
  if (!list || !list.length) return true;
  for (let i = 0; i < list.length; i++) {
    if (text.indexOf(list[i]) >= 0) return true;
  }
  return false;
}

/** 取命中位置所在的句子范围，遇到句末标点或超过窗口就截断 */
function sentenceWindow(text, index, length) {
  let start = Math.max(0, index - CONTEXT_WINDOW);
  let end = Math.min(text.length, index + length + CONTEXT_WINDOW);

  for (let i = index - 1; i >= start; i--) {
    if (SENTENCE_END.test(text[i])) { start = i + 1; break; }
  }
  for (let i = index + length; i < end; i++) {
    if (SENTENCE_END.test(text[i])) { end = i; break; }
  }
  return text.slice(start, end);
}

/** 脱敏：手机号 / 身份证保留首尾，其余按比例遮盖 */
function mask(raw, kind) {
  const s = String(raw);
  if (s.length <= 4) return '*'.repeat(s.length);
  if (kind === 'phone') {
    return s.slice(0, 3) + '****' + s.slice(-4);
  }
  if (kind === 'idcard') {
    return s.slice(0, 4) + '*'.repeat(Math.max(0, s.length - 8)) + s.slice(-4);
  }
  if (kind === 'key') {
    return s.slice(0, 6) + '***' + s.slice(-4);
  }
  if (s.length <= 8) return s.slice(0, 2) + '***' + s.slice(-2);
  return s.slice(0, 4) + '*'.repeat(Math.min(12, s.length - 8)) + s.slice(-4);
}

/** 兜底脱敏：不依赖规则校验位，凡形似 18 位身份证 / 11 位手机号的数字串一律打码。
 *  用于摘要与 snippet——判定可以因校验位不合法而漏报，但落盘文本不允许泄露原文。 */
function scrubSensitiveDigits(s) {
  return String(s || '')
    .replace(/(?<!\d)(\d{4})\d{10}(\d{3}[\dXx])(?!\d)/g, '$1**********$2')
    .replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, '$1****$2');
}

/** Luhn 校验（银行卡） */
function luhnOk(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = '10X98765432';

/** 身份证 18 位：正则 + 校验位 + 出生日期合法性 */
function idCardOk(s) {
  if (!/^\d{17}[\dXx]$/.test(s)) return false;
  const y = Number(s.slice(6, 10));
  const m = Number(s.slice(10, 12));
  const d = Number(s.slice(12, 14));
  if (y < 1900 || y > new Date().getFullYear()) return false;
  if (m < 1 || m > 12) return false;
  if (d < 1 || d > 31) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (s.charCodeAt(i) - 48) * ID_WEIGHTS[i];
  return ID_CHECK[sum % 11] === s[17].toUpperCase();
}

function sha1(s) {
  return crypto.createHash('sha1').update(s).digest('hex');
}

/* ============================================================
 * 规则表
 *
 * 字段说明：
 *   group      A 极敏 / B 敏感 / C 中识别 / D 弱信号
 *   level      基准级别
 *   escalate   false 表示只记录、不参与定级（内网 IP）
 *   prefilter  字面量预筛，全不命中直接跳过
 *   cheap      定长粗扫正则，未命中直接跳过；用于挡住 32k 文本上的昂贵正则
 *   re         精确匹配
 *   validate   (raw, text, index) => boolean，做校验位 / 边界二次确认
 *   context    命中后要求同句出现这些词，否则丢弃
 *   contextLevel 有上下文时升到的级别（vin）
 *   coOccur    'strong' 表示同窗口内有 A/B 组命中才升到 levelUp
 *   maskKind   脱敏方式
 * ============================================================ */

const RULES = [
  /* ---------- A 组：极敏 ---------- */
  {
    id: 'priv-key',
    type: '私钥块',
    group: 'A',
    level: 3,
    prefilter: ['-----BEGIN'],
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    maskKind: 'key',
  },
  {
    id: 'cloud-ak',
    type: '云厂商密钥',
    group: 'A',
    level: 3,
    prefilter: ['AKIA', 'LTAI', 'AKID'],
    re: /(?:AKIA[0-9A-Z]{16}|LTAI[0-9A-Za-z]{12,20}|AKID[0-9A-Za-z]{32})/g,
    maskKind: 'key',
  },
  {
    id: 'api-key',
    type: 'API Key',
    group: 'A',
    level: 3,
    prefilter: ['sk-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'xox'],
    re: /(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{36,}|xox[baprs]-[A-Za-z0-9-]{10,})/g,
    maskKind: 'key',
  },
  {
    id: 'jwt',
    type: 'JWT',
    group: 'A',
    level: 3,
    prefilter: ['eyJ'],
    re: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    maskKind: 'key',
  },
  {
    id: 'conn-str',
    type: '数据库连接串',
    group: 'A',
    level: 3,
    prefilter: ['mysql://', 'postgres://', 'postgresql://', 'mongodb://', 'redis://'],
    re: /(?:mysql|postgres|postgresql|mongodb|redis):\/\/[^\s:@\/]{1,64}:[^\s@\/]{1,64}@/gi,
    maskKind: 'key',
  },
  {
    id: 'pwd-inline',
    type: '明文密码',
    group: 'A',
    level: 3,
    prefilter: ['密码', '口令', 'password', 'passwd', 'pwd', 'Password', 'PASSWORD'],
    // 只用 ASCII 可见字符，避免把后续中文标点一起吃进来
    re: /(?:密码|口令|password|passwd|pwd)\s*[:：=]\s*[!-~]{6,64}/gi,
    maskKind: 'key',
  },
  {
    id: 'idcard',
    type: '身份证号',
    group: 'A',
    level: 3,
    prefilter: null,
    cheap: /\d{17}[\dXx]/,
    re: /(?<!\d)\d{17}[\dXx](?!\d)/g,
    validate: (raw) => idCardOk(raw),
    maskKind: 'idcard',
    // 同句出现"姓名/我叫/户名"时给这条 hit 加 withName
    withName: true,
  },

  /* ---------- B 组：敏感 ---------- */
  {
    id: 'cn-mobile',
    type: '手机号',
    group: 'B',
    level: 2,
    prefilter: null,
    cheap: /\d{11}/,
    re: /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g,
    maskKind: 'phone',
  },
  {
    id: 'email',
    type: '邮箱',
    group: 'B',
    level: 2,
    prefilter: ['@'],
    re: /[A-Za-z0-9._%+-]{2,64}@[A-Za-z0-9.-]{2,120}\.[A-Za-z]{2,12}/g,
  },
  {
    id: 'bankcard',
    type: '银行卡号',
    group: 'B',
    level: 2,
    prefilter: null,
    cheap: /\d{16,19}/,
    re: /(?<!\d)\d{16,19}(?!\d)/g,
    validate: (raw) => luhnOk(raw),
  },
  {
    id: 'plate',
    type: '车牌号',
    group: 'B',
    level: 2,
    prefilter: null,
    cheap: /[\u4e00-\u9fa5][A-HJ-NP-Z]/,
    re: /[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-HJ-NP-Z][A-HJ-NP-Z0-9]{4}[A-HJ-NP-Z0-9挂学警港澳]/g,
    // 后 5 位至少含一位数字，挡掉"京AB1234"式的产品型号
    validate: (raw) => /\d/.test(raw.slice(2)),
  },
  {
    id: 'passport',
    type: '护照号',
    group: 'B',
    level: 2,
    prefilter: ['护照', 'passport', 'Passport', 'PASSPORT'],
    // 必须先有"护照"语境，否则纯编号一律不算
    context: ['护照', 'passport', 'Passport', 'PASSPORT'],
    re: /\b[EGDSPHegdsp]\d{8}\b/g,
    validate: (raw) => /^[EGDSPHegdsp]\d{8}$/.test(raw),
  },
  {
    id: 'gps',
    type: '地理坐标',
    group: 'B',
    level: 2,
    prefilter: null,
    cheap: /\d{1,3}\.\d{4,}/,
    re: /\d{1,3}\.\d{4,}\s*[,，]\s*\d{1,3}\.\d{4,}/g,
  },
  {
    id: 'url-token',
    type: 'URL 中的凭证',
    group: 'B',
    level: 2,
    prefilter: ['token=', 'access_token=', 'api_key=', 'apikey=', 'secret=', 'key='],
    re: /[?&](?:token|access_token|api_key|apikey|secret|key)=[A-Za-z0-9._~-]{16,200}/gi,
    maskKind: 'key',
  },
  {
    id: 'intranet-ip',
    type: '内网 IP',
    group: 'B',
    level: 1,
    // 只记录，不参与定级：家用网段在技术问答里出现频率太高
    escalate: false,
    prefilter: ['10.', '192.168.', '172.'],
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
  },

  /* ---------- C 组：中识别（自身双条件已足够，直接 L2） ---------- */
  {
    id: 'addr',
    type: '详细地址',
    group: 'C',
    level: 2,
    prefilter: ['省', '市', '区', '县', '路', '街', '巷', '号'],
    re: /[\u4e00-\u9fa5]{2,8}(?:省|市|区|县)[\u4e00-\u9fa5A-Za-z0-9 ]{2,30}(?:路|街|道|巷|大道)[\u4e00-\u9fa5A-Za-z0-9 ]{0,20}(?:号|栋|幢|单元|室)/g,
  },
  {
    id: 'medical',
    type: '病历/诊断',
    group: 'C',
    level: 2,
    prefilter: ['诊断', '病历', '化验', '处方', 'CT', '核磁', '病理', '复诊', '住院'],
    re: /(?:诊断|病历|化验单?|处方|CT|核磁|病理|复诊|住院)[^。！？\n]{0,20}(?:炎|癌|瘤|病|症|感染|骨折|结石|结节|高血压|糖尿病|综合征)/g,
  },
  {
    id: 'company',
    type: '机构名',
    group: 'C',
    level: 1,
    levelUp: 2,
    coOccur: 'strong',
    prefilter: ['有限公司', '集团', '研究院', '事务所', '银行', '医院', '学校', '大学'],
    re: /[\u4e00-\u9fa5]{2,20}(?:有限公司|集团|研究院|事务所|银行|医院|学校|大学)/g,
  },
  {
    id: 'staff-id',
    type: '工号/学号',
    group: 'C',
    level: 2,
    prefilter: ['工号', '学号', '员工编号', '职工号'],
    re: /(?:工号|学号|员工编号|职工号)\s*[:：]?\s*[A-Za-z0-9-]{4,20}/g,
  },

  /* ---------- D 组：弱信号 ---------- */
  {
    id: 'pii-keyword',
    type: '敏感词（无具体值）',
    group: 'D',
    level: 1,
    prefilter: ['身份证', '护照', '银行卡', '社保卡', '医保卡'],
    re: /(?:身份证|护照|银行卡|社保卡|医保卡)/g,
    // 附近 40 字内已有 6 位以上数字时，说明值已经给出，交给对应规则，不重复记
    validate: (raw, text, index) => !/\d{6,}/.test(text.slice(index, index + 40)),
  },
  {
    id: 'self-disclose',
    type: '自我披露',
    group: 'D',
    level: 1,
    prefilter: ['我住', '我叫', '我的电话', '我的手机', '我的身份证', '家住在'],
    re: /我(?:住|叫|的电话|的手机|的身份证)(?:是|在|：|:)?[^\n。！？]{2,20}/g,
  },
  {
    id: 'vin',
    type: '车架号',
    group: 'D',
    level: 1,
    levelUp: 2,
    prefilter: ['车架号', 'VIN', 'vin', 'Vin', '车辆识别'],
    context: ['车架号', 'VIN', 'vin', 'Vin', '车辆识别'],
    re: /\b[A-HJ-NPR-Z0-9]{17}\b/g,
  },
];

/* ============================================================
 * 会话重复检测
 * ============================================================ */

const seenMap = new Map();   // sessionKey -> { at, keys:Set }

function markRepeat(sessionKey, ruleId, raw) {
  if (!sessionKey) return false;
  const now = Date.now();
  let rec = seenMap.get(sessionKey);
  if (!rec || now - rec.at > REPEAT_TTL) {
    rec = { at: now, keys: new Set() };
    seenMap.set(sessionKey, rec);
    if (seenMap.size > REPEAT_MAX_SESSIONS) {
      const oldest = seenMap.keys().next().value;
      seenMap.delete(oldest);
    }
  }
  rec.at = now;

  // 只把原文的哈希存进内存，原文本身不留存
  const key = ruleId + ':' + sha1(raw).slice(0, 16);
  if (rec.keys.has(key)) return true;
  rec.keys.add(key);
  return false;
}

/** 供调用方生成会话指纹：只取第一条 user，避免 system 里日期变化导致漂移 */
function sessionKeyFor(firstUserText) {
  const t = String(firstUserText || '').trim().slice(0, 200);
  if (!t) return '';
  return sha1(t + '|' + t.length).slice(0, 16);
}

/* ============================================================
 * 单条规则匹配
 * ============================================================ */

function collect(rule, text, scope, out) {
  if (!text) return;

  if (rule.prefilter && !hasAny(text, rule.prefilter)) return;
  if (rule.cheap && !rule.cheap.test(text)) return;

  const re = new RegExp(rule.re.source, rule.re.flags);
  let m;
  let n = 0;

  while ((m = re.exec(text)) !== null) {
    const raw = m[0];
    if (!raw) { re.lastIndex++; continue; }

    if (rule.validate && !rule.validate(raw, text, m.index)) continue;

    let level = rule.level;
    if (rule.context) {
      const win = sentenceWindow(text, m.index, raw.length);
      if (!hasAny(win, rule.context)) continue;
      if (rule.levelUp) level = rule.levelUp;
    }

    const hit = {
      rule: rule.id,
      type: rule.type,
      group: rule.group,
      level,
      escalate: rule.escalate !== false,
      scope,
      index: m.index,
      raw,                                  // 内部字段，输出前删掉
      snippet: scrubSensitiveDigits(rule.maskKind ? mask(raw, rule.maskKind) : raw),
      repeat: false,
    };

    if (rule.withName) {
      const win = sentenceWindow(text, m.index, raw.length);
      hit.withName = /(?:姓名|名字|我叫|户名)\s*[:：]?\s*[\u4e00-\u9fa5]{2,4}/.test(win);
    }

    out.push(hit);
    if (++n >= MAX_PER_RULE) break;
    if (out.length >= MAX_HITS) break;
  }
}

/* ============================================================
 * 主入口
 * ============================================================ */

function detect(input) {
  const current = String((input && input.current) || '');
  const history = String((input && input.history) || '');
  const sessionKey = String((input && input.sessionKey) || '');

  const t0 = process.hrtime.bigint();

  // 超长时保留尾部：越靠近当前问题的内容越可能包含新信息
  const truncated = current.length > MAX_SCAN;
  const cur = truncated ? current.slice(current.length - MAX_SCAN) : current;

  const hits = [];

  // current：全部 22 条规则
  for (const rule of RULES) {
    collect(rule, cur, 'current', hits);
    if (hits.length >= MAX_HITS) break;
  }

  // history：只跑 A/B 组（强事实），C/D 组在历史里没有判定价值
  if (history && hits.length < MAX_HITS) {
    const his = history.length > MAX_SCAN ? history.slice(0, MAX_SCAN) : history;
    for (const rule of RULES) {
      if (rule.group !== 'A' && rule.group !== 'B') continue;
      collect(rule, his, 'history', hits);
      if (hits.length >= MAX_HITS) break;
    }
  }

  // 共现升级：机构名同窗口内有 A/B 命中才升到 2
  for (const h of hits) {
    if (h.group !== 'C' || h.level >= 2) continue;
    const rule = RULES.find((r) => r.id === h.rule);
    if (!rule || rule.coOccur !== 'strong') continue;
    const near = hits.some((o) => o !== h
      && o.scope === h.scope
      && o.escalate                        // 排除 escalate:false 的弱信号（如内网 IP），否则本地调试场景整条升 L2
      && (o.group === 'A' || o.group === 'B')
      && Math.abs(o.index - h.index) <= 120);
    if (near) h.level = rule.levelUp || 2;
  }

  // 定级
  let level = 0;
  for (const h of hits) {
    if (!h.escalate) continue;
    if (h.level > level) level = h.level;
  }

  // repeat 标记 + 输出清洗
  const publicHits = hits.map((h) => {
    const repeat = markRepeat(sessionKey, h.rule, h.raw);
    const o = {
      rule: h.rule,
      type: h.type,
      group: h.group,
      level: h.level,
      scope: h.scope,
      snippet: h.snippet,
      repeat,
    };
    if (h.withName) o.withName = true;
    return o;
  });

  const costMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const rules = [];
  for (const h of publicHits) {
    if (rules.indexOf(h.rule) < 0) rules.push(h.rule);
  }

  return {
    level,
    rules,
    hits: publicHits,
    costMs: Math.round(costMs * 100) / 100,
    scanned: cur.length + (history ? Math.min(history.length, MAX_SCAN) : 0),
    truncated,
  };
}

/**
 * 把文本里的敏感片段替换成掩码，用于「请求摘要」脱敏。
 * 默认只脱敏 A/B 组（真敏感：密钥/证件/手机/邮箱等）；
 * C/D 组（机构名/内网 IP/自我披露等弱信号）是公开或半公开信息，留摘要里不影响安全、也保可读性。
 * 返回脱敏后的文本；无命中则原样返回。
 */
function maskText(text, groups) {
  const t = String(text || '');
  if (!t) return '';
  const want = groups || ['A', 'B'];
  const repl = [];
  for (const rule of RULES) {
    if (want.indexOf(rule.group) < 0) continue;
    if (rule.prefilter && !hasAny(t, rule.prefilter)) continue;
    if (rule.cheap && !rule.cheap.test(t)) continue;
    const re = new RegExp(rule.re.source, rule.re.flags);
    let m;
    while ((m = re.exec(t)) !== null) {
      const raw = m[0];
      if (!raw) { re.lastIndex++; continue; }
      if (rule.validate && !rule.validate(raw, t, m.index)) continue;
      if (rule.context) {
        const win = sentenceWindow(t, m.index, raw.length);
        if (!hasAny(win, rule.context)) continue;
      }
      // 跳过与已收集区间重叠的命中，避免重复/错位替换
      let overlap = false;
      for (const r of repl) {
        if (r.index < m.index + raw.length && m.index < r.index + r.raw.length) { overlap = true; break; }
      }
      if (!overlap) repl.push({ index: m.index, raw, mask: mask(raw, rule.maskKind) });
      if (repl.length > 200) break;
    }
  }
  if (!repl.length) return scrubSensitiveDigits(t);
  repl.sort((a, b) => b.index - a.index);   // 从右往左替换，索引才不会错位
  let out = t;
  for (const r of repl) {
    out = out.slice(0, r.index) + r.mask + out.slice(r.index + r.raw.length);
  }
  return scrubSensitiveDigits(out);
}

module.exports = { detect, sessionKeyFor, maskText, RULES, mask };
