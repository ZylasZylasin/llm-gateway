/* AI API 用量面板 · 前端逻辑（无框架、无 CDN，全部离线可用） */

const state = {
  providers: [],
  accounts: [],
  settings: { autoRefresh: true, refreshIntervalSec: 300 },
  alert: {},
  snapshots: [],
  gateDiag: [],
  alertStates: {},
  urls: [],
  history: {},
  historyAt: {},
  editingId: null,
  pickedProvider: 'deepseek',
  nextRefreshAt: 0,
  lastTick: 0,
  loadingIds: new Set(),
};

const SYMBOL = { CNY: '¥', USD: '$', EUR: '€', GBP: '£', JPY: '¥', TOKEN: '', CREDIT: '', PERCENT: '' };
const LEVEL_NAME = { realtime: '实时', minutes: '分钟级', hourly: '小时级', daily: '延迟', unknown: '视接口' };

/* ---------------- 工具 ---------------- */

function $(sel, root) { return (root || document).querySelector(sel); }
function $$(sel, root) { return Array.from((root || document).querySelectorAll(sel)); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function api(path, method, body) {
  let r;
  try {
    r = await fetch(path, {
      method: method || 'GET',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    // fetch 抛出的 TypeError（Failed to fetch）= 网络层到不了面板服务，
    // 与「接口返回错误」区分开，交给离线检测与自动重连处理。
    const err = new Error('无法连接面板服务（网络不通）');
    err.network = true;
    throw err;
  }
  const j = await r.json().catch(() => ({ ok: false, error: '响应解析失败' }));
  if (!j.ok && j.error) throw new Error(j.error);
  return j;
}

/* ---------------- 离线检测 / 自动重连 ---------------- */

let offlineSince = 0;
let healthTimer = null;

function setOffline(on) {
  const bar = document.getElementById('offlineBar');
  if (on) {
    if (!offlineSince) offlineSince = Date.now();
    if (bar) {
      bar.classList.remove('hidden');
      const txt = bar.querySelector('.ob-text');
      if (txt) {
        txt.textContent = '无法连接面板服务（' + relTime(offlineSince) + '）· 请确认面板在运行、'
          + '手机与面板在同一网络；页面会自动重连';
      }
    }
    startHealthPolling();
  } else {
    const wasOffline = offlineSince > 0;
    offlineSince = 0;
    stopHealthPolling();
    if (bar) bar.classList.add('hidden');
    if (wasOffline) {
      toast('已重新连接到面板服务', 'ok');
      // 恢复后立刻拉一次最新数据
      reload().then(() => renderGrid()).catch(() => {});
    }
  }
}

async function healthCheck() {
  try {
    const r = await fetch('/usage/api/health', { cache: 'no-store' });
    const j = await r.json().catch(() => null);
    if (r.ok && j && j.ok) { setOffline(false); return true; }
  } catch (e) { /* 仍然不可达 */ }
  setOffline(true);
  return false;
}

function startHealthPolling() {
  if (healthTimer) return;
  healthTimer = setInterval(() => { healthCheck(); }, 3000);
}

function stopHealthPolling() {
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
}

function sym(unit) { return SYMBOL[String(unit || '').toUpperCase()] || ''; }

function fmtAmount(v, unit) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const u = String(unit || '').toUpperCase();
  const n = Number(v);
  if (u === 'TOKEN') return n.toLocaleString('zh-CN');
  if (u === 'PERCENT') return n.toFixed(1);
  return sym(unit) + n.toFixed(2);
}

function fmtTokenish(v, unit) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const u = String(unit || '').toUpperCase();
  const n = Number(v);
  if (u === 'TOKEN') return n > 10000 ? (n / 10000).toFixed(1) + ' 万' : n.toLocaleString('zh-CN');
  if (u === 'PERCENT') return n.toFixed(1) + '%';
  return sym(unit) + n.toFixed(2);
}

function fmtDays(d) {
  if (d == null || !Number.isFinite(d)) return '—';
  if (d > 3650) return '> 10 年';
  if (d >= 1) return d.toFixed(1) + ' 天';
  return Math.max(1, Math.round(d * 24)) + ' 小时';
}

function relTime(ms) {
  if (!ms) return '从未';
  const diff = Date.now() - ms;
  if (diff < 0) return '刚刚';
  if (diff < 8000) return '刚刚';
  if (diff < 60000) return Math.floor(diff / 1000) + ' 秒前';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  return Math.floor(diff / 86400000) + ' 天前';
}

function clockTime(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtCountdown(sec) {
  if (sec <= 0) return '即将刷新';
  if (sec < 60) return sec + ' 秒';
  return Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';
}

/* ---------------- 提示 ---------------- */

function toast(msg, type, ms) {
  const wrap = $('#toastWrap');
  const el = document.createElement('div');
  el.className = 'toast ' + (type || '');
  el.innerHTML = '<span>' + esc(msg) + '</span>';
  wrap.appendChild(el);
  setTimeout(() => {
    el.classList.add('fade');
    setTimeout(() => el.remove(), 300);
  }, ms || 3200);
}

let confirmHandler = null;
function confirmBox(title, text, onOk, okText) {
  $('#confirmTitle').textContent = title;
  $('#confirmText').textContent = text;
  $('#confirmOk').textContent = okText || '确定';
  confirmHandler = onOk;
  $('#confirmModal').classList.remove('hidden');
}
$('#confirmCancel').addEventListener('click', () => $('#confirmModal').classList.add('hidden'));
$('#confirmOk').addEventListener('click', () => {
  $('#confirmModal').classList.add('hidden');
  if (confirmHandler) confirmHandler();
});

function isEmbedded() {
  try { return window.parent && window.parent !== window; } catch (e) { return false; }
}

/* 嵌入主页面时打个标记：CSS 会去掉 html/body 的 min-height:100%。
   否则「内容高度 ≥ iframe 高度」，父页每量一次就 +16px，页面会无限变长。 */
if (isEmbedded()) {
  document.documentElement.classList.add('embedded');
}

/* 嵌入主页面时，iframe 会自适应成「内容全高」，此时 position:fixed 参照的是整个
   iframe 内容区，而不是手机可见区域。不再用 JS 去猜坐标（会被滚动和高度变化打乱），
   而是让父页面在弹窗打开期间把 iframe 锁成一屏高，fixed 就天然等于可视区域。 */
let lastModalOpen = null;
function anyModalOpen() {
  return $$('.modal-mask').some((m) => !m.classList.contains('hidden'));
}
function syncModalState() {
  const open = anyModalOpen();
  if (open === lastModalOpen) return;
  lastModalOpen = open;
  if (!isEmbedded()) return;
  try { window.parent.postMessage({ type: 'usage:modal', open }, '*'); } catch (e) { /* ignore */ }
}

if (isEmbedded() && window.MutationObserver) {
  const mo = new MutationObserver(syncModalState);
  $$('.modal-mask').forEach((m) => mo.observe(m, { attributes: true, attributeFilter: ['class'] }));
  syncModalState();
}

function openModal(id) {
  const m = $('#' + id);
  m.classList.remove('hidden');
  syncModalState();
}
function closeModal(id) {
  $('#' + id).classList.add('hidden');
  syncModalState();
}
$$('[data-close]').forEach((b) => b.addEventListener('click', () => closeModal(b.dataset.close)));
// 点遮罩关闭：必须「按下和松开都在遮罩上」才算，避免在输入框里拖选文字时误关
$$('.modal-mask').forEach((m) => {
  let downOnMask = false;
  m.addEventListener('mousedown', (e) => { downOnMask = e.target === m; });
  m.addEventListener('click', (e) => {
    const selecting = window.getSelection && String(window.getSelection()).length > 0;
    if (downOnMask && e.target === m && !selecting) m.classList.add('hidden');
    downOnMask = false;
  });
});

/* ---------------- 卡片渲染 ---------------- */

function freshBadges(list) {
  return (list || []).map((f) => (
    '<span class="fresh ' + esc(f.level) + '" title="' + esc(f.scope + '：' + f.note) + '">' +
    esc(f.scope) + ' · ' + esc(LEVEL_NAME[f.level] || f.level) +
    '</span>'
  )).join('');
}

function barHtml(percent, extraClass) {
  const p = Math.max(0, Math.min(100, Number(percent) || 0));
  return '<div class="bar"><i class="' + (extraClass || '') + '" style="width:' + p + '%"></i></div>';
}

function estTip(est) {
  const since = est.since ? new Date(est.since).toLocaleString('zh-CN') : '—';
  const lines = [
    '估算值，不是平台返回的真实余额',
    '算法：基准余额 − 网关记录消耗 × 单价',
    '基准余额：' + fmtAmount(est.base, est.unit) + '（' + since + ' 起算）',
    '已估算消耗：' + fmtAmount(est.spent, est.unit),
    '单价：输入 ' + est.priceIn + ' / 输出 ' + est.priceOut + ' 元每百万 token',
    '统计模型：' + ((est.models && est.models.length) ? est.models.join('、') : '全部'),
    '请求数：' + Number(est.requests || 0).toLocaleString('zh-CN'),
  ];
  if (!est.priced) lines.push('未填写单价，金额未折算（只统计了 token）');
  if (est.partial) lines.push('基准时间早于日志保留起点，中间有缺口，估算可能偏高');
  return lines.join('\n');
}

function renderCard(s) {
  const el = document.createElement('article');
  el.className = 'card' + (s.enabled === false ? ' is-off' : '') + (s.ok === false ? ' is-error' : '') +
    (s.blocked ? ' is-blocked' : '');
  el.style.setProperty('--tint', (s.color || '#5b7cfa') + '44');
  el.dataset.id = s.accountId;

  let body = '';

  if (s.enabled === false) {
    body += '<div class="refresh-line"><span class="dot off"></span>已停用 · 保留历史数据</div>';
  } else if (s.ok === false) {
    body += '<div class="refresh-line"><span class="dot err"></span>' +
      '<span data-rel="' + s.accountId + '">上次刷新 ' + relTime(s.updatedAt) + '</span>' +
      '<span>· 失败于 ' + clockTime(s.updatedAt) + '</span></div>';
    body += '<div class="err-box">' + esc(s.error || '查询失败') + '</div>';
  } else if (s.ok === true) {
    const st = s.stats || {};
    const unit = s.unit || 'CNY';
    const threshold = Number(s.warnThreshold != null ? s.warnThreshold : (state.alert.globalThreshold || 0));
    const isMoney = ['CNY', 'USD', 'RMB'].includes(String(unit).toUpperCase());
    let levelClass = '';
    if (isMoney && Number.isFinite(threshold) && threshold > 0 && s.remaining != null) {
      if (s.remaining <= threshold * (state.alert.criticalRatio || 0.2)) levelClass = 'critical';
      else if (s.remaining <= threshold) levelClass = 'low';
    }

    // 主数字
    const hasQuotaPct = s.quotas && s.quotas.length && s.quotas[0].remainPercent != null;
    const est = s.estimated || null;
    let main;
    let mainUnit;
    if (s.remaining != null) {
      main = '<span class="amount ' + levelClass + '">' + fmtAmount(s.remaining, unit) + '</span>';
      mainUnit = s.unit === 'TOKEN' ? 'tokens' : esc(s.unit || '');
    } else if (est) {
      main = '<span class="amount est">≈ ' + fmtAmount(est.remaining, est.unit) + '</span>';
      mainUnit = '<span class="est-tag" title="' + esc(estTip(est)) + '">估算</span>';
    } else if (hasQuotaPct) {
      main = '<span class="amount">剩 ' + Math.round(s.quotas[0].remainPercent) + '%</span>';
      mainUnit = '%';
    } else if (s.quotas && s.quotas.length) {
      main = '<span class="amount">套餐额度</span>';
      mainUnit = '';
    } else {
      main = '<span class="amount">—</span>';
      mainUnit = '';
    }
    body += '<div class="main-figure">' + main +
      '<span class="unit">' + mainUnit + '</span></div>';

    // 估算口径明细：把「怎么算出来的」摊开写，避免被当成真实余额
    if (est && s.remaining == null) {
      const nf = (n) => Number(n || 0).toLocaleString('zh-CN');
      body += '<div class="est-line">基准 ' + fmtAmount(est.base, est.unit) +
        '<span class="sep">·</span>已估算消耗 ' + fmtAmount(est.spent, est.unit) +
        '</div>';
      body += '<div class="est-line dim">' + nf(est.requests) + ' 次请求：' +
        nf(est.promptTokens) + ' 输入 + ' + nf(est.completionTokens) + ' 输出 tokens' +
        (est.priced ? '' : '<span class="warn-inline">未填单价，金额未折算</span>') +
        (est.partial ? '<span class="warn-inline">日志保留期外未统计</span>' : '') +
        '</div>';
    }

    if (s.total != null && s.remaining != null && s.total > 0) {
      const usedPct = ((s.total - s.remaining) / s.total) * 100;
      const cls = levelClass === 'critical' ? 'danger' : (levelClass === 'low' ? 'warn' : '');
      body += barHtml(usedPct, cls);
      body += '<div class="refresh-line" style="margin-top:6px">' +
        '<span>总额 ' + fmtAmount(s.total, unit) + '</span><span>·</span><span>已用 ' + fmtAmount(s.total - s.remaining, unit) + '</span></div>';
    }

    // 赠送 / 充值 分项
    if (s.breakdown && s.breakdown.length) {
      body += '<div class="chips">' + s.breakdown.map((b) => (
        '<span class="chip">' + esc(b.label) + ' <b>' + fmtAmount(b.value, unit) + '</b></span>'
      )).join('') + '</div>';
    }

    // 配额窗口（智谱 Coding Plan）
    if (s.quotas && s.quotas.length) {
      body += '<div class="quotas">' + s.quotas.map((q) => {
        const pct = q.remainPercent != null ? q.remainPercent : null;
        const usedPct = pct == null ? (q.usedPercent || 0) : 100 - pct;
        const cls = usedPct >= 90 ? 'danger' : (usedPct >= 70 ? 'warn' : '');
        let right = pct == null ? '—' : ('剩 ' + Number(pct).toFixed(0) + '%');
        if (q.total != null && q.used != null) right = q.used + ' / ' + q.total + ' ' + (q.unit || '');
        let reset = '';
        if (q.resetAt) {
          const diff = q.resetAt - Date.now();
          if (diff > 0) {
            const h = Math.floor(diff / 3600000);
            const m = Math.floor((diff % 3600000) / 60000);
            reset = ' · ' + (h > 0 ? h + ' 小时 ' + m + ' 分后重置' : m + ' 分钟后重置');
          }
        }
        return '<div class="quota-row"><div class="qhead"><span>' + esc(q.label) + '</span><b>' + esc(right) + '</b></div>' +
          barHtml(usedPct, cls) +
          '<div class="refresh-line" style="margin-top:4px">已用 ' + Number(usedPct).toFixed(0) + '%' + reset + '</div></div>';
      }).join('') + '</div>';
    }

    // 四项小统计（估算账号用估算口径，标签也标明）
    const estUnit = est ? est.unit : unit;
    const today = est ? est.todaySpent : ((s.usage && s.usage.today != null) ? s.usage.today : st.todaySpent);
    const week = est ? est.weekSpent : ((s.usage && s.usage.week != null) ? s.usage.week : st.weekSpent);
    const dailyRate = est ? est.dailyRate : st.dailyRate;
    const daysLeft = est ? est.daysLeft : st.daysLeft;
    const estSuffix = est ? '*' : '';
    const estTitle = est ? ' title="估算值：基准余额 − 网关记录消耗 × 单价"' : '';
    // 余额上涨已识别为充值：均值改用充值后的窗口，这里把口径写清楚
    const daysTitle = (!est && st.rateSince)
      ? ' title="按最后一次充值之后的实际消耗速度估算，充值前的花费不参与"'
      : '';
    body += '<div class="sub-stats">' +
      '<div class="sub-stat"' + estTitle + '><span>今日消耗' + estSuffix + '</span><b>' + fmtTokenish(today, estUnit) + '</b></div>' +
      '<div class="sub-stat"' + estTitle + '><span>近 7 日' + estSuffix + '</span><b>' + fmtTokenish(week, estUnit) + '</b></div>' +
      '<div class="sub-stat"' + estTitle + '><span>日均</span><b>' + fmtTokenish(dailyRate, estUnit) + '</b></div>' +
      '<div class="sub-stat"' + daysTitle + '><span>预计可用</span><b>' + fmtDays(daysLeft) + '</b></div>' +
      '</div>';

    // 最近一次充值：明确写「充值」，不要让人把余额上涨当成异常波动
    if (!est && st.lastChargeAt && (Date.now() - st.lastChargeAt) < 7 * 86400000) {
      const cd = new Date(st.lastChargeAt);
      body += '<div class="chips"><span class="chip charge">充值 +' +
        fmtAmount(st.lastChargeAmount, unit) + ' · ' +
        (cd.getMonth() + 1) + '-' + cd.getDate() + ' ' + clockTime(st.lastChargeAt) + '</span></div>';
    }

    // 趋势图（估算账号没有真实余额点位，画出来是空的，直接不占位）
    if (!est || s.remaining != null) {
      body += '<div class="spark-wrap"><div class="spark-head"><span>近 24 小时额度走势</span>' +
        '<span class="spark-label" data-sparklabel="' + s.accountId + '"></span></div>' +
        '<canvas class="spark" data-spark="' + s.accountId + '"></canvas></div>';
    }

    if (s.extra && s.extra.length) {
      body += '<div class="chips">' + s.extra.map((e) => (
        '<span class="chip" title="' + esc(e.value) + '">' + esc(e.label) + '：' +
        '<b>' + esc(String(e.value).slice(0, 40)) + '</b></span>'
      )).join('') + '</div>';
    }
    if (s.topModels && s.topModels.length) {
      body += '<div class="chips">' + s.topModels.slice(0, 4).map((m) => (
        '<span class="chip">' + esc(m.name) + ' <b>' + Number(m.total).toLocaleString('zh-CN') + '</b></span>'
      )).join('') + '</div>';
    }
  }

  const head =
    '<div class="card-head">' +
      '<div class="badge-icon" style="background:linear-gradient(135deg,' + esc(s.color || '#5b7cfa') + ',#2c3350)">' + esc(s.icon || '·') + '</div>' +
      '<div class="card-title"><h3><span class="name">' + esc(s.name) + '</span>' +
        (s.blocked ? '<span class="gate-tag" title="' +
          (s.blockedEstimated ? '估算余额低于熔断线，网关对该上游返回 402' : '余额已低于熔断线，网关对该上游返回 402') +
          '">已熔断</span>' : '') +
        '</h3><p>' + esc(s.providerName) + (s.modelsHint ? ' · ' + esc(s.modelsHint) : '') + '</p></div>' +
      '<div class="card-actions">' +
        '<button class="mini-btn" data-act="refresh" title="刷新这个账号">' +
          '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-2.64-6.36" stroke-linecap="round"/><path d="M21 3v6h-6" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        '</button>' +
        '<button class="mini-btn" data-act="edit" title="编辑">' +
          '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M4 20h4L20 8l-4-4L4 16v4z" stroke-linejoin="round"/></svg>' +
        '</button>' +
        '<button class="mini-btn" data-act="toggle" title="启用 / 停用">' +
          '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v8" stroke-linecap="round"/><circle cx="12" cy="12" r="9" opacity=".55"/></svg>' +
        '</button>' +
        '<button class="mini-btn danger" data-act="delete" title="删除">' +
          '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        '</button>' +
      '</div>' +
    '</div>';

  const statusLine = (s.enabled !== false && s.ok === true)
    ? '<div class="refresh-line">' +
        '<span class="dot loading" style="animation:none;background:var(--ok);box-shadow:0 0 8px var(--ok)"></span>' +
        '<span data-rel="' + s.accountId + '">上次刷新 ' + relTime(s.updatedAt) + '</span>' +
        '<span title="' + esc(new Date(s.updatedAt || Date.now()).toLocaleString('zh-CN')) + '">· ' + clockTime(s.updatedAt) + '</span>' +
        (s.latencyMs ? '<span>· 耗时 ' + s.latencyMs + 'ms</span>' : '') +
      '</div>'
    : '';

  const freshLine = '<div class="fresh-row">' + freshBadges(s.freshness) + '</div>';

  const foot = '<div class="card-foot">' +
      (s.consoleUrl
        ? '<a class="link-btn ext" href="' + esc(s.consoleUrl) + '" target="_blank" rel="noopener noreferrer" ' +
          'title="新窗口打开：' + esc(s.consoleUrl) + '">' + esc(s.consoleLabel || '控制台') +
          '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" style="margin-left:3px"><path d="M14 5h5v5M19 5l-8 8M18 14v5H5V6h5" stroke-linecap="round" stroke-linejoin="round"/></svg></a>'
        : '') +
      '<button class="link-btn" data-act="raw">查看原始响应</button>' +
      '<button class="link-btn" data-act="clear">清空历史</button>' +
      (s.hasCredential === false
        ? '<span class="warn-pill" style="background:rgba(255,80,80,.16);color:#ff6b6b;border-color:rgba(255,80,80,.45)" ' +
          'title="该账号没有 API Key，无法查询余额">未配置 Key</span>'
        : '') +
      (s.blocked
        ? '<span class="warn-pill" style="background:rgba(255,80,80,.16);color:#ff6b6b;border-color:rgba(255,80,80,.45)" ' +
          'title="' + (s.blockedEstimated ? '估算余额低于熔断线（估算值，非平台真实余额）' : '余额已低于熔断线，网关对该上游返回 402') + '">已熔断 · ' +
          (s.blockedEstimated ? '估算 ' : '') + fmtAmount(s.blockRemaining, s.blockUnit || s.unit || 'CNY') +
          ' / 线 ' + fmtAmount(s.blockThreshold, s.blockUnit || s.unit || 'CNY') + '</span>'
        : '') +
      (s.gateMatched === false
        ? '<span class="warn-pill" data-act="edit" style="cursor:pointer;background:rgba(255,80,80,.16);color:#ff6b6b;border-color:rgba(255,80,80,.45)" ' +
          'title="账号绑定的上游名「' + esc(s.upstream || '') + '」在网关里不存在。网关实际的上游：' +
          esc((s.gateUpstreams || []).join(' / ') || '（无）') +
          '。gate 按上游名匹配，名字对不上熔断就不会生效——点这里打开编辑，把「上游名」改成网关里的名字">' +
          '熔断未生效 · 点此改上游名</span>'
        : '') +
      (s.gateReason === 'renamed'
        ? '<span class="warn-pill" style="opacity:.8" ' +
          'title="账号映射的上游名是「' + esc(s.upstreamRaw || '') + '」，网关里实际叫「' + esc(s.upstream || '') + '」，已自动对齐">' +
          '已对齐 → ' + esc(s.upstream || '') + '</span>'
        : '') +
      (s.warnThreshold != null
        ? '<span class="warn-pill">阈值 ' + fmtAmount(s.warnThreshold, s.unit || 'CNY') + '</span>'
        : '<span class="warn-pill" style="opacity:.65">阈值跟随全局</span>') +
    '</div>';

  // 熔断横幅：进页面第一眼就要看见「这路已经断了」，不能只靠角上的小徽标
  const gateBand = s.blocked ? (() => {
    const u = s.blockUnit || s.unit || 'CNY';
    const note = s.blockedEstimated
      ? '估算值（基准余额 − 网关消耗 × 单价），不是平台真实余额'
      : (s.blockedByEstimate ? '本轮熔断由估算余额触发，当前展示的是平台真实余额' : '');
    return '<div class="block-band">' +
      '<span class="bb-icon" aria-hidden="true">⛔</span>' +
      '<span class="bb-text"><b>已熔断</b> · ' + (s.blockedEstimated ? '估算余额 ' : '余额 ') +
        '<b>' + esc(fmtAmount(s.blockRemaining, u)) + '</b> ≤ 熔断线 ' +
        '<b>' + esc(fmtAmount(s.blockThreshold, u)) + '</b> · 请求直接 402' +
        (note ? '<i>' + esc(note) + '</i>' : '') +
      '</span>' +
    '</div>';
  })() : '';

  el.innerHTML = gateBand + head + statusLine + body + freshLine + foot;
  return el;
}

/* ---------------- 熔断状态条 ---------------- */

/**
 * 「知道了」：用户确认过这条提示，之后不再显示。
 * 存在 alert.gateMuted 里（跟 config.json 一起落盘），换设备、重启面板都还在。
 * key 带原因前缀，同一个账号换了一种毛病会重新提示一次，不会被一起吞掉。
 */
function gateMutedMap() {
  const m = (state.alert || {}).gateMuted;
  return m && typeof m === 'object' ? m : {};
}
function isGateMuted(key) { return !!gateMutedMap()[key]; }

function syncGateMuteHint() {
  const hint = $('#gateMuteHint');
  if (!hint) return;
  const n = Object.keys(gateMutedMap()).length;
  hint.textContent = n ? '当前已忽略 ' + n + ' 条' : '当前没有忽略任何提示';
}

async function muteGate(keys) {
  const list = (keys || []).filter(Boolean);
  if (!list.length) return;
  const map = Object.assign({}, gateMutedMap());
  const now = Date.now();
  list.forEach((k) => { map[k] = now; });
  state.alert = Object.assign({}, state.alert || {}, { gateMuted: map });
  renderGateBar();
  try {
    await api('/usage/api/alert', 'POST', { gateMuted: map });
  } catch (e) {
    toast('「知道了」没存下来：' + e.message + '（下次刷新会再出现）', 'err', 5000);
  }
}

async function restoreGateMute() {
  const n = Object.keys(gateMutedMap()).length;
  if (!n) { toast('没有已忽略的提示', 'err'); return; }
  state.alert = Object.assign({}, state.alert || {}, { gateMuted: {} });
  renderGateBar();
  try {
    await api('/usage/api/alert', 'POST', { gateMuted: {} });
    toast('已恢复 ' + n + ' 条熔断提示', 'ok', 4000);
  } catch (e) {
    toast('恢复失败：' + e.message, 'err');
  }
}

/**
 * 把「熔断这件事到底生效没生效」摆在页面最上面。
 * 三种情况：已熔断（红）、上游名对不上（黄）、上游没配账号（黄）。
 * 后两种以前是完全静默的——余额见底，请求照发，日志里一个字都没有。
 */
function renderGateBar() {
  const el = $('#gateBar');
  if (!el) return;
  syncGateMuteHint();

  // 开关关掉时不能静默——用户会以为熔断还在，实际余额见底也照发
  const cfg = state.alert || {};
  if (cfg.blockEnabled === false) {
    el.classList.remove('hidden');
    el.innerHTML = '<div class="gate-item off"><i class="gi-dot"></i><span>' +
      '<b>余额熔断已关闭</b>：余额见底也会照常放行，只发提醒邮件。到「设置 → 余额熔断」可重新打开。</span></div>';
    return;
  }

  const diag = state.gateDiag || [];
  const blocked = (state.snapshots || []).filter((s) => s.blocked);
  const mismatch = diag.filter((d) => d.reason === 'not_found');
  const missing = diag.filter((d) => d.reason === 'no_account');
  const blind = diag.filter((d) => d.noBalance);
  const mailOff = cfg.notifyOnBlock === false;
  const items = [];
  const HEAD = 2;

  const acts = (key, fix) =>
    '<span class="gate-acts">' + (fix || '') +
      '<button class="btn btn-ghost" data-act="gate-mute" data-key="' + esc(key) + '">知道了</button>' +
    '</span>';
  const allBtn = (keys) =>
    '<span class="gate-acts"><button class="btn btn-ghost" data-act="gate-mute-all" data-keys="' +
      esc(JSON.stringify(keys)) + '">全部知道了</button></span>';
  const restLine = (cls, n, label, keys) =>
    '<div class="gate-item ' + cls + '"><i class="gi-dot"></i><span>另有 <b>' + n + '</b> ' + label +
      '</span>' + allBtn(keys) + '</div>';

  // 1) 已熔断：红
  const blkLive = blocked.filter((s) => !isGateMuted('blk:' + (s.accountId || s.upstream || '')));
  blkLive.slice(0, HEAD).forEach((s) => {
    const u = s.blockUnit || s.unit || 'CNY';
    const k = 'blk:' + (s.accountId || s.upstream || '');
    items.push('<div class="gate-item bad"><i class="gi-dot"></i><span>上游 <b>' + esc(s.upstream || '') +
      '</b> 已熔断：' + (s.blockedEstimated ? '估算余额 ' : '余额 ') +
      '<b>' + esc(fmtAmount(s.blockRemaining, u)) + '</b> 低于熔断线 <b>' +
      esc(fmtAmount(s.blockThreshold, u)) + '</b>' +
      (s.blockedEstimated ? '（估算值，非平台真实余额）' : '') +
      '，请求直接 402，不会再发往上游' +
      (mailOff ? '（熔断邮件已关闭，只有这里的提示）' : '') + '</span>' + acts(k) + '</div>');
  });
  if (blkLive.length > HEAD) {
    items.push(restLine('bad', blkLive.length - HEAD, '路上游已熔断',
      blkLive.map((s) => 'blk:' + (s.accountId || s.upstream || ''))));
  }

  // 2) 上游名对不上：黄
  const misLive = mismatch.filter((d) => !isGateMuted('mis:' + (d.accountId || d.upstream || '')));
  misLive.slice(0, HEAD).forEach((d) => {
    const k = 'mis:' + (d.accountId || d.upstream || '');
    items.push('<div class="gate-item warn"><i class="gi-dot"></i><span>账号「<b>' + esc(d.name || '') +
      '</b>」绑的上游 <b>' + esc(d.upstream || '') + '</b> 不在网关里（现有 ' +
      esc((d.available || []).join(' / ') || '无') + '），这一路<b>不会熔断</b></span>' +
      acts(k, '<button class="btn" data-act="gate-fix" data-id="' + esc(d.accountId || '') + '">去绑定</button>') +
      '</div>');
  });
  if (misLive.length > HEAD) {
    items.push(restLine('warn', misLive.length - HEAD, '个账号的上游名对不上，熔断同样不生效',
      misLive.map((d) => 'mis:' + (d.accountId || d.upstream || ''))));
  }

  // 3) 上游没配余额账号：黄
  const msLive = missing.filter((d) => !isGateMuted('ms:' + (d.upstream || '')));
  msLive.slice(0, HEAD).forEach((d) => {
    const k = 'ms:' + (d.upstream || '');
    items.push('<div class="gate-item warn"><i class="gi-dot"></i><span>网关上游 <b>' + esc(d.upstream || '') +
      '</b> 没有配余额账号，这一路<b>没有余额数据、不会熔断</b></span>' +
      acts(k, '<button class="btn" data-act="gate-import">从上游导入</button>') + '</div>');
  });
  if (msLive.length > HEAD) {
    items.push(restLine('warn', msLive.length - HEAD, '路上游没有余额账号',
      msLive.map((d) => 'ms:' + (d.upstream || ''))));
  }

  // 4) 有账号、但既查不到真实余额也没配估算基准：熔断开着也是空转，必须说清楚
  const bldLive = blind.filter((d) => !isGateMuted('bld:' + (d.accountId || d.upstream || '')));
  bldLive.slice(0, HEAD).forEach((d) => {
    const k = 'bld:' + (d.accountId || d.upstream || '');
    items.push('<div class="gate-item warn"><i class="gi-dot"></i><span>账号「<b>' + esc(d.name || '') +
      '</b>」（上游 <b>' + esc(d.gatewayName || d.upstream || '') + '</b>）' +
      (d.useEstimate === false
        ? '已关闭「估算余额参与熔断」'
        : '查不到真实余额、也没填估算基准') +
      '，这一路<b>不会熔断</b>——点右边去填基准余额与单价，或打开估算开关</span>' +
      acts(k, '<button class="btn" data-act="gate-fix" data-id="' + esc(d.accountId || '') + '">去设置</button>') +
      '</div>');
  });
  if (bldLive.length > HEAD) {
    items.push(restLine('warn', bldLive.length - HEAD, '个账号没有任何可用的余额数据，同样不会熔断',
      bldLive.map((d) => 'bld:' + (d.accountId || d.upstream || ''))));
  }

  if (!items.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.classList.remove('hidden');
  el.innerHTML = items.join('');
}

async function importUpstreams() {
  try {
    const r = await api('/usage/api/import-upstreams', 'POST', {});
    const added = r.added || [];
    toast(added.length ? '已导入 ' + added.length + ' 个账号：' + added.join('、') : '没有可导入的上游（已存在或未配置 Key）', added.length ? 'ok' : 'err', 5000);
    await reload();
  } catch (e) {
    toast('导入失败：' + e.message, 'err');
  }
}

function renderGrid() {
  renderGateBar();
  const grid = $('#grid');
  grid.innerHTML = '';
  const seen = new Set();
  const list = (state.snapshots || []).filter((s) => {
    const k = s.accountId || ((s.providerId || '') + '|' + (s.name || ''));
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const sorted = list.slice().sort((a, b) => {
    if ((a.enabled === false) !== (b.enabled === false)) return a.enabled === false ? 1 : -1;
    return 0;
  });
  sorted.forEach((s) => {
    const card = renderCard(s);
    if (state.loadingIds.has(s.accountId)) {
      const b = card.querySelector('[data-act=refresh]');
      if (b) b.classList.add('spinning');
    }
    grid.appendChild(card);
  });
  $('#empty').classList.toggle('hidden', sorted.length > 0);
  updateSummary();
  sorted.forEach((s) => {
    if (s.ok === true && !(s.estimated && s.remaining == null)) ensureSpark(s.accountId);
  });
}

function updateSummary() {
  let totalRemaining = 0;
  let today = 0;
  let week = 0;
  let has = false;
  let hasToday = false;
  let hasEst = false;
  (state.snapshots || []).forEach((s) => {
    if (s.enabled === false || s.ok !== true) return;
    const est = s.estimated && s.remaining == null ? s.estimated : null;
    if (String(est ? est.unit : s.unit || '').toUpperCase() === 'CNY') {
      if (est) { totalRemaining += est.remaining; has = true; hasEst = true; }
      else if (s.remaining != null) { totalRemaining += s.remaining; has = true; }
    }
    // 平台直接给的用量可能是 token 数（如腾讯云），口径不同，不进金额合计
    if (s.usage && !est) return;
    const t = est ? est.todaySpent : (s.stats && s.stats.todaySpent);
    const w = est ? est.weekSpent : (s.stats && s.stats.weekSpent);
    if (String(est ? est.unit : s.unit || '').toUpperCase() === 'CNY') {
      if (Number.isFinite(t)) { today += t; hasToday = true; }
      if (Number.isFinite(w)) week += w;
    }
  });
  const el = $('#sumRemaining');
  el.textContent = has ? '¥' + totalRemaining.toFixed(2) + (hasEst ? '*' : '') : '—';
  el.title = hasEst ? '含按网关消耗推算的估算余额（标 *），不是平台返回的真实值' : '';
  $('#sumToday').textContent = hasToday ? '¥' + today.toFixed(2) : '—';
  $('#sumWeek').textContent = week > 0 ? '¥' + week.toFixed(2) : '—';
  $('#sumCount').textContent = String((state.snapshots || []).length);

  // 独立模式顶栏的两个数字
  if (document.body.classList.contains('solo')) {
    $('#soloRemaining').textContent = has ? '¥' + totalRemaining.toFixed(2) + (hasEst ? '*' : '') : '—';
    $('#soloToday').textContent = hasToday ? '¥' + today.toFixed(2) : '—';
  }

  // 嵌在主页面时，把汇总抛给外层工具条（嵌在 iframe 里时 parent !== self）
  try {
    if (window.parent && window.parent !== window) {
      const g = $('#grid');
      const contentH = g ? Math.round(g.offsetTop + g.offsetHeight + 18) : 0;
      window.parent.postMessage({
        type: 'usage:summary',
        data: {
          remaining: has ? totalRemaining : null,
          hasEst,
          today: hasToday ? today : null,
          week: week > 0 ? week : null,
          count: (state.snapshots || []).length,
          auto: state.settings.autoRefresh !== false,
          intervalSec: Math.max(10, Number(state.settings.refreshIntervalSec) || 300),
          loading: state.loadingIds.size > 0,
          height: contentH,
        },
      }, '*');
    }
  } catch (e) { /* 跨域或窗口已关闭，忽略 */ }
}

/* ---------------- 趋势图 ---------------- */

async function ensureSpark(id) {
  const last = state.historyAt[id] || 0;
  if (Date.now() - last < 60000 && state.history[id]) { drawSpark(id); return; }
  try {
    const r = await api('/usage/api/accounts/' + id + '/history?range=24h');
    state.history[id] = r.points || [];
    state.historyAt[id] = Date.now();
    drawSpark(id);
  } catch (e) { /* ignore */ }
}

function drawSpark(id) {
  const canvas = $('[data-spark="' + id + '"]');
  if (!canvas) return;
  const points = state.history[id] || [];
  const label = $('[data-sparklabel="' + id + '"]');
  if (points.length < 2) {
    if (label) label.textContent = points.length ? '样本较少' : '';
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 300;
  const h = 40;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const vals = points.map((p) => p.v);
  const min = Math.min.apply(null, vals);
  const max = Math.max.apply(null, vals);
  const span = (max - min) || Math.abs(max) || 1;
  const x = (i) => (i / (points.length - 1)) * (w - 2) + 1;
  const y = (v) => h - 4 - ((v - min) / span) * (h - 8);

  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(91,124,250,.35)');
  grad.addColorStop(1, 'rgba(91,124,250,0)');
  ctx.beginPath();
  ctx.moveTo(x(0), h);
  points.forEach((p, i) => ctx.lineTo(x(i), y(p.v)));
  ctx.lineTo(x(points.length - 1), h);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(x(i), y(p.v)) : ctx.moveTo(x(i), y(p.v))));
  ctx.strokeStyle = '#7f9bff';
  ctx.lineWidth = 1.6;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // 末端小圆点
  ctx.beginPath();
  ctx.arc(x(points.length - 1), y(points[points.length - 1].v), 2.4, 0, Math.PI * 2);
  ctx.fillStyle = '#a8bcff';
  ctx.fill();

  // 相邻点上涨 = 充值。标成金色圆点，避免被看成「数据抖动」
  for (let i = 1; i < points.length; i++) {
    if (points[i].v - points[i - 1].v > Math.max(0.01, Math.abs(points[i - 1].v) * 0.001)) {
      ctx.beginPath();
      ctx.arc(x(i), y(points[i].v), 2.6, 0, Math.PI * 2);
      ctx.fillStyle = '#ffd37a';
      ctx.fill();
    }
  }

  const drop = points[points.length - 1].v - points[0].v;
  if (label) {
    const snap = (state.snapshots || []).find((s) => s && s.accountId === id);
    const ch = snap && snap.stats;
    if (ch && ch.charged24h > 0) {
      // 有充值就别只写「24h 增加」——那正是让人以为余额出问题的原因
      label.textContent = '24h 充值 +' + fmtAmount(ch.charged24h, snap.unit || 'CNY');
    } else {
      label.textContent = drop === 0
        ? '24h 持平'
        : (drop < 0 ? '24h 减少 ' : '24h 增加 ') + Math.abs(drop).toFixed(Math.abs(drop) < 10 ? 2 : 0);
    }
  }
}

/* ---------------- 刷新动作 ---------------- */

function setSpinner(on) {
  const btn = $('#btnRefreshAll');
  btn.classList.toggle('spin', on);
  btn.disabled = on;
}

async function refreshAll() {
  setSpinner(true);
  try {
    const r = await api('/usage/api/refresh', 'POST', {});
    state.snapshots = r.snapshots;
    state.gateDiag = r.gateDiag || [];
    renderGrid();
    setOffline(false);
    toast('已刷新全部账号', 'ok');
  } catch (e) {
    if (e.network) {
      setOffline(true);
      toast('刷新失败：连不上面板服务，页面会自动重连', 'err', 6000);
    } else {
      toast('刷新失败：' + e.message, 'err');
    }
  } finally {
    setSpinner(false);
  }
}

async function refreshOne(id) {
  if (state.loadingIds.has(id)) return;
  state.loadingIds.add(id);
  const card = $('.card[data-id="' + id + '"] [data-act=refresh]');
  if (card) card.classList.add('spinning');
  try {
    const r = await api('/usage/api/refresh', 'POST', { id });
    const idx = state.snapshots.findIndex((s) => s.accountId === id);
    if (idx >= 0) state.snapshots[idx] = r.snapshot;
    state.historyAt[id] = 0;
    renderGrid();
    const snap = r.snapshot;
    if (snap.ok) toast(snap.name + '：' + fmtAmount(snap.remaining, snap.unit), 'ok');
    else toast(snap.name + ' 查询失败：' + snap.error, 'err', 5000);
  } catch (e) {
    if (e.network) {
      setOffline(true);
      toast('刷新失败：连不上面板服务，页面会自动重连', 'err', 6000);
    } else {
      toast('刷新失败：' + e.message, 'err');
    }
  } finally {
    state.loadingIds.delete(id);
    renderGrid();
  }
}

/* ---------------- 账号表单 ---------------- */

function providerMeta(id) { return state.providers.find((p) => p.id === id); }

function renderProviderGrid() {
  const wrap = $('#providerGrid');
  wrap.innerHTML = state.providers.map((p) => (
    '<button type="button" class="provider-opt' + (p.id === state.pickedProvider ? ' active' : '') + '" data-pid="' + esc(p.id) + '">' +
      '<span class="pname">' + esc(p.name) + '</span>' +
      '<span class="pvendor">' + esc(p.vendor) + '</span>' +
    '</button>'
  )).join('');
  $$('.provider-opt', wrap).forEach((b) => b.addEventListener('click', () => {
    state.pickedProvider = b.dataset.pid;
    renderProviderGrid();
    renderProviderInfo();
    renderDynamicFields({});
  }));
}

function renderProviderInfo() {
  const p = providerMeta(state.pickedProvider);
  const notes = $('#providerNotes');
  if (p && p.notes) { notes.textContent = p.notes; notes.classList.remove('hidden'); }
  else notes.classList.add('hidden');
  $('#providerFreshness').innerHTML = (p && p.freshness ? p.freshness : []).map((f) => (
    '<div class="fresh ' + esc(f.level) + '" title="' + esc(f.note) + '">' + esc(f.scope) + '：' + esc(f.note) + '</div>'
  )).join('');
}

function fieldHtml(f, value) {
  const id = 'fld_' + f.key;
  const v = value && value[f.key] != null ? value[f.key] : (f.value || '');
  if (f.type === 'select') {
    const opts = (f.options || []).map((o) => {
      const ov = typeof o === 'string' ? o : o.value;
      const ol = typeof o === 'string' ? o : o.label;
      return '<option value="' + esc(ov) + '"' + (String(ov) === String(v) ? ' selected' : '') + '>' + esc(ol) + '</option>';
    }).join('');
    return '<div class="field"><label>' + esc(f.label) + '</label><select id="' + id + '" data-key="' + esc(f.key) + '">' + opts + '</select>' +
      (f.hint ? '<p class="hint">' + esc(f.hint) + '</p>' : '') + '</div>';
  }
  if (f.type === 'textarea') {
    return '<div class="field"><label>' + esc(f.label) + '</label><textarea id="' + id + '" data-key="' + esc(f.key) + '" placeholder="' + esc(f.placeholder || '') + '">' + esc(v) + '</textarea>' +
      (f.hint ? '<p class="hint">' + esc(f.hint) + '</p>' : '') + '</div>';
  }
  const type = f.type || 'text';
  return '<div class="field"><label>' + esc(f.label) + '</label>' +
    '<input type="' + esc(type) + '" id="' + id + '" data-key="' + esc(f.key) + '" value="' + esc(v) + '" placeholder="' + esc(f.placeholder || '') + '"' + (f.required ? ' required' : '') + '>' +
    (f.hint ? '<p class="hint">' + esc(f.hint) + '</p>' : '') + '</div>';
}

function renderDynamicFields(options) {
  const p = providerMeta(state.pickedProvider);
  const wrap = $('#dynamicFields');
  wrap.innerHTML = '';
  if (!p) return;
  (p.fields || []).forEach((f) => {
    const html = fieldHtml(f, options);
    wrap.insertAdjacentHTML('beforeend', html);
    if (f.type === 'password') {
      const el = $('#fld_' + f.key);
      // 密码类字段：编辑时留空表示「不修改」
      const masked = options && options['__masked__' + f.key];
      if (masked) {
        el.value = '';
        el.placeholder = '保持不变（当前：' + masked + '）';
      }
    }
  });
}

function openAccountModal(account) {
  state.editingId = account ? account.id : null;
  $('#accountModalTitle').textContent = account ? '编辑账号' : '添加账号';
  $('#accName').value = account ? account.name : '';
  $('#accThreshold').value = (account && account.warnThreshold != null) ? account.warnThreshold : '';
  $('#accEnabled').value = (account && account.enabled === false) ? 'no' : 'yes';
  $('#accUpstream').value = account ? (account.upstream || '') : '';
  // 上游名必须与网关里的名字一致，gate 才查得到；直接把现有名字列给用户选
  const gwNames = [...new Set((state.snapshots || [])
    .flatMap((s) => s.gateUpstreams || []).filter(Boolean))];
  if (gwNames.length) {
    $('#accUpstream').placeholder = '如 ' + gwNames[0] + '；留空按厂商自动匹配';
    const dl = $('#gwUpstreamList');
    if (dl) dl.innerHTML = gwNames.map((n) => '<option value="' + esc(n) + '"></option>').join('');
  }
  $('#accForceAllow').value = (account && account.forceAllow) ? 'yes' : 'no';

  // 估算余额：基准值 / 起算时间 / 单价 / 模型前缀（都挂在 options 上，后端 applyEstimate 读）
  const o = (account && account.options) || {};
  const pad = (n) => String(n).padStart(2, '0');
  const toLocal = (ms) => {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  };
  $('#accEstBase').value = o.estBase != null ? o.estBase : '';
  $('#accEstAt').value = o.estBaseAt ? toLocal(Number(o.estBaseAt)) : '';
  $('#accEstIn').value = o.estPriceIn != null ? o.estPriceIn : '';
  $('#accEstOut').value = o.estPriceOut != null ? o.estPriceOut : '';
  $('#accEstModels').value = o.estModels || '';
  // 已经配过估算的，直接把折叠区展开，省得点两下找
  const estBox = $('#estBox');
  if (estBox) estBox.open = !!(o.estBase != null && Number(o.estBase) > 0);

  state.pickedProvider = account ? account.provider : state.pickedProvider;

  const opt = {};
  if (account) {
    Object.assign(opt, account.options || {});
    Object.keys(account.masked || {}).forEach((k) => { opt['__masked__' + k] = account.masked[k]; });
  }
  renderProviderGrid();
  renderProviderInfo();
  renderDynamicFields(opt);
  openModal('accountModal');
}

function collectForm() {
  const p = providerMeta(state.pickedProvider);
  const cred = {};
  const opts = {};
  (p.fields || []).forEach((f) => {
    const el = $('#fld_' + f.key);
    if (!el) return;
    const val = el.value.trim();
    if (f.type === 'password') {
      if (val) cred[f.key] = val;          // 留空 = 保持原值
    } else {
      opts[f.key] = val;
    }
  });
  const thresholdRaw = $('#accThreshold').value.trim();

  // 估算余额：空值写 null 而不是删键——store 是浅合并，只有显式置空才能清掉旧基准
  const numOrNull = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };
  opts.estBase = numOrNull($('#accEstBase').value);
  opts.estPriceIn = numOrNull($('#accEstIn').value);
  opts.estPriceOut = numOrNull($('#accEstOut').value);
  const atRaw = $('#accEstAt').value;
  opts.estBaseAt = atRaw ? new Date(atRaw).getTime() : null;
  opts.estModels = $('#accEstModels').value.trim();

  return {
    id: state.editingId,
    name: $('#accName').value.trim() || (p ? p.name : '未命名'),
    provider: state.pickedProvider,
    credential: cred,
    options: opts,
    warnThreshold: thresholdRaw === '' ? null : Number(thresholdRaw),
    upstream: $('#accUpstream').value.trim(),
    forceAllow: $('#accForceAllow').value === 'yes',
    enabled: $('#accEnabled').value !== 'no',
  };
}

async function saveAccount() {
  const payload = collectForm();
  // 前端校验必填
  const p = providerMeta(state.pickedProvider);
  for (const f of (p.fields || [])) {
    if (!f.required) continue;
    const el = $('#fld_' + f.key);
    if (!el || !el.value.trim()) {
      if (f.type === 'password' && state.editingId) continue; // 编辑时留空合法
      toast('请填写：' + f.label, 'err');
      return;
    }
  }
  try {
    await api('/usage/api/accounts', 'POST', payload);
    closeModal('accountModal');
    toast('已保存', 'ok');
    await reload();
    await refreshAll();
  } catch (e) {
    toast('保存失败：' + e.message, 'err', 5000);
  }
}

async function testConnection() {
  const payload = collectForm();
  const btn = $('#btnTestConn');
  btn.disabled = true;
  btn.classList.add('spin');
  try {
    const probe = Object.assign({}, payload, { id: null });
    const r = await api('/usage/api/accounts', 'POST', probe);
    try {
      const res = await api('/usage/api/refresh', 'POST', { id: r.account.id });
      const snap = res.snapshot;
      if (snap.ok) {
        toast('连接成功：' + snap.name + ' 余额 ' + fmtAmount(snap.remaining, snap.unit), 'ok', 5000);
      } else {
        toast('连接失败：' + snap.error, 'err', 6000);
      }
    } finally {
      // 测试用的临时账号立刻删掉
      await api('/usage/api/accounts/' + r.account.id + '/delete', 'POST').catch(() => {});
    }
  } catch (e) {
    toast('测试失败：' + e.message, 'err', 5000);
  } finally {
    btn.disabled = false;
    btn.classList.remove('spin');
  }
}

async function removeAccount(id, name) {
  confirmBox('删除账号', '确定删除「' + name + '」？它的历史记录也会一并清掉，密钥无法恢复。', async () => {
    try {
      await api('/usage/api/accounts/' + id + '/delete', 'POST');
      // 立刻从本地状态里摘掉，不等下一次刷新
      state.snapshots = (state.snapshots || []).filter((s) => s.accountId !== id);
      state.accounts = (state.accounts || []).filter((a) => a.id !== id);
      renderGrid();
      toast('已删除', 'ok');
      await reload();
    } catch (e) { toast('删除失败：' + e.message, 'err'); }
  }, '删除');
}

async function clearHistory(id, name) {
  confirmBox('清空历史', '将清空「' + name + '」本地保存的额度曲线，今日/近 7 日消耗会重新累计。', async () => {
    await api('/usage/api/accounts/' + id + '/clear-history', 'POST');
    state.history[id] = [];
    state.historyAt[id] = 0;
    toast('已清空', 'ok');
    await refreshOne(id);
  }, '清空');
}

async function showRaw(id, name) {
  openModal('rawModal');
  $('#rawHint').textContent = name + ' · 接口返回的原始 JSON，用于核对字段（例如发现余额字段路径变了的话，可在编辑里手动指定）。';
  $('#rawBox').textContent = '加载中…';
  try {
    const r = await api('/usage/api/accounts/' + id + '/raw');
    $('#rawBox').textContent = r.raw == null ? '暂无数据（先刷新一次）' : JSON.stringify(r.raw, null, 2);
  } catch (e) {
    $('#rawBox').textContent = '读取失败：' + e.message;
  }
}

/* ---------------- 设置 ---------------- */

/* 收件邮箱：动态列表，可增删任意多个（上限 MAX_ALERT_TO）。
   后端只存数组，这里负责渲染、去重、格式校验。 */
const MAX_ALERT_TO = 20;
const MAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function renumberMails() {
  const rows = $$('#alertToList .mail-row');
  rows.forEach((r, i) => {
    const idx = r.querySelector('.mail-idx');
    if (idx) idx.textContent = String(i + 1);
  });
  const btn = $('#btnAddMail');
  if (btn) {
    btn.disabled = rows.length >= MAX_ALERT_TO;
    btn.textContent = rows.length >= MAX_ALERT_TO
      ? '已达上限 ' + MAX_ALERT_TO + ' 个'
      : '＋ 添加邮箱';
  }
}

function addMailRow(value) {
  const list = $('#alertToList');
  if (!list) return null;
  if (list.children.length >= MAX_ALERT_TO) {
    toast('最多添加 ' + MAX_ALERT_TO + ' 个收件邮箱', 'err', 4000);
    return null;
  }
  const row = document.createElement('div');
  row.className = 'mail-row';
  row.innerHTML = '<span class="mail-idx"></span>' +
    '<input type="email" class="mail-input" placeholder="you@example.com" autocomplete="off" spellcheck="false">' +
    '<button type="button" class="btn btn-ghost mail-del" title="删除这个邮箱">删除</button>';
  const input = row.querySelector('.mail-input');
  input.value = value || '';
  input.addEventListener('input', () => {
    const v = input.value.trim();
    row.classList.toggle('invalid', !!v && !MAIL_RE.test(v));
  });
  list.appendChild(row);
  renumberMails();
  return input;
}

function setMailRows(list) {
  const box = $('#alertToList');
  if (!box) return;
  box.innerHTML = '';
  const arr = (Array.isArray(list) ? list : [])
    .map((x) => String(x == null ? '' : x).trim())
    .filter(Boolean)
    .slice(0, MAX_ALERT_TO);
  arr.forEach((v) => addMailRow(v));
  if (!box.children.length) addMailRow('');   // 空配置也给一行空输入框
  renumberMails();
}

/** 收集当前列表里的邮箱：去空、去重（忽略大小写）、只留格式正确的 */
function collectMails() {
  const out = [];
  const seen = new Set();
  $$('#alertToList .mail-row').forEach((row) => {
    const input = row.querySelector('.mail-input');
    if (!input) return;
    const v = input.value.trim();
    const ok = !v || MAIL_RE.test(v);
    row.classList.toggle('invalid', !!v && !ok);
    if (v && ok) {
      const k = v.toLowerCase();
      if (!seen.has(k)) { seen.add(k); out.push(v); }
    }
  });
  return out;
}

/** 有非法邮箱时拦下保存，并聚焦到第一处 */
function firstBadMail() {
  const bad = $('#alertToList .mail-row.invalid .mail-input');
  if (bad) { bad.focus(); return bad.value.trim(); }
  return '';
}

/* 熔断设置的效果预览：直接把「提醒阈值 × 比例 = 熔断线」算给用户看，
   避免存完设置还得自己去猜到底多少金额会断。 */
function updateBlockPreview() {
  const el = $('#blockPreview');
  if (!el) return;
  const on = $('#blockEnabled').checked;
  const useEst = $('#blockUseEstimate').checked;
  const pct = Number($('#blockRatio').value) || 50;
  const th = Number($('#alertThreshold').value) || 0;
  const line = th * pct / 100;
  $('#blockRatioHint').textContent = pct + '%';
  el.className = 'block-preview' + (on ? '' : ' off');
  el.innerHTML = on
    ? '<b>当前生效</b><span>余额 ≤ ' + fmtAmount(line, 'CNY') + ' 时熔断，该上游请求直接 402' +
      '<i>全局阈值 ' + fmtAmount(th, 'CNY') + ' × ' + pct + '% · ' +
      (useEst ? '估算余额参与' : '估算余额不参与') + '</i></span>'
    : '<b>已关闭</b><span>余额见底也继续放行，只发提醒邮件<i>打开下方「启用余额熔断」后立即生效</i></span>';
}

function fillSettings() {
  const a = state.alert || {};
  setMailRows(a.to);
  $('#alertThreshold').value = a.globalThreshold != null ? a.globalThreshold : 10;
  $('#alertRemind').value = a.remindIntervalMin != null ? a.remindIntervalMin : 180;
  $('#alertEnabled').checked = a.enabled !== false;
  $('#alertRecover').checked = a.notifyOnRecover !== false;
  $('#alertPool').checked = a.notifyOnPoolDown !== false;
  $('#alertProbe').checked = a.notifyOnProbeFail !== false;
  $('#alertEta').value = a.etaDays != null ? a.etaDays : 3;
  $('#reportEnabled').checked = a.reportEnabled === true;
  $('#reportHour').value = a.reportHour != null ? a.reportHour : 9;
  $('#smtpHost').value = a.smtpHost || 'smtp.163.com';
  $('#smtpPort').value = a.smtpPort || 465;
  $('#smtpUser').value = a.smtpUser || '';
  $('#smtpPass').value = '';
  $('#ratioHint').textContent = Math.round((a.criticalRatio || 0.2) * 100) + '%';

  // 余额熔断：开关、线比例、估算是否参与
  const brRaw = Number(a.blockRatio);
  const brPct = Number.isFinite(brRaw) && brRaw > 0 && brRaw <= 1 ? Math.round(brRaw * 100) : 50;
  $('#blockEnabled').checked = a.blockEnabled !== false;
  $('#blockUseEstimate').checked = a.blockUseEstimate !== false;
  $('#blockNotify').checked = a.notifyOnBlock !== false;
  $('#blockNotifyRecover').checked = a.notifyOnUnblock !== false;
  $('#blockRatio').value = brPct;
  updateBlockPreview();
  syncGateMuteHint();

  const banner = $('#alertBanner');
  const recipients = (a.to || []).filter(Boolean);
  if (!recipients.length) {
    banner.className = 'alert-banner bad';
    banner.textContent = '还没填收件邮箱，告警邮件不会发送。点「添加邮箱」可以填任意多个，全部会同时收到提醒。';
  } else {
    banner.className = 'alert-banner ok';
    banner.textContent = '余额提醒将同时发送至 ' + recipients.length + ' 个邮箱：' +
      recipients.join('、') + '（发件通道：' + (a.smtpUser || '未配置') + '）';
  }

  $('#setInterval').value = state.settings.refreshIntervalSec || 300;
  $('#setCompact').value = state.settings.compactMode ? 'yes' : 'no';
  $('#urlList').innerHTML = (state.urls || []).map((u) => '<code>' + esc(u) + '</code>').join('');
}

async function saveSettings() {
  const bad = firstBadMail();
  if (bad) {
    toast('邮箱格式不对：' + bad, 'err', 5000);
    return;
  }
  const payload = {
    enabled: $('#alertEnabled').checked,
    notifyOnRecover: $('#alertRecover').checked,
    to: collectMails(),
    globalThreshold: Number($('#alertThreshold').value) || 10,
    remindIntervalMin: Number($('#alertRemind').value) || 180,
    notifyOnPoolDown: $('#alertPool').checked,
    notifyOnProbeFail: $('#alertProbe').checked,
    etaDays: Math.max(0, Number($('#alertEta').value) || 0),
    reportEnabled: $('#reportEnabled').checked,
    reportHour: Math.min(23, Math.max(0, Number($('#reportHour').value) || 0)),
    // 熔断三件套：开关 / 线比例 / 估算是否参与
    blockEnabled: $('#blockEnabled').checked,
    blockRatio: Math.min(1, Math.max(0.1, (Number($('#blockRatio').value) || 50) / 100)),
    blockUseEstimate: $('#blockUseEstimate').checked,
    notifyOnBlock: $('#blockNotify').checked,
    notifyOnUnblock: $('#blockNotifyRecover').checked,
    smtpHost: $('#smtpHost').value.trim(),
    smtpPort: Number($('#smtpPort').value) || 465,
  };
  const pass = $('#smtpPass').value.trim();
  if (pass) payload.smtpPass = pass;
  const user = $('#smtpUser').value.trim();
  if (user) payload.smtpUser = user;

  try {
    await api('/usage/api/settings', 'POST', {
      refreshIntervalSec: Number($('#setInterval').value) || 300,
      compactMode: $('#setCompact').value === 'yes',
    });
    const r = await api('/usage/api/alert', 'POST', payload);
    state.alert = r.alert;
    toast('设置已保存', 'ok');
    closeModal('settingsModal');
    // 熔断参数改了要立刻按新熔断线重算，不等下一轮定时刷新
    api('/usage/api/refresh', 'POST', {}).catch(() => {});
    await reload();
  } catch (e) {
    toast('保存失败：' + e.message, 'err', 5000);
  }
}

async function loadAlertLog() {
  try {
    const r = await api('/usage/api/alert/log');
    const list = $('#alertLogList');
    if (!r.log.length) {
      list.innerHTML = '<p class="hint">还没有发送过告警邮件。余额跌到阈值以下时会自动发送。</p>';
      return;
    }
    list.innerHTML = r.log.map((l) => (
      '<div class="log-item' + (l.ok ? '' : ' bad') + '">' +
        '<span class="lg-time">' + esc(new Date(l.at).toLocaleString('zh-CN', { hour12: false })) + '</span>' +
        '<span class="lg-msg">' + esc(l.ok ? '已发送至 ' + l.recipients + ' 个邮箱' : '发送失败：' + l.error) +
        '<br>' + esc((l.accounts || []).join('、')) + ' · ' + esc(l.subject || '') + '</span>' +
      '</div>'
    )).join('');
  } catch (e) { /* noop */ }
}

/* ---------------- 每秒 tick ---------------- */

function tick() {
  // 相对时间
  $$('[data-rel]').forEach((el) => {
    const id = el.dataset.rel;
    const s = state.snapshots.find((x) => x.accountId === id);
    if (s) el.textContent = '上次刷新 ' + relTime(s.updatedAt);
  });
  // 倒计时环
  const intervalMs = Math.max(10, Number(state.settings.refreshIntervalSec) || 300) * 1000;
  const remain = Math.max(0, state.nextRefreshAt - Date.now());
  const ratio = state.settings.autoRefresh === false ? 0 : Math.max(0, Math.min(1, remain / intervalMs));
  const C = 2 * Math.PI * 15.5;
  $('#ringFg').style.strokeDasharray = String(C);
  $('#ringFg').style.strokeDashoffset = String(C * (1 - ratio));
  $('#autoHint').textContent = state.settings.autoRefresh === false
    ? '已关闭'
    : fmtCountdown(Math.ceil(remain / 1000));
  $('#autoSwitch').checked = state.settings.autoRefresh !== false;
}

/* --------- 浏览器通知：替代桌面端 exe 的托盘提醒，页面开着就能收到 --------- */
function notifyDesktop(list) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  list.slice(0, 3).forEach((e) => {
    const money = e.remaining != null && e.unit
      ? `剩余 ${e.remaining} ${e.unit}`
      : (e.remaining != null ? `剩余 ${e.remaining}` : '');
    const body = [money, e.note].filter(Boolean).join(' · ').slice(0, 140);
    try {
      const n = new Notification(e.level >= 2 ? `余额告急：${e.name}` : `余额提醒：${e.name}`, {
        body: body || '请打开网关面板查看',
        tag: 'llm-alert-' + e.name,
        requireInteraction: e.level >= 2,
      });
      n.onclick = () => { window.focus(); n.close(); };
    } catch (err) { /* 部分环境禁用构造器，忽略 */ }
  });
}

function refreshNotifyBtn() {
  const btn = $('#btnNotifyPerm');
  if (!btn) return;
  if (!('Notification' in window)) { btn.textContent = '当前浏览器不支持通知'; btn.disabled = true; return; }
  if (Notification.permission === 'granted') { btn.textContent = '桌面通知已开启'; btn.disabled = true; }
  else if (Notification.permission === 'denied') { btn.textContent = '通知被浏览器拦截，请在地址栏左侧放行'; btn.disabled = true; }
  else { btn.textContent = '开启桌面通知'; btn.disabled = false; }
}

/* ---------------- SSE ---------------- */

function connectSSE() {
  try {
    const es = new EventSource('/usage/api/events');
    es.onmessage = (ev) => {
      let payload;
      try { payload = JSON.parse(ev.data); } catch (e) { return; }
      if (payload.type === 'snapshot') {
        state.snapshots = payload.data;
        if (payload.gateDiag) state.gateDiag = payload.gateDiag;
        if (payload.fromSchedule) state.nextRefreshAt = Date.now() + Math.max(10, Number(state.settings.refreshIntervalSec) || 300) * 1000;
        renderGrid();
      } else if (payload.type === 'account') {
        const idx = state.snapshots.findIndex((s) => s.accountId === payload.data.accountId);
        if (idx >= 0) state.snapshots[idx] = payload.data;
        else state.snapshots.push(payload.data);
        state.historyAt[payload.data.accountId] = 0;
        renderGrid();
      } else if (payload.type === 'settings') {
        state.settings = payload.settings;
        state.nextRefreshAt = Date.now() + Math.max(10, Number(state.settings.refreshIntervalSec) || 300) * 1000;
      } else if (payload.type === 'tick') {
        state.nextRefreshAt = payload.nextRefreshAt;
      } else if (payload.type === 'alert') {
        notifyDesktop(payload.data || []);
      }
    };
    es.onopen = () => { if (offlineSince) healthCheck(); };
    es.onerror = () => { /* 浏览器会自动重连；离线由健康检查判定 */ };
  } catch (e) { /* noop */ }
}

/* ---------------- 初始化 ---------------- */

async function reload() {
  const r = await api('/usage/api/bootstrap');
  state.providers = r.providers;
  state.accounts = r.accounts;
  state.settings = r.settings;
  state.alert = r.alert;
  state.urls = r.urls;
  state.alertStates = r.alertStates || {};
  if (r.snapshots) state.snapshots = r.snapshots;
  state.gateDiag = r.gateDiag || state.gateDiag || [];
  $('#hostline').textContent = '本地运行 · Node ' + (r.versions ? r.versions.node : '') + ' · 数据不出本机';
  state.nextRefreshAt = Date.now() + Math.max(10, Number(state.settings.refreshIntervalSec) || 300) * 1000;
  $('#grid').classList.toggle('compact', !!state.settings.compactMode);
  renderGrid();
}

function bindEvents() {
  const gb = $('#gateBar');
  if (gb) gb.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'gate-import') importUpstreams();
    else if (btn.dataset.act === 'gate-fix') {
      const a = (state.accounts || []).find((x) => x.id === btn.dataset.id);
      if (a) openAccountModal(a);
    } else if (btn.dataset.act === 'gate-mute') {
      muteGate([btn.dataset.key]);
    } else if (btn.dataset.act === 'gate-mute-all') {
      let keys = [];
      try { keys = JSON.parse(btn.dataset.keys || '[]'); } catch (e2) { keys = []; }
      muteGate(Array.isArray(keys) ? keys : []);
    }
  });

  const rg = $('#btnRestoreGate');
  if (rg) rg.addEventListener('click', restoreGateMute);

  $('#btnRefreshAll').addEventListener('click', refreshAll);
  $('#btnAdd').addEventListener('click', () => openAccountModal(null));
  $('#btnEmptyAdd').addEventListener('click', () => openAccountModal(null));

  // 独立访问时的顶栏入口
  if (window.parent === window) {
    $('#soloRefresh').addEventListener('click', refreshAll);
    $('#soloAdd').addEventListener('click', () => openAccountModal(null));
    $('#soloSettings').addEventListener('click', () => { fillSettings(); loadAlertLog(); openModal('settingsModal'); });
  }
  $('#btnSettings').addEventListener('click', () => { fillSettings(); loadAlertLog(); openModal('settingsModal'); });
  $('#btnSaveAccount').addEventListener('click', saveAccount);
  $('#btnTestConn').addEventListener('click', testConnection);
  $('#btnSaveSettings').addEventListener('click', saveSettings);

  $('#autoSwitch').addEventListener('change', async (e) => {
    await api('/usage/api/settings', 'POST', { autoRefresh: e.target.checked });
    state.settings.autoRefresh = e.target.checked;
    state.nextRefreshAt = Date.now() + Math.max(10, Number(state.settings.refreshIntervalSec) || 300) * 1000;
  });

  $('#grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const card = btn.closest('.card');
    const id = card.dataset.id;
    const snap = state.snapshots.find((s) => s.accountId === id) || {};
    const act = btn.dataset.act;
    if (act === 'refresh') refreshOne(id);
    else if (act === 'edit') openAccountModal(state.accounts.find((a) => a.id === id));
    else if (act === 'delete') removeAccount(id, snap.name || '');
    else if (act === 'raw') showRaw(id, snap.name || '');
    else if (act === 'clear') clearHistory(id, snap.name || '');
    else if (act === 'toggle') {
      api('/usage/api/accounts/' + id + '/toggle', 'POST').then(() => reload());
    }
  });

  $$('#settingsTabs .tab').forEach((t) => t.addEventListener('click', () => {
    $$('#settingsTabs .tab').forEach((x) => x.classList.remove('active'));
    t.classList.add('active');
    $$('.tab-panel').forEach((p) => p.classList.add('hidden'));
    const panel = $('[data-panel="' + t.dataset.tab + '"]');
    if (panel) panel.classList.remove('hidden');
    if (t.dataset.tab === 'log') loadAlertLog();
  }));

  // 熔断设置：改任何一项都立即重算「熔断线」预览
  ['blockEnabled', 'blockUseEstimate'].forEach((id) => {
    const el = $('#' + id);
    if (el) el.addEventListener('change', updateBlockPreview);
  });
  if ($('#blockRatio')) $('#blockRatio').addEventListener('input', updateBlockPreview);
  if ($('#alertThreshold')) $('#alertThreshold').addEventListener('input', updateBlockPreview);

  // 收件邮箱列表：加一行 / 删一行 / 回车续行
  if ($('#btnAddMail')) {
    $('#btnAddMail').addEventListener('click', () => {
      const input = addMailRow('');
      if (input) input.focus();
    });
  }
  if ($('#alertToList')) {
    $('#alertToList').addEventListener('click', (e) => {
      const btn = e.target.closest('.mail-del');
      if (!btn) return;
      const row = btn.closest('.mail-row');
      const rows = $$('#alertToList .mail-row');
      if (rows.length <= 1) {
        const input = row.querySelector('.mail-input');
        if (input) { input.value = ''; row.classList.remove('invalid'); input.focus(); }
      } else {
        row.remove();
      }
      renumberMails();
    });
    $('#alertToList').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const input = e.target.closest('.mail-input');
      if (!input) return;
      e.preventDefault();
      const next = addMailRow('');
      if (next) next.focus();
    });
  }

  const nbtn = $('#btnNotifyPerm');
  if (nbtn) {
    refreshNotifyBtn();
    nbtn.addEventListener('click', async () => {
      try { await Notification.requestPermission(); } catch (e) { /* 忽略 */ }
      refreshNotifyBtn();
    });
  }

  $('#btnTestMail').addEventListener('click', async () => {
    const btn = $('#btnTestMail');
    const result = $('#mailTestResult');
    const bad = firstBadMail();
    if (bad) {
      result.textContent = '邮箱格式不对：' + bad;
      toast('邮箱格式不对：' + bad, 'err', 5000);
      return;
    }
    const to = collectMails();
    if (!to.length) {
      result.textContent = '请先填写至少一个收件邮箱';
      toast('请先填写至少一个收件邮箱', 'err', 4000);
      return;
    }
    btn.disabled = true;
    result.textContent = '正在发送…';
    try {
      // 先保存当前填写的收件邮箱，确保测试邮件能到新填的地址
      await api('/usage/api/alert', 'POST', { to });
      const r = await api('/usage/api/alert/test', 'POST');
      result.textContent = '已发往 ' + r.result.recipients + ' 个邮箱，请查收（可能进垃圾箱）';
      toast('测试邮件已发送', 'ok');
      state.alert = (await api('/usage/api/bootstrap')).alert;
      fillSettings();
      loadAlertLog();
    } catch (e) {
      result.textContent = '发送失败：' + e.message;
      toast('发送失败：' + e.message, 'err', 6000);
    } finally {
      btn.disabled = false;
    }
  });

  window.addEventListener('resize', () => {
    (state.snapshots || []).forEach((s) => drawSpark(s.accountId));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $$('.modal-mask').forEach((m) => m.classList.add('hidden'));
  });
  const rb = document.getElementById('btnRetry');
  if (rb) {
    rb.addEventListener('click', async () => {
      rb.disabled = true;
      const ok = await healthCheck();
      if (ok) { try { await reload(); renderGrid(); } catch (e) { /* ignore */ } }
      rb.disabled = false;
    });
  }
}

(async function init() {
  // 直接打开 /usage/ 时启用独立顶栏；嵌在主页面 iframe 里则由外层工具条承担
  if (window.parent === window) document.body.classList.add('solo');
  try {
    await reload();
    setOffline(false);
  } catch (e) {
    if (e.network) {
      setOffline(true);
    } else {
      toast('无法连接本地服务：' + e.message, 'err', 8000);
    }
  }
  // 可滚动区域底部渐隐：滚到底就取消，避免「看起来只有这么多」
  function initFadeScroll() {
    document.querySelectorAll('.modal-body, .log-list, .raw-box')
      .forEach((el) => {
        if (el.dataset.fadeReady) return;
        el.dataset.fadeReady = '1';
        el.classList.add('fade-bottom');
        const update = () => {
          const atEnd = el.scrollHeight <= el.clientHeight + 1
            || (el.scrollTop + el.clientHeight >= el.scrollHeight - 2);
          el.classList.toggle('at-end', atEnd);
        };
        el.addEventListener('scroll', update, { passive: true });
        if (window.ResizeObserver) new ResizeObserver(update).observe(el);
        if (window.MutationObserver) new MutationObserver(update).observe(el, { childList: true, subtree: true });
        update();
      });
  }
  initFadeScroll();

  bindEvents();
  connectSSE();
  setInterval(tick, 1000);
  tick();

  // 供主页面工具条调用（同源 iframe 直接读 contentWindow.__usage）
  window.__usage = {    refreshAll: () => refreshAll(),
    add: () => openAccountModal(null),
    openSettings: () => { fillSettings(); loadAlertLog(); openModal('settingsModal'); },
    setAuto: async (v) => {
      const on = !!v;
      try { await api('/usage/api/settings', 'POST', { autoRefresh: on }); } catch (e) { /* 保持 UI 同步 */ }
      state.settings.autoRefresh = on;
      state.nextRefreshAt = Date.now() + Math.max(10, Number(state.settings.refreshIntervalSec) || 300) * 1000;
      const sw = $('#autoSwitch');
      if (sw) sw.checked = on;
      updateSummary();
    },
  };
})();
