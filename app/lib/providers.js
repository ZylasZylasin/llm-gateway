'use strict';

const { requestJson, pick, pickFirst, toNum } = require('./http');
const { callApi } = require('./tcloud');

/**
 * 平台定义。
 *
 * 「延迟」标注统一在 freshness 数组中描述：
 *   level: realtime 秒级 | minutes 分钟级 | hourly 小时级 | daily 天级 | unknown 未知
 * 每个条目都要写清楚 scope（这一条说的是哪个数据），因为同一个平台里
 * 「余额」和「用量统计」的更新频率往往完全不一样。
 */

/**
 * OpenAI 兼容节点的通用探测：GET {base}/v1/models
 * 用于「本地 AI 通用节点」和「百川智能」这类没有公开余额接口的平台：
 * 至少能给出「是否在线 + 可用模型数量」；若网关额外暴露了额度字段，
 * 可用 balancePath 指定路径取出数值。
 */
async function openAiCompatResolve(cred, options = {}, label) {
  const base = String(options.baseUrl || cred.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('未配置节点地址');
  const key = String(cred.apiKey || '').trim();
  const headers = { Accept: 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;

  // 兼容两种填法：.../v1 或 ...（根地址），都拼出正确的 /v1/models
  const b = String(base).replace(/\/+$/, '');
  const modelsUrl = /\/v1$/.test(b) ? b + '/models' : b + '/v1/models';
  const res = await requestJson(modelsUrl, { method: 'GET', headers });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
  const data = res.data || {};
  const list = Array.isArray(data.data) ? data.data : (Array.isArray(data) ? data : []);
  const names = list.map((x) => (x && (x.id || x.name)) || '').filter(Boolean);

  const extra = [
    { label: (label || '节点') + '状态', value: '在线' },
    { label: '可用模型', value: names.length + ' 个' },
  ];
  if (names.length) extra.push({ label: '模型清单', value: names.slice(0, 5).join('、') + (names.length > 5 ? ' …' : '') });

  let remaining = null;
  let unit = null;
  if (options.balancePath) {
    const hit = pick(data, options.balancePath);
    remaining = toNum(hit);
    if (remaining == null) throw new Error('按额度字段路径「' + options.balancePath + '」未取到数值，请检查字段名');
    unit = 'CREDIT';
  } else {
    extra.push({ label: '额度', value: '官方无余额接口，可用下方估算或在控制台查看' });
  }

  return { unit, remaining, extra, raw: data, available: true };
}

/** token 数按中文习惯缩写，避免「4500000 tokens」把卡片撑破 */
function fmtTok(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
  if (v >= 1e4) return (v / 1e4).toFixed(v >= 1e6 ? 0 : 1) + ' 万';
  return String(Math.round(v));
}

/**
 * 通用「模型列表探活」：GET 一个返回 {data:[...]}、{models:[...]} 或 [...] 的地址。
 * 只读、不消耗 token；只说明 Key 是否有效与可用模型数，不声称余额。
 */
async function probeModelsList(url, headers, label) {
  const res = await requestJson(url, { method: 'GET', headers });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
  const data = res.data || {};
  const list = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : (Array.isArray(data) ? data : []));
  const names = list.map((x) => (x && (x.id || x.name || x.model)) || '').filter(Boolean);
  const extra = [
    { label: (label || '节点') + '状态', value: '在线' },
    { label: '可用模型', value: names.length + ' 个' },
  ];
  if (names.length) extra.push({ label: '模型清单', value: names.slice(0, 5).join('、') + (names.length > 5 ? ' …' : '') });
  extra.push({ label: '额度', value: '官方无普通 Key 可用的余额接口，请到控制台查看' });
  return { unit: null, remaining: null, extra, raw: data, available: true };
}

const CUSTOM_PROVIDER = {
  id: 'custom',
  name: '自定义接口',
  vendor: '通用',
  color: '#8b8fa3',
  icon: '⚙',
  kind: 'custom',
  freshness: [{ scope: '取决于你填的接口', level: 'unknown', note: '由目标接口决定' }],
  docs: '',
  notes: '任意能返回 JSON 的余额/用量接口都能接进来：填 URL、请求头、再用点分路径指出剩下多少额度在哪。',
  fields: [
    { key: 'url', label: '接口地址', type: 'text', placeholder: 'https://example.com/api/balance', required: true },
    { key: 'method', label: '请求方法', type: 'select', value: 'GET', options: ['GET', 'POST'] },
    {
      key: 'headers',
      label: '请求头',
      type: 'textarea',
      placeholder: 'Authorization: Bearer {{token}}\nContent-Type: application/json',
      hint: '每行一条，{{token}} 会替换成下面填的密钥',
    },
    { key: 'token', label: '密钥 / Token', type: 'password', placeholder: '留空则不替换 {{token}}' },
    { key: 'body', label: '请求体（POST 可选）', type: 'textarea', placeholder: '{}' },
    { key: 'balancePath', label: '剩余额度字段路径', type: 'text', placeholder: 'data.balance', required: true },
    { key: 'totalPath', label: '总额度字段路径（可选）', type: 'text', placeholder: 'data.total' },
    { key: 'usedPath', label: '已用额度字段路径（可选）', type: 'text', placeholder: 'data.used' },
    { key: 'unit', label: '单位', type: 'select', value: 'CNY', options: ['CNY', 'USD', 'TOKEN', 'CREDIT', 'PERCENT'] },
    { key: 'divisor', label: '数值除数（可选）', type: 'text', placeholder: '如接口以「分」为单位就填 100' },
  ],
};

const PROVIDERS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: '深度求索',
    color: '#4d6bfe',
    icon: 'DS',
    kind: 'bearer',
    modelsHint: 'deepseek-flash / deepseek-v4-pro',
    docs: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
    consoleUrl: 'https://platform.deepseek.com/usage',
    consoleLabel: '控制台 · 用量与余额',
    notes:
      '官方提供的余额接口，跟着网关实时扣减走，是本项目里最准的一条数据。' +
      '（当前在售模型为 deepseek-flash / deepseek-v4-pro；deepseek-chat、deepseek-reasoner 已于 2026-07-24 停用，deepseek-v4-flash 仍兼容但已指向 V4.1-Flash。）',
    freshness: [
      { scope: '余额', level: 'realtime', note: '实时，秒级更新' },
      { scope: '今日 / 近 7 日消耗', level: 'unknown', note: '平台不提供，由本面板按本地快照差值推算' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: 'sk-xxxxxxxx', required: true },
    ],
    // 用中转 Key 调不了官方余额接口时，仍可按「基准余额 − 网关消耗 × 单价」估算
    // （熔断靠这个兜底；不填基准就不估算，不会凭空造数）
    estimate: { unit: 'CNY', prefixes: ['deepseek'] },
    resolve: async (cred) => {
      const res = await requestJson('https://api.deepseek.com/user/balance', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + cred.apiKey, Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
      }
      const data = res.data || {};
      if (data.error) throw new Error(data.error.message || '接口返回错误');

      const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];
      const cny = infos.find((x) => String(x.currency).toUpperCase() === 'CNY') || infos[0] || {};
      const remaining = toNum(cny.total_balance);
      const granted = toNum(cny.granted_balance);
      const topped = toNum(cny.topped_up_balance);

      return {
        unit: (cny.currency || 'CNY').toUpperCase(),
        remaining,
        granted,
        topped,
        breakdown: [
          { label: '充值余额', value: topped },
          { label: '赠送余额', value: granted },
        ].filter((x) => x.value != null),
        extra: [
          { label: '账户状态', value: data.is_available ? '可用' : '不可用（余额不足或已停服）' },
        ],
        available: !!data.is_available,
        raw: data,
      };
    },
  },

  {
    id: 'zhipu',
    name: '智谱 GLM',
    vendor: '智谱 AI · bigmodel.cn',
    color: '#22c1a4',
    icon: 'GLM',
    kind: 'bearer',
    modelsHint: 'glm-5.3 / glm-5.3-flash / glm-5v-turbo',
    docs: 'https://docs.bigmodel.cn/cn/guide/start/quick-start',
    consoleUrl: (o) => (o && o.host === 'intl' ? 'https://z.ai/' : 'https://bigmodel.cn/finance/overview'),
    consoleLabel: '控制台 · 财务概览',
    notes:
      '同时读两个官方接口：账户余额（api/biz/model/balance）与配额余量（api/monitor/usage/quota/limit，即控制台正在用的那个）。' +
      '前者是控制台同源的数值，官方没有承诺更新频率；后者是 Coding Plan / 订阅套餐的窗口配额百分比。',
    freshness: [
      { scope: '账户余额', level: 'minutes', note: '约 1 分钟内（控制台同源，官方未公布精确延迟）' },
      { scope: '窗口配额百分比', level: 'realtime', note: '实时，与控制台同步，误差通常在秒级' },
      { scope: '今日 / 近 7 日消耗', level: 'unknown', note: '由本面板按本地快照差值推算' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: '直接粘贴控制台里的 key，不要带 Bearer', required: true },
      {
        key: 'host',
        label: '接口区域',
        type: 'select',
        value: 'auto',
        options: [
          { value: 'auto', label: '自动探测（国内 / 国际都试）' },
          { value: 'cn', label: '国内 open.bigmodel.cn' },
          { value: 'intl', label: '国际 api.z.ai' },
        ],
        hint: 'GLM-5.3 的 Coding Plan Key 多为国际版，自动探测失败时手动选「国际」',
      },
      {
        key: 'balancePath',
        label: '余额字段路径（可选）',
        type: 'text',
        placeholder: '留空则自动探测',
        hint: '若接口返回值变了，在这里手动指定，例如 data.availableBalance',
      },
      {
        key: 'enableBalance',
        label: '查询账户余额',
        type: 'select',
        value: 'yes',
        options: [
          { value: 'yes', label: '开启' },
          { value: 'no', label: '关闭（只看套餐配额）' },
        ],
      },
    ],
    resolve: async (cred, options = {}) => {
      const key = String(cred.apiKey || '').replace(/^Bearer\s+/i, '').trim();
      const headers = { Authorization: key, 'Content-Type': 'application/json' };

      // 国内 / 国际两套 host 都要能查：GLM-5.3 的 Coding Plan Key 常见于 api.z.ai。
      const hostChoice = options.host || 'auto';
      const hosts = hostChoice === 'cn' ? ['open.bigmodel.cn']
        : hostChoice === 'intl' ? ['api.z.ai']
        : ['open.bigmodel.cn', 'api.z.ai'];

      // 依次请求多个 URL，返回第一个 success 且带 data 的响应（容错跨 host / 跨老新端点）。
      async function firstSuccess(urls) {
        let lastErr = null;
        for (const url of urls) {
          try {
            const res = await requestJson(url, { method: 'GET', headers });
            const body = res.data || {};
            if (body.success && body.data) return { ok: true, body, base: url, status: res.status };
            // success===false 也要记下 msg（如「当前用户不存在 coding plan」）
            lastErr = (body.msg || body.message || ('HTTP ' + res.status));
          } catch (e) {
            lastErr = e.message;
          }
        }
        return { ok: false, error: lastErr };
      }

      // ---- 1) 配额窗口（官方 monitor 接口，结构与控制台一致） ----
      let quotas = [];
      let level = null;
      let quotaRaw = null;
      let quotaError = null;
      let quotaHost = null;
      const q = await firstSuccess(hosts.map((h) => 'https://' + h + '/api/monitor/usage/quota/limit'));
      if (q.ok) {
        quotaHost = q.base;
        quotaRaw = q.body;
        const body = q.body.data || {};
        level = body.level || null;
        const limits = Array.isArray(body.limits) ? body.limits : [];
        const tokens = limits.filter((l) => l.type === 'TOKENS_LIMIT');
        tokens.sort((a, b) => (a.nextResetTime || 0) - (b.nextResetTime || 0));
        tokens.forEach((l, i) => {
          const pct = toNum(l.percentage);
          quotas.push({
            label: tokens.length > 1
              ? (i === 0 ? '5 小时窗口额度' : '周窗口额度')
              : (i === 0 ? '当前窗口额度' : '后续窗口额度'),
            usedPercent: pct,
            remainPercent: pct == null ? null : Math.max(0, 100 - pct),
            resetAt: l.nextResetTime || null,
            raw: l,
          });
        });
        const timeLimit = limits.find((l) => l.type === 'TIME_LIMIT');
        if (timeLimit) {
          const total = toNum(timeLimit.usage);
          const used = toNum(timeLimit.currentValue);
          quotas.push({
            label: 'MCP / 月度调用次数',
            usedPercent: toNum(timeLimit.percentage),
            remainPercent: toNum(timeLimit.percentage) == null ? null : Math.max(0, 100 - toNum(timeLimit.percentage)),
            used: used,
            total: total,
            unit: '次',
            resetAt: timeLimit.nextResetTime || null,
            raw: timeLimit,
          });
        }
      } else {
        quotaError = q.error || '配额接口未返回有效数据（可能未订阅 Coding Plan 套餐）';
      }

      // ---- 2) 账户余额 ----
      // 老端点 /api/biz/model/balance 已对 GLM-5.3 类 Key 返回 404，
      // 新端点为 /api/biz/account/query-customer-account-report（两个 host 都试）。
      let remaining = null;
      let unit = 'CNY';
      let balanceRaw = null;
      let balanceError = null;
      let balanceHost = null;
      if ((options.enableBalance || 'yes') !== 'no') {
        const balUrls = [];
        hosts.forEach((h) => {
          balUrls.push('https://' + h + '/api/biz/account/query-customer-account-report');
          balUrls.push('https://' + h + '/api/biz/model/balance');
        });
        const b = await firstSuccess(balUrls);
        if (b.ok) {
          balanceHost = b.base;
          balanceRaw = b.body;
          const data = b.body.data || b.body;
          const candidates = [
            options.balancePath,
            'data.availableBalance',
            'data.balance',
            'data.accountBalance',
            'data.cashBalance',
            'data.amount',
            'availableBalance',
            'balance',
            'accountBalance',
            'cashBalance',
            'amount',
          ].filter(Boolean);
          const hit = pickFirst(data, candidates) || pickFirst(b.body, candidates);
          if (hit) {
            remaining = toNum(hit.value);
            if (remaining == null) {
              balanceError = '余额字段解析成数值失败，请在「查看原始响应」里确认字段名';
            }
          } else {
            balanceError = '未能在响应中定位余额字段，请在「查看原始响应」后用「余额字段路径」手动指定';
          }
          unit = String(pick(data, 'currency') || pick(b.body, 'currency') || 'CNY').toUpperCase();
        } else if (b.error) {
          balanceError = b.error;
        }
      } else {
        balanceError = 'skipped';
      }

      const extras = [];
      if (level) extras.push({ label: '套餐等级', value: String(level).toUpperCase() });
      const usedHost = quotaHost || balanceHost;
      if (usedHost) extras.push({ label: '查询主机', value: String(usedHost).replace('https://', '') });
      if (quotaError) extras.push({ label: '配额接口', value: quotaError });
      // 有配额但无账户余额（Coding Plan 订阅型）属正常情况，不再报「余额接口」错误以免误导
      if (balanceError && balanceError !== 'skipped' && !(quotas.length && remaining == null)) extras.push({ label: '余额接口', value: balanceError });

      return {
        unit,
        remaining,
        // 会员套餐型额度没有余额概念时，用配额条呈现即可
        quotas,
        extra: extras,
        raw: { balance: balanceRaw, quota: quotaRaw },
        available: true,
      };
    },
  },

  {
    id: 'tokenhub',
    name: '腾讯云 TokenHub（混元 HY 系列）',
    vendor: '腾讯云',
    color: '#0e7cf6',
    icon: 'TX',
    kind: 'tcloud',
    modelsHint: 'hy4-preview / hunyuan 系列',
    docs: 'https://cloud.tencent.com/document/product/1823/132289',
    consoleUrl: 'https://console.cloud.tencent.com/hunyuan',
    consoleLabel: '控制台 · 用量与套餐',
    notes:
      'hy4-preview 的推理端点没有余额接口，只能走腾讯云控制面 API：' +
      '用腾讯云账号的 SecretId/SecretKey 查账户余额 + TokenHub 用量排行（DescribeUsageRankList）。' +
      '需要先给子账号授权 QcloudTokenHubReadOnlyAccess 一类的只读策略。',
    freshness: [
      { scope: '账户余额', level: 'realtime', note: '实时查询；但刚刚发生的调用结算到账会有几分钟延迟' },
      { scope: 'Token 用量统计', level: 'minutes', note: '约 1~5 分钟延迟（腾讯云监控聚合口径）' },
      { scope: '今日 / 近 7 日消耗', level: 'minutes', note: '直接取自接口，同样约 1~5 分钟延迟' },
    ],
    fields: [
      { key: 'secretId', label: 'SecretId', type: 'password', required: true },
      { key: 'secretKey', label: 'SecretKey', type: 'password', required: true },
      { key: 'region', label: '地域', type: 'text', value: 'ap-guangzhou', placeholder: 'ap-guangzhou' },
      {
        key: 'apiKeyId',
        label: 'API Key ID（可选）',
        type: 'text',
        placeholder: 'ak-xxxxxxxx，填了就只统计这一个 Key',
        hint: '不填则统计整个账号下的用量',
      },
      {
        key: 'enableBalance',
        label: '查询云账户余额',
        type: 'select',
        value: 'yes',
        options: [
          { value: 'yes', label: '开启（调用计费 DescribeAccountBalance）' },
          { value: 'no', label: '关闭（只看 Token 用量）' },
        ],
      },
    ],
    resolve: async (cred, options = {}) => {
      // region / apiKeyId 在表单里属于普通文本项，可能落在 options 而不是 credential，二者都读
      const region = options.region || cred.region || 'ap-guangzhou';
      const now = Date.now();
      const tzOffset = '+08:00'; // 腾讯云用量按北京时间分桶，这里简化处理
      const fmt = (ms) => new Date(ms).toISOString().slice(0, 19) + tzOffset;

      const todayStart = (() => {
        const d = new Date(now + 8 * 3600 * 1000);
        d.setUTCHours(0, 0, 0, 0);
        return d.getTime() - 8 * 3600 * 1000;
      })();

      const result = {
        unit: 'CNY',
        remaining: null,
        usage: null,
        topModels: [],
        extra: [],
        raw: {},
        available: true,
      };

      // ---- 1) 云账户余额（billing） ----
      if ((options.enableBalance || 'yes') !== 'no') {
        try {
          const bal = await callApi({
            secretId: cred.secretId,
            secretKey: cred.secretKey,
            service: 'billing',
            version: '2018-07-09',
            region,
            action: 'DescribeAccountBalance',
            payload: {},
          });
          // DescribeAccountBalance 的金额单位为「分」
          const cents = toNum(bal.response.Balance);
          result.remaining = cents == null ? null : cents / 100;
          result.raw.billing = bal.response;
        } catch (e) {
          result.extra.push({ label: '账户余额', value: '读取失败：' + e.message });
        }
      }

      // ---- 2) TokenHub 用量排行 ----
      const target = String(options.apiKeyId || cred.apiKeyId || '').trim();
      const windowList = [
        { key: 'today', start: todayStart, period: 300, label: '今日' },
        { key: 'week', start: now - 7 * 86400000, period: 3600, label: '近 7 日' },
      ];

      const usage = {};
      let lastRank = null;
      try {
        for (const w of windowList) {
          const payload = {
            Dimension: 'model',
            StartTime: fmt(w.start),
            EndTime: fmt(now),
            Period: w.period,
            MetricType: 'tokens',
            ShowAll: false,
          };
          if (target && target.startsWith('ak-')) {
            payload.Dimension = 'apikey';
            payload.Target = target;
          }          const r = await callApi({
            secretId: cred.secretId,
            secretKey: cred.secretKey,
            service: 'tokenhub',
            version: '2026-03-22',
            region,
            action: 'DescribeUsageRankList',
            payload,
          });
          const stats = (r.response && r.response.TotalStats) || {};
          usage[w.key] = {
            total: toNum(stats.TotalToken) || 0,
            input: toNum(stats.InputTotalToken) || 0,
            output: toNum(stats.OutputTotalToken) || 0,
            cache: toNum(stats.CacheTotalToken) || 0,
          };
          lastRank = r.response;
        }
        result.usage = { today: usage.today.total, week: usage.week.total, unit: 'token' };
        if (lastRank && Array.isArray(lastRank.TopList)) {
          result.topModels = lastRank.TopList.map((it) => ({
            name: it.Name || it.ItemId || 'unknown',
            total: toNum((it.Stats || {}).TotalToken) || 0,
          })).slice(0, 6);
        }
        result.raw.usage = lastRank;
      } catch (e) {
        result.extra.push({ label: '用量统计', value: '读取失败：' + e.message });
      }

      if (usage.today) {
        result.extra.push({
          label: '今日 Token',
          value: (usage.today.total.toLocaleString('zh-CN')) +
            '（输入 ' + usage.today.input.toLocaleString('zh-CN') +
            ' / 输出 ' + usage.today.output.toLocaleString('zh-CN') + '）',
        });
      }
      if (usage.week) {
        result.extra.push({ label: '近 7 日 Token', value: usage.week.total.toLocaleString('zh-CN') });
      }
      if (target && !target.startsWith('ak-')) {
        result.extra.push({ label: '提示', value: 'API Key ID 应以 ak- 开头，当前已忽略，改为统计整个账号' });
      }

      return result;
    },
  },

  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    vendor: '硅基流动',
    color: '#7b5cff',
    icon: 'SF',
    kind: 'bearer',
    modelsHint: 'DeepSeek-V4 / GLM-5.3 / Qwen3.7 / Kimi-K3 等托管模型',
    docs: 'https://docs.siliconflow.com/cn/api-reference/userinfo/get-user-info',
    consoleUrl: 'https://cloud.siliconflow.cn/account/overview',
    consoleLabel: '控制台 · 账户总览',
    notes: '官方 GET /v1/user/info，返回总余额与充值/赠送分项。国际站单位为美元。',
    freshness: [
      { scope: '余额', level: 'realtime', note: '实时，秒级更新' },
      { scope: '今日 / 近 7 日消耗', level: 'unknown', note: '由本面板按本地快照差值推算' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', required: true },
      {
        key: 'site',
        label: '站点',
        type: 'select',
        value: 'cn',
        options: [
          { value: 'cn', label: '国内站（人民币）' },
          { value: 'intl', label: '国际站（美元）' },
        ],
      },
    ],
    resolve: async (cred, options = {}) => {
      const base = options.site === 'intl' ? 'https://api.siliconflow.com' : 'https://api.siliconflow.cn';
      const res = await requestJson(base + '/v1/user/info', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + cred.apiKey, 'Content-Type': 'application/json' },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
      const data = res.data || {};
      if (data.status === false || !data.data) throw new Error(data.message || '查询失败');
      const d = data.data;
      return {
        unit: options.site === 'intl' ? 'USD' : 'CNY',
        remaining: toNum(d.totalBalance),
        breakdown: [
          { label: '充值余额', value: toNum(d.chargeBalance) },
          { label: '赠送余额', value: toNum(d.balance) },
        ].filter((x) => x.value != null),
        extra: [{ label: '账户状态', value: d.status === 'normal' ? '正常' : String(d.status || '未知') }],
        raw: data,
        available: true,
      };
    },
  },

  {
    id: 'moonshot',
    name: 'Moonshot Kimi',
    vendor: '月之暗面',
    color: '#2f3542',
    icon: 'MS',
    kind: 'bearer',
    modelsHint: 'kimi-k3.1-pro / kimi-k2.7-code',
    docs: 'https://platform.moonshot.cn/docs/guide/agent-support',
    consoleUrl: (o) => (o && o.site === 'intl'
      ? 'https://platform.moonshot.ai/console/info'
      : 'https://platform.moonshot.cn/console/info'),
    consoleLabel: '控制台 · 账户余额',
    notes: '官方 GET /v1/users/me/balance，返回可用余额（可能同时含 vip_balance）。',
    freshness: [
      { scope: '余额', level: 'realtime', note: '实时，秒级更新' },
      { scope: '今日 / 近 7 日消耗', level: 'unknown', note: '由本面板按本地快照差值推算' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', required: true },
      {
        key: 'site',
        label: '站点',
        type: 'select',
        value: 'cn',
        options: [
          { value: 'cn', label: '国内 platform.moonshot.cn' },
          { value: 'intl', label: '国际 platform.moonshot.ai' },
        ],
      },
    ],
    resolve: async (cred, options = {}) => {
      const base = options.site === 'intl' ? 'https://api.moonshot.ai' : 'https://api.moonshot.cn';
      const res = await requestJson(base + '/v1/users/me/balance', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + cred.apiKey },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
      const data = res.data || {};
      const d = data.data || {};
      return {
        unit: 'CNY',
        remaining: toNum(d.available_balance != null ? d.available_balance : d.balance),
        extra: d.vip_balance != null ? [{ label: 'VIP 余额', value: toNum(d.vip_balance) }] : [],
        raw: data,
        available: true,
      };
    },
  },

  {
    id: 'stepfun',
    name: '阶跃星辰 StepFun',
    vendor: '阶跃星辰',
    color: '#e1568c',
    icon: 'ST',
    kind: 'bearer',
    modelsHint: 'step-3.7-flash / step-5-preview',
    docs: 'https://platform.stepfun.com/docs',
    consoleUrl: 'https://platform.stepfun.com/account',
    consoleLabel: '控制台 · 账户总览',
    freshness: [
      { scope: '余额', level: 'realtime', note: '实时，秒级更新' },
      { scope: '今日 / 近 7 日消耗', level: 'unknown', note: '由本面板按本地快照差值推算' },
    ],
    fields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
    resolve: async (cred) => {
      const res = await requestJson('https://api.stepfun.com/v1/accounts', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + cred.apiKey },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
      const d = res.data || {};
      return {
        unit: 'CNY',
        remaining: toNum(d.balance),
        extra: d.type ? [{ label: '账户类型', value: String(d.type) }] : [],
        raw: d,
        available: true,
      };
    },
  },

  {
    id: 'novita',
    name: 'Novita AI',
    vendor: 'Novita',
    color: '#1f9d55',
    icon: 'NV',
    kind: 'bearer',
    docs: 'https://novita.ai/docs',
    consoleUrl: 'https://novita.ai/dashboard',
    consoleLabel: '控制台 · 余额',
    freshness: [
      { scope: '余额', level: 'realtime', note: '实时，秒级更新' },
      { scope: '今日 / 近 7 日消耗', level: 'unknown', note: '由本面板按本地快照差值推算' },
    ],
    fields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
    resolve: async (cred) => {
      const res = await requestJson('https://api.novita.ai/v3/user/balance', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + cred.apiKey },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
      const d = res.data || {};
      // Novita 以 0.0001 美元为单位上报
      return {
        unit: 'USD',
        remaining: toNum(d.availableBalance) == null ? null : toNum(d.availableBalance) / 10000,
        raw: d,
        available: true,
      };
    },
  },

  {
    id: 'openrouter',
    name: 'OpenRouter',
    vendor: 'OpenRouter',
    color: '#7c3aed',
    icon: 'OR',
    kind: 'bearer',
    modelsHint: '含 tencent/hy4-preview 等聚合模型',
    docs: 'https://openrouter.ai/docs/api-reference/credits',
    consoleUrl: 'https://openrouter.ai/credits',
    consoleLabel: '控制台 · Credits',
    freshness: [
      { scope: '余额 / 累计消耗', level: 'minutes', note: '约 1 分钟内更新（官方 credits 接口存在短暂滞后）' },
    ],
    fields: [{ key: 'apiKey', label: 'API Key', type: 'password', placeholder: 'sk-or-v1-...', required: true }],
    resolve: async (cred) => {
      const res = await requestJson('https://openrouter.ai/api/v1/credits', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + cred.apiKey },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
      const data = res.data || {};
      const d = data.data || {};
      const total = toNum(d.total_credits);
      const used = toNum(d.total_usage);
      return {
        unit: 'USD',
        remaining: total != null && used != null ? Math.max(0, total - used) : null,
        total,
        used,
        extra: [
          { label: '累计充值', value: total },
          { label: '累计消耗', value: used },
        ],
        raw: data,
        available: true,
      };
    },
  },

  {
    id: 'baichuan',
    name: '百川智能',
    vendor: '百川智能',
    color: '#5B8FF9',
    icon: 'BC',
    kind: 'bearer',
    modelsHint: 'Baichuan4-Turbo / Baichuan4-Air / Baichuan-M4',
    docs: 'https://platform.baichuan-ai.com/docs/guide',
    consoleUrl: 'https://platform.baichuan-ai.com/console',
    consoleLabel: '控制台 · 余额与账单',
    estimate: { unit: 'CNY', prefixes: ['Baichuan'] },
    notes:
      '官方未提供公开的余额接口（实测 /v1/billing/usage 与 /v1/user/balance 均返回 404），' +
      '余额需在控制台「账户充值 / 账单明细」查看。本条目通过 OpenAI 兼容的 /v1/models ' +
      '实时检测账号是否可用、列出可调用模型；若你有自建网关暴露了额度，可用「额度字段路径」指定。' +
      '未填「额度字段路径」时，可按下方「估算」三项（基准余额 + 输入/输出单价）由网关消耗推算，' +
      '结果会明确标注为估算值。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /v1/models' },
      { scope: '余额', level: 'unknown', note: '官方无公开接口，仅在控制台可见' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: 'sk-xxxxxxxx', required: true },
      {
        key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://api.baichuan-ai.com/v1',
        placeholder: 'https://api.baichuan-ai.com/v1',
      },
      {
        key: 'balancePath', label: '额度字段路径（可选）', type: 'text',
        placeholder: '留空则只显示在线状态与模型数',
      },
      {
        key: 'estBase', label: '【估算】基准余额（元）', type: 'text',
        placeholder: '如 50，从控制台抄当前余额',
        hint: '填了才会显示估算余额；每次充值或对账后可改成新的余额，基准时间会自动记为保存时刻。',
      },
      {
        key: 'estPriceIn', label: '【估算】输入单价（元/百万 token）', type: 'text',
        placeholder: '如 12',
        hint: '按你实际调用的模型在控制台价目表里查，填错只影响估算，不影响真实扣费。',
      },
      {
        key: 'estPriceOut', label: '【估算】输出单价（元/百万 token）', type: 'text',
        placeholder: '如 12',
      },
      {
        key: 'estModels', label: '【估算】统计的模型前缀', type: 'text', value: 'Baichuan',
        hint: '逗号分隔，只累加这些前缀的模型消耗；留空表示全部模型。',
      },
    ],
    resolve: async (cred, options = {}) => {
      // 从上游导入的账号只存了 Key，没有 baseUrl；补官方默认地址，
      // 否则会报「未配置节点地址」
      const opts = Object.assign({}, options);
      if (!opts.baseUrl) opts.baseUrl = 'https://api.baichuan-ai.com/v1';
      return openAiCompatResolve(cred, opts, '百川');
    },
  },

  {
    id: 'minimax',
    name: 'MiniMax（稀宇科技）',
    vendor: 'MiniMax',
    color: '#FF6B3D',
    icon: 'MM',
    kind: 'bearer',
    modelsHint: 'MiniMax-M3.1-Flash / MiniMax-M3 / MiniMax-M2.7 / MiniMax-M2.5',
    docs: 'https://platform.minimaxi.com/document',
    consoleUrl: 'https://platform.minimaxi.com/',
    consoleLabel: '开放平台 · 配额与账单',
    estimate: { unit: 'CNY', prefixes: ['MiniMax'] },
    notes:
      '域名分两套、账号与计费完全独立：国内站 https://api.minimaxi.com/v1，国际站 https://api.minimax.io/v1，' +
      '填错一个字母就是 401。Key 也分两种——按量付费 Key 与 Token Plan 订阅 Key。' +
      '订阅 Key 能直读 /v1/token_plan/remains（5 小时滚动窗口 + 周窗口，返回的是 token 额度，不是钱），' +
      '面板会显示「剩余 tokens / 窗口总量」；按量付费 Key 调这个接口会 401，面板自动降级成「在线 + 模型数」，' +
      '想看余额请在下方填估算三项（基准余额 + 输入/输出单价），结果会明确标注为估算值。' +
      '另外 MiniMax 的思考默认开启，M3.1-Flash 关不掉（只能调 reasoning_effort），' +
      '客户端要能显示 reasoning_content，否则会像「没有输出」。',
    freshness: [
      { scope: 'Token Plan 配额（5h 滚动 / 周窗口）', level: 'realtime', note: '订阅 Key 直连 /v1/token_plan/remains' },
      { scope: '按量付费余额', level: 'unknown', note: '官方无公开接口，仅控制台可见' },
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '直连 /v1/models' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: '按量付费 Key 或 Token Plan 订阅 Key', required: true },
      {
        key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://api.minimaxi.com/v1',
        placeholder: 'https://api.minimaxi.com/v1',
        hint: '国内站用 api.minimaxi.com，国际站换成 api.minimax.io；两边账号与计费不互通。',
      },
      {
        key: 'balancePath', label: '额度字段路径（可选）', type: 'text',
        placeholder: '自建网关暴露额度时填，如 data.quota',
      },
    ],
    resolve: async (cred, options = {}) => {
      const opts = Object.assign({}, options);
      const base = String(opts.baseUrl || cred.baseUrl || 'https://api.minimaxi.com/v1').replace(/\/+$/, '');
      opts.baseUrl = base;
      const key = String(cred.apiKey || '').trim();
      const headers = { Accept: 'application/json' };
      if (key) headers.Authorization = 'Bearer ' + key;

      // ① Token Plan 订阅 Key：/v1/token_plan/remains
      //    返回 5h 滚动窗口与周窗口的 token 额度；按量付费 Key 这里是 401/403，
      //    属于「预期内」，静默降级到 ②，不能当故障报给用户。
      try {
        const res = await requestJson(base + '/token_plan/remains', { method: 'GET', headers });
        const body = res.data || {};
        const code = toNum(pick(body, 'base_resp.status_code'));
        const d = body.data || body;
        const total = toNum(d.current_interval_total_count);
        const used = toNum(d.current_interval_usage_count);
        if (res.ok && (code == null || code === 0) && total != null && used != null && total > 0) {
          const remaining = Math.max(0, total - used);
          const weekTotal = toNum(d.current_weekly_total_count);
          const weekUsed = toNum(d.current_weekly_usage_count);
          const extra = [
            { label: 'Token Plan', value: '5 小时窗口剩余 ' + fmtTok(remaining) + ' / ' + fmtTok(total) },
          ];
          if (weekTotal != null && weekUsed != null) {
            extra.push({ label: '本周已用', value: fmtTok(weekUsed) + ' / ' + fmtTok(weekTotal) });
          }
          const reset = d.current_interval_reset_time;
          if (reset) extra.push({ label: '窗口重置', value: String(reset) });
          extra.push({ label: '口径', value: '订阅额度按 token 计，不参与金额熔断' });
          return {
            unit: 'TOKEN',
            remaining,
            total,
            used,
            available: true,
            extra,
            raw: body,
          };
        }
      } catch (e) {
        /* 按量付费 Key 或网络抖动：走下面的探测 */
      }

      // ② 按量付费 / 普通 API Key：只探在线与模型数，余额交给估算
      const r = await openAiCompatResolve(cred, opts, 'MiniMax');
      r.extra = (r.extra || []).concat([
        { label: 'Token Plan', value: '该 Key 读不到配额（按量付费 Key 无 /token_plan/remains 权限）' },
      ]);
      return r;
    },
  },

  {
    id: 'localai',
    name: '本地 AI 通用节点',
    vendor: 'OpenAI 兼容',
    color: '#8B8FA3',
    icon: 'LA',
    kind: 'bearer',
    modelsHint: 'Ollama / vLLM / LM Studio / 任意 OpenAI 兼容端点',
    docs: '',
    notes:
      '通过标准 GET {节点地址}/v1/models 探测节点是否在线并列出可用模型。' +
      '本地部署通常不涉及计费；若你的网关（如 One-API / New-API）额外暴露了额度，' +
      '可用「额度字段路径」指定，例如 data.quota。',
    freshness: [
      { scope: '在线状态 / 模型数', level: 'realtime', note: '实时探测' },
      { scope: '额度', level: 'unknown', note: '取决于你的网关是否提供' },
    ],
    fields: [
      {
        key: 'baseUrl', label: '节点地址', type: 'text', value: 'http://127.0.0.1:11434/v1',
        placeholder: 'http://127.0.0.1:11434/v1（Ollama）或 http://ip:8000/v1（vLLM）', required: true,
      },
      { key: 'apiKey', label: 'API Key（可选）', type: 'password', placeholder: '本地部署通常留空' },
      {
        key: 'balancePath', label: '额度字段路径（可选）', type: 'text',
        placeholder: '如 data.quota / data.balance',
      },
    ],
    resolve: async (cred, options = {}) => openAiCompatResolve(cred, options, '节点'),
  },

  {
    id: 'bailian',
    name: '阿里云百炼（DashScope）',
    vendor: '阿里云',
    color: '#FF6A00',
    icon: 'BL',
    kind: 'bearer',
    modelsHint: 'qwen3.8-flash / qwen3.8-max / qwen3-vl-plus 等',
    docs: 'https://help.aliyun.com/zh/model-studio/',
    consoleUrl: 'https://bailian.console.aliyun.com/',
    consoleLabel: '百炼控制台 · 用量与账单',
    estimate: { unit: 'CNY', prefixes: ['qwen'] },
    notes:
      '百炼按量付费没有可用 API Key 调用的余额 / 用量接口：' +
      'bailian.aliyuncs.com/v2/usage 只认控制台登录态的 access_token，' +
      '填 sk- 开头的 API Key 会统一返回 100016「API令牌认证失败」；' +
      '账户余额则在阿里云 BSS 账务里，要用 AccessKey 做签名，也不在模型域。' +
      '所以这里改为走 OpenAI 兼容端点探活：验证 Key 有效、列出可调用模型，' +
      '余额按网关实际消耗推算（卡片标注为估算值）。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 compatible-mode/v1/models' },
      { scope: '余额 / 用量', level: 'unknown', note: '官方无 API Key 可调用的接口，由本面板按网关记录推算' },
    ],
    fields: [
      {
        key: 'apiKey', label: 'API Key（sk- 开头）', type: 'password',
        placeholder: 'sk-xxxxxxxx', required: true,
        hint: '百炼控制台「API-KEY 管理」里创建，与网关上游用的是同一把。',
      },
      {
        key: 'baseUrl', label: 'API 地址', type: 'text',
        value: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        placeholder: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      },
      {
        key: 'estBase', label: '【估算】基准余额（元）', type: 'text',
        placeholder: '如 100，从阿里云费用中心抄当前可用额度',
        hint: '填了才会显示估算余额；充值或对账后改成新余额，基准时间自动记为保存时刻。',
      },
      {
        key: 'estPriceIn', label: '【估算】输入单价（元/百万 token）', type: 'text',
        placeholder: '如 0.8',
        hint: 'qwen 各型号差价很大，请按实际调用的模型填；填错只影响估算。',
      },
      {
        key: 'estPriceOut', label: '【估算】输出单价（元/百万 token）', type: 'text',
        placeholder: '如 2',
      },
      {
        key: 'estModels', label: '【估算】统计的模型前缀', type: 'text', value: 'qwen',
        hint: '逗号分隔，只累加这些前缀的模型消耗；留空表示全部模型。',
      },
    ],
    resolve: async (cred, options = {}) => {
      // 老账号没有存 baseUrl，这里补默认值，避免升级后报「未配置节点地址」
      const opts = Object.assign({}, options);
      if (!opts.baseUrl) opts.baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
      return openAiCompatResolve(cred, opts, '百炼');
    },
  },

  {
    id: 'openai',
    name: 'OpenAI',
    vendor: 'OpenAI',
    color: '#10a37f',
    icon: 'OA',
    kind: 'bearer',
    modelsHint: 'GPT 系列，如 gpt-6.3-astra（以 /v1/models 实测为准）',
    docs: 'https://platform.openai.com/docs/api-reference',
    consoleUrl: 'https://platform.openai.com/usage',
    consoleLabel: '控制台 · Usage',
    notes:
      '官方不向普通 API Key 开放余额接口（账单接口要 Admin Key 调 /v1/organization/costs）。' +
      '本条目走 GET /v1/models 探活：验证 Key 是否有效、列出可用模型数量。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /v1/models' },
      { scope: '余额', level: 'unknown', note: '官方无普通 Key 可用接口，控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: 'sk-...', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://api.openai.com/v1', placeholder: 'https://api.openai.com/v1' },
      { key: 'balancePath', label: '额度字段路径（可选）', type: 'text', placeholder: '留空则只显示在线状态与模型数' },
    ],
    resolve: async (cred, options = {}) => {
      const opts = Object.assign({}, options);
      if (!opts.baseUrl) opts.baseUrl = 'https://api.openai.com/v1';
      return openAiCompatResolve(cred, opts, 'OpenAI');
    },
  },

  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    vendor: 'Anthropic',
    color: '#d97757',
    icon: 'AN',
    kind: 'bearer',
    modelsHint: 'Claude 系列（以 /v1/models 实测为准）',
    docs: 'https://platform.claude.com/docs/en/api/overview',
    consoleUrl: 'https://platform.claude.com/settings/usage',
    consoleLabel: '控制台 · Usage',
    notes:
      '鉴权是 x-api-key + anthropic-version 两个头，不是 Bearer。' +
      '本条目走 GET /v1/models 探活（只读，不消耗 token）；余额/用量接口需要 Admin Key，普通 Key 用不了。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /v1/models' },
      { scope: '余额 / 用量', level: 'unknown', note: '需 Admin Key，控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: 'sk-ant-...', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://api.anthropic.com', placeholder: 'https://api.anthropic.com' },
      { key: 'anthropicVersion', label: 'anthropic-version', type: 'text', value: '2023-06-01' },
    ],
    resolve: async (cred, options = {}) => {
      const base = String(options.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
      const ver = String(options.anthropicVersion || '2023-06-01');
      return probeModelsList(base + '/v1/models?limit=100', { 'x-api-key': cred.apiKey || '', 'anthropic-version': ver }, 'Claude');
    },
  },

  {
    id: 'gemini',
    name: 'Google Gemini',
    vendor: 'Google',
    color: '#4285f4',
    icon: 'GM',
    kind: 'bearer',
    modelsHint: 'Gemini 系列，如 gemini-3.8-flash（以 /v1beta/models 实测为准）',
    docs: 'https://aistudio.google.com/api-reference/generate-content',
    consoleUrl: 'https://aistudio.google.com/app/apikey',
    consoleLabel: 'AI Studio · API Keys',
    notes: '鉴权用 x-goog-api-key 头（官方也支持 ?key=）。本条目走 GET /v1beta/models 探活（只读，不消耗 token）。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /v1beta/models' },
      { scope: '余额 / 用量', level: 'unknown', note: '按项目计费，控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: 'AIza...', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://generativelanguage.googleapis.com/v1beta', placeholder: 'https://generativelanguage.googleapis.com/v1beta' },
    ],
    resolve: async (cred, options = {}) => {
      const base = String(options.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      return probeModelsList(base + '/models?pageSize=200', { 'x-goog-api-key': cred.apiKey || '' }, 'Gemini');
    },
  },

  {
    id: 'xai',
    name: 'xAI Grok',
    vendor: 'xAI',
    color: '#111827',
    icon: 'XG',
    kind: 'bearer',
    modelsHint: 'Grok 系列，如 grok-4.7（以 /v1/models 实测为准）',
    docs: 'https://docs.grok.com/',
    consoleUrl: 'https://console.x.ai/',
    consoleLabel: '控制台 · API Keys',
    notes: 'OpenAI 兼容，官方文档示例 base_url 为 https://api.grok.com/v1。本条目走 GET /v1/models 探活。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /v1/models' },
      { scope: '余额', level: 'unknown', note: '控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: 'xai-...', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://api.grok.com/v1', placeholder: 'https://api.grok.com/v1' },
      { key: 'balancePath', label: '额度字段路径（可选）', type: 'text', placeholder: '留空则只显示在线状态与模型数' },
    ],
    resolve: async (cred, options = {}) => {
      const opts = Object.assign({}, options);
      if (!opts.baseUrl) opts.baseUrl = 'https://api.grok.com/v1';
      return openAiCompatResolve(cred, opts, 'Grok');
    },
  },

  {
    id: 'mistral',
    name: 'Mistral AI',
    vendor: 'Mistral AI',
    color: '#ff7000',
    icon: 'MI',
    kind: 'bearer',
    modelsHint: 'Mistral / Codestral / Pixtral 等（以 /v1/models 实测为准）',
    docs: 'https://docs.mistral.ai/api/',
    consoleUrl: 'https://console.mistral.ai/',
    consoleLabel: '控制台 · API Keys',
    notes: 'OpenAI 兼容，base https://api.mistral.ai/v1。本条目走 GET /v1/models 探活。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /v1/models' },
      { scope: '余额', level: 'unknown', note: '控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://api.mistral.ai/v1', placeholder: 'https://api.mistral.ai/v1' },
      { key: 'balancePath', label: '额度字段路径（可选）', type: 'text', placeholder: '留空则只显示在线状态与模型数' },
    ],
    resolve: async (cred, options = {}) => {
      const opts = Object.assign({}, options);
      if (!opts.baseUrl) opts.baseUrl = 'https://api.mistral.ai/v1';
      return openAiCompatResolve(cred, opts, 'Mistral');
    },
  },

  {
    id: 'groq',
    name: 'Groq',
    vendor: 'Groq',
    color: '#f55036',
    icon: 'GQ',
    kind: 'bearer',
    modelsHint: 'Llama / Qwen / Kimi 等 Groq 托管模型（以 /openai/v1/models 实测为准）',
    docs: 'https://console.groq.com/docs/openai',
    consoleUrl: 'https://console.groq.com/keys',
    consoleLabel: '控制台 · API Keys',
    notes: 'OpenAI 兼容，base https://api.groq.com/openai/v1。本条目走 GET /openai/v1/models 探活。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /openai/v1/models' },
      { scope: '余额', level: 'unknown', note: '控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', placeholder: 'gsk_...', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://api.groq.com/openai/v1', placeholder: 'https://api.groq.com/openai/v1' },
      { key: 'balancePath', label: '额度字段路径（可选）', type: 'text', placeholder: '留空则只显示在线状态与模型数' },
    ],
    resolve: async (cred, options = {}) => {
      const opts = Object.assign({}, options);
      if (!opts.baseUrl) opts.baseUrl = 'https://api.groq.com/openai/v1';
      return openAiCompatResolve(cred, opts, 'Groq');
    },
  },

  {
    id: 'volcengine',
    name: '火山方舟（豆包）',
    vendor: '字节跳动 · 火山引擎',
    color: '#1664ff',
    icon: 'VE',
    kind: 'bearer',
    modelsHint: 'doubao-seed 系列 / Seedance / Seedream（以方舟控制台为准）',
    docs: 'https://docs.volcengine.com/docs/ark/product-overview',
    consoleUrl: 'https://console.volcengine.com/ark',
    consoleLabel: '方舟控制台 · 模型',
    notes: '方舟用 OpenAI 兼容的 /api/v3 端点。本条目走 GET /api/v3/models 探活；如该接口未开放会显示 HTTP 404，不影响网关转发。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /api/v3/models' },
      { scope: '余额', level: 'unknown', note: '控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://ark.cn-beijing.volces.com/api/v3', placeholder: 'https://ark.cn-beijing.volces.com/api/v3' },
    ],
    resolve: async (cred, options = {}) => {
      const base = String(options.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, '');
      const headers = { Authorization: 'Bearer ' + (cred.apiKey || '') };
      return probeModelsList(base + '/models', headers, '方舟');
    },
  },

  {
    id: 'qianfan',
    name: '百度千帆',
    vendor: '百度智能云',
    color: '#2932e1',
    icon: 'QF',
    kind: 'bearer',
    modelsHint: 'ERNIE / 千帆托管模型（以 /v2/models 实测为准）',
    docs: 'https://cloud.baidu.com/doc/qianfan-api/s/3m7of64lb',
    consoleUrl: 'https://console.bce.baidu.com/qianfan/overview',
    consoleLabel: '千帆控制台',
    notes: '已按官方 API 参考核对：GET https://qianfan.baidubce.com/v2/models，Authorization: Bearer <API Key>（官方文档《获取模型列表》）。本条目只做探活；真实 Key 未验证。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /v2/models' },
      { scope: '余额', level: 'unknown', note: '控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://qianfan.baidubce.com/v2', placeholder: 'https://qianfan.baidubce.com/v2' },
    ],
    resolve: async (cred, options = {}) => {
      const base = String(options.baseUrl || 'https://qianfan.baidubce.com/v2').replace(/\/+$/, '');
      const headers = { Authorization: 'Bearer ' + (cred.apiKey || '') };
      return probeModelsList(base + '/models', headers, '千帆');
    },
  },

  {
    id: 'spark',
    name: '讯飞星火',
    vendor: '科大讯飞',
    color: '#1c7afd',
    icon: 'SP',
    kind: 'bearer',
    modelsHint: 'generalv3.5 等（实际模型名以控制台为准）',
    docs: 'https://www.xfyun.cn/doc/spark/HTTP%E8%B0%83%E7%94%A8%E6%96%87%E6%A1%A3.html',
    consoleUrl: 'https://console.xfyun.cn/',
    consoleLabel: '讯飞开放平台控制台',
    notes: 'OpenAI 兼容：POST https://spark-api-open.xf-yun.com/v1/chat/completions，Authorization: Bearer <APIPassword>。本条目走 GET /v1/models 探活。',
    freshness: [
      { scope: '账号可用性 / 模型数', level: 'realtime', note: '实时，直连 /v1/models' },
      { scope: '余额', level: 'unknown', note: '控制台查看' },
    ],
    fields: [
      { key: 'apiKey', label: 'API Key（APIPassword）', type: 'password', required: true },
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: 'https://spark-api-open.xf-yun.com/v1', placeholder: 'https://spark-api-open.xf-yun.com/v1' },
      { key: 'balancePath', label: '额度字段路径（可选）', type: 'text', placeholder: '留空则只显示在线状态与模型数' },
    ],
    resolve: async (cred, options = {}) => {
      const opts = Object.assign({}, options);
      if (!opts.baseUrl) opts.baseUrl = 'https://spark-api-open.xf-yun.com/v1';
      return openAiCompatResolve(cred, opts, '星火');
    },
  },

  CUSTOM_PROVIDER,
];

const PROVIDER_MAP = {};
PROVIDERS.forEach((p) => { PROVIDER_MAP[p.id] = p; });

// 自定义平台的解析器在运行时根据账号配置生成
PROVIDER_MAP.custom.resolve = async (cred, options = {}) => {
  const url = options.url;
  if (!url) throw new Error('未配置接口地址');
  const headerLines = String(options.headers || '').split('\n').filter(Boolean);
  const headers = {};
  headerLines.forEach((line) => {
    const idx = line.indexOf(':');
    if (idx < 0) return;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/\{\{token\}\}/g, cred.token || '');
    headers[k] = v;
  });
  const method = (options.method || 'GET').toUpperCase();
  let body = null;
  if (method === 'POST' && options.body) {
    body = String(options.body).replace(/\{\{token\}\}/g, cred.token || '');
  }

  const res = await requestJson(url, { method, headers, body });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
  const json = res.data;
  if (json == null) throw new Error('响应不是合法 JSON');

  const divisor = Number(options.divisor) || 1;
  const remaining = toNum(pick(json, options.balancePath)) / divisor;
  const totalaron = toNum(pick(json, options.totalPath));
  const used = toNum(pick(json, options.usedPath));

  if (remaining == null) {
    throw new Error('按路径 "' + options.balancePath + '" 没有取到数值，请检查字段名');
  }

  return {
    unit: options.unit || 'CNY',
    remaining,
    total: totalaron == null ? null : totalaron / divisor,
    used: used == null ? null : used / divisor,
    raw: json,
    available: true,
  };
};

/** 供前端渲染表单的纯数据版本（不含函数） */
function listMeta() {
  return PROVIDERS.map((p) => ({
    id: p.id,
    name: p.name,
    vendor: p.vendor,
    color: p.color,
    icon: p.icon,
    kind: p.kind,
    modelsHint: p.modelsHint || '',
    docs: p.docs || '',
    notes: p.notes || '',
    freshness: p.freshness || [],
    fields: p.fields || [],
  }));
}

function getProvider(id) {
  return PROVIDER_MAP[id];
}

module.exports = { PROVIDERS, PROVIDER_MAP, listMeta, getProvider };
