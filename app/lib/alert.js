'use strict';

const store = require('./store');
const { sendMail } = require('./mailer');

const CURRENCY_SYMBOL = {
  CNY: '¥',
  USD: '$',
  RMB: '¥',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  TOKEN: '',
  CREDIT: '',
  PERCENT: '',
};

function unitSymbol(unit) {
  return CURRENCY_SYMBOL[String(unit || '').toUpperCase()] || '';
}

function unitSuffix(unit) {
  const u = String(unit || '').toUpperCase();
  if (u === 'TOKEN') return ' tokens';
  if (u === 'CREDIT') return ' credits';
  if (u === 'PERCENT') return '%';
  return '';
}

function fmtAmount(v, unit) {
  if (v == null || !Number.isFinite(v)) return '—';
  const s = unitSymbol(unit);
  if (String(unit).toUpperCase() === 'TOKEN') return v.toLocaleString('zh-CN') + ' tokens';
  if (String(unit).toUpperCase() === 'PERCENT') return Number(v).toFixed(1) + '%';
  return s + Number(v).toFixed(2);
}

/**
 * 金额格式化（v22.1.1）：未知 → —；极小但非零的金额不再被四舍五入成 0.00。
 * 用于日报与告警里的金额显示。
 */
function fmtMoney(v, unit) {
  if (v == null || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  const sym = unitSymbol(unit);
  if (sym && n !== 0 && Math.abs(n) < 0.01) return (n < 0 ? '-' : '') + '< ' + sym + '0.01';
  return fmtAmount(n, unit);
}

function fmtNum(v) {
  return v == null || !Number.isFinite(v) ? '—' : Number(v).toLocaleString('zh-CN');
}

function fmtDays(d) {
  if (d == null || !Number.isFinite(d)) return '—';
  if (d > 3650) return '> 10 年';
  if (d >= 1) return d.toFixed(1) + ' 天';
  return Math.max(1, Math.round(d * 24)) + ' 小时';
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/**
 * 计算每个账号当前的告警等级：
 *   0 正常 / 1 提醒 / 2 告急
 * 只在「等级抬升」「补发间隔到了」或「稳定恢复正常」这三种情况下产生事件。
 *
 * v22.1.1 去抖（修复提醒/已恢复邮件来回刷）：
 *   - 预计用完天数（ETA）采用双阈值：daysLeft ≤ etaDays×0.8 才进入提醒，> etaDays×1.2 才认为条件解除；
 *   - 真实余额告警恢复时要求余额高于阈值 10%（防止在阈值线上抖动）；
 *   - 任何「已恢复」都要条件持续正常满 recoverDwellMin（默认 30 分钟）才确认并发邮件；
 *     冷静期内条件再次变坏则静默回到提醒态，不重复发提醒也不发恢复。
 */
const ETA_ENTER_RATIO = 0.8;
const ETA_RECOVER_RATIO = 1.2;
const BALANCE_RECOVER_BUFFER = 0.1;
const RECOVER_DWELL_MS_DEFAULT = 30 * 60 * 1000;

function evaluate(entries) {
  const cfg = store.getAlertConfig();
  const out = [];
  const now = Date.now();
  const remindMs = Math.max(1, Number(cfg.remindIntervalMin) || 180) * 60000;
  const ratio = Number(cfg.criticalRatio) || 0.2;
  const etaDays = Number(cfg.etaDays) > 0 ? Number(cfg.etaDays) : 3;
  const recoverDwellMs = Number.isFinite(Number(cfg.recoverDwellMin))
    ? Math.max(0, Number(cfg.recoverDwellMin) * 60000)
    : RECOVER_DWELL_MS_DEFAULT;

  for (const entry of entries) {
    const state = store.getAlertState(entry.accountId) || {};
    const threshold = Number(entry.warnThreshold != null ? entry.warnThreshold : cfg.globalThreshold);
    const critical = threshold * ratio;
    const prev = Number(state.level) || 0;
    const prevEta = !!state.etaActive;
    const d = Number(entry.daysLeft);
    const hasD = Number.isFinite(d) && d > 0;

    // 1) 真实余额阈值：进入用原阈值；恢复时要求明显高于阈值（+10%），避免在阈值线上抖动
    let level = 0;
    if (entry.ok && entry.remaining != null && Number.isFinite(entry.remaining) && Number.isFinite(threshold)) {
      if (String(entry.unit).toUpperCase() !== 'PERCENT') {
        if (entry.remaining <= Math.max(critical, 0)) level = 2;
        else if (entry.remaining <= threshold) level = 1;
        else if (prev > 0 && !prevEta && entry.remaining <= threshold * (1 + BALANCE_RECOVER_BUFFER)) level = 1;
      }
    }

    // 2) 预计可用天数（ETA）：双阈值迟滞 + 退出后冷静确认
    let etaHit = false;
    if (level === 0) {
      if (prevEta) etaHit = !(hasD && d > etaDays * ETA_RECOVER_RATIO);
      else etaHit = hasD && d <= etaDays * ETA_ENTER_RATIO;
      if (etaHit) level = 1;
    }
    const etaActiveNext = etaHit || (prevEta && level === 0);

    // 该账号已被余额熔断：熔断邮件会单独发一封信息更全的（余额 / 阈值 / 切换建议），
    // 这里只把等级静默同步掉，不再重复发「余额偏低 / 余额告急」。
    // 同步而不是留着原值，是为了解除熔断时不会又补发一封普通「已恢复」。
    if (entry.blocked) {
      if (level !== prev || !!state.etaActive !== etaActiveNext) {
        store.setAlertState(entry.accountId, { level, lastLevel: prev, etaActive: etaActiveNext, normalSince: 0 });
      }
      continue;
    }

    // 刚解除熔断的那一轮，普通恢复邮件让位给「熔断解除」那一封
    const justUnblocked = !!(state.unblockedAt && now - state.unblockedAt < 10 * 60000);
    const wantRecover = level === 0 && prev > 0 && !!cfg.notifyOnRecover && !justUnblocked;

    let normalSince = Number(state.normalSince) || 0;
    if (level > 0) normalSince = 0;
    if (wantRecover && recoverDwellMs > 0) {
      if (!normalSince) normalSince = now;
      if (now - normalSince < recoverDwellMs) {
        // 还没稳定：保持 alertState.level 为 prev（避免下一轮被当成新的升级），只记录冷静起点
        store.setAlertState(entry.accountId, { normalSince, etaActive: prevEta });
        continue;
      }
    }

    let eventType = null;
    if (level > prev) {
      eventType = level === 2 ? 'critical' : 'warn';
    } else if (level > 0 && level === prev && now - (state.lastSentAt || 0) >= remindMs) {
      eventType = 'remind:' + (level === 2 ? 'critical' : 'warn');
    } else if (wantRecover) {
      eventType = 'recover';
    }

    if (eventType) {
      const isRecover = eventType === 'recover';
      const etaNote = etaHit
        ? `按充值后消耗速度估算，约 ${d.toFixed(1)} 天见底（预警线 ${etaDays} 天；进入线 ${(etaDays * ETA_ENTER_RATIO).toFixed(1)} 天）`
        : (isRecover && prevEta ? `预计可用天数已回到预警线以上（余额 ${fmtAmount(entry.remaining, entry.unit)}，不再按消耗速度预警）` : '');
      out.push(Object.assign({}, entry, {
        level,
        prevLevel: prev,
        type: eventType.replace('remind:', ''),
        remind: eventType.startsWith('remind:'),
        etaHit,
        threshold,
        note: etaNote,
        recoverReason: isRecover ? (prevEta ? 'eta' : 'balance') : undefined,
      }));
      store.setAlertState(entry.accountId, {
        level, lastLevel: prev, lastSentAt: now,
        etaActive: isRecover ? false : etaActiveNext,
        normalSince: isRecover ? 0 : normalSince,
      });
    } else {
      store.setAlertState(entry.accountId, {
        level, lastLevel: prev, etaActive: etaActiveNext, normalSince,
      });
    }
  }
  return out;
}

const LEVEL_LABEL = { critical: '余额告急', warn: '余额偏低', recover: '余额已恢复' };
const LEVEL_COLOR = { critical: '#d92d20', warn: '#f79009', recover: '#12b76a' };

function buildSubject(events) {
  const criticals = events.filter((e) => e.type === 'critical');
  const warns = events.filter((e) => e.type === 'warn');
  const recovers = events.filter((e) => e.type === 'recover');

  if (criticals.length) {
    return '[告急] ' + criticals.map((e) => e.name + ' 仅剩 ' + fmtAmount(e.remaining, e.unit)).join('；');
  }
  if (warns.length) {
    return '[提醒] ' + warns.map((e) => {
      if (e.etaHit) return e.name + ' 预计约 ' + Number(e.daysLeft).toFixed(1) + ' 天用完（余额 ' + fmtAmount(e.remaining, e.unit) + '）';
      return e.name + ' 剩余 ' + fmtAmount(e.remaining, e.unit);
    }).join('；');
  }
  if (recovers.length) {
    return '[已恢复] ' + recovers.map((e) => {
      if (e.recoverReason === 'eta') return e.name + ' 预计可用天数回到预警线以上（余额 ' + fmtAmount(e.remaining, e.unit) + '）';
      return e.name + ' 余额回到预警线以上（当前 ' + fmtAmount(e.remaining, e.unit) + '）';
    }).join('；');
  }
  return '[AI 用量监控] 状态更新';
}

function rowHtml(e) {
  const color = LEVEL_COLOR[e.type] || '#666';
  return `
      <tr>
        <td style="padding:12px 0;border-bottom:1px solid #eef0f4;">
          <div style="font-size:15px;font-weight:600;color:#1a1d26;">${escapeHtml(e.name)}
            <span style="font-size:12px;font-weight:400;color:#8a8f9c;margin-left:6px;">${escapeHtml(e.providerName)}</span>
          </div>
          <div style="margin-top:4px;font-size:12px;color:${color};">${escapeHtml(e.note || LEVEL_LABEL[e.type])}${e.remind ? '（持续提醒）' : ''}</div>
        </td>
        <td style="padding:12px 0;border-bottom:1px solid #eef0f4;text-align:right;white-space:nowrap;">
          <div style="font-size:20px;font-weight:700;color:${color};">${fmtAmount(e.remaining, e.unit)}</div>
          <div style="font-size:12px;color:#8a8f9c;">阈值 ${fmtAmount(e.threshold, e.unit)}</div>
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 12px 0;border-bottom:1px solid #eef0f4;">
          <table width="100%" cellpadding="0" cellspacing="0" style="font-size:12px;color:#5c6270;">
            <tr>
              <td>今日消耗：${fmtAmount(e.todaySpent, e.unit) || '—'}</td>
              <td>近 7 日：${fmtAmount(e.weekSpent, e.unit) || '—'}</td>
              <td>日均：${fmtAmount(e.dailyRate, e.unit) || '—'}</td>
              <td>预计可用：${fmtDays(e.daysLeft)}</td>
            </tr>
          </table>
        </td>
      </tr>`;
}

function buildHtml(events, ctx) {
  const rows = events.map(rowHtml).join('');
  const timeStr = new Date().toLocaleString('zh-CN', { hour12: false });
  const hasCritical = events.some((e) => e.type === 'critical');
  const headline = hasCritical ? '有账号的额度已经见底' : '额度监控提醒';

  return `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f4f5f7;">
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(16,20,32,.08);">
        <tr><td style="background:linear-gradient(135deg,#4d6bfe,#7b5cff);padding:22px 24px;">
          <div style="color:#fff;font-size:18px;font-weight:700;">AI API 用量告警</div>
          <div style="color:rgba(255,255,255,.85);font-size:13px;margin-top:4px;">${escapeHtml(headline)} · ${escapeHtml(timeStr)}</div>
        </td></tr>
        <tr><td style="padding:20px 24px 8px 24px;">
          <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
        </td></tr>
        <tr><td style="padding:16px 24px 24px 24px;">
          <div style="font-size:12px;color:#8a8f9c;line-height:1.7;">
            本邮件由本地运行的「AI API 用量面板」自动发送，检测时间 ${escapeHtml(timeStr)}。<br>
            「今日 / 近 7 日消耗」与「预计可用天数」是依据本机记录的历史快照推算的，与平台账单可能存在差异。<br>
            ${ctx.panelUrl ? '打开面板：<a style="color:#4d6bfe;" href="' + escapeHtml(ctx.panelUrl) + '">' + escapeHtml(ctx.panelUrl) + '</a>' : ''}
          </div>
        </td></tr>
      </table>
    </td></tr>
  </table>
</div>
</body></html>`;
}

async function dispatch(events, ctx) {
  const cfg = store.getAlertConfig();
  if (!cfg.enabled) return { sent: false, reason: '告警未启用' };
  const recipients = (cfg.to || []).map((x) => String(x).trim()).filter(Boolean);
  if (!recipients.length) return { sent: false, reason: '未配置收件邮箱' };
  if (!cfg.smtpUser || !cfg.smtpPass) return { sent: false, reason: '未配置发件邮箱或授权码' };

  const subject = buildSubject(events);
  const html = buildHtml(events, ctx);

  try {
    const r = await sendMail({
      host: cfg.smtpHost,
      port: Number(cfg.smtpPort) || 465,
      secure: cfg.smtpSecure !== false,
      user: cfg.smtpUser,
      pass: cfg.smtpPass,
      from: cfg.smtpUser,
      to: recipients,
      subject,
      html,
    });
    store.pushAlertLog({
      ok: true,
      type: events.map((e) => e.type).join(','),
      accounts: events.map((e) => e.name),
      recipients: recipients.length,
      subject,
      note: events.map((e) => e.note).filter(Boolean).join('；'),
    });
    return { sent: true, recipients: recipients.length, subject };
  } catch (e) {
    store.pushAlertLog({
      ok: false,
      type: events.map((e) => e.type).join(','),
      accounts: events.map((e) => e.name),
      error: e.message,
    });
    return { sent: false, reason: e.message };
  }
}

/** 每次刷新后调用：判断是否需要发告警邮件 */
async function maybeNotify(entries, ctx) {
  if (!entries || !entries.length) return null;
  const cfg = store.getAlertConfig();
  if (!cfg.enabled) return null;
  if (!(cfg.to || []).length) return null;

  const events = evaluate(entries);
  if (!events.length) return null;

  const warns = events.filter((e) => e.type === 'warn' || e.type === 'critical');
  const recovers = events.filter((e) => e.type === 'recover');
  const results = [];
  if (warns.length) results.push(await dispatch(warns, ctx));
  if (recovers.length) results.push(await dispatch(recovers, ctx));
  return { events, results };
}

/**
 * 池级异常：全池不可用、余额查询失败。
 * 这两条桌面端原本单独实现，现在并入网关，不再依赖 exe 常驻。
 * 状态存在 alertStates 的保留键里，重启后仍能去重。
 */
async function notifyAnomalies(snapshots, ctx) {
  const cfg = store.getAlertConfig();
  if (!cfg.enabled) return null;
  if (!(cfg.to || []).length) return null;

  const now = Date.now();
  const active = (snapshots || []).filter((s) => s.enabled !== false);
  // 只有「有明确结论」的账号才参与全池判定：查询失败（ok=false）是未知，
  // 既不等于可用，也不等于不可用——否则一个 Key 填错就会误报「全部账号不可用」。
  const judged = active.filter((s) => s.ok !== false);
  const usable = judged.filter((s) => !s.blocked && Number(s.remaining) > 0).length;
  const unknownCount = active.length - judged.length;
  const events = [];

  // 全池不可用：所有启用账号都被熔断或余额为 0
  const poolState = store.getAlertState('__pool__') || {};
  if (judged.length && usable === 0 && unknownCount === 0) {
    if (cfg.notifyOnPoolDown !== false && now - (poolState.poolDownAt || 0) > 6 * 3600 * 1000) {
      events.push({
        type: 'critical', level: 2, uid: '__pool__',
        name: '全部账号不可用', providerName: `${active.length} 个账号`,
        note: `${judged.length} 个账号全部被熔断或余额为 0，所有请求都会直接返回 402`,
        unit: '', remaining: 0, threshold: 0,
        todaySpent: active.reduce((n, s) => n + (Number(s.stats && s.stats.todaySpent) || 0), 0),
        weekSpent: null, dailyRate: null, daysLeft: null,
      });
      store.setAlertState('__pool__', { poolDownAt: now });
    }
  } else if (usable > 0 && poolState.poolDownAt) {
    if (cfg.notifyOnPoolDown !== false) {
      events.push({
        type: 'recover', level: 0, uid: '__pool__',
        name: '账号池已恢复', providerName: `${usable}/${active.length} 可用`,
        note: '已有账号重新可用，熔断放行',
        unit: '', remaining: usable, threshold: 0,
        todaySpent: null, weekSpent: null, dailyRate: null, daysLeft: null,
      });
    }
    store.setAlertState('__pool__', { poolDownAt: 0 });
  }

  // 余额查询失败：只影响「能不能判断余额」，请求照常转发。
  // 告警节流规则：
  //   1) 同类问题 1 小时内最多一条，失败列表抖动（1→2→1）不再逐次触发；
  //   2) 只有升级才发——首次失败、失败账号数增加；
  //   3) 状态没变但持续失败，每 6 小时提醒一次；
  //   4) 全部恢复必发，不受最小间隔限制。
  const PROBE_MIN_GAP_MS = 60 * 60 * 1000;
  const PROBE_REMIND_MS = 6 * 3600 * 1000;
  // v22.1.1：查询失败 / 恢复也做连续确认（刷新约每 30 秒一次）：
  // 单轮超时（如 moonshot 偶发 8 秒超时）不再立刻发「查询失败」+「已恢复」一对邮件。
  const PROBE_FAIL_ROUNDS = 2;
  const PROBE_OK_ROUNDS = 3;

  const fails = active.filter((s) => s.ok === false);
  const probeState = store.getAlertState('__probe__') || {};
  const prevSig = String(probeState.sig || '');
  const prevCount = Number(probeState.count || 0);
  const lastSentAt = Number(probeState.lastSentAt || 0);
  const sig = fails.map((s) => s.accountId).sort().join(',');
  const ids = sig ? sig.split(',') : [];
  const prevIds = prevSig ? prevSig.split(',') : [];
  const added = ids.filter((id) => prevIds.indexOf(id) === -1);
  const upgraded = !prevSig || added.length > 0 || fails.length > prevCount;

  if (fails.length) {
    const failRounds = Number(probeState.failRounds || 0) + 1;
    const confirmed = !!prevSig || failRounds >= PROBE_FAIL_ROUNDS;
    if (!confirmed) {
      // 尚未确认：只累计失败轮次，不把它当成已生效的失败状态，也不发邮件
      store.setAlertState('__probe__', { at: now, failRounds, okRounds: 0 });
    } else {
      const send = cfg.notifyOnProbeFail !== false &&
        (upgraded ? now - lastSentAt >= PROBE_MIN_GAP_MS : now - lastSentAt >= PROBE_REMIND_MS);

      if (send) {
        events.push({
          type: 'warn', level: 1, uid: '__probe__',
          name: `${fails.length} 个账号余额查询失败`, providerName: '查询失败',
          note: fails.slice(0, 5).map((s) => `${s.name}：${String(s.error || '未知错误').slice(0, 60)}`).join('；') +
            '（请求转发不受影响，请检查 Key 与上游地址）',
          unit: '', remaining: 0, threshold: 0,
          todaySpent: null, weekSpent: null, dailyRate: null, daysLeft: null,
        });
      }

      // 无论发不发都记录当前状态。原来只在发送时写，基准一直是旧值，
      // 列表一变就被判成新事件——这是抖动刷屏的直接原因。
      store.setAlertState('__probe__', Object.assign(
        { sig, count: fails.length, at: now, failRounds, okRounds: 0 },
        send ? { lastSentAt: now } : {},
      ));
    }
  } else if (prevSig) {
    const okRounds = Number(probeState.okRounds || 0) + 1;
    if (okRounds < PROBE_OK_ROUNDS) {
      // 连续恢复确认中：暂不发恢复邮件，保持已确认的失败状态
      store.setAlertState('__probe__', { sig: prevSig, count: prevCount, at: now, failRounds: 0, okRounds });
    } else {
      // 连续恢复正常：发一封「已恢复」
      if (cfg.notifyOnProbeFail !== false) {
        events.push({
          type: 'recover', level: 0, uid: '__probe__',
          name: '余额查询已恢复', providerName: `${active.length} 个账号可查`,
          note: '此前查询失败的账号已全部恢复，余额判断重新可用',
          unit: '', remaining: 0, threshold: 0,
          todaySpent: null, weekSpent: null, dailyRate: null, daysLeft: null,
        });
      }
      // lastSentAt 归零：恢复后若马上又失败，应当立刻通知，而不是被上一轮的间隔压住
      store.setAlertState('__probe__', { sig: '', count: 0, at: now, failRounds: 0, okRounds: 0, lastSentAt: 0 });
    }
  } else if (probeState.failRounds || probeState.okRounds) {
    // 单次抖动后恢复正常：清掉累计轮次即可，不发任何邮件
    store.setAlertState('__probe__', { at: now, failRounds: 0, okRounds: 0 });
  }

  if (!events.length) return null;
  const r = await dispatch(events, ctx);
  return { events, results: [r] };
}

/**
 * 余额熔断 / 恢复通知。
 * entry: { name, upstream, remaining, threshold, warnThreshold, unit, suggestions }
 * ctx:   { panelUrl }
 */
async function notifyBlock(entry, ctx, recovered) {
  const cfg = store.getAlertConfig();
  if (!cfg.enabled) return { sent: false, reason: '告警未启用' };
  // 熔断 / 解除各有一个独立开关：只想收「已熔断」不想收「已解除」也可以
  if (recovered ? cfg.notifyOnUnblock === false : cfg.notifyOnBlock === false) {
    return { sent: false, reason: recovered ? '熔断解除邮件已关闭' : '熔断邮件已关闭' };
  }
  const recipients = (cfg.to || []).map((x) => String(x).trim()).filter(Boolean);
  if (!recipients.length) return { sent: false, reason: '未配置收件邮箱' };
  if (!cfg.smtpUser || !cfg.smtpPass) return { sent: false, reason: '未配置发件邮箱或授权码' };

  const e = entry || {};
  const unit = e.unit || 'CNY';
  const panelUrl = (ctx && ctx.panelUrl) || '';
  const chain = Array.isArray(e.suggestions) ? e.suggestions : [];
  const chainRows = chain.map((s, i) => (
    '<tr>' +
      '<td style="padding:6px 10px;border-bottom:1px solid #eee;">' + (i + 1) + '</td>' +
      '<td style="padding:6px 10px;border-bottom:1px solid #eee;font-weight:600;">' + escapeHtml(s.upstream) + '</td>' +
      '<td style="padding:6px 10px;border-bottom:1px solid #eee;">' + escapeHtml(s.model || '按厂商当前模型填写') + '</td>' +
      '<td style="padding:6px 10px;border-bottom:1px solid #eee;color:#666;">' + escapeHtml(s.note || '') + '</td>' +
    '</tr>'
  )).join('');

  const title = recovered ? '余额已恢复，熔断解除' : '余额不足，已自动熔断';
  const subject = recovered
    ? '[LLM 网关] ' + (e.name || e.upstream) + ' 已恢复：余额 ' + fmtAmount(e.remaining, unit)
    : '[LLM 网关] ' + (e.name || e.upstream) + ' 已熔断：余额 ' + fmtAmount(e.remaining, unit) +
      ' ≤ ' + fmtAmount(e.threshold, unit);

  const html = '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:0 auto;color:#222;">' +
    '<h2 style="margin:0 0 6px;font-size:18px;">' + escapeHtml(title) + '</h2>' +
    '<p style="margin:0 0 16px;color:#666;font-size:13px;">上游 <b>' + escapeHtml(e.upstream || '') + '</b>' +
      (recovered ? ' 的余额已回到阈值以上，网关已自动恢复放行。' : ' 已被网关暂停，所有经该前缀的请求会直接返回 <code>402</code>。') +
    '</p>' +
    '<table style="border-collapse:collapse;font-size:13px;margin:0 0 16px;">' +
      (Array.isArray(e.accounts) && e.accounts.length > 1
        ? '<tr><td style="padding:6px 12px 6px 0;color:#888;">触发账号</td><td>' +
          e.accounts.map(escapeHtml).join('、') +
          ' <span style="color:#999;">（同一上游 ' + e.accounts.length + ' 个账号已合并为本封）</span></td></tr>'
        : '') +
      '<tr><td style="padding:6px 12px 6px 0;color:#888;">当前余额</td><td style="font-weight:600;">' + fmtAmount(e.remaining, unit) + '</td></tr>' +
      (e.estimated
        ? '<tr><td style="padding:6px 12px 6px 0;color:#888;">数据来源</td><td>估算（基准余额 − 网关记录消耗 × 单价），非平台返回的真实余额</td></tr>'
        : '') +
      '<tr><td style="padding:6px 12px 6px 0;color:#888;">熔断阈值</td><td>' + fmtAmount(e.threshold, unit) +
        ' <span style="color:#999;">（提醒阈值 ' + fmtAmount(e.warnThreshold, unit) + ' 的 ' +
        Math.round((Number(e.threshold) / Math.max(Number(e.warnThreshold), 0.0001)) * 100) + '%）</span></td></tr>' +
      '<tr><td style="padding:6px 12px 6px 0;color:#888;">时间</td><td>' + new Date().toLocaleString('zh-CN') + '</td></tr>' +
    '</table>' +
    (recovered ? '' :
      '<h3 style="font-size:14px;margin:0 0 8px;">是否切换到其他上游？</h3>' +
      '<p style="margin:0 0 8px;font-size:13px;color:#555;">建议按下列顺序切换（当前无本地模型，全部为云端）：</p>' +
      '<table style="border-collapse:collapse;font-size:13px;width:100%;margin:0 0 14px;">' +
        '<thead><tr style="background:#f6f7f9;text-align:left;">' +
          '<th style="padding:6px 10px;">#</th><th style="padding:6px 10px;">上游</th>' +
          '<th style="padding:6px 10px;">模型示例</th><th style="padding:6px 10px;">说明</th>' +
        '</tr></thead><tbody>' + chainRows + '</tbody></table>' +
      '<p style="margin:0 0 6px;font-size:13px;color:#555;">切换方法：客户端把 base_url 从 <code>/' +
        escapeHtml(e.upstream || '') + '/v1</code> 改成 <code>/{目标上游}/v1</code>，模型名改为目标厂商的模型。</p>' +
      (panelUrl ? '<p style="margin:0;font-size:13px;"><a href="' + escapeHtml(panelUrl) + '">打开用量面板处理</a></p>' : '')
    ) +
    '<p style="margin:18px 0 0;font-size:12px;color:#999;">本邮件由 LLM 网关自动发送。充值后下一次余额刷新会自动解除熔断' +
      (cfg.notifyOnRecover !== false ? '，并再发一封恢复通知' : '') + '。</p>' +
    '</div>';

  try {
    await sendMail({
      host: cfg.smtpHost,
      port: Number(cfg.smtpPort) || 465,
      secure: cfg.smtpSecure !== false,
      user: cfg.smtpUser,
      pass: cfg.smtpPass,
      from: cfg.smtpUser,
      to: recipients,
      subject,
      html,
    });
    store.pushAlertLog({
      ok: true,
      type: recovered ? 'unblock' : 'block',
      accounts: (Array.isArray(e.accounts) && e.accounts.length) ? e.accounts : [e.name || e.upstream || ''],
      recipients: recipients.length,
      subject,
    });
    return { sent: true, recipients: recipients.length, subject };
  } catch (err) {
    store.pushAlertLog({
      ok: false,
      type: recovered ? 'unblock' : 'block',
      accounts: (Array.isArray(e.accounts) && e.accounts.length) ? e.accounts : [e.name || e.upstream || ''],
      error: err.message,
    });
    return { sent: false, reason: err.message };
  }
}

/**
 * 每日用量日报（对应桌面端的「发送用量报告」）。
 * 默认关闭；开启后每天到点后的第一次刷新发一封，同一天只发一次。
 */
/**
 * 构造用量日报（v22.1.1，纯函数，便于测试）：
 *   - 查不到余额（remaining == null：平台不提供余额接口 / 查询失败）不再显示成「余额为 0」或 ¥0.00，
 *     余额列显示「—」、状态显示「无余额数据 / 查询失败」，且不计入余额合计；
 *   - 今日 / 近 7 日 / 日均消耗：本机历史快照不足 2 个点时无法估算，显示「—」，不默认写 0；
 *   - 合计只统计已知数值，并注明有几个账号未计入；不同币种分开合计；
 *   - 极小但非零的金额显示「< 币种0.01」，不再被四舍五入成 0.00。
 */
function buildDailyReport(snapshots, ctx) {
  const now = new Date();
  const day = now.toLocaleDateString('sv-SE');
  const list = (snapshots || []).filter((s) => s && s.enabled !== false);
  const numOrNull = (v) => (v == null || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v))) ? null : Number(v);

  const rows = list.map((s) => {
    const unit = s.unit || 'CNY';
    const ok = s.ok !== false;
    const remainingNum = ok ? numOrNull(s.remaining) : null;
    const stats = s.stats || {};
    // 本次查询失败时余额与本地消耗估算都不可信（快照可能已过期），一律显示 —
    const haveHistory = ok && Number(stats.pointCount || 0) >= 2;
    // v22.1.1：消耗列只显示「有样本且确实观察到扣费（>0）」的数值；
    // 0 或负值不再写成 ¥0.00（余额没变化/平台返回整数精度时无法断言没花钱），一律显示 —。
    const positiveOrNull = (v) => (v != null && Number.isFinite(v) && v > 0) ? v : null;
    const todaySpent = haveHistory ? positiveOrNull(numOrNull(stats.todaySpent)) : null;
    const weekSpent = haveHistory ? positiveOrNull(numOrNull(stats.weekSpent)) : null;
    const dailyRate = haveHistory ? positiveOrNull(numOrNull(stats.dailyRate)) : null;
    const daysLeft = dailyRate != null ? positiveOrNull(numOrNull(stats.daysLeft)) : null;
    let state = '正常';
    let stateColor = '#12b76a';
    if (!ok) { state = '查询失败'; stateColor = '#d92d20'; }
    else if (remainingNum == null) { state = '无余额数据'; stateColor = '#8a8f9c'; }
    else if (s.blocked) { state = '已熔断'; stateColor = '#d92d20'; }
    else if (remainingNum <= 0) { state = '余额为 0'; stateColor = '#d92d20'; }
    return { name: s.name || '(未命名)', unit, remainingNum, todaySpent, weekSpent, dailyRate, daysLeft, state, stateColor };
  });

  const addTo = (map, unit, value) => { map.set(unit, (map.get(unit) || 0) + value); };
  const balByUnit = new Map();
  const todayByUnit = new Map();
  for (const r of rows) {
    if (r.remainingNum != null) addTo(balByUnit, r.unit, r.remainingNum);
    if (r.todaySpent != null) addTo(todayByUnit, r.unit, r.todaySpent);
  }
  const fmtTotals = (map) => {
    if (!map.size) return '—';
    return Array.from(map.entries()).map(([u, v]) => fmtMoney(v, u)).join(' + ');
  };
  const balKnown = rows.filter((r) => r.remainingNum != null).length;
  const todayKnown = rows.filter((r) => r.todaySpent != null).length;
  const summary = {
    accounts: rows.length,
    balanceKnown: balKnown,
    balanceUnknown: rows.length - balKnown,
    todayKnown,
    todayUnknown: rows.length - todayKnown,
  };

  const cell = (content) => '<td style="padding:8px 10px;border-bottom:1px solid #eef0f4;text-align:right;">' + content + '</td>';
  const trs = rows.map((r) => '<tr>' +
    '<td style="padding:8px 10px;border-bottom:1px solid #eef0f4;font-weight:600;">' + escapeHtml(r.name) + '</td>' +
    cell(r.remainingNum == null ? '—' : fmtMoney(r.remainingNum, r.unit)) +
    cell(r.todaySpent == null ? '—' : fmtMoney(r.todaySpent, r.unit)) +
    cell(r.weekSpent == null ? '—' : fmtMoney(r.weekSpent, r.unit)) +
    cell(r.dailyRate == null ? '—' : fmtMoney(r.dailyRate, r.unit)) +
    cell(fmtDays(r.daysLeft)) +
    '<td style="padding:8px 10px;border-bottom:1px solid #eef0f4;color:' + r.stateColor + ';">' + escapeHtml(r.state) + '</td>' +
    '</tr>').join('');

  const html = '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:680px;margin:0 auto;color:#222;">' +
    '<h2 style="margin:0 0 4px;font-size:18px;">' + day + ' 用量日报</h2>' +
    '<p style="margin:0 0 16px;color:#666;font-size:13px;">' + rows.length + ' 个账号 · 余额合计 ' + fmtTotals(balByUnit) +
    '（' + balKnown + ' 个可查；' + (rows.length - balKnown) + ' 个无余额数据，未计入）' +
    ' · 今日消耗 ' + fmtTotals(todayByUnit) +
    '（' + todayKnown + ' 个账号有估算数据；' + (rows.length - todayKnown) + ' 个样本不足或未检测到扣费，未计入）</p>' +
    '<table style="border-collapse:collapse;width:100%;font-size:13px;">' +
    '<tr style="color:#8a8f9c;font-size:12px;">' +
    '<th style="text-align:left;padding:6px 10px;border-bottom:1px solid #e5e7ec;">账号</th>' +
    '<th style="text-align:right;padding:6px 10px;border-bottom:1px solid #e5e7ec;">余额</th>' +
    '<th style="text-align:right;padding:6px 10px;border-bottom:1px solid #e5e7ec;">今日</th>' +
    '<th style="text-align:right;padding:6px 10px;border-bottom:1px solid #e5e7ec;">近 7 日</th>' +
    '<th style="text-align:right;padding:6px 10px;border-bottom:1px solid #e5e7ec;">日均</th>' +
    '<th style="text-align:right;padding:6px 10px;border-bottom:1px solid #e5e7ec;">可用</th>' +
    '<th style="text-align:left;padding:6px 10px;border-bottom:1px solid #e5e7ec;">状态</th>' +
    '</tr>' + trs + '</table>' +
    '<p style="margin:14px 0 0;color:#8a8f9c;font-size:12px;line-height:1.7;">' +
    '「—」= 无数据：平台未提供余额接口、本次查询失败，或历史样本不足无法估算消耗，<strong>不等于 0</strong>。<br>' +
    '余额合计只统计能查到余额的账号；真实余额为 0 才会显示 ¥0.00 与「余额为 0」。<br>' +
    '今日/近 7 日/日均消耗由本机记录的余额快照差值估算：只有确实观察到扣费且样本足够才显示数值，' +
    '未检测到扣费或样本不足显示「—」（不代表没有使用；部分平台余额精度有限），与平台账单可能存在差异。</p>' +
    (ctx && ctx.panelUrl ? '<p style="margin:14px 0 0;font-size:12px;"><a href="' + escapeHtml(ctx.panelUrl) + '" style="color:#2563eb;">打开网关面板</a></p>' : '') +
    '</div>';
  return { day, subject: '[LLM 网关] ' + day + ' 用量日报', html, summary };
}

async function maybeDailyReport(snapshots, ctx) {
  const cfg = store.getAlertConfig();
  if (!cfg.reportEnabled) return null;
  const recipients = (cfg.to || []).map((x) => String(x).trim()).filter(Boolean);
  if (!recipients.length) return null;

  const now = new Date();
  const hour = Number.isFinite(Number(cfg.reportHour)) ? Number(cfg.reportHour) : 9;
  if (now.getHours() < hour) return null;
  const day = now.toLocaleDateString('sv-SE'); // YYYY-MM-DD（本地时区）
  const st = store.getAlertState('__report__') || {};
  if (st.lastDate === day) return null;

  const rep = buildDailyReport(snapshots, ctx);
  try {
    const r = await sendMail({
      host: cfg.smtpHost,
      port: Number(cfg.smtpPort) || 465,
      secure: cfg.smtpSecure !== false,
      user: cfg.smtpUser,
      pass: cfg.smtpPass,
      from: cfg.smtpUser,
      to: recipients,
      subject: rep.subject,
      html: rep.html,
    });
    store.setAlertState('__report__', { lastDate: day });
    return r;
  } catch (e) {
    return { sent: false, reason: e.message };
  }
}

async function sendTestMail() {
  const cfg = store.getAlertConfig();
  const recipients = (cfg.to || []).filter(Boolean);
  if (!recipients.length) throw new Error('请先填写至少一个收件邮箱');
  const html = buildHtml(
    [{
      name: '测试账号',
      providerName: 'AI 用量面板',
      type: 'warn',
      remind: false,
      unit: 'CNY',
      remaining: 8.88,
      threshold: cfg.globalThreshold,
      todaySpent: 1.23,
      weekSpent: 6.66,
      dailyRate: 0.95,
      daysLeft: 9.3,
    }],
    {},
  );
  return sendMail({
    host: cfg.smtpHost,
    port: Number(cfg.smtpPort) || 465,
    secure: cfg.smtpSecure !== false,
    user: cfg.smtpUser,
    pass: cfg.smtpPass,
    from: cfg.smtpUser,
    to: recipients,
    subject: '[测试] AI API 用量告警通道已连通',
    html,
  });
}

module.exports = { maybeNotify, notifyAnomalies, maybeDailyReport, notifyBlock, sendTestMail, evaluate, fmtAmount, fmtMoney, unitSymbol, unitSuffix, fmtDays, buildHtml, buildSubject, buildDailyReport };
