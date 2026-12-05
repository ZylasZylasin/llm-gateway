'use strict';

// WorkBuddy 账号池页面：只做展示与转发，所有账号逻辑在 wb2api 面板里。
const $ = (id) => document.getElementById(id);

const S = {
  status: null,
  accounts: [],
  overview: null,
  schedule: null,
  loading: false,
  pollTimer: null,
  loginState: '',
  loginDeadline: 0,
};

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const fmt = (n) => (n == null || Number.isNaN(Number(n)) ? '—' : Number(n).toLocaleString('zh-CN'));

function ago(t) {
  if (!t) return '—';
  const d = new Date(t);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 2000) return '—';
  const diff = Date.now() - d.getTime();
  if (diff < 0) return '刚刚';
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
  if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前';
  return Math.floor(diff / 86400e3) + ' 天前';
}

function dur(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 60) return s + ' 秒';
  if (s < 3600) return Math.round(s / 60) + ' 分钟';
  return (s / 3600).toFixed(1) + ' 小时';
}

async function api(p, opts) {
  const o = opts || {};
  const r = await fetch('/wb/api/' + p, {
    method: o.method || 'GET',
    headers: o.body ? { 'content-type': 'application/json' } : undefined,
    body: o.body ? JSON.stringify(o.body) : undefined,
    cache: 'no-store',
  });
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch (_) { j = { raw: text }; }
  if (!r.ok || (j && j.ok === false)) {
    throw new Error((j && (j.error || j.message)) || ('HTTP ' + r.status));
  }
  return j;
}

/* ---------------- toast ---------------- */

let toastEl = null;
function toast(msg, ok) {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99;max-width:420px;padding:10px 14px;'
      + 'border-radius:9px;font-size:12.5px;line-height:1.5;box-shadow:0 8px 30px rgba(0,0,0,.5);transition:opacity .2s';
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.style.background = ok ? 'rgba(61,220,151,.14)' : 'rgba(248,113,113,.14)';
  toastEl.style.border = '1px solid ' + (ok ? 'rgba(61,220,151,.4)' : 'rgba(248,113,113,.4)');
  toastEl.style.color = ok ? '#9df3ca' : '#ffc4c4';
  toastEl.style.opacity = '1';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.style.opacity = '0'; }, 4200);
}

/* ---------------- 状态判定 ---------------- */

function accountState(a) {
  const now = Date.now();
  const breaker = a.breaker_until ? (new Date(a.breaker_until) - now) / 1000 : 0;
  const degrade = a.degrade_until ? (new Date(a.degrade_until) - now) / 1000 : 0;
  const cool = Math.max(Number(a.cool_remaining_sec) || 0, breaker > 0 ? breaker : 0, degrade > 0 ? degrade : 0);
  if (a.disabled) return { cls: 'off', tag: 'err', text: '已禁用', cool: 0, frozen: true };
  if (a.paused) return { cls: 'off', tag: 'mute', text: '已暂停', cool: 0, frozen: false };
  if (cool > 0) {
    let kind = '限流冷却';
    if (breaker > Math.max(a.cool_remaining_sec || 0, degrade > 0 ? degrade : 0)) kind = '熔断';
    else if (degrade > (a.cool_remaining_sec || 0)) kind = '连败降权';
    else if (a.cool_kind === 'hard_credit') kind = '积分冷却';
    return { cls: 'cool', tag: 'warn', text: kind + ' · ' + dur(cool), cool, frozen: true };
  }
  return { cls: '', tag: 'ok', text: '可用', cool: 0, frozen: false };
}

/* ---------------- 渲染 ---------------- */

function setSvc(st) {
  const el = $('svc');
  const map = {
    ready: ['ok', '面板运行中'],
    starting: ['warn', '面板启动中…'],
    stopped: ['warn', '面板未启动'],
    crashed: ['warn', '面板已退出，正在拉起'],
    failed: ['err', '面板启动失败'],
    missing: ['err', '缺少 wb2api.exe'],
  };
  const [c, t] = map[st.status] || ['', st.status];
  el.className = 'chip ' + c;
  el.textContent = t;
  el.title = st.error || '';
}

function banner(text, kind) {
  const el = $('banner');
  if (!text) { el.classList.add('hidden'); return; }
  el.className = 'banner' + (kind === 'warn' ? ' warn' : '');
  el.textContent = text;
}

function renderKpi() {
  const ov = S.overview || {};
  const list = S.accounts;
  const total = Number(ov.total != null ? ov.total : list.length) || 0;
  const healthy = Number(ov.healthy != null ? ov.healthy : list.filter((a) => accountState(a).tag === 'ok').length) || 0;

  $('kHealthy').textContent = healthy + ' / ' + total;
  $('kHealthySub').textContent = total ? Math.round((healthy / total) * 100) + '% 可用' : '账号池为空';

  let sum = 0;
  let unlimited = 0;
  let unknown = 0;
  for (const a of list) {
    if (a.credits_total === -1) { unlimited += 1; continue; }
    if (a.credits == null) { unknown += 1; continue; }
    sum += Number(a.credits) || 0;
  }
  $('kCredits').textContent = fmt(sum) + (unlimited ? ' + 不限' : '');
  $('kCreditsSub').textContent = unknown ? unknown + ' 个账号余额未查询' : '全部账号合计';

  const bad = list.filter((a) => {
    const st = accountState(a);
    return a.disabled || st.cool > 0;
  }).length;
  $('kBad').textContent = bad;

  const eligible = list.filter((a) => !a.enterprise && !a.disabled);
  const done = eligible.filter((a) => a.checkin_done).length;
  $('kCheckin').textContent = eligible.length ? done + ' / ' + eligible.length : '—';
  $('kCheckinSub').textContent = eligible.length
    ? (done === eligible.length ? '全部已完成' : '未签到 ' + (eligible.length - done) + ' 个')
    : '无可签到账号';

  const st = S.status || {};
  $('kPanel').textContent = st.status === 'ready' ? 'v' + (ov.version || '—') : (st.status === 'missing' ? '未安装' : '离线');
  $('kPanelSub').textContent = st.status === 'ready'
    ? '已运行 ' + dur(st.uptimeSec) + (st.restarts ? ' · 重启 ' + st.restarts + ' 次' : '')
    : (st.error || '—');

  $('balanceAt').textContent = ov.balance_refreshed_at ? '余额刷新于 ' + ago(ov.balance_refreshed_at) : '';
}

function renderAccounts() {
  const box = $('accounts');
  const list = S.accounts;
  $('empty').classList.toggle('hidden', list.length > 0);
  if (!list.length) { box.innerHTML = ''; return; }

  box.innerHTML = list.map((a) => {
    const st = accountState(a);
    const unlimited = a.credits_total === -1;
    const totalC = Number(a.credits_total) || 0;
    const pct = unlimited ? 100 : (totalC > 0 ? Math.min(100, Math.round((Number(a.credits) || 0) / totalC * 100)) : 0);
    const creditTxt = unlimited ? '不限' : (a.credits == null ? '—' : fmt(a.credits));
    const meta = [];
    if (a.checkin_done) meta.push('今日已签');
    if (a.checkin_streak) meta.push('连续 ' + a.checkin_streak + ' 天');
    if (a.last_checkin_time) meta.push('签到 ' + ago(a.last_checkin_time));
    if (a.in_flight) meta.push('在途 ' + a.in_flight);
    if (a.last_success) meta.push('上次成功 ' + ago(a.last_success));
    if (!meta.length) meta.push(a.enterprise ? '企业版' : '尚未使用');

    return `<div class="acct ${st.cls}" data-uid="${esc(a.uid)}">
      <div class="a-top">
        <div class="a-nm" title="${esc(a.nickname || a.uid)}">${esc(a.nickname || '未命名账号')}${a.realm === 'global' ? '<span class="realm">国际</span>' : ''}${a.enterprise ? '<span class="realm">企业</span>' : ''}</div>
        <span class="tag ${st.tag}">${esc(st.text)}</span>
      </div>
      <div class="a-id" title="${esc(a.uid)}">${esc(a.uid)}</div>
      <div>
        <div class="a-cred"><b>${creditTxt}</b>${!unlimited && totalC > 0 ? `<span class="of">/ ${fmt(totalC)}</span>` : ''}</div>
        <div class="bar-line"><i style="width:${pct}%"></i></div>
      </div>
      <div class="a-meta">${meta.map((m) => `<span>${esc(m)}</span>`).join('')}</div>
      ${a.reason ? `<div class="a-reason">${esc(a.reason)}</div>` : ''}
      <div class="a-acts">
        ${a.enterprise ? '' : `<button data-a="checkin">${a.checkin_done ? '再签到' : '签到'}</button>`}
        <button data-a="balance">${a.enterprise ? '额度' : '余额'}</button>
        ${a.enterprise ? '' : '<button data-a="tasks">任务</button>'}
        ${a.disabled ? '<button data-a="revive">解冻</button>'
          : (st.cool > 0 ? '<button data-a="revive">解冻</button>'
            : (a.paused ? '<button data-a="resume">恢复选号</button>' : '<button data-a="pause">暂停选号</button>'))}
        ${a.disabled ? '' : '<button data-a="disable">禁用</button>'}
        <button class="danger" data-a="remove">移除</button>
      </div>
    </div>`;
  }).join('');
}

/* ---------------- 数据加载 ---------------- */

async function refresh(silent) {
  if (S.loading) return;
  S.loading = true;
  if (!silent) $('btnRefresh').disabled = true;
  try {
    const st = await api('panel/status');
    S.status = st;
    setSvc(st);

    if (st.status === 'missing') {
      banner('没有找到 runtime\\wb2api.exe。把安装包里的 wb2api.exe 放到网关目录的 runtime\\ 下，再点刷新。');
      S.accounts = [];
      S.overview = null;
      renderKpi();
      renderAccounts();
      return;
    }
    if (st.status !== 'ready') {
      banner((st.error || 'WorkBuddy 面板正在启动，请稍候…') + (st.status === 'starting' ? '' : ' 若长时间无变化，点「刷新」重试。'), 'warn');
      setTimeout(() => { if (!S.loading) refresh(true); }, 2500);
      return;
    }
    banner('');

    const [ov, cfg] = await Promise.all([api('overview'), api('config').catch(() => null)]);
    S.overview = ov || {};
    S.accounts = Array.isArray(ov && ov.accounts) ? ov.accounts : [];
    S.schedule = (cfg && cfg.config && cfg.config.schedule) || null;
    renderKpi();
    renderAccounts();
  } catch (e) {
    banner('读取账号池失败：' + e.message);
    setSvc({ status: 'failed', error: e.message });
  } finally {
    S.loading = false;
    $('btnRefresh').disabled = false;
  }
}

/* ---------------- 账号操作 ---------------- */

async function act(uid, action, btn) {
  const labels = {
    checkin: '签到', balance: '刷新余额', revive: '解冻', disable: '禁用',
    pause: '暂停选号', resume: '恢复选号', remove: '移除', tasks: '成长任务',
  };
  if (action === 'remove' && !confirm('移除账号会删除凭证文件，且不可恢复。确认移除？')) return;
  if (action === 'disable' && !confirm('禁用后该账号不再参与选号，需要手动解冻；只想临时让位请用「暂停选号」。确认禁用？')) return;
  if (action === 'tasks' && !confirm('会对该账号执行全部成长任务并自动领取奖励，可能产生少量对话请求。继续？')) return;

  if (btn) btn.disabled = true;
  try {
    const r = await api('accounts/' + encodeURIComponent(uid) + '/' + action, { method: 'POST' });
    let msg = labels[action] + '完成';
    if (action === 'checkin' && r && r.credits != null) msg += '，积分 ' + r.credits + (r.credits_total > 0 ? '/' + r.credits_total : '');
    if (action === 'checkin' && r && r.checkin_message) msg += '（' + r.checkin_message + '）';
    if (action === 'balance' && r && r.credits != null) msg += '：' + r.credits + (r.credits_total > 0 ? '/' + r.credits_total : '');
    if (action === 'tasks' && r && r.claimed) msg += '，已领 ' + r.claimed + ' 积分';
    if (action === 'tasks' && r && r.results) msg += '，' + r.results.length + ' 项已处理';
    toast(msg, true);
  } catch (e) {
    toast(labels[action] + '失败：' + e.message, false);
  } finally {
    if (btn) btn.disabled = false;
    refresh(true);
  }
}

/* ---------------- 批量操作 ---------------- */

async function bulk(kind, btn) {
  const map = {
    checkin_all: { label: '全部签到', started: true },
    balance_all: { label: '刷新全部余额' },
    travel_all: { label: '领取旅行奖励' },
    compensation_all: { label: '领取补偿' },
  };
  if (kind === 'compensation_all' && !confirm('会逐个账号查询并领取可领补偿，账号多时需要几分钟。继续？')) return;
  const m = map[kind];
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = m.label + '中…';
  $('opHint').textContent = m.label + '执行中，请勿关闭页面…';
  try {
    const r = await api(kind, { method: 'POST' });
    if (m.started) {
      $('opHint').textContent = m.label + '已开始，结果会写入面板日志';
      toast(m.label + '已开始', true);
      setTimeout(() => refresh(true), 6000);
      setTimeout(() => refresh(true), 15000);
    } else {
      const s = r && r.summary;
      let extra = '';
      if (s && kind === 'compensation_all') extra = `：领取 ${s.claimed || 0} 个，${s.credit || 0} 积分` + (s.errored ? `，${s.errored} 个查询失败` : '');
      else if (r && Array.isArray(r.accounts)) extra = `：${r.accounts.length} 个账号已刷新`;
      $('opHint').textContent = m.label + '完成' + extra;
      toast(m.label + '完成' + extra, true);
      refresh(true);
    }
  } catch (e) {
    $('opHint').textContent = m.label + '失败：' + e.message;
    toast(m.label + '失败：' + e.message, false);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ---------------- 登录 ---------------- */

function closeLogin() {
  $('loginModal').classList.add('hidden');
  clearInterval(S.pollTimer);
  S.pollTimer = null;
  S.loginState = '';
  $('pollBox').classList.add('hidden');
  $('linkBox').classList.add('hidden');
  $('btnOpenUrl').classList.add('hidden');
  $('btnCopyUrl').classList.add('hidden');
}

async function startLogin() {
  const realm = $('loginRealm').value || 'cn';
  $('btnGetUrl').disabled = true;
  try {
    const r = await api('login/start', { method: 'POST', body: { realm } });
    if (!r || !r.url) throw new Error('面板没有返回授权地址');
    S.loginState = r.state;
    S.loginDeadline = Date.now() + 10 * 60_000;
    $('linkBox').textContent = r.url;
    $('linkBox').classList.remove('hidden');
    $('btnOpenUrl').classList.remove('hidden');
    $('btnCopyUrl').classList.remove('hidden');
    window.open(r.url, 'wb_login', 'width=560,height=760,menubar=no,toolbar=no');
    $('pollBox').classList.remove('hidden');
    $('pollText').textContent = '等待登录…';
    clearInterval(S.pollTimer);
    S.pollTimer = setInterval(pollLogin, 3000);
  } catch (e) {
    toast('获取授权链接失败：' + e.message, false);
  } finally {
    $('btnGetUrl').disabled = false;
  }
}

async function pollLogin() {
  if (!S.loginState) return;
  if (Date.now() > S.loginDeadline) {
    clearInterval(S.pollTimer);
    $('pollText').textContent = '登录超时（10 分钟），请重新获取链接';
    return;
  }
  try {
    const r = await api('login/poll?state=' + encodeURIComponent(S.loginState));
    if (r && r.done) {
      clearInterval(S.pollTimer);
      $('pollText').textContent = '登录成功：' + (r.nickname || r.uid || '');
      toast('账号已添加：' + (r.nickname || r.uid || ''), true);
      setTimeout(() => { closeLogin(); refresh(true); }, 900);
    } else if (r && r.message) {
      $('pollText').textContent = r.message;
    }
  } catch (e) {
    if (/expired|unknown|404|失效/i.test(e.message)) {
      clearInterval(S.pollTimer);
      $('pollText').textContent = '会话已过期，请重新获取链接';
    }
  }
}

/* ---------------- 计划配置 ---------------- */

function openCfg() {
  const s = S.schedule || {};
  const hours = (v, d) => (Array.isArray(v) && v.length ? v.join(', ') : d);
  $('cCheckin').checked = s.checkin_enabled !== false;
  $('hCheckin').value = hours(s.checkin_hours, '9, 21');
  $('cTravel').checked = s.travel_enabled !== false;
  $('hTravel').value = hours(s.travel_hours, '9, 21');
  $('cActivity').checked = s.activity_enabled !== false;
  $('hActivity').value = hours(s.activity_hours, '10');
  $('cKeepalive').checked = s.keepalive_enabled !== false;
  $('hKeepalive').value = hours(s.keepalive_hours, '22');
  $('cfgModal').classList.remove('hidden');
}

function parseHours(text) {
  return String(text || '').split(/[，,\s]+/).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 23);
}

async function saveCfg() {
  const schedule = {
    checkin_enabled: $('cCheckin').checked,
    checkin_hours: parseHours($('hCheckin').value),
    travel_enabled: $('cTravel').checked,
    travel_hours: parseHours($('hTravel').value),
    activity_enabled: $('cActivity').checked,
    activity_hours: parseHours($('hActivity').value),
    keepalive_enabled: $('cKeepalive').checked,
    keepalive_hours: parseHours($('hKeepalive').value),
  };
  $('btnSaveCfg').disabled = true;
  try {
    const r = await api('config', { method: 'POST', body: { schedule } });
    const n = (r && r.restart_required || []).length;
    toast(n ? '已保存，其中 ' + n + ' 项需重启面板生效' : '计划已保存并生效', true);
    $('cfgModal').classList.add('hidden');
    refresh(true);
  } catch (e) {
    toast('保存失败：' + e.message, false);
  } finally {
    $('btnSaveCfg').disabled = false;
  }
}

/* ---------------- 事件 ---------------- */

function bind() {
  $('btnRefresh').addEventListener('click', () => refresh());
  $('btnAdd').addEventListener('click', () => $('loginModal').classList.remove('hidden'));
  $('btnEmptyAdd').addEventListener('click', () => $('loginModal').classList.remove('hidden'));
  $('btnPanel').addEventListener('click', () => window.open('/panel/', '_blank'));
  $('btnSettings').addEventListener('click', openCfg);
  $('btnGetUrl').addEventListener('click', startLogin);
  $('btnOpenUrl').addEventListener('click', () => {
    const url = $('linkBox').textContent.trim();
    if (url) window.open(url, 'wb_login', 'width=560,height=760,menubar=no,toolbar=no');
  });
  $('btnCopyUrl').addEventListener('click', async () => {
    const url = $('linkBox').textContent.trim();
    try { await navigator.clipboard.writeText(url); toast('链接已复制', true); } catch (_) { toast('复制失败，请手动选中', false); }
  });
  $('btnSaveCfg').addEventListener('click', saveCfg);

  $('btnCheckinAll').addEventListener('click', (e) => bulk('checkin_all', e.currentTarget));
  $('btnBalanceAll').addEventListener('click', (e) => bulk('balance_all', e.currentTarget));
  $('btnTravelAll').addEventListener('click', (e) => bulk('travel_all', e.currentTarget));
  $('btnCompAll').addEventListener('click', (e) => bulk('compensation_all', e.currentTarget));

  $('accounts').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-a]');
    if (!b) return;
    const card = b.closest('.acct');
    if (!card) return;
    act(card.dataset.uid, b.dataset.a, b);
  });

  document.querySelectorAll('[data-close]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.dataset.close;
      if (id === 'loginModal') closeLogin();
      else $(id).classList.add('hidden');
    });
  });
  $('loginModal').addEventListener('click', (e) => { if (e.target === $('loginModal')) closeLogin(); });
  $('cfgModal').addEventListener('click', (e) => { if (e.target === $('cfgModal')) $('cfgModal').classList.add('hidden'); });
}

bind();
refresh();
setInterval(() => { if (!document.hidden && !S.loading) refresh(true); }, 60_000);
