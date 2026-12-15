'use strict';

const STATUS_LABEL = {
  COMPLETED: '通过',
  BLOCKED: '阻塞',
  FAILED: '失败',
  UNKNOWN: '未知',
};

const state = {
  history: null,
  productionDoc: null,
  cloudReleases: null,
  analysisView: 'failed',
  selected: null,
  model: null,
  hashModel: null,
  view: 'cases',
  rangeDays: 0,
  granularity: 'daily',
  chartVersions: {},
  cloudTrend: { metric: 'all', percentile: 'core', start: '', end: '' },
  cloudTrendFiltersOpen: false,
  envRequestId: 0,
  tokenVisibility: {
    input_per_request: true,
    output_per_request: true,
    total_per_request: true,
  },
  latencyVisibility: {
    ttft: true,
    tpot: true,
    p50: true,
    p95: true,
  },
  volumeVisibility: {
    calls: true,
    failure: true,
  },
  tokenUnit: 'request',
};

const $ = (id) => document.getElementById(id);

function cloudEnvironment(search = '') {
  return new URLSearchParams(search).get('env') === 'test7' ? 'adx-jiuwen-test-7' : 'adx-jiuwen';
}

function cloudDailyFiles(environment) {
  return environment === 'adx-jiuwen-test-7'
    ? ['test7-request-latency-daily.json']
    : ['production-request-latency-daily.json', 'env-request-latency-daily.json'];
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function statusClass(status) {
  if (status === 'COMPLETED') return 'ok';
  if (status === 'BLOCKED') return 'blocked';
  if (status === 'FAILED') return 'failed';
  return 'unknown';
}

function stepStatusClass(status) {
  const value = String(status || '').toLowerCase();
  if (['ok', 'pass', 'passed', 'completed', 'success'].includes(value)) return 'ok';
  if (['failed', 'fail', 'error'].includes(value)) return 'failed';
  if (['blocked', 'skipped', 'skip'].includes(value)) return 'blocked';
  return 'unknown';
}

function statusLabel(status) {
  return STATUS_LABEL[status] || status || STATUS_LABEL.UNKNOWN;
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
  const value = Number(ms);
  if (value < 1000) return `${Math.round(value)}ms`;
  const seconds = value / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${String(rest).padStart(2, '0')}s`;
}

function fmtAxis(ms) {
  if (ms === 0) return '0';
  if (ms >= 60000) {
    const minutes = ms / 60000;
    return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)}m`;
  }
  if (ms >= 1000) {
    const seconds = ms / 1000;
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
  }
  return `${Math.round(ms)}ms`;
}

// Environment charts plot elapsed time in seconds only, so a long request
// reads as 154s rather than switching to minutes mid-axis.
function fmtAxisSeconds(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const seconds = ms / 1000;
  if (seconds >= 100) return `${Math.round(seconds)}s`;
  return `${Number(seconds.toFixed(1))}s`;
}

function fmtChartSeconds(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const seconds = ms / 1000;
  return `${Number(seconds > 0 && seconds < .001 ? seconds.toPrecision(3) : seconds.toFixed(3))}s`;
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  // China has a fixed UTC+08:00 offset for the current production data.
  // UTC getters also avoid browser extensions overriding Intl's timeZone.
  const china = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(china.getUTCMonth() + 1)}-${pad(china.getUTCDate())} ${pad(china.getUTCHours())}:${pad(china.getUTCMinutes())}`;
}

function niceMax(value) {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const padded = value * 1.08;
  const magnitude = 10 ** Math.floor(Math.log10(padded));
  const step = magnitude / 2;
  return Math.ceil(padded / step) * step;
}

// Case records are keyed by their id in the history document; carry the key
// onto the entry so selection (data-case-id, state.selected) always has an id.
function entries() {
  return Object.entries(state.history?.cases || {}).map(([id, entry]) => ({ ...entry, id: entry?.id || id }));
}

function latestPoint(entry) {
  return entry?.latest || entry?.points?.[entry.points.length - 1] || null;
}

function latestFinished(entry) {
  return entry?.latest?.finished_at || entry?.points?.[entry.points.length - 1]?.finished_at || '';
}

// Models with fewer calls than this in the trailing week are folded away from
// the headline cards: a single failed call must not read as a 100% failure
// rate, and an idle model must not look like the latest state of the fleet.
const MIN_RECENT_CALLS = 50;
const RECENT_WINDOW_DAYS = 7;
// Models folded into the low-volume group regardless of recent traffic.
const FORCED_LOW_VOLUME_MODELS = new Set(['openai/glm-5.2', 'openai/openpangu-2.0-pro']);

function isLowVolumeModel(name, recentCalls) {
  return FORCED_LOW_VOLUME_MODELS.has(name) || recentCalls < MIN_RECENT_CALLS;
}

// Trace-reported names carry a provider prefix ("openai/…") the board drops.
function modelDisplayName(name) {
  const raw = typeof name === 'string' ? name.trim() : '';
  return raw.replace(/^openai\//, '') || raw || '—';
}

function todayShanghai(now = new Date()) {
  const china = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const pad = (value) => String(value).padStart(2, '0');
  return `${china.getUTCFullYear()}-${pad(china.getUTCMonth() + 1)}-${pad(china.getUTCDate())}`;
}

function historyLatestDate(history) {
  let latest = '';
  for (const entry of Object.values(history?.cases || {})) {
    for (const point of entry?.points || []) {
      const date = String(point?.date || '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date > latest) latest = date;
    }
  }
  return latest || null;
}

function historyPartialDay(history) {
  if (typeof history?.partial_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(history.partial_day)) {
    return history.partial_day;
  }
  return history?.current_day_partial ? historyLatestDate(history) : null;
}

// All headline cards share one anchor: the newest day whose collection window
// is closed. The current Asia/Shanghai day keeps accumulating, so including it
// would make morning and evening numbers incomparable.
function historyCompleteThrough(history) {
  if (typeof history?.complete_through === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(history.complete_through)) {
    return history.complete_through;
  }
  const latest = historyLatestDate(history);
  if (!latest) return null;
  return history?.current_day_partial ? addDays(latest, -1) : latest;
}

function completeDays(days, history) {
  const through = historyCompleteThrough(history);
  return (Array.isArray(days) ? days : []).filter((row) => row?.date && (!through || row.date <= through));
}

// A point carries its own kind of daily aggregate: calls, successes and the
// sum of successful durations. Re-express it as a mergeable metric row so the
// suite-wide totals use the exact same weighted accumulator as every card.
function pointMetricRow(point) {
  const calls = questionCount(point);
  // metrics_version 2 always writes duration_sum_ms (null when no call
  // succeeded). Only a snapshot that predates it may be reconstructed from
  // query_ms x calls, where every measured call was a successful one.
  const legacy = !('duration_sum_ms' in (point || {})) && !Number.isFinite(point?.success_count);
  const samples = Number.isFinite(point?.duration_sample_count) && point.duration_sample_count > 0
    ? point.duration_sample_count
    : legacy && Number.isFinite(point?.query_ms) && calls > 0 ? calls : 0;
  let durationSum = Number.isFinite(point?.duration_sum_ms) && point.duration_sum_ms >= 0
    ? point.duration_sum_ms
    : null;
  if (durationSum === null && legacy && Number.isFinite(point?.query_ms) && samples > 0) {
    durationSum = point.query_ms * samples;
  }
  return {
    calls,
    success_count: Number.isFinite(point?.success_count) ? point.success_count : null,
    duration_sum_ms: durationSum,
    duration_samples: samples,
    p50_ms: point?.duration_p50_ms,
    p95_ms: point?.duration_p95_ms,
  };
}

// Suite-wide per-day totals. Percentiles stay request-level: they come from
// the collector's raw distributions and are only reported when every
// contributing model day has one.
function suiteDayStats(history) {
  const byDate = new Map();
  for (const entry of Object.values(history?.cases || {})) {
    for (const point of entry?.points || []) {
      const date = String(point?.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (!byDate.has(date)) byDate.set(date, { date, acc: newMetricAccumulator(), failed: 0, blocked: 0, unknown: 0 });
      const day = byDate.get(date);
      mergeMetricRow(day.acc, pointMetricRow(point));
      const queries = questionCount(point);
      const failed = Number.isFinite(point?.failed_queries)
        ? Math.max(0, Math.min(Number(point.failed_queries), queries))
        : point?.status === 'FAILED'
          ? queries
          : 0;
      const blocked = Number.isFinite(point?.blocked_queries)
        ? Math.max(0, Math.min(Number(point.blocked_queries), queries - failed))
        : point?.status === 'BLOCKED'
          ? queries
          : 0;
      day.failed += failed;
      day.blocked += blocked;
      day.unknown += Number.isFinite(point?.unknown_status_count) ? point.unknown_status_count : queries;
      day.acc.queries += queries;
    }
  }
  return [...byDate.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(({ date, acc, failed, blocked, unknown }) => {
      const row = { date, failed, blocked, unknown, ...finalizeMetricAccumulator(acc) };
      row.failure_rate = row.calls > 0 && unknown === 0 ? (failed / row.calls) * 100 : null;
      return row;
    });
}

function pointOn(entry, date) {
  if (!date) return null;
  return (entry?.points || []).find((point) => point?.date === date) || null;
}

// The unfinished day is only ever shown as a same-clock-window comparison:
// today's elapsed whole hours against the same hours on earlier days. The
// dashboard never compares a half day with a full one.
function sameClockComparison(history, windowDays = 7) {
  const partial = historyPartialDay(history);
  if (!partial) return null;
  const stamp = history?.window_end;
  const hour = shanghaiHour(stamp);
  if (!Number.isFinite(hour) || hour <= 0) return null;
  const start = addDays(partial, -windowDays);
  const today = { calls: 0, success: 0, duration_sum_ms: 0, duration_samples: 0 };
  const prior = { calls: 0, success: 0, duration_sum_ms: 0, duration_samples: 0 };
  let priorDays = new Set();
  let hasHours = false;
  for (const entry of Object.values(history?.cases || {})) {
    for (const point of entry?.points || []) {
      if (point?.date !== partial && !(point?.date >= start && point?.date < partial)) continue;
      if (!Array.isArray(point?.hours) || !point.hours.length) continue;
      hasHours = true;
      const window = hoursUntil(point.hours, hour);
      const target = point.date === partial ? today : prior;
      target.calls += window.calls;
      target.success += window.success;
      target.duration_sum_ms += window.duration_sum_ms;
      target.duration_samples += window.duration_samples;
      if (point.date !== partial) priorDays.add(point.date);
    }
  }
  if (!hasHours) return null;
  const todayAvg = windowAverage(today);
  const priorAvg = windowAverage(prior);
  return {
    partial,
    cutoff: hour,
    days: priorDays.size,
    today,
    prior,
    today_ms: todayAvg,
    prior_ms: priorAvg,
    change_percent: todayAvg !== null && priorAvg !== null && priorAvg > 0
      ? ((todayAvg - priorAvg) / priorAvg) * 100
      : null,
  };
}


function recentCallsForDays(days, endDate, windowDays = RECENT_WINDOW_DAYS) {
  if (!endDate) return 0;
  const start = addDays(endDate, -(windowDays - 1));
  return (days || [])
    .filter((row) => row?.date >= start && row?.date <= endDate)
    .reduce((sum, row) => sum + (Number.isFinite(row?.calls) ? row.calls : 0), 0);
}

function recentCallsForCase(entry, endDate, windowDays = RECENT_WINDOW_DAYS) {
  if (!endDate) return 0;
  const start = addDays(endDate, -(windowDays - 1));
  return (entry?.points || [])
    .filter((point) => point?.date >= start && point?.date <= endDate)
    .reduce((sum, point) => sum + (Number.isFinite(point?.query_count) ? point.query_count : 0), 0);
}

function hoursUntil(hours, cutoffHour) {
  const limit = Number.isFinite(cutoffHour) ? cutoffHour : 24;
  const result = { calls: 0, success: 0, duration_sum_ms: 0, duration_samples: 0 };
  for (const bucket of Array.isArray(hours) ? hours : []) {
    const hour = Number(bucket?.hour);
    if (!Number.isFinite(hour) || hour >= limit) continue;
    result.calls += Number.isFinite(bucket.calls) ? bucket.calls : 0;
    result.success += Number.isFinite(bucket.success_count) ? bucket.success_count : 0;
    result.duration_sum_ms += Number.isFinite(bucket.duration_sum_ms) ? bucket.duration_sum_ms : 0;
    result.duration_samples += Number.isFinite(bucket.duration_sample_count) ? bucket.duration_sample_count : 0;
  }
  return result;
}

function shanghaiHour(iso) {
  const date = new Date(iso || '');
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).getUTCHours();
}

function windowAverage(window) {
  if (!window || window.duration_samples <= 0) return null;
  return window.duration_sum_ms / window.duration_samples;
}

function sortedCases() {
  return entries().sort((a, b) => {
    const at = latestFinished(a);
    const bt = latestFinished(b);
    if (at !== bt) return bt.localeCompare(at);
    return String(a.id).localeCompare(String(b.id));
  });
}

function sparkline(points) {
  const usable = (points || []).filter((point) => Number.isFinite(point.query_ms));
  if (!usable.length) return '<span class="spark spark-empty"></span>';

  const width = 132;
  const height = 24;
  const pad = 3;
  const values = usable.map((point) => point.query_ms);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const x = (index) =>
    usable.length === 1
      ? width / 2
      : pad + (index * (width - 2 * pad)) / (usable.length - 1);
  const y = (value) =>
    max === min ? height / 2 : height - pad - ((value - min) / span) * (height - 2 * pad);
  const path = usable
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${y(point.query_ms).toFixed(1)}`)
    .join(' ');
  const last = usable[usable.length - 1];
  const lastX = x(usable.length - 1);
  const lastY = y(last.query_ms);

  return `<svg class="spark" viewBox="0 0 ${width} ${height}" role="img" aria-label="每日模型请求耗时迷你趋势">
    ${usable.length > 1 ? `<path class="spark-line" d="${path}" />` : ''}
    <circle class="spark-dot ${statusClass(last.status)}" cx="${lastX.toFixed(1)}" cy="${lastY.toFixed(1)}" r="2.6" />
  </svg>`;
}

function renderHeader() {
  const history = state.history;
  const updated = history.updated_at
    ? `更新于 ${fmtDateTime(history.updated_at)}`
    : '暂无更新时间';
  const through = historyCompleteThrough(history);
  const partial = historyPartialDay(history);
  const cutoff = history.window_end || history.updated_at;
  const stale = Number.isFinite(Date.parse(cutoff)) && Date.now() - Date.parse(cutoff) > 6 * 60 * 60 * 1000;
  $('updated').textContent = updated + (stale ? ' · 数据超过 6 小时未更新' : '')
    + (state.rangeDays === 1 ? ` · 当天 ${todayShanghai()} 累计（截至上次采集）` : partial ? ` · 当日（${partial}）未结束，汇总取完整日 ${through || '—'}` : '')
    + (history.excluded_missing_model ? ` · 未识别模型排除 ${fmtCount(history.excluded_missing_model)} 条` : '');

  const withDevice = sortedCases().find((entry) => entry.latest?.device);
  const device = history.device || withDevice?.latest?.device;
  if (device) {
    const screen = device.screen;
    const resolution =
      screen && screen.width && screen.height ? ` · ${screen.width}×${screen.height}` : '';
    const name = `${device.model || device.target || ''}${resolution}`.trim();
    $('device').textContent = device.kind === 'gateway' ? name : `真机 ${name}`.trim();
  } else {
    $('device').textContent = '设备信息未记录';
  }
}

function renderPerfStrip() {
  const target = $('perf-strip');
  if (!target) return;
  target.innerHTML = perfStrip(state.history);
}

function renderCaseList() {
  const cases = sortedCases();
  $('case-count').textContent = `${cases.length} 个`;
  $('case-list').innerHTML = cases
    .map((entry) => {
      const point = latestPoint(entry);
      const status = point?.status || 'UNKNOWN';
      const selected = entry.id === state.selected;
      return `<button class="case ${selected ? 'selected' : ''}" type="button" data-case-id="${esc(entry.id)}" aria-pressed="${selected}">
        <span class="case-top">
          <span class="status-dot ${statusClass(status)}"></span>
          <span class="case-id">${esc(entry.id)}</span>
          <span class="case-dur" title="本轮 query 平均耗时">${fmtDuration(point?.query_ms)}</span>
        </span>
        <span class="case-title">${esc(entry.title || '')}</span>
        ${sparkline(entry.points)}
      </button>`;
    })
    .join('');
}

const STAGE_LABEL = {
  tap: '点击',
  queued: '排队',
  dequeued: '出队',
  wire_send: '发送',
  ack: 'ACK',
  first_text: '首条消息',
  last_text: '消息接收',
  task_done: '任务完成',
  display_done: '展示完成',
};

function outcomeClass(outcome) {
  const value = String(outcome || '').toLowerCase();
  if (value === 'completed' || value === 'ok') return 'ok';
  if (value === 'cancelled') return 'blocked';
  return 'failed';
}

function queryWaterfall(latest) {
  const queries = Array.isArray(latest?.queries) ? latest.queries : [];
  if (!queries.length) {
    return '<p class="empty">本次运行没有 profiling 查询记录；不使用 E2E 总耗时替代。</p>';
  }
  const max = Math.max(...queries.map((query) => query.duration_ms || 0), 1);
  const latestQuery = queries[queries.length - 1];
  const queryRows = queries
    .map((query, index) => {
      const cls = outcomeClass(query.outcome);
      const percent = Math.max(1, ((query.duration_ms || 0) / max) * 100);
      const title = [
        `Q${index + 1}`,
        query.outcome,
        query.started_at,
        `首条 ${fmtDuration(query.first_text_ms)}`,
        `展示 ${fmtDuration(query.display_ms)}`,
      ].filter(Boolean).join(' · ');
      return `<div class="wf-row ${cls}" title="${esc(title)}">
        <span class="wf-label">Q${index + 1} · ${statusLabel(cls === 'ok' ? 'COMPLETED' : cls === 'blocked' ? 'BLOCKED' : 'FAILED')}</span>
        <span class="wf-bar"><i style="width:${percent.toFixed(2)}%"></i></span>
        <span class="wf-val">${fmtDuration(query.duration_ms)}</span>
      </div>`;
    })
    .join('');

  const stages = (Array.isArray(latestQuery?.stages) ? latestQuery.stages : [])
    .filter((stage) => stage && Number.isFinite(Number(stage.at_ms)) && stage.name !== 'display_done')
    .sort((a, b) => Number(a.at_ms) - Number(b.at_ms));
  const lastText = stages.map((stage) => stage.name).lastIndexOf('last_text');
  const visible = lastText >= 0 ? stages.slice(0, lastText + 1) : stages;
  const base = visible.length ? Number(visible[0].at_ms) : 0;
  const stageRows = visible.map((stage, index) => {
    const start = Math.max(0, Number(stage.at_ms) - base);
    const next = index + 1 < visible.length ? Math.max(0, Number(visible[index + 1].at_ms) - base) : start;
    const duration = Math.max(0, next - start);
    const percent = Math.max(1, (duration / Math.max(latestQuery.duration_ms || 1, 1)) * 100);
    return `<div class="wf-row ok" title="${esc(stage.detail || '')}">
      <span class="wf-label">${esc(STAGE_LABEL[stage.name] || stage.name)}</span>
      <span class="wf-bar"><i style="width:${percent.toFixed(2)}%"></i></span>
      <span class="wf-val">${fmtDuration(duration)}</span>
    </div>`;
  }).join('');

  return `<div class="waterfall">${queryRows}${stageRows ? `<div class="wf-subhead">最近一次查询阶段</div>${stageRows}` : ''}</div>`;
}

function dailyChart(points) {
  const usable = (points || []).filter((point) => Number.isFinite(point.query_ms));
  if (!usable.length) return '<p class="empty">暂无可绘制的模型请求耗时数据。</p>';

  const { width, height } = chartSize(760, 250, { hostId: 'detail' });
  const pad = { left: 56, right: 18, top: 16, bottom: 38 };
  const innerWidth = width - pad.left - pad.right;
  const innerHeight = height - pad.top - pad.bottom;
  const max = niceMax(Math.max(...usable.map((point) => point.query_ms), 1));
  const x = (index) =>
    usable.length === 1
      ? pad.left + innerWidth / 2
      : pad.left + (index * innerWidth) / (usable.length - 1);
  const y = (value) => pad.top + innerHeight - (value / max) * innerHeight;
  const ticks = 4;
  const tickValues = Array.from({ length: ticks + 1 }, (_, index) => (max / ticks) * index);

  const grid = tickValues
    .map((value) => {
      const yy = y(value);
      return `<line class="grid-line" x1="${pad.left}" y1="${yy}" x2="${width - pad.right}" y2="${yy}" />
        <text class="axis-text" x="${pad.left - 8}" y="${yy + 3}" text-anchor="end">${fmtAxis(value)}</text>`;
    })
    .join('');

  const step = Math.max(1, Math.ceil(usable.length / 8));
  const labelIndexes = new Set([0, usable.length - 1]);
  for (let index = step; index < usable.length - 1; index += step) labelIndexes.add(index);
  const xLabels = [...labelIndexes]
    .sort((a, b) => a - b)
    .map((index) => {
      const point = usable[index];
      return `<text class="axis-text" x="${x(index)}" y="${height - 14}" text-anchor="middle">${esc(point.date.slice(5))}</text>`;
    })
    .join('');

  const path = usable
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${y(point.query_ms).toFixed(1)}`)
    .join(' ');
  const dots = usable
    .map((point, index) => {
      const title = `${point.date}${point.partial ? '（部分日）' : ''} · ${statusLabel(point.status)} · 模型请求 ${fmtDuration(point.query_ms)} · ${point.run_id || ''}`;
      return `<circle class="point ${statusClass(point.status)}${point.partial ? ' is-partial' : ''}" cx="${x(index).toFixed(1)}" cy="${y(point.query_ms).toFixed(1)}" r="4">
        <title>${esc(title)}</title>
      </circle>`;
    })
    .join('');

  const single = usable.length === 1;
  const annotation = single
    ? `<text class="annotation" x="${x(0)}" y="${Math.max(12, y(usable[0].query_ms) - 12)}" text-anchor="middle">首个数据点</text>`
    : '';

  const presentStatuses = [...new Set(usable.map((point) => point.status || 'UNKNOWN'))];
  const statusLegend = presentStatuses.length
    ? `<div class="chart-legend">${presentStatuses
        .map(
          (status) =>
            `<span class="legend-key"><i class="legend-dot ${statusClass(status)}"></i>${esc(statusLabel(status))}</span>`,
        )
        .join('')}</div>`
    : '';

  const zoneWidth = usable.length > 1 ? innerWidth / (usable.length - 1) : innerWidth;
  const zones = usable
    .map((point, index) => {
      const cx = x(index);
      const left = Math.max(pad.left, cx - zoneWidth / 2);
      const right = Math.min(width - pad.right, cx + zoneWidth / 2);
      const tip = [
        point.date,
        `${statusLabel(point.status)} · 模型请求 ${fmtDuration(point.query_ms)}${point.partial ? '（部分日）' : ''}`,
        point.run_id ? `run ${point.run_id}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      return `<rect class="hover-zone" x="${left.toFixed(1)}" y="${pad.top}" width="${(right - left).toFixed(1)}" height="${innerHeight}" data-tip="${esc(tip)}" data-x="${cx.toFixed(1)}" data-y="${y(point.query_ms).toFixed(1)}" />`;
    })
    .join('');

  return `${statusLegend}<div class="chart-wrap">
    <svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(state.selected)} 每日模型请求耗时曲线">
      ${grid}
      <line class="axis-line" x1="${pad.left}" y1="${pad.top + innerHeight}" x2="${width - pad.right}" y2="${pad.top + innerHeight}" />
      ${usable.length > 1 ? `<path class="series" d="${path}" />` : ''}
      ${dots}
      ${xLabels}
      ${annotation}
      <line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + innerHeight}" hidden />
      <circle class="hover-dot" r="4" cx="0" cy="0" hidden />
      ${zones}
    </svg>
  </div>`;
}

function fmtCount(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  // Intl.NumberFormat construction is expensive; reuse one instance per page.
  fmtCount.formatter ??= new Intl.NumberFormat('zh-CN');
  return fmtCount.formatter.format(value);
}
function fmtTpot(value) {
  return Number.isFinite(value) && value >= 0 ? `${value.toFixed(2)} ms/token` : '—';
}
function benchmarkMetrics(latest) {
  const b = latest?.cloud?.benchmark;
  if (!b || !Array.isArray(b.models)) return '<p class="empty">没有可确认关联的用例模型调用；未匹配的 trace 不纳入统计。</p>';
  if (!b.models.length) {
    const unmatched = Number.isFinite(b.unmatched_calls) && b.unmatched_calls > 0
      ? `；另有 ${fmtCount(b.unmatched_calls)} 次调用无法关联到本次 query`
      : '';
    return `<p class="empty">没有可确认关联的用例模型调用${unmatched}；未匹配的 trace 不纳入统计。</p>`;
  }
  const modelRows = b.models.map((m) => `<tr><td>${esc(m.model || '未知')}</td><td>${fmtCount(m.call_count)}</td><td>${fmtDuration(m.ttft_avg_ms)}（${fmtCount(m.ttft_sample_count)}）</td><td>${fmtTpot(m.tpot_avg_ms)}（${fmtCount(m.tpot_sample_count)}）</td><td>${fmtDuration(m.duration_p95_ms)}（${fmtCount(m.duration_sample_count)} 样本）</td><td>${fmtCount(m.input_tokens)}</td><td>${fmtCount(m.output_tokens)}</td><td>${fmtCount(m.total_tokens)}</td></tr>`).join('');
  const calls = Array.isArray(b.calls) ? b.calls : [];
  const callRows = calls.map((c) => `<tr><td>${esc(c.model || '未知')}</td><td>${esc(c.status || '未知')}</td><td>${fmtDuration(c.duration_ms)}</td><td>${c.stream === true ? fmtDuration(c.ttft_ms) : '—'}</td><td>${c.stream === true && c.output_tokens > 1 ? fmtTpot(c.tpot_ms) : '—'}</td><td>${fmtCount(c.input_tokens)}</td><td>${fmtCount(c.output_tokens)}</td><td>${fmtCount(c.total_tokens)}</td></tr>`).join('');
  const callDetails = calls.length
    ? `<details><summary>单次调用${b.calls_truncated ? '（仅前 200 条）' : ''}</summary><div class="table-wrap"><table class="history-table"><thead><tr><th>模型</th><th>状态</th><th>耗时</th><th>TTFT</th><th>TPOT</th><th>输入</th><th>输出</th><th>总 Token</th></tr></thead><tbody>${callRows}</tbody></table></div></details>`
    : '';
  return `<p class="chart-note">当前用例已关联 ${fmtCount(b.matched_calls)} 次调用；未关联 ${fmtCount(b.unmatched_calls)} 次。模型请求 P95 至少需要 20 个成功样本；TTFT/TPOT 仅统计已确认的流式成功调用；Token 仅统计成功调用；模型名称为 trace 上报值。</p><div class="table-wrap"><table class="history-table"><thead><tr><th>上报模型</th><th>调用数</th><th>平均 TTFT（流式样本）</th><th>平均 TPOT（流式样本）</th><th>模型请求 P95（样本）</th><th>输入 Token</th><th>输出 Token</th><th>总 Token</th></tr></thead><tbody>${modelRows}</tbody></table></div>${callDetails}`;
}
function productionMetrics(doc) {
  if (!doc || doc.schema !== 'model-request-metrics@1' || doc.scope !== 'classified-production' || !Array.isArray(doc.models)) return '<p class="empty">未配置现网指标数据源，或采集数据不可用。</p>';
  const rows = doc.models.map((m) => `<tr><td>${esc(m.model || '未知')}</td><td>${fmtCount(m.calls)}</td><td>${fmtDuration(m.ttft_avg_ms)}（${fmtCount(m.ttft_sample_count)}）</td><td>${fmtTpot(m.tpot_avg_ms)}（${fmtCount(m.tpot_sample_count)}）</td><td>${fmtDuration(m.gateway_duration_p95_ms)}（${fmtCount(m.duration_sample_count)}）</td><td>${fmtCount(m.prompt_tokens)}</td><td>${fmtCount(m.completion_tokens)}</td><td>${fmtCount(m.total_tokens)}</td></tr>`).join('');
  const calls = Array.isArray(doc.calls) ? doc.calls : [];
  const details = calls.slice(0, 200).map((c) => `<tr><td>${esc(c.model || '未知')}</td><td>${esc(c.status || '未知')}</td><td>${fmtDuration(c.duration_ms)}</td><td>${fmtDuration(c.ttft_ms)}</td><td>${fmtTpot(c.tpot_ms)}</td><td>${fmtCount(c.prompt_tokens)}</td><td>${fmtCount(c.completion_tokens)}</td><td>${fmtCount(c.total_tokens)}</td></tr>`).join('');
  const excluded = Number.isFinite(doc.excluded_unknown) ? doc.excluded_unknown : 0;
  const duplicates = Number.isFinite(doc.excluded_duplicates) ? doc.excluded_duplicates : 0;
  const excludedNote = `未纳入统计 ${fmtCount(excluded)} 条（非 production、未知或缺少可信标识）${duplicates ? `，重复请求排除 ${fmtCount(duplicates)} 条` : ''}`;
  const callDetails = calls.length
    ? `<details><summary>单次调用（最多 200 条${doc.calls_truncated ? '，已截断' : ''}）</summary><div class="table-wrap"><table class="history-table"><thead><tr><th>模型</th><th>状态</th><th>模型请求耗时</th><th>TTFT</th><th>TPOT</th><th>输入</th><th>输出</th><th>总 Token</th></tr></thead><tbody>${details}</tbody></table></div></details>`
    : '';
  return `<p class="chart-note">${esc(doc.environment || '未知环境')} · ${esc(doc.start || '—')} 至 ${esc(doc.end || '—')} UTC · 更新 ${esc(doc.generated_at || '—')} · ${excludedNote}。P95 为模型请求总耗时，至少 20 个成功样本，不代表纯模型耗时。</p>${rows ? `<div class="table-wrap"><table class="history-table"><thead><tr><th>物理模型</th><th>调用数</th><th>TTFT 均值（样本）</th><th>TPOT 均值（样本）</th><th>模型请求 P95（样本）</th><th>输入 Token</th><th>输出 Token</th><th>总 Token</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="empty">无已分类现网调用。</p>'}${callDetails}`;
}

// Per-environment request latency measured from the agent container's own
// process log. The GateWay span (message_handler dispatch to stream finished)
// contains the WorkSwarm span ([E2A] input to run_stream_task finished); the
// difference is gateway-side transport and bookkeeping.
function envLatency(doc) {
  if (!doc || doc.schema !== 'digitalmate/env-request-latency@1' || !Array.isArray(doc.envs)) {
    return '<p class="empty">未配置环境请求耗时数据源，或采集数据不可用。</p>';
  }
  const rows = doc.envs.map((e) => {
    const g = e.gateway_ms || {};
    const w = e.workswarm_ms || {};
    const o = e.overhead_ms || {};
    const note = e.note ? `<br><span class="muted">${esc(e.note)}</span>` : '';
    return `<tr><td><strong>${esc(e.label || e.env || '未知')}</strong><br><span class="muted">${esc(e.env || '')}</span>${note}</td><td>${fmtCount(e.n)}</td><td>${fmtDuration(g.mean)}</td><td>${fmtDuration(g.p50)}</td><td>${fmtDuration(g.p95)}</td><td>${fmtDuration(w.mean)}</td><td>${fmtDuration(w.p50)}</td><td>${fmtDuration(w.p95)}</td><td>${fmtDuration(o.mean)}</td></tr>`;
  }).join('');
  const defs = doc.definitions || {};
  const window = doc.envs.find((e) => e.window)?.window;
  const windowNote = window ? ` · 采集窗口 ${esc(window.start || '—')} 至 ${esc(window.end || '—')}` : '';
  return `<p class="chart-note">数据源 ${esc(doc.source || '—')} · 更新 ${esc(doc.generated_at || '—')}${windowNote}。GateWay 为 ${esc(defs.gateway || '请求进入网关至流式响应结束')}；WorkSwarm 为 ${esc(defs.workswarm || 'AgentServer 收到输入至 run_stream_task 结束')}；网关开销为两者之差。P50/P95 为最近排名分位。</p><div class="table-wrap"><table class="history-table"><thead><tr><th>环境</th><th>请求数</th><th>GateWay 均值</th><th>GateWay P50</th><th>GateWay P95</th><th>WorkSwarm 均值</th><th>WorkSwarm P50</th><th>WorkSwarm P95</th><th>网关开销均值</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// Daily cloud request latency series for one environment. The Gateway span
// (the cloud end-to-end request path) grouped by Asia/Shanghai day.
const ENV_TREND_SERIES = [
  { key: 'gw_mean', label: '云侧 Agent 请求耗时均值', group: 'gateway', field: 'mean', style: 'env-gw-mean' },
  { key: 'gw_p50', label: '云侧 Agent 请求耗时 P50', group: 'gateway', field: 'p50', style: 'env-gw-p50' },
  { key: 'gw_p95', label: '云侧 Agent 请求耗时 P95', group: 'gateway', field: 'p95', style: 'env-gw-p95' },
];

function envLatencyDailySeries(rows, group, field) {
  return rows.map((row) => {
    const value = row?.[group]?.[field];
    return Number.isFinite(value) ? value : null;
  });
}

// Cloud first-token latency: from the moment the cloud gateway accepts the
// request to the first streamed chunk that carries visible text. This is the
// user-perceived "starts speaking" latency, not the model call's own TTFT
// below: it also covers routing, agent wake-up and pre-token work.
const ENV_FIRST_TOKEN_SERIES = [
  { key: 'ft_mean', label: '首吐字均值', group: 'first_token', field: 'mean', style: 'env-ft-mean' },
  { key: 'ft_p50', label: '首吐字 P50', group: 'first_token', field: 'p50', style: 'env-ft-p50', below: true },
  { key: 'ft_p95', label: '首吐字 P95', group: 'first_token', field: 'p95', style: 'env-ft-p95' },
];

// Answer first token: the same request span as first_token, but it stops at the
// first answer-text chunk (chat.delta) instead of the first visible chunk.
const ENV_ANSWER_FIRST_SERIES = [
  { key: 'af_mean', label: '答案首吐字均值', group: 'answer_first', field: 'mean', style: 'env-af-mean' },
  { key: 'af_p50', label: '答案首吐字 P50', group: 'answer_first', field: 'p50', style: 'env-af-p50', below: true },
  { key: 'af_p95', label: '答案首吐字 P95', group: 'answer_first', field: 'p95', style: 'env-af-p95' },
];

// ReAct phase: first visible text -> first answer text. This is the thinking
// and tool-calling the agent does before it starts writing the answer; zero
// when the reply opens straight with the answer.
const ENV_REACT_SERIES = [
  { key: 'react_mean', label: 'ReAct 阶段均值', group: 'react', field: 'mean', style: 'env-react-mean' },
  { key: 'react_p50', label: 'ReAct P50', group: 'react', field: 'p50', style: 'env-react-p50', below: true },
  { key: 'react_p95', label: 'ReAct P95', group: 'react', field: 'p95', style: 'env-react-p95' },
];

// One sample per finished tool call, timed by the server-side adapter from its
// tool_call event to its tool_result event.
const ENV_TOOL_SERIES = [
  { key: 'tool_mean', label: '工具调用均值', group: 'tool', field: 'mean', style: 'env-tool-mean' },
  { key: 'tool_p50', label: '工具调用 P50', group: 'tool', field: 'p50', style: 'env-tool-p50', below: true },
  { key: 'tool_p95', label: '工具调用 P95', group: 'tool', field: 'p95', style: 'env-tool-p95' },
];

const ENV_TPOT_SERIES = [
  { key: 'tpot_mean', label: 'TPOT 加权均值', group: 'tpot', field: 'mean', style: 'env-tpot-mean' },
  { key: 'tpot_p50', label: 'TPOT P50', group: 'tpot', field: 'p50', style: 'env-tpot-p50', below: true },
  { key: 'tpot_p95', label: 'TPOT P95', group: 'tpot', field: 'p95', style: 'env-tpot-p95' },
];

// Whole days without a build identity still have valid measured distributions.
// Normalize them before filtering so choosing "unknown" preserves that history.
// A missing subset of a mixed day has a count only, never the pooled percentile.
function cloudBuildRow(row) {
  const cohorts = Object.fromEntries(Object.entries(row.cohorts || {})
    .filter(([, metric]) => Number.isSafeInteger(metric?.n) && metric.n > 0));
  for (const [version, count] of Object.entries(row.build_versions || {})) {
    if (!cohorts[version] && Number.isSafeInteger(count) && count > 0) cohorts[version] = { n: count };
  }
  const n = row.timing?.n;
  const counted = Object.values(cohorts).reduce((sum, metric) => sum + metric.n, 0);
  if (Number.isSafeInteger(n) && n > 0) {
    if (!counted || (Object.keys(cohorts).length === 1 && cohorts.unknown?.n === n)) {
      const unknown = cohorts.unknown;
      cohorts.unknown = { n, mean_ms: unknown?.mean_ms ?? row.timing.mean,
        p50_ms: unknown?.p50_ms ?? row.timing.p50, p95_ms: unknown?.p95_ms ?? row.timing.p95,
        p99_ms: unknown?.p99_ms ?? row.timing.p99 };
    } else if (n > counted && !cohorts.unknown) {
      cohorts.unknown = { n: n - counted };
    }
  }
  return { ...row, cohorts,
    build_versions: Object.fromEntries(Object.entries(cohorts).map(([version, metric]) => [version, metric.n])) };
}

// Shared renderer for the per-environment daily trend cards. Values are already
// aggregated per Asia/Shanghai day; the tooltip shows the sample count used for
// each metric so request counts and model-call counts never get mixed up.
function envTrendChart(doc, opts) {
  let rows = Array.isArray(doc?.days) ? doc.days.filter(row => row && row.date) : [];
  if (opts.versionKey) rows = rows.map(cloudBuildRow);
  const percentileColor = field => `var(--percentile-${field})`;
  const versionName = version => globalThis.DigitalMateBuildVersions?.label(version)
    || (version === 'unknown' ? '版本未关联' : version);
  const versionDetail = version => globalThis.DigitalMateBuildVersions?.detail(version) || `构建标识：${version}`;
  const versionCounts = row => Object.entries(row.cohorts || row.build_versions || {})
    .map(([version, metric]) => [version, typeof metric === 'object' ? metric?.n : metric])
    .filter(([, n]) => Number.isSafeInteger(n) && n > 0);
  const sampleFor = (row, group = opts.series[0]?.group) => opts.sample ? opts.sample(row) : { n: row?.[group]?.n ?? row?.n };
  const buildColor = version => globalThis.DigitalMateBuildVersions?.color(version) || 'var(--unknown)';
  const buildMarker = version => {
    if (version === 'unknown') return 'cross';
    let hash = 2166136261;
    for (const char of version) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    return ['circle', 'square', 'triangle', 'diamond'][hash % 4];
  };
  const markerSymbol = { circle: '●', square: '■', triangle: '▲', diamond: '◆', cross: '×' };
  const versions = [...new Set(opts.versionOptions || rows.flatMap(row => versionCounts(row).map(([version]) => version)))].sort();
  const hasKnownVersions = versions.some(version => version !== 'unknown');
  let selectedVersion = opts.versionKey ? state.chartVersions[opts.versionKey] || '' : '';
  if (!versions.includes(selectedVersion)) selectedVersion = '';
  const splitBuilds = Boolean(selectedVersion);
  if (selectedVersion) rows = rows.map(row => ({
    ...row, cohorts: row.cohorts?.[selectedVersion] ? { [selectedVersion]: row.cohorts[selectedVersion] } : {},
    timing: { mean: row.cohorts?.[selectedVersion]?.mean_ms, p50: row.cohorts?.[selectedVersion]?.p50_ms,
      p95: row.cohorts?.[selectedVersion]?.p95_ms, p99: row.cohorts?.[selectedVersion]?.p99_ms, n: row.cohorts?.[selectedVersion]?.n },
    build_versions: { [selectedVersion]: row.cohorts?.[selectedVersion]?.n || 0 },
  }));
  if (!rows.length) return '';
  const activeVersions = selectedVersion ? [selectedVersion] : [];
  const versionMetric = (row, version) => {
    const metric = row.cohorts?.[version];
    if (Number.isSafeInteger(metric?.n) && metric.n > 0) return {
      n: metric.n, mean: metric.mean_ms, p50: metric.p50_ms, p95: metric.p95_ms, p99: metric.p99_ms,
    };
    // A wholly unversioned day can retain its measured aggregate. An unknown
    // subset of a mixed day cannot borrow the day's aggregate percentiles.
    return version === 'unknown' && !versionCounts(row).length ? row.timing : null;
  };
  // The default trend is the reported daily population, so a build change
  // does not break its line. Build filtering switches to that cohort only;
  // cohort quantiles never substitute for a missing population quantile.
  const series = splitBuilds ? opts.series.flatMap(item => activeVersions.map(version => {
    const metrics = rows.map(row => versionMetric(row, version));
    return { ...item, key: `${item.key}__${encodeURIComponent(version)}`, version, color: buildColor(version),
      metricLabel: item.label, metricKey: item.key, label: `${versionName(version)} · ${item.label}`,
      counts: metrics.map(metric => metric?.n ?? null),
      values: metrics.map(metric => metric?.n > 0 && Number.isFinite(metric[item.field]) && metric[item.field] >= 0 ? metric[item.field] : null),
    };
  })) : opts.series.map(item => ({ ...item, version: null,
    color: null,
    counts: rows.map(row => sampleFor(row, item.group)?.n),
    values: envLatencyDailySeries(rows, item.group, item.field)
      .map((value, index) => opts.versionKey && (!(sampleFor(rows[index], item.group)?.n > 0) || value < 0) ? null : value),
  }));
  if (opts.colorByPercentile) {
    for (const item of series) {
      // Backgrounds identify observed builds. Lines and points keep a fixed
      // percentile color; selected-build points have that build's shape.
      item.color = percentileColor(item.field);
      item.marker = item.version ? buildMarker(item.version) : item.marker || 'circle';
    }
  }
  const versionChips = opts.versionKey && versions.length ? `<div class="build-version-legend" role="group" aria-label="观测构建（背景色；点击筛选）"><span>观测构建</span>${versions.length > 1 || selectedVersion ? `<button type="button" class="build-version-all" data-build-choice="" data-chart-version-key="${esc(opts.versionKey)}" aria-pressed="${!selectedVersion}">全部版本</button>` : ''}${versions.map(version => `<button type="button" class="build-version-chip" data-build-choice="${esc(version)}" data-chart-version-key="${esc(opts.versionKey)}" data-build-version="${esc(version)}" data-build-marker="${buildMarker(version)}" data-marker-label="${markerSymbol[buildMarker(version)]}" style="--build-color:${buildColor(version)}" aria-pressed="${selectedVersion === version}" title="${esc(versionDetail(version))}">${esc(versionName(version))}</button>`).join('')}</div>` : '';
  // Report coverage for each percentile, after applying the date/build filter.
  // A day with samples can still lack P99; that is different from a zero value.
  const coverage = opts.colorByPercentile && opts.versionKey ? series.map(item => ({
    field: item.field === 'mean' ? '均值' : item.field.toUpperCase(), key: item.field,
    days: item.counts.filter(n => n > 0).length,
    valid: item.values.filter(value => value !== null).length,
    missing: rows.filter((row, index) => item.counts[index] > 0 && item.values[index] === null).map(row => row.date),
    sparse: item.field === 'p99' ? item.values.filter((value, index) => value !== null && item.counts[index] > 0 && item.counts[index] < 100).length : 0,
  })) : [];
  const missingRanges = dates => {
    const ranges = [];
    for (const date of dates) {
      const last = ranges.at(-1);
      if (last && addDays(last[1], 1) === date) last[1] = date;
      else ranges.push([date, date]);
    }
    const short = date => rows[0].date.slice(0, 4) === rows.at(-1).date.slice(0, 4) ? date.slice(5) : date;
    return ranges.map(([start, end]) => start === end ? short(start) : `${short(start)}～${short(end)}`).join('、');
  };
  const coverageNote = coverage.some(item => item.days > 0)
    ? `<div class="percentile-coverage" aria-label="统计值数据覆盖"><p class="percentile-coverage-summary">${coverage.map(item => `${item.field}：${item.valid}/${item.days} 天有值`).join(' · ')}</p>${coverage.filter(item => item.missing.length).map(item => `<p class="percentile-missing" data-percentile="${item.key}">${item.field} 未上报：${esc(missingRanges(item.missing))}；这些日期不连线。</p>`).join('')}${coverage.filter(item => item.sparse).map(item => `<p class="percentile-sample-note">P99 有值的 ${item.valid} 天中，${item.sparse} 天样本数少于 100，容易受单条慢请求影响。</p>`).join('')}</div>`
    : '';
  const usable = series.flatMap(item => item.values).filter(value => value !== null);
  if (!usable.length) return versionChips
    ? `<div class="trend-card wide env-trend empty-trend"><h3>${opts.title}</h3>${versionChips}${coverageNote}<p class="empty">${selectedVersion ? `所选构建 ${esc(versionName(selectedVersion))} 的` : '每日总体的'} ${esc(opts.series.map(item => item.label).join(' / '))} ${opts.series.some(item => item.field === 'mean') ? '统计值' : '分位数'}未上报。${selectedVersion ? '' : '可选择构建查看其已上报数据。'}</p></div>`
    : '';

  const { width, height } = chartSize(1000, opts.height || 320, { hostId: 'env-latency' });
  const pad = { left: 76, right: 32, top: opts.labelTopPadding || 28, bottom: 68 };
  const innerWidth = width - pad.left - pad.right;
  const innerHeight = height - pad.top - pad.bottom;
  const max = niceMax(Math.max(...usable));
  const formatAxis = opts.formatAxis || fmtAxis;
  const formatValue = opts.formatValue || fmtDuration;
  const gridLines = opts.gridLines || 5;
  const x = index => rows.length === 1 ? pad.left + innerWidth / 2 : pad.left + index * innerWidth / (rows.length - 1);
  // All percentiles for one date share its X coordinate. Marker shapes and
  // dashed strokes distinguish equal values without shifting their time.
  const y = value => pad.top + innerHeight - Math.max(0, value) / max * innerHeight;
  const grid = Array.from({ length: gridLines }, (_, index) => {
    const fraction = index / (gridLines - 1), yy = pad.top + innerHeight - fraction * innerHeight;
    return `<line class="grid-line" x1="${pad.left}" y1="${yy}" x2="${width - pad.right}" y2="${yy}" /><text class="axis-text" x="${pad.left - 8}" y="${yy + 3}" text-anchor="end">${esc(formatAxis(max * fraction))}</text>`;
  }).join('');
  const labelBoxes = [];
  const layer = item => {
    let path = '', open = false;
    item.values.forEach((value, index) => {
      if (value === null) { open = false; return; }
      if (index && (addDays(rows[index - 1].date, 1) !== rows[index].date
        || rows[index].source !== rows[index - 1].source)) open = false;
      path += `${open ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
      open = true;
    });
    const dots = item.values.map((value, index) => {
      if (value === null) return '';
      const n = item.counts[index], before = rows[index - 1];
      const sameCohort = splitBuilds ? item.version !== 'unknown'
        : JSON.stringify(versionCounts(rows[index]).map(([version]) => version).sort())
          === JSON.stringify(before ? versionCounts(before).map(([version]) => version).sort() : []);
      const comparable = before && addDays(before.date, 1) === rows[index].date
        && n >= 10 && item.counts[index - 1] >= 10 && sameCohort
        && !rows[index].partial && !before.partial && !rows[index].retained && !before.retained
        && rows[index].source === before.source;
      const labelY = y(value) + (item.labelOffset || 0);
      const labelFormat = current => `${opts.percentileLabels ? `${item.field === 'mean' ? '均值' : item.field.toUpperCase()} ` : ''}${(opts.labelFormat || formatValue)(current)}`;
      const halfWidth = (labelFormat(value).length + (comparable ? 6 : 0)) * 4;
      const labelX = Math.min(Math.max(x(index), pad.left + halfWidth + 4), width - pad.right - halfWidth - 4);
      const placement = (opts.compact ? [0, -22, -44, 22, 44] : [0]).map(offset => {
        const baseline = labelY + offset + (item.below ? 14 : -8);
        return { y: labelY + offset, left: labelX - halfWidth, right: labelX + halfWidth, top: baseline - 14, bottom: baseline + 3 };
      }).find(box => !opts.compact || (box.top >= 2 && box.bottom < pad.top + innerHeight
        && !labelBoxes.some(other => box.left < other.right + 4 && box.right > other.left - 4
          && box.top < other.bottom + 3 && box.bottom > other.top - 3)));
      const label = opts.pointLabels === false || !placement ? '' : pointLabel(labelX, placement.y, value,
        comparable ? item.values[index - 1] : null, { format: labelFormat, lowerIsBetter: true, below: !!item.below });
      if (label) labelBoxes.push(placement);
      const cx = x(index), cy = y(value), radius = n > 0 && n < 10 ? 2.8 : 4.2;
      const attributes = `class="trend-dot${item.marker === 'diamond' ? ' trend-marker-diamond' : ''}${n > 0 && n < 10 ? ' low-sample' : ''}" data-date="${esc(rows[index].date)}" data-value="${value}" data-sample-n="${esc(n)}" data-marker="${item.marker || 'circle'}"`;
      const dot = item.marker === 'diamond'
        ? `<path ${attributes} d="M${cx.toFixed(1)},${(cy-radius).toFixed(1)}L${(cx+radius).toFixed(1)},${cy.toFixed(1)}L${cx.toFixed(1)},${(cy+radius).toFixed(1)}L${(cx-radius).toFixed(1)},${cy.toFixed(1)}Z" />`
        : item.marker === 'square'
        ? `<rect ${attributes} x="${(cx-radius).toFixed(1)}" y="${(cy-radius).toFixed(1)}" width="${radius*2}" height="${radius*2}" />`
        : item.marker === 'triangle'
        ? `<path ${attributes} d="M${cx.toFixed(1)},${(cy-radius*1.2).toFixed(1)}L${(cx+radius).toFixed(1)},${(cy+radius).toFixed(1)}L${(cx-radius).toFixed(1)},${(cy+radius).toFixed(1)}Z" />`
        : item.marker === 'cross'
        ? `<path ${attributes} d="M${(cx-radius).toFixed(1)},${(cy-radius).toFixed(1)}L${(cx+radius).toFixed(1)},${(cy+radius).toFixed(1)}M${(cx-radius).toFixed(1)},${(cy+radius).toFixed(1)}L${(cx+radius).toFixed(1)},${(cy-radius).toFixed(1)}" />`
        : `<circle ${attributes} cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${radius}" />`;
      return dot + label;
    }).join('');
    return `<g class="latency-layer ${item.style}${item.color ? ' version-series' : ''}" data-env-metric="${item.metricKey || item.key}" data-env-series="${item.key}"${opts.versionKey ? ` data-series-scope="${selectedVersion ? 'build' : 'overall'}" data-percentile="${esc(item.field)}"` : ''}${item.version ? ` data-build-version="${esc(item.version)}"` : ''}${item.color ? ` style="--build-color:${item.color}"` : ''}>${path ? `<path class="trend-series" d="${path}" />` : ''}${dots}</g>`;
  };
  const dateLabelCount = Math.min(rows.length, Math.max(2, Math.floor(innerWidth / 76) + 1));
  const labelIndexes = dateLabelCount === 1 ? [0]
    : Array.from({ length: dateLabelCount }, (_, index) => Math.round(index * (rows.length - 1) / (dateLabelCount - 1)));
  const xLabels = labelIndexes.map(index => `<text class="axis-text" x="${x(index)}" y="${height - 32}" text-anchor="middle">${esc(String(rows[index].date).slice(5))}${rows[index].partial ? '*' : ''}</text>`).join('');
  const zoneWidth = rows.length > 1 ? innerWidth / (rows.length - 1) : innerWidth;
  const zones = rows.map((row, index) => {
    const sample = sampleFor(row);
    const lines = [`${row.date}${row.partial ? ' · 部分日' : ''} · ${opts.versionKey && !selectedVersion ? '总样本 ' : ''}n=${fmtCount(sample?.n)}${sample?.note ? ` · ${sample.note}` : ''}`];
    series.forEach(item => {
      const n = item.counts[index], value = item.values[index];
      const label = opts.versionKey && !selectedVersion ? `总体 ${item.label}` : item.label;
      if (value !== null) lines.push(opts.versionKey
        ? `${label}：${formatValue(value)}（n=${fmtCount(n)}${n > 0 && n < 10 ? '，小样本' : ''}）`
        : `${formatValue(value)} · ${item.label}`);
      else lines.push(`${label}：${row.missingReason || (item.field === 'mean' ? '均值未上报' : '分位数未上报')}${opts.versionKey ? `（n=${fmtCount(n)}）` : ''}`);
    });
    if (opts.versionKey && !selectedVersion) versionCounts(row).forEach(([version, n]) => {
      const metric = versionMetric(row, version);
      const values = opts.series.map(item => `${item.label} ${Number.isFinite(metric?.[item.field]) && metric[item.field] >= 0 ? formatValue(metric[item.field]) : '未上报'}`);
      lines.push(`${versionName(version)}：${values.join(' / ')}（n=${fmtCount(n)}）`);
    });
    if (row.source) lines.push(`来源：${row.source}`);
    if (opts.versionKey) versionCounts(row).filter(([version]) => version !== 'unknown')
      .forEach(([version]) => lines.push(versionDetail(version)));
    if (selectedVersion) lines.push(selectedVersion === 'unknown' ? '已筛选缺少构建版本的样本' : `样本按 ${versionName(selectedVersion)} 筛选`);
    const cx = x(index), left = Math.max(pad.left, cx - zoneWidth / 2), right = Math.min(width - pad.right, cx + zoneWidth / 2);
    const buildData = opts.versionKey ? ` data-build-versions="${esc(JSON.stringify(versionCounts(row).map(([version, n]) => ({ version, n }))))}" data-build-total="${Number.isSafeInteger(sample?.n) ? sample.n : 0}"` : '';
    return `<rect class="hover-zone" tabindex="0" aria-label="${esc(lines.join('；'))}" data-date="${esc(row.date)}"${buildData} x="${left.toFixed(1)}" y="${pad.top}" width="${(right - left).toFixed(1)}" height="${innerHeight}" data-tip="${esc(lines.join('\n'))}" data-x="${cx.toFixed(1)}" />`;
  }).join('');
  const legend = opts.series.map(item => {
    const layers = series.filter(layer => splitBuilds ? layer.metricKey === item.key : layer.key === item.key);
    const missing = layers.every(layer => layer.values.every(value => value === null));
    const color = opts.colorByPercentile ? percentileColor(item.field) : splitBuilds ? 'var(--muted)' : opts.versionKey ? 'var(--unknown)' : '';
    return `<button class="legend-toggle latency-toggle${missing ? ' off' : ''}" type="button" data-env-layer="${item.key}" aria-pressed="${!missing}"${missing ? ' disabled' : ''}><i class="legend-line ${item.style}"${color ? ` style="border-top-color:${color}"` : ''}></i><span>${item.label}${missing ? '（未上报）' : ''}</span></button>`;
  }).join('');
  const head = `<div class="trend-head"><h3>${opts.title}</h3><div class="trend-legend">${legend}</div></div>`;
  const versionTools = hasKnownVersions ? `<div class="chart-version-tools">${opts.versionKey && versions.length > 1 ? `<label>软件版本 <select data-chart-version="${esc(opts.versionKey)}" aria-label="${esc(opts.versionKey)} 曲线版本"><option value="">全部版本</option>${versions.map(v => `<option value="${esc(v)}" title="${esc(versionDetail(v))}"${v === selectedVersion ? ' selected' : ''}>${esc(v === 'unknown' ? '缺少版本的样本' : versionName(v))}</option>`).join('')}</select></label>` : ''}<span>${selectedVersion ? '当前曲线仅含所选构建的统计值与样本。' : '当前曲线展示每日总体统计值；点击构建可查看该版本。'}</span></div>` : '';
  const zoom = opts.zoom ? ` data-cloud-zoom data-cloud-dates="${esc(JSON.stringify(rows.map(row => row.date)))}" data-plot-left="${pad.left}" data-plot-right="${width - pad.right}"` : '';
  const svg = `<svg class="trend-chart"${zoom}${opts.versionKey ? ' data-sample-builds="true"' : ''} data-axis-max="${max}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(opts.ariaLabel)}">
    ${grid}<line class="axis-line" x1="${pad.left}" y1="${pad.top + innerHeight}" x2="${width - pad.right}" y2="${pad.top + innerHeight}" />
    ${series.map(layer).join('')}${xLabels}
    <line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + innerHeight}" hidden />
    ${opts.zoom ? `<rect class="zoom-selection" y="${pad.top}" height="${innerHeight}" hidden />` : ''}${zones}
  </svg>`;
  const colorNote = opts.colorByPercentile ? '背景按当日观测构建区分；斜纹表示多版本并存，灰色表示版本未关联。日期分界不代表精确切版时刻。' : '灰色表示版本未关联。';
  const populationNote = opts.versionKey ? selectedVersion ? '当前使用所选构建上报的统计值和样本量。' : '当前使用每日总体上报的统计值和样本量；相邻有效日期连线，缺样本日期断开。' : '';
  return `<div class="trend-card${opts.wide === false ? '' : ' wide'} env-trend">${head}${versionChips}${versionTools}${coverageNote}${svg}<p class="chart-note">${opts.note} ${populationNote}${colorNote}</p></div>`;
}

function envLatencyTrend(doc) {
  return envTrendChart(doc, {
    title: '云侧 Agent 请求耗时（s）',
    ariaLabel: '云侧 Agent 请求耗时每日均值及 P50/P95',
    series: ENV_TREND_SERIES,
    height: 300,
    formatAxis: fmtAxisSeconds,
    labelFormat: fmtAxisSeconds,
    note: `按 ${esc(doc.label || doc.env || '环境')} 的请求逐日聚合（Asia/Shanghai）。云侧 Agent 请求耗时指请求进入云侧网关至流式响应结束（原 GateWay 口径），均值按请求数加权；P50/P95 为已结束请求的最近排名分位；纵轴为秒；* 为部分日或日志覆盖不全。`,
  });
}

function envFirstTokenTrend(doc) {
  return envTrendChart(doc, {
    title: '云侧 Agent 首吐字时间（s）',
    ariaLabel: '云侧 Agent 首吐字时间每日均值及 P50/P95',
    series: ENV_FIRST_TOKEN_SERIES,
    height: 300,
    formatAxis: fmtAxisSeconds,
    labelFormat: fmtAxisSeconds,
    sample: (row) => ({ n: row?.first_token?.n, note: '个请求' }),
    note: '云侧 Agent 请求口径（每个请求一条记录）：首吐字时间 = 网关受理请求 → 首个携带文本的流式 chunk（chat.delta / chat.reasoning），舍去仅状态、工具事件的 chunk；含路由、Agent 唤醒与调用模型前的全部耗时。网关日志记录每条流的开头 chunk 和每种事件类型的第一个 chunk（旧版本网关只记录前 3 个），日志里没有文本 chunk 的请求不计入，样本数会小于请求数；P50/P95 为请求级最近排名分位；* 为部分日，缺失值留空不补 0。',
  });
}

function envAnswerFirstTrend(doc) {
  return envTrendChart(doc, {
    title: '云侧 Agent 答案首吐字时间（s）',
    ariaLabel: '云侧 Agent 答案首吐字时间每日均值及 P50/P95',
    series: ENV_ANSWER_FIRST_SERIES,
    height: 300,
    formatAxis: fmtAxisSeconds,
    labelFormat: fmtAxisSeconds,
    sample: (row) => ({ n: row?.answer_first?.n, note: '个请求' }),
    note: '网关受理到首个答案 chat.delta；仅统计网关记录的样本。旧版日志可能漏掉后续 chunk，样本覆盖有限；缺失值不补 0。',
  });
}

function envReactTrend(doc) {
  return envTrendChart(doc, {
    title: '云侧 Agent ReAct 阶段（s）',
    ariaLabel: '云侧 Agent ReAct 阶段每日均值及 P50/P95',
    series: ENV_REACT_SERIES,
    height: 300,
    formatAxis: fmtAxisSeconds,
    labelFormat: fmtAxisSeconds,
    sample: (row) => ({ n: row?.react?.n, note: '个请求' }),
    note: '首个网关文本至首个网关答案 chat.delta 的时间差；仅在同一请求两个时间点均有记录且顺序有效时统计；缺失值不补 0。',
  });
}

function envToolTrend(doc) {
  return envTrendChart(doc, {
    title: '云侧工具调用耗时（ms）',
    ariaLabel: '云侧工具调用耗时每日均值及 P50/P95',
    series: ENV_TOOL_SERIES,
    height: 300,
    formatAxis: fmtAxis,
    formatValue: fmtDuration,
    labelFormat: fmtDuration,
    sample: (row) => ({
      n: row?.tool?.n,
      note: Number.isFinite(row?.tool_failed) ? `次工具调用 · 失败 ${fmtCount(row.tool_failed)}` : '次工具调用',
    }),
    note: '工具调用口径（每次工具调用一条记录）：工具调用耗时 = 服务端适配器收到 chat.tool_call → 收到 chat.tool_result，含工具下发、执行与结果返回，不含模型思考与端侧网络。数据由产品侧适配器单独记录，不依赖网关日志级别；只有已部署该埋点的环境才有样本，缺失值留空不补 0；P50/P95 为工具调用级最近排名分位；* 为部分日。',
  });
}

function envTpotTrend(doc) {
  return envTrendChart(doc, {
    title: '云侧 Agent TPOT（ms/token）',
    ariaLabel: '云侧 Agent TPOT 每日加权均值及 P50/P95',
    series: ENV_TPOT_SERIES,
    height: 300,
    formatAxis: (value) => (value === 0 ? '0' : Number(value.toFixed(1))),
    formatValue: (value) => `${value.toFixed(2)}`,
    labelFormat: (value) => `${value.toFixed(2)}`,
    sample: (row) => ({
      n: row?.tpot?.n,
      note: Number.isFinite(row?.tpot?.tokens) ? `${fmtCount(row.tpot.tokens)} token 权重` : '',
    }),
    note: '云侧 Agent 用量记录口径：TPOT 为日志中的每条用量记录值，均值及分位数按输出 Token 数 − 1 加权；仅统计输出 Token > 1 且 TPOT 有效的记录。记录缺少调用 ID，可能重复；* 为部分日。',
  });
}

// Merge daily summaries without averaging percentiles or mixing sample weights.
function aggregateCloudMetric(rows, key) {
  const entries = rows.map((row) => row?.[key]).filter((item) => Number.isSafeInteger(item?.n) && item.n > 0);
  if (!entries.length) return { n: 0, days: 0 };
  const weighted = key === 'tpot';
  const n = entries.reduce((sum, item) => sum + item.n, 0);
  const weights = entries.map((item) => weighted ? item.tokens : item.n);
  const candidateWeight = weights.every((weight) => Number.isSafeInteger(weight) && weight > 0)
    ? weights.reduce((sum, weight) => sum + weight, 0) : 0;
  const validWeights = Number.isSafeInteger(candidateWeight) && candidateWeight > 0;
  const totalWeight = validWeights ? candidateWeight : 0;
  const validMeans = validWeights && entries.every((item) => Number.isFinite(weighted ? item.weighted_sum : item.sum) || Number.isFinite(item.mean));
  const result = { n, days: entries.length, mean: validMeans ? entries.reduce((sum, item, index) => {
    const exactSum = weighted ? item.weighted_sum : item.sum;
    return sum + (Number.isFinite(exactSum) ? exactSum : item.mean * weights[index]);
  }, 0) / totalWeight : null };
  if (weighted) result.tokens = totalWeight || null;
  if (entries.length === 1) {
    result.p50 = entries[0].p50;
    result.p95 = entries[0].p95;
    return result;
  }
  const bins = new Map();
  const complete = validWeights && entries.every((item, index) => mergeMetricHistogram(bins, item.histogram, weights[index]));
  if (complete) {
    const percentile = (q) => {
      const target = Math.ceil(totalWeight * q);
      let seen = 0;
      for (const [index, count] of [...bins.entries()].sort((a, b) => a[0] - b[0])) {
        seen += count;
        if (seen >= target) return index === -1001 ? 0 : 1.02 ** (index + .5);
      }
      return null;
    };
    result.p50 = percentile(.5);
    result.p95 = percentile(.95);
    result.approx = true;
  }
  return result;
}

function summarizeCloudWindow(rows) {
  if (!rows.length) return null;
  const result = { date: rows[rows.length - 1].date, partial: rows.some((row) => row.partial),
    telemetry_partial: rows.some((row) => row.telemetry_partial), window_days: rows.length,
    window_start: rows[0].date, window_end: rows[rows.length - 1].date };
  result.current_sample_days = rows.filter((row) => row.current_sample_used).length;
  result.network_partial = rows.some((row) => row.network_partial);
  for (const key of ['gateway', 'first_token', 'answer_first', 'answer_first_history', 'react', 'tool', 'tpot', 'uplink_send', 'downlink_first_text', 'downlink_terminal']) {
    result[key] = aggregateCloudMetric(rows, key);
  }
  const current = rows.filter((row) => Number.isFinite(row.model_usage_events));
  result.telemetry_days = current.length;
  if (current.length) {
    result.source = 'workspace_request_logs';
    result.model_usage_events = current.reduce((sum, row) => sum + row.model_usage_events, 0);
    const streams = current.map((row) => row.gateway_stream).filter(Boolean);
    const stream = {};
    for (const key of ['normal', 'exception', 'cancelled', 'unknown', 'observed', 'population']) {
      stream[key] = streams.reduce((sum, value) => sum + (Number.isFinite(value[key]) ? value[key] : 0), 0);
    }
    stream.exception_rate = stream.observed ? stream.exception / stream.observed : null;
    result.gateway_stream = stream;
    result.telemetry_partial ||= current.length < rows.length;
    result.telemetry_observed_at = current.map((row) => row.telemetry_observed_at || '').sort().at(-1) || null;
  } else {
    const legacy = rows.map((row) => row.calls).filter(Boolean);
    if (legacy.length && legacy.every((call) => ['total', 'success', 'failed'].every((key) => Number.isFinite(call[key])))) {
      result.calls = {};
      for (const key of ['total', 'success', 'failed']) result.calls[key] = legacy.reduce((sum, call) => sum + (Number.isFinite(call[key]) ? call[key] : 0), 0);
      result.failure_rate = result.calls.total ? result.calls.failed / result.calls.total : null;
    }
  }
  result.tokens = { samples: {}, days: {} };
  for (const key of ['input', 'output', 'total']) {
    const values = rows.filter((row) => Number.isSafeInteger(row?.tokens?.[key]) && row.tokens[key] >= 0);
    const total = values.reduce((sum, row) => sum + row.tokens[key], 0);
    result.tokens[key] = values.length && Number.isSafeInteger(total) ? total : null;
    result.tokens.days[key] = values.length;
    result.tokens.samples[key] = values.reduce((sum, row) => sum + (Number.isFinite(row.tokens?.samples?.[key]) ? row.tokens.samples[key] : 0), 0);
  }
  result.tool_failed = rows.reduce((sum, row) => sum + (Number.isFinite(row.tool_failed) ? row.tool_failed : 0), 0);
  return result;
}

// Headline tiles summarize the selected calendar window, including partial days.
function envSummary(doc) {
  const rows = Array.isArray(doc?.days) ? doc.days.filter((row) => row && row.date && row.gateway) : [];
  if (!rows.length) return '';
  const anchor = summarizeCloudWindow(rows);
  const seconds = (value) => fmtSecondsBare(value);
  const milliseconds = (value) => Number.isFinite(value) && value >= 0 ? value.toFixed(1).replace(/\.0$/, '') : '—';
  const formatted = (metric, field, formatter) => `${metric?.approx && field !== 'mean' && Number.isFinite(metric?.[field]) ? '≈' : ''}${formatter(metric?.[field])}`;
  const hasMeasurement = (metric) => metric?.n > 0 && ['mean', 'p50', 'p95'].some((key) => Number.isFinite(metric[key]));
  const workspaceMetrics = anchor.source === 'workspace_request_logs' || Number.isFinite(anchor.model_usage_events);
  const rateValue = workspaceMetrics ? anchor.gateway_stream?.exception_rate : anchor.failure_rate;
  const rate = Number.isFinite(rateValue) ? fmtPercent(rateValue * 100) : '—';
  const failureTone = Number.isFinite(rateValue) && rateValue > 0 ? 'failed' : 'ok';
  const countLabel = workspaceMetrics ? '模型用量记录数' : '旧版调用事件数';
  const rateLabel = workspaceMetrics ? '网关流异常率' : '旧版模型事件失败率';
  const countValue = workspaceMetrics ? anchor.model_usage_events : anchor.calls?.total;
  const counterLabels = [countValue > 0 && countLabel, Number.isFinite(rateValue) && rateLabel].filter(Boolean);
  const counterValues = [countValue > 0 && fmtCount(countValue), Number.isFinite(rateValue) && `<span class="${failureTone}">${rate}</span>`].filter((value) => value !== false);
  const callHint = workspaceMetrics
    ? `已识别网关流 ${fmtCount(anchor.gateway_stream?.observed)} / ${fmtCount(anchor.gateway_stream?.population)} · 用量覆盖 ${fmtCount(anchor.telemetry_days)} / ${fmtCount(anchor.window_days)} 天 · 取消 ${fmtCount(anchor.gateway_stream?.cancelled)}${anchor.telemetry_partial ? ' · 部分覆盖' : ''}${anchor.telemetry_observed_at ? ` · 最新采集 ${esc(fmtDateTime(anchor.telemetry_observed_at))}` : ''}`
    : `旧口径 · 成功事件 ${fmtCount(anchor.calls?.success)} / 失败事件 ${fmtCount(anchor.calls?.failed)}`;
  const tokenValues = [anchor.tokens?.input, anchor.tokens?.output, anchor.tokens?.total];
  const tokenMax = Math.max(...tokenValues.map((value) => (Number.isFinite(value) ? value : 0)));
  const [tokenDiv, tokenUnit] = tokenMax >= 1e9 ? [1e9, 'B'] : tokenMax >= 1e6 ? [1e6, 'M'] : tokenMax >= 1e3 ? [1e3, 'k'] : [1, ''];
  const tokenBare = (value) => (Number.isFinite(value) && value >= 0
    ? trimNumberZeros((value / tokenDiv).toFixed(value / tokenDiv >= 100 ? 1 : 2))
    : '—');
  // Only measured metrics appear in the selected window. Zero-duration
  // measurements remain valid; a zero sample count is not a measurement.
  const requestTile = (key, label, hint) => {
    const sampleCount = Number.isFinite(anchor[key]?.n) ? anchor[key].n : 0;
    if (!hasMeasurement(anchor[key])) return '';
    const count = sampleCount > 0 ? `${fmtCount(sampleCount)} 个请求` : '所选范围无样本';
    return `<div class="stat-card">
      <div class="stat-label">云侧 Agent<strong>${label}</strong> 平均 / P50 / P95（s）</div>
      <div class="stat-value combo">${formatted(anchor[key], 'mean', seconds)} / ${formatted(anchor[key], 'p50', seconds)} / ${formatted(anchor[key], 'p95', seconds)}</div>
      <div class="stat-hint">${count} · 覆盖 ${fmtCount(anchor[key]?.days)} / ${fmtCount(anchor.window_days)} 天 · ${hint}</div>
    </div>`;
  };
  const firstTile = requestTile('first_token', '首吐字', '网关受理 → 首个文本 chunk');
  const answerTile = requestTile('answer_first', '答案首吐字', '网关受理 → 首个答案 chat.delta · 网关实测');
  const reactTile = requestTile('react', 'ReAct 阶段', '网关首文本 → 网关首答案 · 同一请求配对');
  const networkTiles = [
    ['uplink_send', '端到云', '上行时延', '端侧发出请求 → 云侧 Bridge 收到请求'],
    ['downlink_first_text', '云到端', '首段文字下行', '云侧 Bridge 发出首段文字 → 端侧收到'],
    ['downlink_terminal', '云到端', '结束帧下行', '云侧 Bridge 发出结束帧 → 端侧收到'],
  ].map(([key, direction, label, hint]) => {
    const metric = anchor[key];
    if (!hasMeasurement(metric)) return '';
    const count = metric?.n > 0 ? `${fmtCount(metric.n)} 个有效样本` : '所选范围无有效样本 · 等待已校时样本';
    return `<div class="stat-card network-card" data-metric="${key}">
      <div class="stat-label">${direction}<strong>${label}</strong> 平均 / P50 / P95（ms）</div>
      <div class="stat-value combo">${formatted(metric, 'mean', milliseconds)} / ${formatted(metric, 'p50', milliseconds)} / ${formatted(metric, 'p95', milliseconds)}</div>
      <div class="stat-hint">${count} · 覆盖 ${fmtCount(metric?.days)} / ${fmtCount(anchor.window_days)} 天${anchor.network_partial ? ' · 采集部分覆盖' : ''} · ${hint} · 校时误差 ≤ 50 ms；下行仅计已配对帧</div>
    </div>`;
  }).join('');
  const rangeNote = `${esc(anchor.window_start)} 至 ${esc(anchor.window_end)} · ${fmtCount(anchor.window_days)} 个有数据的日期${anchor.partial ? ' · 含部分覆盖' : ''}${anchor.current_sample_days ? ` · ${fmtCount(anchor.current_sample_days)} 天使用当前可读日志样本` : ''}`;
  return `<div class="env-data-notes env-range-notes"><div><strong>统计范围</strong><span>${rangeNote}</span></div><div><strong>汇总口径</strong><span>均值按样本数或输出 Token 加权；多日分位数仅在可合并分布完整时显示，≈ 表示近似。</span></div></div><section class="summary model-summary env-summary cloud-metric-summary" aria-label="云侧 Agent 指标">
    ${countValue > 0 || Number.isFinite(rateValue) ? `<div class="stat-card">
      <div class="stat-label">云侧 Agent${counterLabels.map((label) => `<strong>${label}</strong>`).join(' / ')}</div>
      <div class="stat-value combo">${counterValues.join(' / ')}</div>
      <div class="stat-hint">${callHint}</div>
    </div>` : ''}
    ${hasMeasurement(anchor.gateway) ? `<div class="stat-card">
      <div class="stat-label">云侧 Agent<strong>请求耗时</strong>平均 / P50 / P95（s）</div>
      <div class="stat-value combo">${formatted(anchor.gateway, 'mean', seconds)} / ${formatted(anchor.gateway, 'p50', seconds)} / ${formatted(anchor.gateway, 'p95', seconds)}</div>
      <div class="stat-hint">${fmtCount(anchor.gateway.n)} 个已结束请求 · 覆盖 ${fmtCount(anchor.gateway.days)} / ${fmtCount(anchor.window_days)} 天 · 不含端侧与网络</div>
    </div>` : ''}
    ${firstTile}
    ${answerTile}
    ${reactTile}
    ${networkTiles}
    ${hasMeasurement(anchor.tpot) ? `<div class="stat-card">
      <div class="stat-label">云侧 Agent<strong>TPOT</strong> 平均 / P50 / P95（ms/token）</div>
      <div class="stat-value combo">${formatted(anchor.tpot, 'mean', fmtTpotBare)} / ${formatted(anchor.tpot, 'p50', fmtTpotBare)} / ${formatted(anchor.tpot, 'p95', fmtTpotBare)}</div>
      <div class="stat-hint">${fmtCount(anchor.tpot?.n)} 条用量记录 · ${fmtCount(anchor.tpot?.tokens)} 个输出间隔加权 · 覆盖 ${fmtCount(anchor.tpot?.days)} / ${fmtCount(anchor.window_days)} 天 · 不可按调用 ID 去重</div>
    </div>` : ''}
    ${tokenValues.some((value) => Number.isFinite(value)) && (anchor.model_usage_events > 0 || anchor.calls?.total > 0) ? `<div class="stat-card">
      <div class="stat-label">云侧 Agent 输入 / 输出 / 总 Token${tokenUnit ? `（${tokenUnit}）` : ''}</div>
      <div class="stat-value combo">${tokenBare(anchor.tokens?.input)} / ${tokenBare(anchor.tokens?.output)} / ${tokenBare(anchor.tokens?.total)}</div>
      <div class="stat-hint">llm_usage 记录累计 · 输出覆盖 ${fmtCount(anchor.tokens?.days?.output)} / ${fmtCount(anchor.window_days)} 天 · 可能含重复记录</div>
    </div>` : ''}
  </section>`;
}

const PREFIX_CACHE_SOURCES = { bees: 'Bee', beebou: 'BeeBou' };
const PREFIX_CACHE_COHORTS = { first_observed: '首个可见调用', returning: '已见会话', unknown: '会话未知' };

function hiveMetric(days, key) {
  const metrics = days.map((day) => day.metrics?.[key]).filter((metric) => metric?.n > 0);
  const n = metrics.reduce((sum, metric) => sum + metric.n, 0);
  if (!n) return { n: 0, mean_ms: null, p50_ms: null, p95_ms: null, approximate: false };
  if (metrics.length === 1) return { ...metrics[0], approximate: false };
  const bins = new Map();
  const complete = metrics.every((metric) => mergeMetricHistogram(bins, metric.histogram, metric.n));
  return { n, mean_ms: metrics.reduce((sum, metric) => sum + metric.sum_ms, 0) / n,
    p50_ms: tpotPercentile(bins, n, complete, .5, 1), p95_ms: tpotPercentile(bins, n, complete, .95, 1), approximate: true };
}

function hiveDailyPanel(doc, range, today, completeThrough) {
  if (doc?.schema !== 'digitalmate/hive-daily@1') return '';
  const title = '<h3>云侧 Hive 时序</h3>';
  const days = cloudScopedDays(doc.days, range, today, completeThrough);
  const c = doc.coverage || {};
  const coverage = `<p class="data-freshness">采集于 ${esc(fmtDateTime(doc.observed_at))} · 环境绑定允许清单 ${fmtCount(c.expected)} 个工作区，读取 ${fmtCount(c.read)} 个，其中 ${fmtCount(c.with_hive)} 个有 Hive 表；缺失 ${fmtCount(c.missing)}，未读全 ${fmtCount(c.incomplete)}${c.unresolved_bindings ? `，未解析绑定 ${fmtCount(c.unresolved_bindings)}` : ''} · 稳定副本观测，非原子快照</p>`;
  if (!days.length) return '';
  const count = (key) => days.reduce((sum, day) => sum + (day.counts?.[key] || 0), 0);
  const value = (metric, key) => Number.isFinite(metric?.[key]) ? `${metric.approximate && key !== 'mean_ms' ? '≈' : ''}${(metric[key] / 1000).toFixed(3)}` : '—';
  const combo = (metric) => ['mean_ms', 'p50_ms', 'p95_ms'].map((key) => value(metric, key)).join(' / ');
  const definitions = [
    ['normal_claim', '普通回合认领等待', '用户输入入库 → 普通回合认领，发生在模型处理前'],
    ['bee_queue_wait', 'Bee 排队等待', '所选日期入队 → 对应 Run 开始'],
    ['bee_run_natural', 'Bee 自然结束 Run 历时', '所选日期启动的 Run 开始 → 自然结束'],
    ['quick_commit', '快回服务端提交', '用户输入入库 → 仍有效的快回提交'],
  ];
  const tiles = definitions.map(([key, label, hint]) => {
    const metric = hiveMetric(days, key);
    if (!(metric.n > 0)) return '';
    return `<div class="stat-card"><div class="stat-label">${label} 平均 / P50 / P95（s）</div><div class="stat-value combo">${combo(metric)}</div><div class="stat-hint">${fmtCount(metric.n)} 个有效样本 · ${hint}</div></div>`;
  }).join('');
  const measured = definitions.filter(([key]) => hiveMetric(days, key).n > 0);
  const daily = [...days].reverse().map((day) => {
    const metric = (key) => { const m = day.metrics?.[key]; return `${combo(m)}（n=${fmtCount(m?.n)}）`; };
    return `<tr><td title="${esc(fmtDateTime(day.observed_at))}">${esc(day.date)}${day.retained ? '（保留样本）' : ''}${day.partial ? '*' : ''}</td><td>${fmtCount(day.counts?.user_inputs)}</td><td>${fmtCount(day.active_workspaces)}</td><td>${fmtCount(day.counts?.runs_started)} / ${fmtCount(day.counts?.runs_unended)}</td>${measured.map(([key]) => `<td>${metric(key)}</td>`).join('')}</tr>`;
  }).join('');
  return `<section class="env-anomaly hive-daily">${title}${coverage}
    <p class="data-freshness">${esc(days[0].date)} 至 ${esc(days.at(-1).date)} · 用户输入 ${fmtCount(count('user_inputs'))} 条 · Bee Run 启动 ${fmtCount(count('runs_started'))} 个，未结束 ${fmtCount(count('runs_unended'))} 个 · Beebou 失败尝试 ${fmtCount(count('failure_attempts'))} 次（可含重试，不是用户请求失败率）${days.some((day) => day.retained) ? ' · 含保留样本，请查看每日采集时间' : ''}${days.some((day) => day.partial) ? ' · * 部分日或采集部分覆盖' : ''}</p>
    <div class="summary model-summary env-summary">${tiles}</div>
    <p class="section-note">Run 历时包含内部模型、工具及等待，不等于用户端到端时延；普通回合认领不是回复完成。未结束 Run 不参与耗时分布。多日分位数使用合并分桶，≈ 表示约 1% 误差；少于 20 个样本标记为小样本，尾分位数需结合样本量查看。</p>
    <details class="env-call-detail" open><summary>每日 Hive 时序与样本量</summary><div class="table-wrap"><table class="history-table"><thead><tr><th>北京时间</th><th>用户输入</th><th>活跃工作区</th><th>Run 启动 / 未结束</th>${measured.map(([, label]) => `<th>${label} 平均 / P50 / P95（s）</th>`).join('')}</tr></thead><tbody>${daily}</tbody></table></div></details></section>`;
}

function replyTtftPanel(doc, range, today) {
  if (doc?.schema !== 'digitalmate/reply-ttft-daily@1') return '';
  const definitions = [
    ['quick_reply', 'BeeBou 快回复（单调时钟）', 'send_message 入口 → 首条非空 hive.reply(quick) 发送回调返回'],
    ['normal_reply_bee', 'Bee 首吐字（端内云侧）', '原始用户输入 → 首条非空 digitalmate.task.delta 入队广播'],
    ['final_reply', 'Bee 最终答复（端内云侧）', '原始用户输入 → 首条非空提交 digitalmate.task.text(final) 入队广播'],
  ];
  const measured = (row) => definitions.some(([key]) => row?.metrics?.[key]?.n > 0);
  const days = cloudScopedDays(doc.days, range, today, today).filter(measured);
  if (!days.length) return '';
  const latest = (doc.days || []).filter(measured).map((day) => day.date).sort().at(-1);
  const metrics = definitions.filter(([key]) => days.some((day) => day.metrics?.[key]?.n > 0));
  const combo = (metric) => ['mean_ms', 'p50_ms', 'p95_ms'].map((field) => Number.isFinite(metric[field])
    ? `${metric.approximate && field !== 'mean_ms' ? '≈' : ''}${(metric[field] / 1000).toFixed(3)}` : '—').join(' / ');
  const tiles = metrics.map(([key, label, hint]) => {
    const stats = hiveMetric(days, key);
    const unitLabel = key === 'quick_reply' ? '个有效用户输入' : '个有效 Bee Run';
    return `<div class="stat-card" data-reply-ttft-metric="${key}"><div class="stat-label">${label} 平均 / P50 / P95（s）</div><div class="stat-value combo">${combo(stats)}</div><div class="stat-hint">${fmtCount(stats.n)} ${unitLabel} · ${hint}</div></div>`;
  }).join('');
  const curves = metrics.map(([key, label, hint]) => {
    const rows = days.map((day) => ({ ...day, [key]: { n: day.metrics?.[key]?.n,
      mean: day.metrics?.[key]?.mean_ms, p50: day.metrics?.[key]?.p50_ms, p95: day.metrics?.[key]?.p95_ms } }));
    return envTrendChart({ days: rows }, { title: `${label}（s）`, ariaLabel: `${label}每日均值及 P50/P95`,
      series: [['mean', '均值', 'env-gw-mean'], ['p50', 'P50', 'env-gw-p50'], ['p95', 'P95', 'env-gw-p95']]
        .map(([field, text, style]) => ({ key: `ttft_${key}_${field}`, label: text, group: key, field, style })),
      formatAxis: fmtAxisSeconds, labelFormat: fmtAxisSeconds,
      sample: (row) => ({ n: row[key]?.n, note: key === 'quick_reply' ? '条输入' : '个 Run' }),
      note: `${hint}。基于 v0.1.14 reply-ttft-*.jsonl 单调时钟，按 start_t 北京时间分日；缺失不补零。` });
  }).join('');
  const c = doc.coverage || {};
  const nonObs = doc.non_observed || {};
  const nonObsParts = [
    nonObs.missing_source ? `缺来源 ${fmtCount(nonObs.missing_source)}` : '',
    nonObs.missing_start ? `缺起点 ${fmtCount(nonObs.missing_start)}` : '',
    nonObs.invalid_clock ? `时钟异常 ${fmtCount(nonObs.invalid_clock)}` : '',
  ].filter(Boolean);
  const coverage = `采集于 ${esc(fmtDateTime(doc.observed_at))} · 读取 ${fmtCount(c.read)} / ${fmtCount(c.expected)} 工作区（含 reply-ttft 文件 ${fmtCount(c.with_reply_ttft)} 个）${nonObsParts.length ? ` · 未计入样本：${nonObsParts.join(' / ')}` : ''}`;
  return `<section class="env-anomaly reply-ttft-panel">
    <h3>v0.1.14 回复时序指标（reply-ttft 单调时钟）</h3>
    <p class="data-freshness">${coverage}</p>
    <p class="data-freshness">最新实际样本日 ${esc(latest || '—')} · 所选范围 ${esc(days[0].date)} 至 ${esc(days.at(-1).date)}（${fmtCount(days.length)} 天）</p>
    <div class="summary model-summary env-summary">${tiles}</div>
    <div class="trend-grid">${curves}</div>
  </section>`;
}

// Deployed cloud builds behind the samples (DigitalMate stamps `build_version`; older records are 'unknown').
function cloudVersionCounts(rows) {
  const counts = new Map();
  for (const row of rows || []) {
    for (const [version, n] of Object.entries(row?.build_versions || {})) {
      if (Number.isFinite(n) && n > 0) counts.set(version, (counts.get(version) || 0) + n);
    }
  }
  return counts;
}

function fmtCloudVersionMix(counts, limit = 3) {
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  if (!total) return '';
  const label = version => globalThis.DigitalMateBuildVersions?.label(version) || (version === 'unknown' ? '未标注版本' : version);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit)
    .map(([version, n]) => `${esc(label(version))} ${Math.round((n / total) * 100)}%`).join(' · ');
}

// Gateway-only history is not a network observation. A current network record
// with an explicit zero count still owns its date and missing-sample status.
function hasNetworkMetrics(row) {
  return ['uplink_send', 'downlink_first_text', 'downlink_terminal']
    .some(key => Number.isSafeInteger(row?.[key]?.n) && row[key].n >= 0);
}

function dailyCoverageTablePanel(daily, scoped, range, today, completeThrough) {
  const ttftDoc = daily?.reply_ttft_daily?.schema === 'digitalmate/reply-ttft-daily@1' ? daily.reply_ttft_daily : null;
  const hiveDoc = daily?.hive_daily?.schema === 'digitalmate/hive-daily@1' ? daily.hive_daily : null;
  const ttftDays = ttftDoc ? cloudScopedDays(ttftDoc.days, range, today, today) : [];
  const hiveDays = hiveDoc ? cloudScopedDays(hiveDoc.days, range, today, completeThrough) : [];
  const netDays = Array.isArray(scoped?.days) ? scoped.days.filter((r) => r && r.date && hasNetworkMetrics(r)) : [];

  const byDate = new Map();
  const ensure = (date) => {
    if (!byDate.has(date)) byDate.set(date, { date, partial: false });
    return byDate.get(date);
  };
  for (const d of netDays) {
    const r = ensure(d.date);
    r.partial ||= Boolean(d.partial || d.network_partial);
    r.uplink = d.uplink_send;
    r.downFirst = d.downlink_first_text;
    r.downFinal = d.downlink_terminal;
  }
  for (const d of ttftDays) {
    const r = ensure(d.date);
    r.partial ||= Boolean(d.partial);
    r.quick_ttft = d.metrics?.quick_reply;
    r.bee_first = d.metrics?.normal_reply_bee;
    r.bee_final = d.metrics?.final_reply;
    r.tool_calls = d.cloud_observations?.tool_calls;
    r.admissions = d.cloud_observations?.product_admissions;
    r.versions_ttft = d.build_versions;
  }
  for (const d of hiveDays) {
    const r = ensure(d.date);
    r.partial ||= Boolean(d.partial);
    r.inputs = d.counts?.user_inputs;
    r.workspaces = d.active_workspaces;
    r.runs_started = d.counts?.runs_started;
    r.runs_unended = d.counts?.runs_unended;
    r.bee_queue = d.metrics?.bee_queue_wait;
  }
  const rows = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
  if (!rows.length) return '';

  const fmtMsPair = (m) => (m?.n > 0)
    ? `${Number.isFinite(m.p50) ? m.p50.toFixed(0) : '—'} / ${Number.isFinite(m.p95) ? m.p95.toFixed(0) : '—'}（n=${fmtCount(m.n)}）`
    : '—';
  const fmtSecPair = (m) => (m?.n > 0)
    ? `${Number.isFinite(m.p50_ms) ? (m.p50_ms / 1000).toFixed(2) : '—'} / ${Number.isFinite(m.p95_ms) ? (m.p95_ms / 1000).toFixed(2) : '—'}（n=${fmtCount(m.n)}）`
    : '—';

  const covParts = [];
  if (ttftDoc?.coverage) {
    const c = ttftDoc.coverage;
    const no = ttftDoc.non_observed || {};
    const misses = [no.missing_source ? `缺来源 ${fmtCount(no.missing_source)}` : '',
      no.missing_start ? `缺起点 ${fmtCount(no.missing_start)}` : '',
      no.invalid_clock ? `时钟异常 ${fmtCount(no.invalid_clock)}` : ''].filter(Boolean).join(' / ');
    covParts.push(`reply-ttft：读取 ${fmtCount(c.read)}/${fmtCount(c.expected)} 工作区（含样本 ${fmtCount(c.with_reply_ttft)}）${misses ? ` · 未计入 ${misses}` : ''}`);
  }
  if (hiveDoc?.coverage) {
    const c = hiveDoc.coverage;
    covParts.push(`Hive DB：读取 ${fmtCount(c.read)}/${fmtCount(c.expected)} 工作区（含表 ${fmtCount(c.with_hive)}）`);
  }

  const hasTools = rows.some((r) => r.tool_calls?.n > 0);
  const versionsOf = (r) => cloudVersionCounts([{ build_versions: r.versions_ttft }]);
  const hasVersions = rows.some((r) => versionsOf(r).size > 0);
  const body = rows.map((r) => {
    const inputCell = (Number.isFinite(r.inputs) || Number.isFinite(r.workspaces))
      ? `${fmtCount(r.inputs)} / ${fmtCount(r.workspaces)}` : '—';
    const runCell = (Number.isFinite(r.runs_started) || Number.isFinite(r.runs_unended))
      ? `${fmtCount(r.runs_started)} / ${fmtCount(r.runs_unended)}` : '—';
    const toolCell = hasTools
      ? `<td>${r.tool_calls?.n > 0 ? `${(r.tool_calls.p50_ms / 1000).toFixed(2)} / ${(r.tool_calls.p95_ms / 1000).toFixed(2)}（n=${fmtCount(r.tool_calls.n)}）` : '—'}</td>`
      : '';
    return `<tr>
      <td>${esc(r.date)}${r.partial ? '*' : ''}</td>
      ${hasVersions ? `<td>${fmtCloudVersionMix(versionsOf(r)) || '—'}</td>` : ''}
      <td>${inputCell}</td>
      <td>${runCell}</td>
      <td>${fmtMsPair(r.uplink)}</td>
      <td>${fmtMsPair(r.downFirst)}</td>
      <td>${fmtMsPair(r.downFinal)}</td>
      <td>${fmtSecPair(r.quick_ttft)}</td>
      <td>${fmtSecPair(r.bee_queue)}</td>
      <td>${fmtSecPair(r.bee_first)}</td>
      <td>${fmtSecPair(r.bee_final)}</td>
      ${toolCell}
    </tr>`;
  }).join('');

  return `<details class="metric-drilldown">
    <summary><span>每日样本量与采集覆盖率明细</span><span class="muted">展开查看各日 P50 / P95 及样本量</span></summary>
    <div class="metric-drilldown-body">
      ${covParts.length ? `<p class="data-freshness">${covParts.join(' · ')}</p>` : ''}
      <div class="table-wrap">
        <table class="history-table">
          <thead>
            <tr>
              <th>北京时间</th>
              ${hasVersions ? '<th>云侧版本（样本占比）</th>' : ''}
              <th>用户输入 / 工作区</th>
              <th>Bee Run (启动/未结束)</th>
              <th>N1 请求上行 P50/P95 (ms)</th>
              <th>N2 首字下行 P50/P95 (ms)</th>
              <th>N3 结束帧下行 P50/P95 (ms)</th>
              <th>M1 快回 P50/P95 (s)</th>
              <th>B1 调度 Bee P50/P95 (s)</th>
              <th>M3 首吐字 P50/P95 (s)</th>
              <th>M4 最终答复 P50/P95 (s)</th>
              ${hasTools ? '<th>工具调用 P50/P95 (s)</th>' : ''}
            </tr>
          </thead>
          <tbody>${body}</tbody>
        </table>
      </div>
    </div>
  </details>`;
}

const CLOUD_LATENCY_METRICS = [
  ['quick_reply', 'M1 快回', 'env-tag-m1', 'quick'],
  ['bee_queue_wait', 'B1 调度 Bee', 'env-tag-b1', 'bee_queue'],
  ['normal_reply_bee', 'M3 首吐字', 'env-tag-m3', 'bee_first'],
  ['final_reply', 'M4 最终答复', 'env-tag-m4', 'bee_final'],
  ['uplink_send', 'N1 请求上行', 'env-tag-n1', 'uplink'],
  ['downlink_first_text', 'N2 首字下行', 'env-tag-n2', 'down_first'],
  ['downlink_terminal', 'N3 最终答复下行', 'env-tag-n3', 'down_final'],
];

function cloudTrendDates(dates, range, today, filter, test7 = false) {
  const sorted = [...new Set(dates.filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)
    && addDays(date, 0) === date && date <= today))].sort();
  let start = sorted[0] || (range === 1 ? today : addDays(today, -1));
  let end = sorted.at(-1) || start;
  if (test7 && Number.isInteger(range) && range > 0 && range <= 365) {
    // Older test-7 snapshots can have no samples inside the selected window.
    start = addDays(today, 1 - range);
    end = today;
  } else if (range === 1) start = today;
  if (filter.start) start = [start, filter.start].sort().at(-1);
  if (filter.end) end = [end, filter.end].sort()[0];
  const result = [];
  for (let date = start; date <= end; date = addDays(date, 1)) result.push(date);
  return result;
}

function lifecycleChartsPanel(daily, scoped, range, today, completeThrough) {
  const filter = state.cloudTrend;
  const dates = cloudTrendDates([
    ...(scoped?.days || []).filter(hasNetworkMetrics),
    ...cloudScopedDays(daily?.reply_ttft_daily?.days, range, today, today),
    ...cloudScopedDays(daily?.hive_daily?.days, range, today, completeThrough),
  ].map(row => row.date), range, today, filter, daily?.env === 'adx-jiuwen-test-7');
  const summaries = dates.map(date => dailySummary(daily, date));
  const choices = CLOUD_LATENCY_METRICS.map(([key, label]) => `<option value="${key}"${filter.metric === key ? ' selected' : ''}>${label}</option>`).join('');
  const modes = [['core', '均值 / P50 / P95'], ['split', '分图：P50 与 P95/P99'], ['mean', '仅均值'], ['p50', '仅 P50'], ['p95', '仅 P95'], ['p99', '仅 P99']]
    .map(([key, label]) => `<option value="${key}"${filter.percentile === key ? ' selected' : ''}>${label}</option>`).join('');
  const controls = `<form class="cloud-trend-controls" id="cloud-trend-query">
    <label>指标 <select name="metric" data-cloud-trend="metric" aria-label="趋势指标"><option value="all">全部核心指标</option>${choices}</select></label>
    <label>统计值 <select name="percentile" data-cloud-trend="percentile" aria-label="趋势统计值">${modes}</select></label>
    <label>起始日期 <input name="start" type="date" aria-label="趋势起始日期" max="${today}" value="${esc(filter.start)}" /></label>
    <label>结束日期 <input name="end" type="date" aria-label="趋势结束日期" max="${today}" value="${esc(filter.end)}" /></label>
    <button type="submit">查询 / 刷新</button><button type="button" data-cloud-zoom-reset>重置缩放</button>
  </form>`;
  const groups = CLOUD_LATENCY_METRICS.filter(([key]) => filter.metric === 'all' || filter.metric === key).map(([key, label, style, versionKey]) => {
    const network = ['uplink_send', 'downlink_first_text', 'downlink_terminal'].includes(key);
    const rows = summaries.map(summary => {
      const item = summary.rows.find(row => row.key === key);
      const cohorts = item.cohorts;
      return cloudBuildRow({ date: summary.date, partial: item.coverage.partial || item.coverage.incomplete, retained: item.coverage.retained,
        timing: { mean: item.mean, p50: item.p50, p95: item.p95, p99: item.p99, n: item.n },
        source: item.source, missingReason: item.missingReason, cohorts,
        build_versions: Object.fromEntries(Object.entries(cohorts).map(([version, metric]) => [version, metric.n])),
      });
    });
    const version = state.chartVersions[versionKey];
    const selected = version && rows.some(row => row.cohorts?.[version]?.n > 0) ? version : '';
    const samples = row => selected ? row.cohorts?.[selected]?.n || 0 : row.timing.n || 0;
    const first = rows.findIndex(row => samples(row) > 0);
    const last = rows.findLastIndex(row => samples(row) > 0);
    // Each metric has its own source history. Keep interior missing days and
    // explicit date bounds, without borrowing another metric's empty prefix.
    const fixedWindow = daily?.env === 'adx-jiuwen-test-7' && range > 0;
    const chartRows = first < 0 || fixedWindow ? rows : rows.slice(filter.start ? 0 : first, filter.end ? rows.length : last + 1);
    const windows = filter.percentile === 'core' ? [['mean', 'p50', 'p95']]
      : filter.percentile === 'split' ? [['p50'], ['p95', 'p99']] : [[filter.percentile]];
    const charts = windows.map(fields => {
      const names = fields.map(field => field === 'mean' ? '均值' : field.toUpperCase()).join(' / ');
      const title = `${label} · ${names}（${network ? 'ms' : 's'}）`;
      const note = `独立线性纵轴，从 0 起。${fields.includes('mean') ? '均值使用当天有效样本的平均耗时。' : ''}${fields.includes('p50') ? 'P50 为中位数。' : ''}${fields.includes('p95') ? 'P95 用于观察尾延迟。' : ''}${fields.includes('p99') ? `${fields.includes('p95') ? 'P95 为实线，' : ''}P99 为虚线。` : ''}空缺不补零；少于 10 个样本标记为小样本。`;
      const card = envTrendChart({ days: chartRows }, {
        title, ariaLabel: `${title}，独立线性纵轴`, versionKey, zoom: true, compact: true,
        versionOptions: rows.flatMap(row => Object.keys(row.cohorts)),
        labelTopPadding: 36, percentileLabels: fields.length > 1, colorByPercentile: true,
        series: fields.map(field => ({ key: `dp_${versionKey}_${field}`, label: field === 'mean' ? '均值' : field.toUpperCase(), group: 'timing', field,
          style: `${style} distribution-${field}`, marker: field === 'p99' ? 'diamond' : 'circle', labelOffset: field === 'p99' ? -18 : 0 })),
        formatAxis: network ? value => `${Number(value.toFixed(1))}` : fmtAxisSeconds,
        formatValue: network ? value => `${Number(value.toFixed(1))}ms` : fmtChartSeconds,
        sample: row => ({ n: row.timing.n, note: row.missingReason || (row.timing.n < 10 ? '小样本' : '个样本') }), note,
      });
      const missingReason = rows.at(-1)?.missingReason;
      return card || `<div class="trend-card wide env-trend empty-trend"><h3>${title}</h3><p class="empty">${esc(!dates.length ? '所选时间窗暂无数据' : rows.some(row => row.timing.n > 0) ? `${names} 未上报` : network ? '所选时间范围未采集到有效端云测量样本' : missingReason && missingReason !== '该日未上报' ? missingReason : '所选时间范围没有该指标有效样本')}</p></div>`;
    }).join('');
    const end = dates.at(-1) || filter.end || addDays(today, -1);
    const latest = dailySummary(daily, end).rows.find(row => row.key === key);
    const valid = rows.filter(row => samples(row) > 0).length;
    const n = rows.reduce((sum, row) => sum + samples(row), 0);
    const allSamples = rows.reduce((sum, row) => sum + (row.timing.n || 0), 0);
    const versionedSamples = rows.reduce((sum, row) => sum + Object.entries(row.cohorts)
      .filter(([version]) => version !== 'unknown').reduce((count, [, metric]) => count + metric.n, 0), 0);
    const versionNote = allSamples > versionedSamples ? `<p class="chart-version-note">${versionedSamples > 0
      ? `构建版本覆盖 ${fmtCount(versionedSamples)}/${fmtCount(allSamples)} 个样本；其余样本缺少版本关联。`
      : key === 'bee_queue_wait' ? 'Hive 调度数据库样本尚未关联构建版本。'
        : network ? '网络样本尚未保留云端构建版本关联。' : '回复样本缺少构建版本关联。'}</p>` : '';
    const selectedName = globalThis.DigitalMateBuildVersions?.label(selected) || selected;
    return `<section class="cloud-latency-metric" data-cloud-metric="${key}"><h4>${label}</h4>
      <p class="data-freshness">有效日 ${valid}/${dates.length} · n=${fmtCount(n)}${selected === 'unknown' ? ' · 缺少版本的样本' : selected ? ` · 版本 ${esc(selectedName)}` : ''} · 最近有效上报${selected ? '（全部版本）' : ''}：${esc(lastLatencyReport(latest))}${network && daily?.env === 'adx-jiuwen-test-7' ? ' · 含香港协议探针' : ''}</p>
      ${first >= 0 ? `<p class="chart-window muted">绘图 ${esc(chartRows[0].date)} 至 ${esc(chartRows.at(-1).date)} · 保留中间缺样本日期</p>` : ''}
      ${versionNote}<div class="trend-grid">${charts}</div></section>`;
  }).join('');
  return `<section class="lifecycle-charts" aria-label="全链路核心趋势对比">
    <div class="lifecycle-charts-head"><h3>全链路核心趋势</h3><span class="muted">按日聚合 · 悬浮查看样本 n · 横向拖动缩放</span></div>
    <div class="cloud-trend-toolbar"><p class="cloud-trend-window" role="status">${dates.length ? `${dates[0]} 至 ${dates.at(-1)} · 北京时间` : '所选时间窗暂无数据'}</p>
      <details class="cloud-trend-filters"${state.cloudTrendFiltersOpen ? ' open' : ''}><summary>筛选</summary>${controls}</details></div>
    <p class="cloud-version-key">默认同图展示每日总体的均值 / P50 / P95，分别用绿 / 蓝 / 橙表示；P99 可在筛选中选择。点击版本标签查看该构建；背景按当日观测构建区分，斜纹表示多版本并存，灰色表示版本未关联；缺样本日期断开。</p>${groups}</section>`;
}

function sequenceOverviewPanel(daily, scoped, range, today, completeThrough) {
  const netRows = Array.isArray(scoped?.days) ? scoped.days.filter((row) => row && row.date && hasNetworkMetrics(row)) : [];
  const netSummary = netRows.length ? summarizeCloudWindow(netRows) : {};
  const ttftDays = daily?.reply_ttft_daily?.schema === 'digitalmate/reply-ttft-daily@1'
    ? cloudScopedDays(daily.reply_ttft_daily.days, range, today, today) : [];
  const hiveDays = daily?.hive_daily?.schema === 'digitalmate/hive-daily@1'
    ? cloudScopedDays(daily.hive_daily.days, range, today, completeThrough) : [];

  const ttftQuick = hiveMetric(ttftDays, 'quick_reply');
  const ttftBeeFirst = hiveMetric(ttftDays, 'normal_reply_bee');
  const ttftBeeFinal = hiveMetric(ttftDays, 'final_reply');
  const hiveQueue = hiveMetric(hiveDays, 'bee_queue_wait');

  const quickPrimary = { ...ttftQuick, sourceLabel: 'reply-ttft 单调时钟' };

  const fmtMsShort = (m) => (m?.n > 0 && Number.isFinite(m.p50 ?? m.p50_ms))
    ? `P50 ${(m.p50 ?? m.p50_ms).toFixed(0)}ms` : (m?.n > 0 && Number.isFinite(m.mean ?? m.mean_ms))
      ? `均值 ${(m.mean ?? m.mean_ms).toFixed(0)}ms` : '待采集';
  const fmtMsCombo = (m) => (m?.n > 0)
    ? ['mean', 'p50', 'p95'].map((k) => Number.isFinite(m[k]) ? `${m.approx && k !== 'mean' ? '≈' : ''}${m[k].toFixed(1).replace(/\.0$/, '')}` : '—').join(' / ')
    : '— / — / —';
  const fmtSecCombo = (m) => (m?.n > 0)
    ? ['mean_ms', 'p50_ms', 'p95_ms'].map((k) => Number.isFinite(m[k]) ? `${m.approximate && k !== 'mean_ms' ? '≈' : ''}${(m[k] / 1000).toFixed(2)}` : '—').join(' / ')
    : '— / — / —';
  const sampleNote = (metric, stream) => {
    const coverage = stream?.coverage || {};
    const measured = Number.isSafeInteger(coverage.read) && Number.isSafeInteger(coverage.expected) && coverage.expected > 0
      ? ` · 覆盖 ${fmtCount(coverage.read)}/${fmtCount(coverage.expected)}` : '';
    const small = metric?.n > 0 && metric.n < 20 ? ' · 小样本' : '';
    const missing = metric?.n > 0 && (!Number.isFinite(metric.p50_ms) || !Number.isFinite(metric.p95_ms))
      ? ' · 分位数分布未完整上报' : '';
    return `${small}${measured}${missing}`;
  };

  const uplink = netSummary.uplink_send || { n: 0 };
  const downFirst = netSummary.downlink_first_text || { n: 0 };
  const downTerm = netSummary.downlink_terminal || { n: 0 };
  const networkDates = new Set(netRows.map(row => row.date));
  const probeSamples = key => Object.entries(daily?.network_sample_sources?.hk_protocol_probe || {})
    .filter(([date]) => networkDates.has(date)).reduce((total, [, counts]) => total + (counts[key] || 0), 0);
  const probeOnlyDownlink = downFirst.n + downTerm.n > 0 && probeSamples('downlink_first_text') === downFirst.n
    && probeSamples('downlink_terminal') === downTerm.n;
  const versionMix = fmtCloudVersionMix(cloudVersionCounts(ttftDays));

  return `<section class="timeline-overview" aria-label="端到端时序总览与顶部预览">
    <div class="timeline-overview-head">
      <div>
        <span class="timeline-badge">DigitalMate release_v0.1.13+ 架构口径</span>
        <h3>端到端时序图与核心预览（端云时延 → BeeBou 快回复 → Bee 最终答复）</h3>
      </div>
      <span class="muted">${versionMix ? `<span class="cloud-version-mix">云侧版本：${versionMix}</span> · ` : ''}按请求生命周期串联 · 缺失样本显示 —，不补 0</span>
    </div>

    <details class="sequence-diagram-card" open>
      <summary>
        <span class="seq-summary-head">
          <strong class="seq-summary-title">端到端时序图</strong>
          <small class="seq-summary-sub">请求上行 · 快回可选 · 普通回复</small>
        </span>
        <span class="muted">展开 / 收起</span>
      </summary>
      <div class="sequence-svg-wrap">
        <svg class="sequence-svg" viewBox="0 0 960 368" role="img" aria-label="DigitalMate 端到端时序图">
          <defs>
            <marker id="seq-arrow-n1" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto">
              <path d="M 0 0.8 L 10 5 L 0 9.2 z" style="fill: var(--tag-n1)"></path>
            </marker>
            <marker id="seq-arrow-n2" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto">
              <path d="M 0 0.8 L 10 5 L 0 9.2 z" style="fill: var(--tag-n2)"></path>
            </marker>
            <marker id="seq-arrow-n3" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto">
              <path d="M 0 0.8 L 10 5 L 0 9.2 z" style="fill: var(--tag-n3)"></path>
            </marker>
            <marker id="seq-arrow-m1" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto">
              <path d="M 0 0.8 L 10 5 L 0 9.2 z" style="fill: var(--tag-m1)"></path>
            </marker>
            <marker id="seq-arrow-m3" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto">
              <path d="M 0 0.8 L 10 5 L 0 9.2 z" style="fill: var(--tag-m3)"></path>
            </marker>
            <marker id="seq-arrow-m4" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto">
              <path d="M 0 0.8 L 10 5 L 0 9.2 z" style="fill: var(--tag-m4)"></path>
            </marker>
            <marker id="seq-arrow-b1" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto">
              <path d="M 0 0.8 L 10 5 L 0 9.2 z" style="fill: var(--tag-b1)"></path>
            </marker>
          </defs>

          <!-- Swimlane headers (4 lanes: 120 / 360 / 600 / 840) -->
          <g class="seq-lanes">
            <line x1="120" y1="54" x2="120" y2="358" class="seq-lifeline"/>
            <line x1="360" y1="54" x2="360" y2="358" class="seq-lifeline"/>
            <line x1="600" y1="54" x2="600" y2="358" class="seq-lifeline"/>
            <line x1="840" y1="54" x2="840" y2="358" class="seq-lifeline"/>

            <rect x="38" y="12" width="164" height="40" rx="10" class="seq-box seq-client"/>
            <text x="120" y="37" text-anchor="middle" class="seq-title">端侧 Phone</text>

            <rect x="278" y="12" width="164" height="40" rx="10" class="seq-box seq-bridge"/>
            <text x="360" y="37" text-anchor="middle" class="seq-title">Mobile Gateway</text>

            <rect x="518" y="12" width="164" height="40" rx="10" class="seq-box seq-quick"/>
            <text x="600" y="37" text-anchor="middle" class="seq-title">BeeBou</text>

            <rect x="758" y="12" width="164" height="40" rx="10" class="seq-box seq-bee"/>
            <text x="840" y="37" text-anchor="middle" class="seq-title">Bee</text>
          </g>

          <!-- Step 1: Request Uplink (N1) -->
          <g class="seq-step seq-n1">
            <line x1="120" y1="88" x2="353" y2="88" class="seq-line" marker-end="url(#seq-arrow-n1)"/>
            <text x="240" y="77" text-anchor="middle" class="seq-label">N1 请求上行</text>
          </g>

          <!-- Step 2: Optional Quick Reply (M1 -> N2) -->
          <g class="seq-step seq-m1">
            <line x1="600" y1="126" x2="367" y2="126" class="seq-line seq-dashed" marker-end="url(#seq-arrow-m1)"/>
            <text x="480" y="115" text-anchor="middle" class="seq-label">M1 快回</text>
          </g>
          <g class="seq-step seq-n2">
            <line x1="360" y1="162" x2="127" y2="162" class="seq-line seq-dashed" marker-end="url(#seq-arrow-n2)"/>
            <text x="240" y="151" text-anchor="middle" class="seq-label">N2 快回下行</text>
          </g>

          <!-- Step 3: Normal Reply — Dispatch Bee (B1) -->
          <g class="seq-step seq-b1">
            <line x1="600" y1="204" x2="833" y2="204" class="seq-line" marker-end="url(#seq-arrow-b1)"/>
            <text x="720" y="193" text-anchor="middle" class="seq-label">普通回复 · B1 调度 Bee</text>
          </g>

          <!-- Step 4: Normal Reply — Bee First Text (M3 -> N2) -->
          <g class="seq-step seq-m3">
            <line x1="840" y1="242" x2="367" y2="242" class="seq-line seq-dashed" marker-end="url(#seq-arrow-m3)"/>
            <text x="600" y="231" text-anchor="middle" class="seq-label">普通回复 · M3 首吐字</text>
          </g>
          <g class="seq-step seq-n2">
            <line x1="360" y1="278" x2="127" y2="278" class="seq-line seq-dashed" marker-end="url(#seq-arrow-n2)"/>
            <text x="240" y="267" text-anchor="middle" class="seq-label">普通回复 · N2 首字下行</text>
          </g>

          <!-- Step 5: Normal Reply — Bee Final Reply (M4 -> N3) -->
          <g class="seq-step seq-m4">
            <line x1="840" y1="314" x2="367" y2="314" class="seq-line" marker-end="url(#seq-arrow-m4)"/>
            <text x="600" y="303" text-anchor="middle" class="seq-label">普通回复 · M4 最终答复</text>
          </g>
          <g class="seq-step seq-n3">
            <line x1="360" y1="348" x2="127" y2="348" class="seq-line" marker-end="url(#seq-arrow-n3)"/>
            <text x="240" y="337" text-anchor="middle" class="seq-label">普通回复 · N3 最终答复下行</text>
          </g>
        </svg>
      </div>
    </details>

    <div class="timeline-stage-grid">
      <article class="timeline-stage" data-stage="edge-cloud">
        <div class="stage-step"><span class="stage-num">01</span><strong>端云网络时延（ms）</strong></div>
        <div class="stage-metric-row">
          <span class="stage-metric-name"><i class="metric-tag tag-n1">N1</i> 请求上行 <code>uplink_send</code></span>
          <span class="stage-metric-val">${fmtMsCombo(uplink)}</span>
          <span class="stage-metric-sub">${uplink.n > 0 ? `${fmtCount(uplink.n)} 样本${probeSamples('uplink_send') ? `（含 ${fmtCount(probeSamples('uplink_send'))} 条香港协议探针）` : ''}` : '尚无有效端云测量样本'} · 均值 / P50 / P95</span>
        </div>
        <div class="stage-metric-row">
          <span class="stage-metric-name"><i class="metric-tag tag-n2">N2</i> 首字 / <i class="metric-tag tag-n3">N3</i> 最终答复下行</span>
          <span class="stage-metric-val">${downFirst.n > 0 ? `${fmtMsShort(downFirst)}` : '—'} · ${downTerm.n > 0 ? `${fmtMsShort(downTerm)}` : '—'}</span>
          <span class="stage-metric-sub">首字 ${fmtCount(downFirst.n)} / 最终答复 ${fmtCount(downTerm.n)} 样本 · NTP 误差 ≤ 50ms${probeOnlyDownlink ? ' · 仅香港协议探针' : ''}</span>
        </div>
      </article>

      <article class="timeline-stage" data-stage="beebou">
        <div class="stage-step"><span class="stage-num">02</span><strong>快回与任务调度（s）</strong></div>
        <div class="stage-metric-row">
          <span class="stage-metric-name"><i class="metric-tag tag-m1">M1</i> 快回 <code>quick_reply</code></span>
          <span class="stage-metric-val">${fmtSecCombo(quickPrimary)}</span>
          <span class="stage-metric-sub">${quickPrimary.n > 0 ? `${fmtCount(quickPrimary.n)} 样本 · ${quickPrimary.sourceLabel}${sampleNote(quickPrimary, daily?.reply_ttft_daily)}` : '暂无当前口径快回样本（reply-ttft）'}</span>
        </div>
        <div class="stage-metric-row">
          <span class="stage-metric-name"><i class="metric-tag tag-b1">B1</i> 普通回复 · 调度 Bee <code>bee_queue_wait</code></span>
          <span class="stage-metric-val">${fmtSecCombo(hiveQueue)}</span>
          <span class="stage-metric-sub">${hiveQueue.n > 0 ? `${fmtCount(hiveQueue.n)} 个调度样本 · 入队至 Bee 启动${sampleNote(hiveQueue, daily?.hive_daily)}` : '等待 Hive 调度样本'}</span>
        </div>
      </article>

      <article class="timeline-stage" data-stage="bee">
        <div class="stage-step"><span class="stage-num">03</span><strong>普通回复 · Bee 交付（s）</strong></div>
        <div class="stage-metric-row">
          <span class="stage-metric-name"><i class="metric-tag tag-m3">M3</i> 普通回复 · 首吐字 <code>normal_reply_bee</code></span>
          <span class="stage-metric-val">${fmtSecCombo(ttftBeeFirst)}</span>
          <span class="stage-metric-sub">${ttftBeeFirst.n > 0 ? `${fmtCount(ttftBeeFirst.n)} 个 Bee Run · 原始输入→首条 delta${sampleNote(ttftBeeFirst, daily?.reply_ttft_daily)}` : '等待 v0.1.14 reply-ttft 样本'}</span>
        </div>
        <div class="stage-metric-row">
          <span class="stage-metric-name"><i class="metric-tag tag-m4">M4</i> 普通回复 · 最终答复 <code>final_reply</code></span>
          <span class="stage-metric-val">${fmtSecCombo(ttftBeeFinal)}</span>
          <span class="stage-metric-sub">${ttftBeeFinal.n > 0 ? `${fmtCount(ttftBeeFinal.n)} 个 Bee Run · 原始输入→提交 final${sampleNote(ttftBeeFinal, daily?.reply_ttft_daily)}` : '等待当前口径最终答复样本（reply-ttft）'}</span>
        </div>
      </article>
    </div>
    <p class="section-note">三联数值为均值 / P50 / P95；≈ 为约 1% 误差的估计；小样本少于 20 条，覆盖为已读 / 目标工作区。</p>
  </section>`;
}

function cloudReplyPanel(doc, range, today) {
  if (doc?.schema !== 'digitalmate/cloud-reply-daily@1') return '';
  const definitions = [
    ['normal_response', 'Beebou 普通回复准备耗时', '收到消息 → 普通回复准备好返回'],
    ['quick_send', 'Beebou 快回发送耗时', '收到消息 → 快回发送回调返回'],
    ['normal_push', 'Beebou 普通回复推送耗时', '收到消息 → 普通回复推送回调返回'],
  ];
  const measured = (row) => definitions.some(([key]) => row?.[key]?.n > 0);
  // Live reply observations include today's partial day in every range.
  const days = cloudScopedDays(doc.days, range, today, today).filter(measured);
  if (!days.length) return '';
  const latest = (doc.days || []).filter(measured).map((day) => day.date).sort().at(-1);
  const metrics = definitions.filter(([key]) => days.some((day) => day[key]?.n > 0));
  const combo = (metric) => ['mean_ms', 'p50_ms', 'p95_ms'].map((field) => Number.isFinite(metric[field])
    ? `${metric.approximate && field !== 'mean_ms' ? '≈' : ''}${(metric[field] / 1000).toFixed(3)}` : '—').join(' / ');
  const tiles = metrics.map(([key, label, hint]) => {
    const stats = hiveMetric(days.map((day) => ({ metrics: { [key]: day[key] } })), key);
    return `<div class="stat-card" data-cloud-reply-metric="${key}"><div class="stat-label">${label} 平均 / P50 / P95（s）</div><div class="stat-value combo">${combo(stats)}</div><div class="stat-hint">${fmtCount(stats.n)} 个有效消息样本 · ${hint}</div></div>`;
  }).join('');
  const curves = metrics.map(([key, label, hint]) => {
    const rows = days.map((day) => ({ ...day, [key]: { n: day[key]?.n,
      mean: day[key]?.mean_ms, p50: day[key]?.p50_ms, p95: day[key]?.p95_ms } }));
    return envTrendChart({ days: rows }, { title: `${label}（s）`, ariaLabel: `${label}每日均值及 P50/P95`,
      series: [['mean', '均值', 'env-gw-mean'], ['p50', 'P50', 'env-gw-p50'], ['p95', 'P95', 'env-gw-p95']]
        .map(([field, text, style]) => ({ key: `reply_${key}_${field}`, label: text, group: key, field, style })),
      formatAxis: fmtAxisSeconds, labelFormat: fmtAxisSeconds,
      sample: (row) => ({ n: row[key]?.n, note: '个消息' }), note: `${hint}。按北京时间归入收到消息当日；缺失不补零，* 为当天部分日。` });
  }).join('');
  const rows = [...days].reverse().map((day) => `<tr><td>${esc(day.date)}${day.partial ? '*' : ''}</td>${metrics.map(([key]) => `<td>${combo(day[key])}（n=${fmtCount(day[key]?.n)}）</td>`).join('')}</tr>`).join('');
  const c = doc.coverage || {};
  return `<section class="env-anomaly cloud-replies"><h3>云侧回复耗时</h3>
    <p class="data-freshness" role="status">最新实际样本日 ${esc(latest)} · 采集于 ${esc(fmtDateTime(doc.observed_at))} · 运行节点 ${fmtCount(c.read_nodes)} / ${fmtCount(c.expected_nodes)} · 有日志的生产环境 ${fmtCount(c.matched_environments)} / ${fmtCount(c.expected_bindings)}</p>
    <div class="summary model-summary env-summary">${tiles}</div>
    <p class="section-note">基于同一消息的服务端接收与回复事件配对，按消息去重。普通回复准备为响应返回前的就绪点；快回发送和普通回复推送为云侧回调返回。均不代表手机已展示，也不代表 Bee 最终结果。旧流式请求首吐字与 ReAct 不与此口径合并。</p>
    ${curves}<details class="env-call-detail" open><summary>每日回复耗时与样本量</summary><div class="table-wrap"><table class="history-table"><thead><tr><th>北京时间</th>${metrics.map(([, label]) => `<th>${label} 平均 / P50 / P95（s）</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div></details></section>`;
}

function summarizePrefixCache(groups) {
  const totals = { calls: 0, known: 0, input_tokens: 0, cache_read_tokens: 0, miss_eligible: 0, near_miss: 0 };
  const histogram = new Map();
  for (const group of groups) {
    for (const key of Object.keys(totals)) totals[key] += group[key];
    for (const [bin, count] of group.histogram) histogram.set(bin, (histogram.get(bin) || 0) + count);
  }
  const bins = [...histogram.entries()].sort((a, b) => a[0] - b[0]);
  const percentile = (q) => {
    if (!totals.known) return null;
    const rank = Math.ceil(q * totals.known);
    let count = 0;
    for (const [bin, size] of bins) {
      count += size;
      if (count >= rank) return bin / 1000;
    }
    return null;
  };
  return { ...totals,
    rate: Number.isSafeInteger(totals.input_tokens) && totals.input_tokens > 0
      ? totals.cache_read_tokens / totals.input_tokens : null,
    p50: percentile(.5), p95: percentile(.95),
    missRate: totals.miss_eligible ? totals.near_miss / totals.miss_eligible : null };
}

function prefixCachePanel(doc, range, today, completeThrough) {
  const title = '<h3>模型前缀缓存命中率</h3>';
  if (doc?.schema !== 'digitalmate/prefix-cache-daily@1') {
    return '';
  }
  const days = cloudScopedDays(doc.days, range, today, completeThrough).map((day) => ({
    ...day, groups: day.groups.filter((group) => Object.hasOwn(PREFIX_CACHE_SOURCES, group.source)),
  })).filter((day) => day.groups.length);
  const coverage = Object.entries(PREFIX_CACHE_SOURCES).map(([source, name]) => {
    const counts = doc.coverage?.[source];
    const incomplete = counts?.incomplete ? `，未读全 ${fmtCount(counts.incomplete)} 个` : '';
    return `${name} ${fmtCount(counts?.with_calls)} / ${fmtCount(doc.workspaces)}${incomplete}`;
  }).join(' · ');
  const details = `<p class="data-freshness">最近采集 ${esc(fmtDateTime(doc.observed_at))} · 有调用记录的工作区 ${coverage}</p>`;
  if (!days.length) {
    return doc.source === 'test7_console_read_only' ? `<section class="env-anomaly">${title}${details}<p class="empty">所选范围尚无可读缓存调用样本；未采集不代表命中率为 0。</p></section>` : '';
  }
  const groups = days.flatMap((day) => day.groups);
  const pct = (ratio) => Number.isFinite(ratio) ? fmtPercent(100 * ratio) : '—';
  const quantiles = (stats) => `${pct(stats.p50)} / ${pct(stats.p95)}`;
  const misses = (stats) => stats.miss_eligible
    ? `${fmtCount(stats.near_miss)} / ${fmtCount(stats.miss_eligible)}（${pct(stats.missRate)}）` : '—';
  const samples = (stats) => `${fmtCount(stats.known)} / ${fmtCount(stats.calls)}`;
  const sourceSummaries = Object.entries(PREFIX_CACHE_SOURCES).map(([source, name]) => {
    const stats = summarizePrefixCache(groups.filter((group) => group.source === source));
    if (!(stats.calls > 0)) return doc.source === 'test7_console_read_only' ? `<section class="stat-card prefix-cache-source" data-cache-source="${source}"><h4>${name}</h4><p>所选范围尚无该来源的缓存调用记录。</p><p class="stat-hint">命中率未知，不补 0；仅使用该来源专用的 usage 日志。</p></section>` : '';
    return `<section class="stat-card prefix-cache-source" data-cache-source="${source}" aria-label="${name} 前缀缓存命中率">
      <h4>${name}</h4>
      ${stats.known > 0 ? `<div class="prefix-cache-metric"><div class="stat-label">加权命中率</div><div class="stat-value">${pct(stats.rate)}</div><div class="stat-hint">命中 Token ÷ 有效样本的输入 Token</div></div>
      <div class="prefix-cache-metric"><div class="stat-label">单次命中率 P50 / P95</div><div class="stat-value combo">${quantiles(stats)}</div><div class="stat-hint">按 0.1 个百分点分桶</div></div>` : ''}
      ${stats.miss_eligible > 0 ? `<div class="prefix-cache-metric"><div class="stat-label">近零命中 / 可判定</div><div class="stat-value combo">${misses(stats)}</div><div class="stat-hint">命中率 ≤ 1%，输入 ≥ 1,024 Token</div></div>` : ''}
      <div class="prefix-cache-metric"><div class="stat-label">有效缓存样本 / 已采集模型调用</div><div class="stat-value combo">${samples(stats)}</div><div class="stat-hint">缓存计数缺失或无效 ${fmtCount(stats.calls - stats.known)} 次，不计入命中率</div></div>
    </section>`;
  }).join('');

  const grouped = new Map();
  for (const row of groups) {
    const key = JSON.stringify([row.source, row.model, row.cohort]);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  const breakdown = [...grouped.values()].sort((a, b) => {
    const key = (group) => [group[0].source, group[0].model, group[0].cohort].join(' ');
    return key(a).localeCompare(key(b));
  }).map((group) => {
    const { source, model, cohort } = group[0];
    const stats = summarizePrefixCache(group);
    return `<tr><td>${PREFIX_CACHE_SOURCES[source]}</td><td>${esc(model || '未知')}</td><td>${PREFIX_CACHE_COHORTS[cohort]}</td>
      <td>${pct(stats.rate)}</td><td>${quantiles(stats)}</td><td>${misses(stats)}</td><td>${samples(stats)}</td></tr>`;
  }).join('');
  const daily = [...days].reverse().flatMap((day) => Object.entries(PREFIX_CACHE_SOURCES).map(([source, name]) => {
    const rows = day.groups.filter((group) => group.source === source);
    if (!rows.length) return '';
    const stats = summarizePrefixCache(rows);
    const sessions = day.sessions?.[source];
    const watch = day.watch?.[source];
    const watchLabels = {
      spike: '<strong class="failed">近零命中突增</strong>',
      within_baseline: '基线内',
      incomplete: '日志未读全',
    };
    const alert = watchLabels[watch?.status] || '基线样本不足';
    const watchCounts = watch?.eligible ? ` · ${fmtCount(watch.near_miss)} / ${fmtCount(watch.eligible)}` : '';
    return `<tr><td title="${esc(fmtDateTime(day.observed_at))}">${esc(day.date)}${day.retained ? '（保留样本）' : day.date === today ? '（部分日）' : ''}</td><td>${name}</td>
      <td>${pct(stats.rate)}</td><td>${misses(stats)}</td><td>${samples(stats)}</td>
      <td>${fmtCount(sessions?.known)} · ${pct(sessions?.p50)} / ${pct(sessions?.p95)}</td><td>${alert}${watchCounts}</td></tr>`;
  })).join('');

  return `<section class="env-anomaly">${title}${details}
    <div class="summary model-summary prefix-cache-summary">${sourceSummaries}</div>
    <p class="stat-hint">已采集模型调用按采到的日志去重计数；一次用户请求可能调用模型多次。</p>
    <details class="env-call-detail"><summary>按链路、模型与会话拆分</summary><div class="table-wrap"><table class="history-table">
      <thead><tr><th>链路</th><th>模型</th><th>会话</th><th>加权命中率</th><th>单次 P50 / P95</th><th>近零命中 / 可判定</th><th>有效样本 / 采集调用</th></tr></thead><tbody>${breakdown}</tbody>
    </table></div><p class="chart-note">首个可见调用以当前保留日志为准，可能来自已有会话。</p></details>
    <details class="env-call-detail" open><summary>每日会话统计与异常看护</summary><div class="table-wrap"><table class="history-table">
      <thead><tr><th>北京时间</th><th>链路</th><th>加权命中率</th><th>近零命中 / 可判定</th><th>有效样本 / 采集调用</th><th>有效会话数 · 累计命中率 P50 / P95</th><th>已见会话看护</th></tr></thead><tbody>${daily}</tbody>
    </table></div><p class="chart-note">会话累计以单日有效用量计算。已见会话的近零命中次数和比例同时超过过去 7 天基线时标记突增。</p></details>
  </section>`;
}

// Outlier analysis. A metric's own same-day P95 would always put about 5% of
// the day outside it, so the threshold is the pooled P95 of the previous seven
// complete days. The table shows how many samples exceed that baseline per
// metric; the cohort table compares the phase profile of slow requests
// (gateway duration > baseline P95) with the rest of the day, the same
// "latency breakdown" APM tools use to point at the dominant phase.
const ANOMALY_METRICS = [
  ['gateway', '请求耗时', 'duration'],
  ['first_token', '首吐字', 'duration'],
  ['answer_first', '答案首吐字', 'duration'],
  ['react', 'ReAct 阶段', 'duration'],
  ['ttft', '模型调用 TTFT', 'duration'],
  ['tpot', 'TPOT（ms/token）', 'tpot'],
  ['tool', '工具调用', 'duration'],
];

const ANOMALY_PHASES = [
  ['gateway', '请求耗时'],
  ['first_token', '首吐字'],
  ['react', 'ReAct 阶段'],
  ['answer_tail', '答案尾段（首答案→结束）'],
  ['workswarm', 'Agent 内执行'],
  ['overhead', '网关开销'],
];

function summarizeCloudAnomalies(rows) {
  const entries = rows.filter(row => row.anomaly);
  if (!entries.length) return null;
  const metrics = {};
  for (const [key] of ANOMALY_METRICS) {
    const all = entries.map(row => row.anomaly.metrics?.[key]).filter(Boolean);
    const baselined = all.filter(metric => Number.isFinite(metric.baseline_p95));
    const valid = baselined.filter(metric => Number.isFinite(metric.outliers) && metric.n > 0);
    const n = valid.reduce((sum, metric) => sum + metric.n, 0);
    const outliers = valid.reduce((sum, metric) => sum + metric.outliers, 0);
    const thresholds = baselined.map(metric => metric.baseline_p95);
    const baselineCounts = all.map(metric => metric.baseline_n).filter(Number.isFinite);
    metrics[key] = { n: n || all.reduce((sum, metric) => sum + (metric.n || 0), 0),
      outliers: n ? outliers : null, rate: n ? outliers / n : null,
      baseline_n: baselineCounts.length ? Math.max(...baselineCounts) : 0,
      baseline_p95: thresholds.length ? Math.min(...thresholds) : null,
      baseline_p95_max: thresholds.length ? Math.max(...thresholds) : null,
      coverage_days: valid.length, baseline_days: baselined.length };
  }
  const max = entries.filter(row => Number.isFinite(row.anomaly.latency?.max_ms))
    .reduce((best, row) => !best || row.anomaly.latency.max_ms > best.anomaly.latency.max_ms ? row : best, null);
  const timeoutDays = entries.map(row => row.anomaly.timeouts || {});
  const baselines = entries.map(row => row.anomaly.baseline).filter(value => value?.from && value?.to);
  const phases = {};
  for (const [key] of ANOMALY_PHASES) {
    phases[key] = {};
    for (const group of ['normal', 'outlier']) {
      const values = entries.map(row => row.anomaly.cohort?.phases?.[key]?.[group])
        .filter(value => value?.n > 0 && Number.isFinite(value.mean));
      const n = values.reduce((sum, value) => sum + value.n, 0);
      const total = values.reduce((sum, value) => sum + (Number.isFinite(value.sum) ? value.sum : value.mean * value.n), 0);
      phases[key][group] = { n, mean: n ? total / n : null };
    }
  }
  const deltas = ['first_token', 'react', 'answer_tail'].map(key => {
    const phase = phases[key];
    return phase.normal.n && phase.outlier.n ? [key, phase.outlier.mean - phase.normal.mean] : null;
  }).filter(value => value && value[1] > 0).sort((a, b) => b[1] - a[1]);
  return { available: metrics.gateway.coverage_days > 0,
    source: entries.every(row => row.anomaly.source === 'kubernetes_slow_sample') ? 'kubernetes_slow_sample' : 'workspace_request_logs',
    partial: entries.some(row => row.partial || row.anomaly.partial),
    window_start: rows[0].date, window_end: rows.at(-1).date, window_days: rows.length,
    analysis_days: entries.length, metrics,
    baseline: { from: baselines.map(value => value.from).sort()[0], to: baselines.map(value => value.to).sort().at(-1),
      days: Math.max(0, ...baselines.map(value => value.days || 0)) },
    latency: { n: entries.reduce((sum, row) => sum + (row.anomaly.latency?.n || 0), 0),
      max_ms: max?.anomaly.latency.max_ms, max_request: max?.anomaly.latency.max_request, max_date: max?.date,
      slow_count: entries.reduce((sum, row) => sum + (row.anomaly.latency?.slow_count || 0), 0),
      slow_requests: entries.flatMap(row => row.anomaly.latency?.slow_requests || []) },
    timeouts: { count: timeoutDays.every(value => Number.isFinite(value.count)) ? timeoutDays.reduce((sum, value) => sum + value.count, 0) : null,
      identified: timeoutDays.reduce((sum, value) => sum + (value.identified || value.count || 0), 0),
      records: timeoutDays.some(value => Number.isFinite(value.records)) ? timeoutDays.reduce((sum, value) => sum + (value.records || 0), 0) : null,
      requests: timeoutDays.flatMap(value => value.requests || []) },
    cohort: { outliers: entries.reduce((sum, row) => sum + (row.anomaly.cohort?.outliers || 0), 0),
      normal: entries.reduce((sum, row) => sum + (row.anomaly.cohort?.normal || 0), 0), phases,
      driver: deltas[0]?.[0], driver_delta_ms: deltas[0]?.[1] },
    error_categories: entries.reduce((counts, row) => {
      for (const [key, value] of Object.entries(row.anomaly.error_categories || {})) counts[key] = (counts[key] || 0) + value;
      return counts;
    }, {}) };
}

function envAnomaly(doc) {
  const traceDays = new Map((doc?.cloud_trace_collection?.days || []).filter((row) => row?.date)
    .map((row) => [row.date, row]));
  const rows = (Array.isArray(doc?.days) ? doc.days.filter((row) => row && row.date) : []).map((row) => {
    if (row.anomaly) return row;
    const trace = traceDays.get(row.date)?.anomaly?.latency;
    if (!(trace?.n > 0)) return row;
    // The diagnostic picker can retain more rows than the anomaly tail.
    const slowCount = Math.ceil(trace.n * .05);
    const slow = (Array.isArray(trace.slow_requests) ? trace.slow_requests : [])
      .filter(item => Number.isFinite(item?.gateway)).sort((a, b) => b.gateway - a.gateway).slice(0, slowCount);
    const maximum = slow.filter((item) => Number.isFinite(item?.gateway))
      .reduce((best, item) => !best || item.gateway > best.gateway ? item : best, null);
    return { ...row, anomaly: { available: false, source: 'kubernetes_slow_sample',
      latency: { ...trace, slow_count: slowCount, slow_requests: slow, max_ms: maximum?.gateway, max_request: maximum }, timeouts: {} } };
  });
  const summary = summarizeCloudAnomalies(rows);
  const anchor = summary ? { date: `${summary.window_start} 至 ${summary.window_end}`, partial: summary.partial, anomaly: summary } : null;
  const head = (windowDays, sampled = false) => `<div class="trend-head"><h3>异常请求分析</h3><span class="muted">${sampled ? '采样慢请求 · 基线尚未采集' : `所选范围 ${fmtCount(windowDays)} 天 · 各日历史基线 P95`}</span></div>`;
  if (!anchor) {
    return `<div class="trend-card wide env-anomaly">${head(7)}<p class="empty">等待下一次采集生成异常分析（需要按请求合并各阶段耗时）。</p><p class="chart-note">异常判定以当日之前的完整日为基线，不使用当日 P95，避免固定比例的样本被机械标为异常。</p></div>`;
  }
  const a = anchor.anomaly;
  const sampled = a.source === 'kubernetes_slow_sample';
  const gateway = a.metrics?.gateway || {};
  const latency = a.latency || {};
  const timeouts = a.timeouts || {};
  const cohort = a.cohort && a.cohort.outliers > 0 ? a.cohort : null;
  const metricValue = (value, kind) => (kind === 'tpot' ? fmtTpotBare(value) : fmtDuration(value));
  const rate = Number.isFinite(gateway.rate) ? fmtPercent(gateway.rate * 100) : '—';
  const phaseLabels = Object.fromEntries(ANOMALY_PHASES);
  const driver = cohort?.driver && Number.isFinite(cohort.driver_delta_ms)
    ? `${phaseLabels[cohort.driver] || cohort.driver} +${fmtDuration(cohort.driver_delta_ms)}`
    : a.available ? '暂无可比阶段样本' : '—';
  const maxHint = Number.isFinite(latency.max_ms)
    ? `${esc(latency.max_date)} · ${esc(latency.max_request?.request_id || '请求明细超过保留窗口')}`
    : '所选范围无请求样本';
  const lead = `<div class="anomaly-lead">
    <div class="stat-card">
      <div class="stat-label">超基线请求</div>
      <div class="stat-value">${a.available ? `${fmtCount(gateway.outliers)} / ${fmtCount(gateway.n)}` : '—'}</div>
      <div class="stat-hint">${a.available ? `${rate} · 各日请求耗时 &gt; 各自历史基线 P95 · 基线覆盖 ${fmtCount(gateway.coverage_days)} / ${fmtCount(a.window_days)} 天` : sampled ? '基线尚未采集，仅展示可读日志中的慢请求' : '基线样本不足，仅展示最大时延与慢请求'}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">最大时延</div>
      <div class="stat-value">${fmtDuration(latency.max_ms)}</div>
      <div class="stat-hint">${maxHint}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">日志内超时请求</div>
      <div class="stat-value">${fmtCount(timeouts.count)}</div>
      <div class="stat-hint">${sampled ? '超时统计未采集' : `显式错误日志 · ${fmtCount(timeouts.records)} 条超时事件 · 已识别 ${fmtCount(timeouts.identified)} 个请求`}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">主要拉高阶段</div>
      <div class="stat-value">${esc(a.available && gateway.outliers === 0 ? '无超基线请求' : driver)}</div>
      <div class="stat-hint">${a.available ? '所选范围阶段均值 · 异常组 − 正常组' : '基线不足，阶段对比暂不可用'}</div>
    </div>
  </div>`;

  // Slowest 5% and timed-out requests: the identifiers that let an operator
  // open the same request in the gateway console.
  const detail = new Map();
  const addRequest = (item, kind) => {
    if (!item) return;
    const key = item.request_id || `${kind}-${detail.size}`;
    const row = detail.get(key) || { ...item, kinds: new Set() };
    row.kinds.add(kind);
    if (Number.isFinite(item.gateway)) row.gateway = item.gateway;
    detail.set(key, row);
  };
  for (const item of Array.isArray(latency.slow_requests) ? latency.slow_requests : []) addRequest(item, 'slow');
  for (const item of Array.isArray(timeouts.requests) ? timeouts.requests : []) addRequest(item, 'timeout');
  const detailRows = [...detail.values()]
    .sort((left, right) => (Number.isFinite(right.gateway) ? right.gateway : -1) - (Number.isFinite(left.gateway) ? left.gateway : -1))
    .slice(0, 20)
    .map((item) => {
      const kind = item.kinds.has('slow') && item.kinds.has('timeout')
        ? '超时 · 最慢 5%'
        : item.kinds.has('timeout') ? '超时' : '最慢 5%';
      return `<tr>
        <td>${esc(kind)}</td>
        <td class="num">${fmtDuration(item.gateway)}</td>
        <td class="num">${fmtDuration(item.first_token)}</td>
        <td class="num">${fmtDuration(item.react)}</td>
        <td class="run-id" title="${esc(item.request_id || '')}">${item.request_id ? `<button class="trace-link" type="button" data-trace-id="${esc(item.request_id)}">${esc(item.request_id)}</button>` : '—'}</td>
      </tr>`;
    })
    .join('');
  const categories = a.error_categories || {};
  const categoryText = Object.entries(categories)
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort((left, right) => right[1] - left[1])
    .map(([key, count]) => `${MODEL_FAILURE_LABELS[key] || key} ${fmtCount(count)}`)
    .join(' · ');
  const slowCount = Number.isFinite(latency.slow_count) ? latency.slow_count : 0;
  const detailNote = detailRows
    ? `按请求耗时降序，最多展示 20 条；同一请求同时属于超时与最慢 5% 时合并为一行。`
    : (slowCount > 0 || timeouts.count > 0
      ? '当日没有可关联的 request_id（旧版采集器未写入），请等待下一次采集。'
      : '当日没有超时或慢请求记录。');

  const metricRows = ANOMALY_METRICS.filter(([key]) => a.metrics?.[key]?.n > 0 || a.metrics?.[key]?.baseline_n > 0).map(([key, label, kind]) => {
    const metric = a.metrics?.[key] || {};
    const baseline = Number.isFinite(metric.baseline_p95)
      ? `${metricValue(metric.baseline_p95, kind)}${metric.baseline_p95_max > metric.baseline_p95 ? ` – ${metricValue(metric.baseline_p95_max, kind)}` : ''} <span class="muted">(${fmtCount(metric.baseline_days)} 天)</span>`
      : `基线不足 <span class="muted">(n=${fmtCount(metric.baseline_n)})</span>`;
    const share = Number.isFinite(metric.rate)
      ? `<div class="anomaly-rate"><span class="anomaly-track"><span class="anomaly-fill" style="width:${Math.min(100, metric.rate * 100).toFixed(1)}%"></span></span><span>${fmtPercent(metric.rate * 100)}</span></div>`
      : '<span class="muted">—</span>';
    return `<tr><td>${label}</td><td>${baseline}</td><td class="num">${fmtCount(metric.n)}</td><td class="num">${Number.isFinite(metric.outliers) ? fmtCount(metric.outliers) : '—'}</td><td>${share}</td></tr>`;
  }).join('');

  const cohortRows = cohort
    ? ANOMALY_PHASES.filter(([key]) => cohort.phases?.[key]?.normal?.n || cohort.phases?.[key]?.outlier?.n).map(([key, label]) => {
      const phase = cohort.phases?.[key] || {};
      const normal = phase.normal || {};
      const outlier = phase.outlier || {};
      const delta = Number.isFinite(normal.mean) && Number.isFinite(outlier.mean) ? outlier.mean - normal.mean : null;
      const deltaText = delta === null ? '—' : `${delta >= 0 ? '+' : '−'}${fmtDuration(Math.abs(delta))}`;
      return `<tr><td>${label}</td><td class="num">${fmtDuration(normal.mean)} <span class="muted">(n=${fmtCount(normal.n)})</span></td><td class="num">${fmtDuration(outlier.mean)} <span class="muted">(n=${fmtCount(outlier.n)})</span></td><td class="num">${deltaText}</td></tr>`;
    }).join('')
    : '';

  return `<div class="trend-card wide env-anomaly" aria-label="异常请求分析">
    ${head(a.window_days, sampled)}
    <p class="chart-note">${esc(anchor.date)}${anchor.partial ? ' · 部分日' : ''} · ${a.available
      ? `各日分别使用其之前 7 个已结束自然日的可读日志样本建立基线，再汇总所选范围。分析覆盖 ${fmtCount(a.analysis_days)} / ${fmtCount(a.window_days)} 天；部分工作区未读到日志时按已读样本统计。`
      : '历史基线样本不足；最大时延、超时与慢请求明细按所选范围内已采集的样本展示。'}</p>
    ${lead}
    <details class="slow-request-details"><summary class="anomaly-subhead">超时与最慢 5% 请求</summary>
    <div class="table-wrap"><table class="history-table anomaly-table"><thead><tr><th>类型</th><th class="num">请求耗时</th><th class="num">首吐字</th><th class="num">ReAct 阶段</th><th>request_id</th></tr></thead><tbody>${detailRows || `<tr><td colspan="5" class="muted">${detailNote}</td></tr>`}</tbody></table></div></details>
    ${categoryText ? `<p class="chart-note">所选范围日志失败原因：${esc(categoryText)}。</p>` : ''}
    ${a.available ? `<div class="table-wrap"><table class="history-table anomaly-table"><thead><tr><th>指标</th><th>各日基线 P95 范围</th><th class="num">有基线样本</th><th class="num">超基线</th><th>占比</th></tr></thead><tbody>${metricRows}</tbody></table></div>` : ''}
    ${cohort ? `<h4 class="anomaly-subhead">慢请求阶段对比（均值）</h4><div class="table-wrap"><table class="history-table anomaly-table"><thead><tr><th>阶段</th><th class="num">正常请求</th><th class="num">异常请求</th><th class="num">增量</th></tr></thead><tbody>${cohortRows}</tbody></table></div>` : ''}
    <p class="chart-note">${detailNote} 慢请求按每个自然日已读取请求的最慢 5% 选取；请求明细只保留最近 7 天。${sampled ? '旧快照只有慢请求样本，超时统计未采集。' : '超时仅识别 llm_call_error 或网关流异常日志中的 TimeoutError / timeout / timed out / deadline exceeded；同一工作区按 request_id 去重，无 ID 的事件只计记录数。'} 公开看板仅展示请求标识和耗时。</p>
    <p class="chart-note">每个自然日使用其之前 7 个已结束自然日的可读日志样本计算最近排名 P95，每项至少需要 20 个基线样本。当天样本严格超过其历史基线即计为超基线，范围汇总仅使用有基线的样本；表格显示各日阈值范围。工作区缺失时，历史基线及当日结果均只代表已读日志。阶段对比按各组有效样本数加权汇总，主要拉高阶段为首吐字、ReAct 和答案尾段中均值增量最大的正值。</p>
  </div>`;
}

function hiveFailureAnalysis(hive) {
  const days = hive?.schema === 'digitalmate/hive-daily@1' && Array.isArray(hive.days) ? hive.days : [];
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  const known = days.filter(day => valid(day.counts?.failure_attempts));
  if (!known.length) return '<p class="empty">所选范围尚无 Hive 失败记录覆盖，缺失数据不计为 0。</p>';
  const attempts = known.reduce((sum, day) => sum + day.counts.failure_attempts, 0);
  const taskDays = days.filter(day => valid(day.counts?.tasks_created) && day.task_states && typeof day.task_states === 'object');
  const failedTasks = taskDays.length ? taskDays.reduce((sum, day) => sum + (valid(day.task_states.failed) ? day.task_states.failed : 0), 0) : null;
  const tasks = taskDays.length ? taskDays.reduce((sum, day) => sum + day.counts.tasks_created, 0) : null;
  const labels = { model: '模型调用', interrupted: '中断', tool: '工具调用', timeout: '超时', other: '其他' };
  const kinds = new Map();
  for (const day of known) for (const [kind, count] of Object.entries(day.failure_kinds || {})) {
    if (valid(count) && count) kinds.set(kind, (kinds.get(kind) || 0) + count);
  }
  const reasons = [...kinds].sort((a, b) => b[1] - a[1]).map(([kind, count]) =>
    `<tr><td>${esc(labels[kind] || kind)}</td><td>${fmtCount(count)}</td></tr>`).join('');
  const coverage = hive.coverage || {};
  const dates = days.map(day => day.date).filter(Boolean).sort();
  return `<section class="hive-failure-analysis" aria-label="Hive 失败记录">
    <h3>Hive 失败与任务状态</h3>
    <p class="data-freshness">采集于 ${esc(hive.observed_at || '未知')} · 工作区读取 ${fmtCount(coverage.read)} / ${fmtCount(coverage.expected)}${coverage.unresolved_bindings ? ` · 未解析绑定 ${fmtCount(coverage.unresolved_bindings)}` : ''} · 实际记录日期 ${esc(dates[0])} 至 ${esc(dates.at(-1))}${days.some(day => day.partial || day.retained) ? ' · 含部分覆盖或保留样本' : ''}</p>
    <div class="summary model-summary">
      <div class="stat-card" data-failure-metric="hive_attempts"><div class="stat-label">BeeBou 失败尝试</div><div class="stat-value">${fmtCount(attempts)}</div><div class="stat-hint">可含重试；不等同于最终失败的用户请求</div></div>
      <div class="stat-card" data-failure-metric="hive_tasks"><div class="stat-label">当前失败任务 / 所选日期创建的任务</div><div class="stat-value combo">${fmtCount(failedTasks)} / ${fmtCount(tasks)}</div><div class="stat-hint">按任务创建日归组，状态为采集时状态</div></div>
    </div>
    <h4>BeeBou 失败原因</h4>${reasons ? `<div class="table-wrap"><table class="history-table"><thead><tr><th>原因</th><th>尝试次数</th></tr></thead><tbody>${reasons}</tbody></table></div>` : '<p class="empty">已读取的所选日期记录中没有失败原因事件。</p>'}
  </section>`;
}

const RPC_FAILURE_LABELS = { bad_params: '请求参数无效', not_found: '方法或资源不存在', forbidden: '无权限',
  unauthorized: '鉴权失败', timeout: '超时', rate_limit: '限流', unavailable: '服务不可用', busy: '服务忙',
  internal: '服务内部错误', other: '其他 / 未分类', budget: '额度耗尽', connection: '连接失败' };

function applicationFailureAnalysis(doc) {
  const rpc = doc?.rpc_daily, legacy = doc?.legacy_failure_daily;
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  const rows = rpc?.schema === 'digitalmate/rpc-results-daily@1' && Array.isArray(rpc.days)
    ? rpc.days.filter(row => valid(row.succeeded) && valid(row.failed) && valid(row.cancelled)) : [];
  const old = legacy?.schema === 'digitalmate/legacy-failures-daily@1' && Array.isArray(legacy.days) ? legacy.days : [];
  const sum = key => rows.length ? rows.reduce((n, row) => n + row[key], 0) : null;
  const reasons = (days, key, population) => {
    const counts = new Map();
    for (const row of days) for (const [reason, count] of Object.entries(row[key] || {}))
      if (valid(count) && count > 0) counts.set(reason, (counts.get(reason) || 0) + count);
    return [...counts].sort((a, b) => b[1] - a[1]).map(([reason, count]) =>
      `<tr><td>${population}</td><td>${esc(RPC_FAILURE_LABELS[reason] || '其他 / 未分类')}</td><td class="num">${fmtCount(count)}</td></tr>`).join('');
  };
  const details = reasons(rows, 'reasons', '应用 RPC 失败尝试') + reasons(old, 'model_errors', '历史模型调用错误事件')
    + reasons(old, 'gateway_errors', '历史网关流异常事件');
  const latest = days => days.map(row => row.date).filter(Boolean).sort().at(-1);
  const coverage = (stream, days) => `采集于 ${esc(stream?.observed_at || '未知')} · 工作区读取 ${fmtCount(stream?.coverage?.read)} / ${fmtCount(stream?.coverage?.expected)} · 最新样本日 ${esc(latest(days) || '无')}`;
  const count = key => old.length ? old.reduce((n, row) => n + Object.values(row[key] || {}).filter(valid).reduce((a, b) => a + b, 0), 0) : null;
  return `<section class="rpc-failure-analysis" aria-label="应用 RPC 失败与历史日志">
    <h3>应用 RPC 失败与取消</h3>
    <p class="data-freshness">${coverage(rpc, rows)}</p>
    <p class="muted">仅统计进入 Bridge 调用入口的已观测尝试；不含前置鉴权、城市处理、遥测、工具与访客路径或回传失败，成功不代表 Bee 任务完成。</p>
    <section class="summary model-summary">
      <div class="stat-card" data-failure-metric="rpc_failed"><div class="stat-label">应用 RPC 失败 / 已结束结果</div><div class="stat-value combo">${fmtCount(sum('failed'))} / ${fmtCount(rows.length ? sum('failed') + sum('succeeded') : null)}</div><div class="stat-hint">已观测尝试，重试分别计数</div></div>
      <div class="stat-card"><div class="stat-label">应用 RPC 取消</div><div class="stat-value">${fmtCount(sum('cancelled'))}</div><div class="stat-hint">取消单独统计</div></div>
      <div class="stat-card"><div class="stat-label">历史模型调用错误事件</div><div class="stat-value">${fmtCount(count('model_errors'))}</div><div class="stat-hint">日志事件数，不作为 RPC 失败数</div></div>
    </section>
    ${rows.length ? '' : '<p class="empty">所选范围未采集到应用 RPC 结果；未采集不代表失败数为 0。</p>'}
    <h3>失败原因记录</h3>
    ${details ? `<div class="table-wrap"><table class="history-table"><thead><tr><th>统计对象</th><th>原因</th><th class="num">次数</th></tr></thead><tbody>${details}</tbody></table></div>`
      : `<p class="empty">${rows.length || old.length ? '可读样本中未记录失败原因；请核对覆盖和时间范围。' : '失败原因尚未采集。'}</p>`}
    <p class="data-freshness">历史日志：${coverage(legacy, old)}</p>
    <details><summary>每日应用 RPC 结果</summary><div class="table-wrap"><table class="history-table"><thead><tr><th>日期</th><th>成功</th><th>失败</th><th>取消</th></tr></thead><tbody>${rows.map(row => `<tr><td>${esc(row.date)}${row.partial ? ' *' : ''}</td><td>${fmtCount(row.succeeded)}</td><td>${fmtCount(row.failed)}</td><td>${fmtCount(row.cancelled)}</td></tr>`).join('') || '<tr><td colspan="4">暂无可读样本。</td></tr>'}</tbody></table></div></details>
    <p class="chart-note">* 表示当天或覆盖不完整；结果日志为尽力采集，进程崩溃、队列满或写入失败可能丢失观测，不能推算全部用户请求失败率；历史日志与当前 RPC 结果分别计数。</p>
  </section>`;
}

function envFailureAnalysis(doc) {
  if (doc?.env === 'adx-jiuwen-test-7') return `<div class="failure-analysis-content">${hiveFailureAnalysis(doc.hive_daily)}${applicationFailureAnalysis(doc)}</div>`;
  const rows = (Array.isArray(doc?.days) ? doc.days : []).filter((row) => row?.date && row.source !== 'test7_workspace_telemetry');
  const traceDays = new Map((Array.isArray(doc?.cloud_trace_collection?.days) ? doc.cloud_trace_collection.days : [])
    .filter((row) => row?.date).map((row) => [row.date, row.anomaly]));
  const entries = rows.map((row) => ({ row, anomaly: row.anomaly || traceDays.get(row.date) || {} }));
  const valid = (value) => Number.isSafeInteger(value) && value >= 0;
  const total = (values) => {
    const known = values.filter(valid);
    const sum = known.reduce((a, b) => a + b, 0);
    return known.length && Number.isSafeInteger(sum) ? sum : null;
  };
  const streams = rows.filter((row) => valid(row.gateway_stream?.exception) && valid(row.gateway_stream?.observed)
    && row.gateway_stream.exception <= row.gateway_stream.observed);
  const exceptions = total(streams.map((row) => row.gateway_stream.exception));
  const observed = total(streams.map((row) => row.gateway_stream.observed));
  const timeouts = total(entries.map(({ anomaly }) => anomaly.timeouts?.records));
  const identified = total(entries.map(({ anomaly }) => anomaly.timeouts?.identified));
  const categories = new Map();
  let categoriesKnown = false;
  for (const { anomaly } of entries) {
    if (anomaly.error_categories && typeof anomaly.error_categories === 'object' && !Array.isArray(anomaly.error_categories)) {
      categoriesKnown = true;
      for (const [key, count] of Object.entries(anomaly.error_categories)) {
        if (valid(count) && count > 0) categories.set(key, (categories.get(key) || 0) + count);
      }
    }
  }
  const reasons = [...categories].sort((a, b) => b[1] - a[1])
    .map(([key, count]) => `<tr><td>${esc(MODEL_FAILURE_LABELS[key] || key)}</td><td class="num">${fmtCount(count)}</td></tr>`).join('');
  const daily = entries.map(({ row, anomaly }) => `<tr><td>${esc(row.date)}${row.partial ? ' *' : ''}</td>
    <td class="num">${fmtCount(row.gateway_stream?.exception)} / ${fmtCount(row.gateway_stream?.observed)}</td>
    <td class="num">${fmtCount(anomaly.timeouts?.records)}</td><td class="num">${fmtCount(anomaly.timeouts?.identified)}</td></tr>`).join('');
  const requests = entries.flatMap(({ row, anomaly }) => (Array.isArray(anomaly.timeouts?.requests) ? anomaly.timeouts.requests : [])
    .filter((item) => typeof item?.request_id === 'string' && item.request_id)
    .map((item) => ({ ...item, date: row.date })))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.gateway || 0) - (a.gateway || 0)).slice(0, 20);
  const requestRows = requests.map((item) => `<tr><td>${esc(item.date)}</td><td class="run-id">${esc(item.request_id)}</td>
    <td class="num">${fmtDuration(item.gateway)}</td><td><button type="button" class="trace-link" data-trace-id="${esc(item.request_id)}">查看轨迹</button></td></tr>`).join('');
  return `<div class="failure-analysis-content">
    ${hiveFailureAnalysis(doc?.hive_daily)}
    <h3>网关日志中的失败与超时</h3>
    <p class="data-freshness">${rows.length ? `最新日志样本日 ${esc(rows.map(row => row.date).sort().at(-1))}；以下仅代表这些日志覆盖的请求。` : '当前环境尚未接入逐请求网关日志；未采集不代表失败数为 0。'}</p>
    <p class="muted">按所选范围内可读取的日志汇总显式网关流异常、超时和失败原因记录。</p>
    <section class="summary model-summary" aria-label="失败与超时指标">
      <div class="stat-card" data-failure-metric="stream_exception"><div class="stat-label">网关流异常 / 已识别结束记录</div>
        <div class="stat-value combo">${fmtCount(exceptions)} / ${fmtCount(observed)}</div>
        <div class="stat-hint">覆盖 ${fmtCount(streams.length)} / ${fmtCount(rows.length)} 天${observed > 0 ? ` · 异常占比 ${fmtPercent(100 * exceptions / observed)}` : ''}</div></div>
      <div class="stat-card" data-failure-metric="timeout_records"><div class="stat-label">日志内超时事件</div>
        <div class="stat-value">${fmtCount(timeouts)}</div><div class="stat-hint">显式超时错误记录</div></div>
      <div class="stat-card" data-failure-metric="timeout_requests"><div class="stat-label">已识别超时请求</div>
        <div class="stat-value">${fmtCount(identified)}</div><div class="stat-hint">具有请求 ID 的超时样本</div></div>
    </section>
    <h3>失败原因记录</h3>
    ${reasons ? `<div class="table-wrap"><table class="history-table"><thead><tr><th>原因</th><th class="num">事件数</th></tr></thead><tbody>${reasons}</tbody></table></div>`
      : `<p class="empty">${categoriesKnown ? '所选范围没有已记录的失败原因。' : '失败原因尚未采集。'}</p>`}
    <details class="env-call-detail"><summary>每日失败与超时记录</summary><div class="table-wrap"><table class="history-table"><thead><tr><th>日期</th><th class="num">网关流异常 / 已识别结束</th><th class="num">超时事件</th><th class="num">已识别超时请求</th></tr></thead><tbody>${daily || '<tr><td colspan="4">所选范围暂无日志记录。</td></tr>'}</tbody></table></div></details>
    <h3>可定位的超时请求</h3>
    ${requestRows ? `<div class="table-wrap"><table class="history-table"><thead><tr><th>日期</th><th>请求 ID</th><th class="num">请求耗时</th><th>轨迹</th></tr></thead><tbody>${requestRows}</tbody></table></div>`
      : '<p class="empty">所选范围没有可定位的超时请求记录。</p>'}
    <p class="chart-note">失败原因按日志事件计数；超时请求按采集端提供的已识别请求数汇总。缺失字段显示「—」，* 表示部分日。可定位请求只展示已采集明细，最多 20 条。</p>
  </div>`;
}

// Cloud call volume and failure rate share one card: counts on the left axis,
// the failure percentage on the right. Failed calls come from llm_call_error
// events (budget exceeded, timeouts), successful ones from llm_usage records.
function envCallSeries(rows) {
  return {
    calls: rows.map((row) => Number.isFinite(row?.model_usage_events) ? row.model_usage_events
      : Number.isFinite(row?.calls?.total) ? row.calls.total : null),
    rates: rows.map((row) => (Number.isFinite(row?.gateway_stream?.exception_rate) ? row.gateway_stream.exception_rate * 100 : null)),
  };
}

function envCallTrend(doc) {
  const rows = Array.isArray(doc?.days) ? doc.days.filter((row) => row && row.date) : [];
  if (!rows.length) return '';
  const { calls, rates } = envCallSeries(rows);
  if (!calls.some((value) => value !== null) && !rates.some((value) => value !== null)) return '';

  const { width, height } = chartSize(1000, 230, { hostId: 'env-latency' });
  const pad = { left: 58, right: 56, top: 16, bottom: 40 };
  const innerWidth = width - pad.left - pad.right;
  const innerHeight = height - pad.top - pad.bottom;
  const callMax = niceMax(Math.max(1, ...calls.filter((value) => value !== null)));
  // Scale the right axis to the observed rates: a fixed 0–100% flattened the
  // 0–5% range onto the baseline.
  const rateMax = Math.min(100, Math.max(10, Math.ceil((Math.max(0, ...rates.filter((value) => value !== null)) * 1.1) / 5) * 5));
  const x = (index) => (rows.length === 1 ? pad.left + innerWidth / 2 : pad.left + (index * innerWidth) / (rows.length - 1));
  const yCall = (value) => pad.top + innerHeight - (Math.max(0, value) / callMax) * innerHeight;
  const yRate = (value) => pad.top + innerHeight - (Math.max(0, value) / rateMax) * innerHeight;

  const grid = Array.from({ length: 5 }, (_, index) => {
    const fraction = index / 4;
    const yy = pad.top + innerHeight - fraction * innerHeight;
    return `<line class="grid-line" x1="${pad.left}" y1="${yy}" x2="${width - pad.right}" y2="${yy}" /><text class="axis-text" x="${pad.left - 8}" y="${yy + 3}" text-anchor="end">${esc(fmtCount(Math.round(callMax * fraction)))}</text><text class="axis-text" x="${width - pad.right + 8}" y="${yy + 3}" text-anchor="start">${Number((rateMax * fraction).toFixed(1))}%</text>`;
  }).join('');

  const linePath = (values, scale) => {
    let path = '';
    let open = false;
    values.forEach((value, index) => {
      if (value === null) {
        open = false;
        return;
      }
      path += `${open ? 'L' : 'M'}${x(index).toFixed(1)},${scale(value).toFixed(1)}`;
      open = true;
    });
    return path;
  };

  const marks = (values, scale, format, opts = {}) => values
    .map((value, index) => {
      if (value === null) return '';
      const labelX = Math.min(Math.max(x(index), pad.left + 18), width - pad.right - 18);
      const label = pointLabel(labelX, scale(value), value, values[index - 1], {
        format,
        lowerIsBetter: !!opts.lowerIsBetter,
        colorDirection: !opts.lowerIsBetter,
        below: !!opts.below,
      });
      return `<circle class="trend-dot" cx="${x(index).toFixed(1)}" cy="${scale(value).toFixed(1)}" r="2.8" />${label}`;
    })
    .join('');

  const labelIndexes = rows.length <= 8
    ? rows.map((_, index) => index)
    : [...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])].filter((index) => index >= 0);
  const xLabels = labelIndexes
    .map((index) => `<text class="axis-text" x="${x(index)}" y="${height - 8}" text-anchor="middle">${esc(String(rows[index].date).slice(5))}${rows[index].partial ? '*' : ''}</text>`)
    .join('');

  const zoneWidth = rows.length > 1 ? innerWidth / (rows.length - 1) : innerWidth;
  const zones = rows
    .map((row, index) => {
      const lines = [`${row.date}${row.partial ? ' · 部分日' : ''}`];
      if (Number.isFinite(row.model_usage_events)) lines.push(`模型用量记录 ${fmtCount(row.model_usage_events)}（不能按调用去重）`);
      else if (row.calls) lines.push(`旧版调用事件 ${fmtCount(row.calls.total)}（含失败事件）`);
      if (Number.isFinite(row.gateway_stream?.exception_rate)) lines.push(`网关流异常率 ${(row.gateway_stream.exception_rate * 100).toFixed(1)}% · 已识别 ${fmtCount(row.gateway_stream.observed)} / ${fmtCount(row.gateway_stream.population)}，取消 ${fmtCount(row.gateway_stream.cancelled)}${row.telemetry_partial ? ' · 部分覆盖' : ''}`);
      if (row.telemetry_observed_at) lines.push(`事件采集于 ${fmtDateTime(row.telemetry_observed_at)}`);
      if (lines.length === 1) return '';
      const cx = x(index);
      const left = Math.max(pad.left, cx - zoneWidth / 2);
      const right = Math.min(width - pad.right, cx + zoneWidth / 2);
      return `<rect class="hover-zone" data-date="${esc(row.date)}" x="${left.toFixed(1)}" y="${pad.top}" width="${(right - left).toFixed(1)}" height="${innerHeight}" data-tip="${esc(lines.join('\n'))}" data-x="${cx.toFixed(1)}" />`;
    })
    .join('');

  const legend = [
    ['env_calls', '模型用量记录数', 'env-calls'],
    ['env_fail', '网关流异常率', 'env-fail'],
  ]
    .map(([key, label, style]) => `<button class="legend-toggle latency-toggle" type="button" data-env-layer="${key}" aria-pressed="true"><i class="legend-line ${style}"></i><span>${label}</span></button>`)
    .join('');

  const head = `<div class="trend-head"><h3>云侧模型用量记录与网关流异常率</h3><div class="trend-legend">${legend}</div></div>`;
  return `<div class="trend-card wide env-trend">${head}<svg class="trend-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="每日模型用量记录数与网关流异常率">
    ${grid}
    <line class="axis-line" x1="${pad.left}" y1="${pad.top + innerHeight}" x2="${width - pad.right}" y2="${pad.top + innerHeight}" />
    <g class="latency-layer env-calls" data-env-series="env_calls">${linePath(calls, yCall) ? `<path class="trend-series" d="${linePath(calls, yCall)}" />` : ''}${marks(calls, yCall, fmtCount)}</g>
    <g class="latency-layer env-fail" data-env-series="env_fail">${linePath(rates, yRate) ? `<path class="trend-series" d="${linePath(rates, yRate)}" />` : ''}${marks(rates, yRate, (value) => `${value.toFixed(1)}%`, { lowerIsBetter: true, below: true })}</g>
    ${xLabels}
    <line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + innerHeight}" hidden />
    ${zones}
  </svg><p class="chart-note">模型用量记录按 llm_usage 日志计数，缺少调用 ID，可能有重复，不能当作精确调用数；旧日蓝线含失败事件，口径不同。网关流异常率 = 流异常 ÷（流正常结束 + 流异常），取消和未知终态不计入；正常流仍可能包含业务错误，因此不代表业务请求失败率。* 为部分日或覆盖不全。</p></div>`;
}

function envCallDetail(doc) {
  const rows = Array.isArray(doc?.days) ? doc.days.filter((row) => row && row.date
    && ['ttft', 'tpot', 'first_token', 'answer_first', 'react', 'tool'].some((key) => row[key]?.n > 0)) : [];
  if (!rows.length) return '';
  const hasSamples = (key) => rows.some((row) => Number.isFinite(row[key]?.n) && row[key].n > 0);
  const hasFirst = hasSamples('first_token');
  const hasAnswer = hasSamples('answer_first');
  const hasReact = hasSamples('react');
  const hasTool = hasSamples('tool');
  const hasTtft = hasSamples('ttft');
  const hasTpot = hasSamples('tpot');
  // Same day-over-day chip as the model-side stats table, so the two detail
  // tables read the same way.
  const cell = (value, previous, format) => {
    const chip = deltaChip(value, previous, { lowerIsBetter: true, label: '' });
    return `<td class="num metric-column"><span class="metric-cell"><span>${format(value)}</span><span class="metric-change">${chip}</span></span></td>`;
  };
  const head = (label, enabled) => (enabled
    ? `<th>${label}样本</th><th>${label}均值</th><th>${label} P50</th><th>${label} P95</th>`
    : '');
  const body = rows
    .map((row, index) => {
      // Compare with the calendar day before, not merely the previous row: a
      // gap in the log must not turn a multi-day change into a daily one.
      const prior = index > 0 ? rows[index - 1] : null;
      const previous = prior && addDays(prior.date, 1) === row.date ? prior : null;
      const block = (key, enabled, format = fmtDuration) => (enabled
        ? `<td>${fmtCount(row[key]?.n)}</td>${cell(row[key]?.mean, previous?.[key]?.mean, format)}${cell(row[key]?.p50, previous?.[key]?.p50, format)}${cell(row[key]?.p95, previous?.[key]?.p95, format)}`
        : '');
      return `<tr><td>${esc(row.date)}${row.partial ? '*' : ''}</td>${block('first_token', hasFirst)}${block('answer_first', hasAnswer)}${block('react', hasReact)}${block('tool', hasTool)}${block('ttft', hasTtft)}${block('tpot', hasTpot, fmtTpot)}</tr>`;
    })
    // Newest first, like the model-side stats table; the chips were computed
    // against the previous calendar day before the rows were flipped.
    .reverse()
    .join('');
  const groups = [hasFirst && '首吐字', hasAnswer && '答案首吐字', hasReact && 'ReAct', hasTool && '工具', hasTtft && 'TTFT', hasTpot && 'TPOT'].filter(Boolean);
  const notes = [];
  const spans = [
    hasFirst && '首吐字 = 网关受理 → 首个文本 chunk（含思考）',
    hasAnswer && '答案首吐字 = 网关受理 → 首个答案 chunk',
    hasReact && 'ReAct = 两者的时间差（思考 + 工具阶段）',
  ].filter(Boolean);
  if (spans.length) notes.push(`${spans.join('，')}，均按请求统计`);
  if (hasTool) notes.push('工具按工具调用统计（tool_call → tool_result，服务端适配器记录）');
  if (hasTtft) notes.push('TTFT 按模型调用统计（llm_usage 计时）');
  if (hasTpot) notes.push('TPOT 按输出 Token 数减一加权');
  return `<details class="env-call-detail" open><summary>云侧 Agent ${groups.join(' / ')} 每日明细</summary><div class="table-wrap"><table class="history-table"><thead><tr><th>日期</th>${head('首吐字', hasFirst)}${head('答案首吐字', hasAnswer)}${head('ReAct', hasReact)}${head('工具', hasTool)}${head('TTFT', hasTtft)}${head('TPOT', hasTpot)}</tr></thead><tbody>${body}</tbody></table></div><p class="chart-note">${notes.join('；')}；* 为部分日。</p></details>`;
}

function fmtToken(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  fmtToken.formatter ??= new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
  return fmtToken.formatter.format(value);
}

// Daily token totals run into the millions, so display them with unit
// suffixes (1.5k / 2.56M / 114.7B) instead of long digit strings.
function fmtTokenCompact(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  const abs = Math.abs(value);
  if (abs < 1000) return fmtToken(value);
  const [div, suffix] = abs >= 1e9 ? [1e9, 'B'] : abs >= 1e6 ? [1e6, 'M'] : [1e3, 'k'];
  const quotient = value / div;
  return `${trimNumberZeros(quotient.toFixed(quotient >= 100 ? 1 : 2))}${suffix}`;
}

function trimNumberZeros(text) {
  return text.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
}

// Combo cards carry their unit in the label, so values stay bare numbers.
function fmtSecondsBare(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) < 0) return '—';
  const seconds = Number(ms) / 1000;
  return trimNumberZeros(seconds.toFixed(seconds >= 10 ? 1 : 2));
}

function fmtSecondsRangeBare(row, key) {
  const upper = row?.[`${key}_ms`];
  if (!Number.isFinite(upper)) return '—';
  const lower = Number.isFinite(row?.[`${key}_lower_ms`]) ? row[`${key}_lower_ms`] : upper;
  return lower === upper ? `${row?.duration_percentiles_approx ? '≈' : ''}${fmtSecondsBare(upper)}` : `${fmtSecondsBare(lower)} – ${fmtSecondsBare(upper)}`;
}

function fmtTpotBare(value) {
  return Number.isFinite(value) && value >= 0 ? value.toFixed(2) : '—';
}

// Bare number expressed in a fixed unit (k/M/B); the unit itself is shown in
// the column header or card label, never repeated per cell.
function fmtInUnit(value, div = 1) {
  if (!Number.isFinite(value) || value < 0) return '—';
  const quotient = value / div;
  return trimNumberZeros(quotient.toFixed(quotient >= 100 ? 1 : 2));
}

// Per-point value with a day-over-day direction glyph, drawn beside each dot.
// Latency-family charts color the glyph by "lower is better"; volume charts
// keep it neutral so growth never reads as an alarm. Overlapping labels are
// handled after rendering, without hiding an entire selected date range.
function pointLabel(cx, cy, value, previous, { format, below = false, lowerIsBetter = false, colorDirection = false } = {}) {
  if (!Number.isFinite(value)) return '';
  let glyph = '';
  let pctText = '';
  let tone = 'flat';
  if (Number.isFinite(previous) && previous !== 0) {
    const delta = (value - previous) / Math.abs(previous);
    if (Math.abs(delta) >= 0.005) {
      const up = delta > 0;
      const pct = Math.abs(delta) * 100;
      glyph = up ? '▲' : '▼';
      pctText = pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
      tone = lowerIsBetter || colorDirection ? (up ? 'bad' : 'good') : 'flat';
    }
  }
  const yy = cy + (below ? 14 : -8);
  return `<text class="point-label" x="${cx.toFixed(1)}" y="${yy.toFixed(1)}" text-anchor="middle">${esc(format(value))} <tspan class="${tone}">${glyph}${pctText}</tspan></text>`;
}

// A signed delta against the previous period. Direction is colored only when
// "up" has a known meaning (latency up is bad) or the caller asks for explicit
// direction colors (up red / down green), with an arrow and a named period so
// color is never the only signal.
function deltaChip(current, previous, { lowerIsBetter = false, colorDirection = false, label = '较前一日' } = {}) {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return '';
  const change = (current - previous) / previous;
  const up = change > 0;
  const arrow = up ? '▲' : '▼';
  const percent = Math.abs(change * 100);
  if (percent < 0.05) return `<span class="delta neutral">持平</span>`;
  const tone = lowerIsBetter || colorDirection ? (up ? 'bad' : 'good') : 'neutral';
  const text = percent < 10 ? `${percent.toFixed(1)}%` : `${Math.round(percent)}%`;
  const labelHtml = label ? ` <span class="delta-label">${esc(label)}</span>` : '';
  return `<span class="delta ${tone}" title="${esc(label)}${up ? '上升' : '下降'} ${text}">${arrow} ${text}</span>${labelHtml}`;
}

function previousRow(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const previous = rows[rows.length - 2];
  return addDays(previous.date, 1) === rows[rows.length - 1].date ? previous : null;
}

function benchmarkModelName(row) {
  const name = typeof row?.model === 'string' ? row.model.trim() : '';
  return name || '未知';
}

function benchmarkModelNames(history) {
  const totals = new Map();
  for (const entry of Object.values(history?.cases || {})) {
    for (const point of entry?.points || []) {
      for (const row of point?.benchmark_models || []) {
        const name = benchmarkModelName(row);
        const calls = Number.isFinite(row?.call_count) && row.call_count > 0 ? row.call_count : 0;
        totals.set(name, (totals.get(name) || 0) + calls);
      }
    }
  }
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);
}

function median(values) {
  const sorted = (values || [])
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// A question can trigger several model calls; question-level metrics count
// questions, not calls. A point without a query count still counts as one
// question when it produced a latency sample.
function questionCount(point) {
  const count = Number(point?.query_count);
  if (Number.isFinite(count) && count > 0) return count;
  return Number.isFinite(point?.query_ms) ? 1 : 0;
}

// Attribute failures only when the source point describes exactly one model.
function failureSeries(history, dates, model) {
  const wanted = new Set((dates || []).map((day) => day?.date).filter(Boolean));
  const byDate = new Map();
  for (const entry of Object.values(history?.cases || {})) {
    for (const point of entry?.points || []) {
      if (!wanted.has(point?.date)) continue;
      const models = new Set((point.benchmark_models || []).map(benchmarkModelName));
      if (!models.has(model)) continue;
      if (!byDate.has(point.date)) byDate.set(point.date, { queries: 0, failed: 0, complete: true });
      const day = byDate.get(point.date);
      const queries = point.query_count;
      const failed = point.failed_queries;
      const unknown = point.unknown_status_count;
      if (unknown !== 0 || models.size !== 1 || !Number.isFinite(queries) || queries <= 0 || !Number.isFinite(failed) || failed < 0 || failed > queries) {
        day.complete = false;
        continue;
      }
      day.queries += queries;
      day.failed += failed;
    }
  }
  return [...wanted].sort().map((date) => {
    const day = byDate.get(date);
    return day?.complete && day.queries > 0
      ? { date, queries: day.queries, failed: day.failed, failure_rate: day.failed / day.queries * 100 }
      : { date, queries: 0, failed: 0, failure_rate: null };
  });
}

// A range-wide rate is only shown when every day in the window has a usable
// ratio; one day with unknown statuses would make the whole span misleading.
function failureTotals(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let failed = 0;
  let queries = 0;
  for (const row of list) {
    if (!Number.isFinite(row?.failure_rate)) return null;
    failed += row.failed;
    queries += row.queries;
  }
  return queries > 0 ? { failed, queries, failure_rate: (failed / queries) * 100 } : null;
}

function fmtPercent(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';
}

// Aggregate counts first so weekly rates are weighted by request volume.
function weeklyFailureRates(failures) {
  const weeks = new Map();
  for (const row of failures || []) {
    const start = weekStart(row.date);
    if (!start) continue;
    if (!weeks.has(start)) weeks.set(start, { queries: 0, failed: 0, complete: true });
    const total = weeks.get(start);
    if (!Number.isFinite(row.failure_rate)) total.complete = false;
    total.queries += row.queries;
    total.failed += row.failed;
  }
  return new Map([...weeks].map(([start, row]) => [start, row.complete && row.queries > 0 ? row.failed / row.queries * 100 : null]));
}

// The strip summarizes the latest complete day with request-level numbers:
// a volume-weighted mean and raw-distribution percentiles, never a median of
// daily means. Values the collector could not establish stay as "—".
function perfStrip(history) {
  const anchor = historyCompleteThrough(history);
  const days = suiteDayStats(history).filter((row) => !anchor || row.date <= anchor);
  if (!days.length) return '';
  const latest = anchor ? days.find((row) => row.date === anchor) : null;
  if (!latest) return '<p class="empty">最新完整日暂无数据。</p>';
  const previous = days.find((row) => row.date === addDays(latest.date, -1)) || null;
  const historyDays = days.length;

  // Case outcomes render in this same row; a second summary block above the
  // case list only repeated the request numbers.
  const cases = entries();
  const active = cases.filter((entry) => anchor && recentCallsForCase(entry, anchor) >= MIN_RECENT_CALLS);
  const lowVolume = cases.filter((entry) => {
    const calls = anchor ? recentCallsForCase(entry, anchor) : 0;
    return calls > 0 && calls < MIN_RECENT_CALLS;
  });
  const passed = active.filter((entry) => pointOn(entry, anchor)?.status === 'COMPLETED').length;
  const failedCases = active.filter((entry) => pointOn(entry, anchor)?.status === 'FAILED').length;

  const sameClock = sameClockComparison(history);
  const sameClockTone = !sameClock || !Number.isFinite(sameClock.change_percent)
    ? ''
    : sameClock.change_percent < 0 ? 'ok' : 'failed';
  const sameClockText = sameClock && Number.isFinite(sameClock.change_percent)
    ? `${sameClock.change_percent > 0 ? '+' : ''}${sameClock.change_percent.toFixed(1)}%`
    : '—';
  const sameClockHint = sameClock
    ? `今日 00:00–${String(sameClock.cutoff).padStart(2, '0')}:00 vs 前 ${sameClock.days} 天同时段 · 不含端侧与网络`
    : '当日采集未结束或缺少小时数据';

  return `
    <div class="stat-card">
      <div class="stat-label">最新完整日</div>
      <div class="stat-value">${esc(latest.date)}</div>
      <div class="stat-hint">${historyDays} 天历史 · 成功 ${fmtCount(latest.success_count)} / 调用 ${fmtCount(latest.calls)}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">模型请求平均耗时</div>
      <div class="stat-value">${fmtDuration(latest.duration_ms)}</div>
      <div class="stat-hint">不含端侧与网络 · ${fmtCount(latest.duration_samples)} 个成功样本</div>
      ${deltaChip(latest.duration_ms, previous?.duration_ms, { lowerIsBetter: true }) ? `<div class="stat-delta">${deltaChip(latest.duration_ms, previous?.duration_ms, { lowerIsBetter: true })}</div>` : ''}
    </div>
    <div class="stat-card">
      <div class="stat-label">模型请求耗时 <strong>P50</strong> / <strong>P95</strong> 区间</div>
      <div class="stat-value combo">${esc(p50RangeText(latest))} / ${esc(p95RangeText(latest))}</div>
      <div class="stat-hint">请求级分位 · 各模型区间 · 至少 20 个成功样本</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">模型请求失败率</div>
      <div class="stat-value ${Number.isFinite(latest.failure_rate) ? (latest.failed ? 'failed' : 'ok') : ''}">${fmtPercent(latest.failure_rate)}</div>
      <div class="stat-hint">失败 ${fmtCount(latest.failed)} / 调用 ${fmtCount(latest.calls)}${latest.unknown ? ` · 未知 ${fmtCount(latest.unknown)}` : ''}${latest.blocked ? ` · 阻塞 ${fmtCount(latest.blocked)}` : ''}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">用例模型状态</div>
      <div class="stat-value ${failedCases ? 'failed' : active.length ? 'ok' : ''}">${passed} / ${failedCases}</div>
      <div class="stat-hint">${active.length ? `近 ${RECENT_WINDOW_DAYS} 天 ≥${MIN_RECENT_CALLS} 次调用的用例` : '暂无足量调用用例'}${lowVolume.length ? ` · 低流量折叠 ${lowVolume.length} 个` : ''}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">当日同时段</div>
      <div class="stat-value ${sameClockTone}">${esc(sameClockText)}</div>
      <div class="stat-hint">${esc(sameClockHint)}</div>
    </div>
  `;
}

function newTokenTally() {
  return { sum: 0, samples: 0 };
}

function newMetricAccumulator() {
  return {
    calls: 0,
    queries: 0,
    success: 0,
    duration_sum: 0,
    duration_samples: 0,
    duration_histogram: new Map(),
    duration_histogram_complete: true,
    duration_groups: 0,
    ttft_sum: 0,
    ttft_samples: 0,
    ttft_est_sum: 0,
    ttft_est_samples: 0,
    ttft_est_histogram: new Map(),
    ttft_est_histogram_complete: true,
    ttft_filtered: 0,
    tpot_sum: 0,
    tpot_samples: 0,
    tpot_weight: 0,
    tpot_complete: true,
    tpot_est_sum: 0,
    tpot_est_samples: 0,
    tpot_est_weight: 0,
    tpot_est_complete: true,
    tpot_histogram: new Map(),
    tpot_histogram_complete: true,
    tpot_est_histogram: new Map(),
    tpot_est_histogram_complete: true,
    tpot_filtered: 0,
    p50_min: null,
    p50_max: null,
    p50_complete: true,
    p95_min: null,
    p95_max: null,
    p95_complete: true,
    input: newTokenTally(),
    output: newTokenTally(),
    total: newTokenTally(),
    failed_input: newTokenTally(),
    failed_output: newTokenTally(),
    failed_total: newTokenTally(),
  };
}

// Raw benchmark rows (and already-finalized day rows) share the same metric
// fields, so both can be folded with one accumulator.
function mergeMetricRow(acc, row) {
  const positive = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
  acc.calls += positive(row?.calls);
  acc.queries += positive(row?.queries);

  const durationSamples = positive(row?.duration_samples) || positive(row?.duration_sample_count);
  // A snapshot without success counts predates metrics_version 2; its measured
  // durations are by definition successful calls, so use them as the fallback.
  acc.success += Number.isFinite(row?.success_count)
    ? positive(row.success_count)
    : Number.isFinite(row?.success) ? positive(row.success) : durationSamples;
  let durationSum = Number.isFinite(row?.duration_sum_ms) && row.duration_sum_ms >= 0
    ? row.duration_sum_ms
    : null;
  if (durationSum === null && Number.isFinite(row?.duration_ms) && durationSamples > 0) {
    durationSum = row.duration_ms * durationSamples;
  }
  if (durationSum !== null && durationSamples > 0) {
    acc.duration_sum += durationSum;
    acc.duration_samples += durationSamples;
    acc.duration_groups += positive(row?.duration_groups) || 1;
    if (!mergeMetricHistogram(acc.duration_histogram, row?.duration_histogram, durationSamples)) {
      acc.duration_histogram_complete = false;
    }
  }

  for (const key of ['ttft', 'ttft_est']) {
    const field = key.endsWith('_est') ? `${key.slice(0, -4)}_estimated` : key;
    const valueField = `${field}_ms`;
    const sampleField = `${field}_samples`;
    const value = Number.isFinite(row?.[valueField]) ? row[valueField] : null;
    const sampleCount = positive(row?.[sampleField]) || positive(row?.[`${key}_samples`]);
    const samples = sampleCount;
    if (Number.isFinite(value) && value >= 0 && Number.isFinite(samples) && samples > 0) {
      const reportedSum = row?.[`${field}_sum_ms`];
      const sum = Number.isFinite(reportedSum) && reportedSum >= 0 ? reportedSum : value * samples;
      acc[`${key}_sum`] += sum;
      acc[`${key}_samples`] += samples;
    }
  }
  if (positive(row?.ttft_estimated_samples)) {
    mergeMetricHistogram(acc.ttft_est_histogram, row.ttft_estimated_histogram,
      row.ttft_estimated_samples) || (acc.ttft_est_histogram_complete = false);
  }
  for (const [key, field] of [['tpot', 'tpot'], ['tpot_est', 'tpot_estimated']]) {
    const samples = positive(row?.[`${field}_samples`]);
    if (!samples) continue;
    acc[`${key}_samples`] += samples;
    if (!mergeMetricHistogram(acc[`${key}_histogram`], row?.[`${field}_histogram`], samples)) {
      acc[`${key}_histogram_complete`] = false;
    }
    const duration = row?.[`${field}_decode_sum_ms`];
    const weight = row?.[`${field}_weight_tokens`];
    if (Number.isFinite(duration) && duration >= 0 && Number.isSafeInteger(weight) && weight > 0) {
      acc[`${key}_sum`] += duration;
      acc[`${key}_weight`] += weight;
    } else {
      acc[`${key}_complete`] = false;
    }
  }
  acc.ttft_filtered += positive(row?.ttft_filtered_count);
  acc.tpot_filtered += positive(row?.tpot_filtered_count);
  for (const key of ['p50', 'p95']) {
    const upper = row?.[`${key}_ms`];
    if (Number.isFinite(upper) && upper >= 0) {
      const lower = Number.isFinite(row?.[`${key}_lower_ms`]) && row[`${key}_lower_ms`] >= 0
        ? row[`${key}_lower_ms`]
        : upper;
      acc[`${key}_min`] = acc[`${key}_min`] === null ? lower : Math.min(acc[`${key}_min`], lower);
      acc[`${key}_max`] = acc[`${key}_max`] === null ? upper : Math.max(acc[`${key}_max`], upper);
    }
    if (durationSamples > 0 && !Number.isFinite(upper)) acc[`${key}_complete`] = false;
  }
  const tokenSamples = positive(row?.token_sample_count) || durationSamples;
  for (const key of ['input', 'output', 'total']) {
    const value = row?.[`${key}_tokens`];
    if (Number.isFinite(value) && value >= 0 && tokenSamples > 0) {
      acc[key].sum += value;
      acc[key].samples += tokenSamples;
    }
    const failed = row?.[`failed_${key}_tokens`];
    const failedSamples = positive(row?.failed_token_sample_count);
    if (Number.isFinite(failed) && failed >= 0 && failedSamples > 0) {
      acc[`failed_${key}`].sum += failed;
      acc[`failed_${key}`].samples += failedSamples;
    }
  }
}

function mergeMetricHistogram(bins, histogram, samples) {
  const valid = Array.isArray(histogram) && histogram.every((bucket) =>
    Array.isArray(bucket) && bucket.length === 2 && Number.isSafeInteger(bucket[0]) &&
    bucket[0] >= -1001 && bucket[0] <= 1000 && Number.isSafeInteger(bucket[1]) && bucket[1] > 0) &&
    histogram.reduce((sum, bucket) => sum + bucket[1], 0) === samples;
  if (!valid) return false;
  for (const [index, count] of histogram) bins.set(index, (bins.get(index) || 0) + count);
  return true;
}

// Each bucket covers [1.02^i, 1.02^(i+1)); its midpoint approximates the
// request-level nearest-rank percentile to within 1%. Buckets merge across days.
function tpotPercentile(histogram, samples, complete, percentile, minimumSamples = 20) {
  // Model metrics retain their threshold. Cloud timings explicitly opt in to
  // showing an observed small distribution with its sample count and warning.
  if (!complete || samples < minimumSamples) return null;
  const target = Math.ceil(samples * percentile);
  let count = 0;
  for (const [index, n] of [...histogram.entries()].sort((a, b) => a[0] - b[0])) {
    count += n;
    if (count >= target) return index === -1001 ? 0 : 1.02 ** (index + 0.5);
  }
  return null;
}

function finalizeMetricAccumulator(acc) {
  const pooledDuration = acc.duration_groups > 1 && acc.duration_histogram_complete;
  const pooledP50 = tpotPercentile(acc.duration_histogram, acc.duration_samples, pooledDuration, .5);
  const pooledP95 = tpotPercentile(acc.duration_histogram, acc.duration_samples, pooledDuration, .95);
  const result = {
    calls: acc.calls,
    queries: acc.queries,
    success_count: acc.success,
    duration_samples: acc.duration_samples,
    duration_groups: acc.duration_groups,
    duration_histogram: acc.duration_histogram_complete ? [...acc.duration_histogram.entries()] : null,
    duration_percentiles_approx: pooledP50 !== null && pooledP95 !== null,
    duration_ms: acc.duration_samples > 0 ? acc.duration_sum / acc.duration_samples : null,
    ttft_ms: acc.ttft_samples > 0 ? acc.ttft_sum / acc.ttft_samples : null,
    ttft_samples: acc.ttft_samples,
    ttft_estimated_ms: acc.ttft_est_samples > 0 ? acc.ttft_est_sum / acc.ttft_est_samples : null,
    ttft_estimated_samples: acc.ttft_est_samples,
    ttft_estimated_histogram: acc.ttft_est_histogram_complete ? [...acc.ttft_est_histogram.entries()] : null,
    ttft_estimated_p50_ms: tpotPercentile(acc.ttft_est_histogram, acc.ttft_est_samples, acc.ttft_est_histogram_complete, 0.5),
    ttft_estimated_p95_ms: tpotPercentile(acc.ttft_est_histogram, acc.ttft_est_samples, acc.ttft_est_histogram_complete, 0.95),
    ttft_filtered_count: acc.ttft_filtered,
    tpot_ms: acc.tpot_complete && acc.tpot_weight > 0 ? acc.tpot_sum / acc.tpot_weight : null,
    tpot_samples: acc.tpot_samples,
    tpot_decode_sum_ms: acc.tpot_complete && acc.tpot_weight > 0 ? acc.tpot_sum : null,
    tpot_weight_tokens: acc.tpot_weight,
    tpot_estimated_ms: acc.tpot_est_complete && acc.tpot_est_weight > 0 ? acc.tpot_est_sum / acc.tpot_est_weight : null,
    tpot_estimated_samples: acc.tpot_est_samples,
    tpot_estimated_decode_sum_ms: acc.tpot_est_complete && acc.tpot_est_weight > 0 ? acc.tpot_est_sum : null,
    tpot_estimated_weight_tokens: acc.tpot_est_weight,
    tpot_histogram: acc.tpot_histogram_complete ? [...acc.tpot_histogram.entries()] : null,
    tpot_estimated_histogram: acc.tpot_est_histogram_complete ? [...acc.tpot_est_histogram.entries()] : null,
    tpot_p50_ms: tpotPercentile(acc.tpot_histogram, acc.tpot_samples, acc.tpot_histogram_complete, 0.5),
    tpot_p95_ms: tpotPercentile(acc.tpot_histogram, acc.tpot_samples, acc.tpot_histogram_complete, 0.95),
    tpot_estimated_p50_ms: tpotPercentile(acc.tpot_est_histogram, acc.tpot_est_samples, acc.tpot_est_histogram_complete, 0.5),
    tpot_estimated_p95_ms: tpotPercentile(acc.tpot_est_histogram, acc.tpot_est_samples, acc.tpot_est_histogram_complete, 0.95),
    tpot_filtered_count: acc.tpot_filtered,
    p50_lower_ms: pooledP50 ?? (acc.p50_complete ? acc.p50_min : null),
    p50_ms: pooledP50 ?? (acc.p50_complete ? acc.p50_max : null),
    p95_lower_ms: pooledP95 ?? (acc.p95_complete ? acc.p95_min : null),
    p95_ms: pooledP95 ?? (acc.p95_complete ? acc.p95_max : null),
  };
  result.token_sample_count = acc.total.samples;
  result.failed_token_sample_count = acc.failed_total.samples;
  result.token_coverage = acc.success > 0 && acc.total.samples > 0
    ? Math.min(1, acc.total.samples / acc.success)
    : null;
  for (const key of ['input', 'output', 'total']) {
    const tally = acc[key];
    const total = tally.samples > 0 ? tally.sum : null;
    result[`${key}_tokens`] = total;
    result[`${key}_per_request`] = total !== null ? total / tally.samples : null;
    result[`${key}_per_query`] = total !== null && acc.queries > 0 ? total / acc.queries : null;
    const failed = acc[`failed_${key}`];
    result[`failed_${key}_tokens`] = failed.samples > 0 ? failed.sum : null;
  }
  return result;
}

// Older snapshots carry only per-row means. The duration sum can still be
// reconstructed exactly from mean x samples; TTFT/TPOT and tokens likewise.
// Fields the snapshot never recorded stay absent and are reported as such.
function benchmarkRowToMetric(row, point = null) {
  const positive = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
  const metric = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
  // A v2 row states its successful sample count through success_count and
  // duration_sum_ms; a null sum means no call succeeded, not a missing mean.
  const legacy = !('duration_sum_ms' in (row || {})) && !Number.isFinite(row?.success_count);
  const samples = positive(row?.duration_sample_count)
    || (legacy ? positive(row?.call_count) : 0);
  let durationSum = metric(row?.duration_sum_ms);
  // A snapshot written before rows carried their own sum can still be rebuilt
  // exactly when the point describes a single model: point.query_ms is then
  // that model's successful mean for the day.
  const soleModel = (point?.benchmark_models || []).length <= 1;
  if (durationSum === null && point && samples > 0 && (legacy || soleModel)
      && Number.isFinite(point.query_ms)) {
    durationSum = point.query_ms * samples;
  }
  return {
    calls: positive(row?.call_count),
    success_count: Number.isFinite(row?.success_count) ? positive(row.success_count) : null,
    duration_sum_ms: durationSum,
    duration_samples: samples,
    duration_histogram: row?.duration_histogram ?? (soleModel ? point?.duration_histogram : null),
    ttft_ms: metric(row?.ttft_avg_ms),
    ttft_samples: positive(row?.ttft_sample_count),
    ttft_sum_ms: metric(row?.ttft_sum_ms),
    ttft_estimated_ms: metric(row?.ttft_estimated_avg_ms),
    ttft_estimated_samples: positive(row?.ttft_estimated_sample_count),
    ttft_estimated_sum_ms: metric(row?.ttft_estimated_sum_ms),
    ttft_estimated_histogram: row?.ttft_estimated_histogram,
    ttft_filtered_count: positive(row?.ttft_filtered_count),
    tpot_ms: metric(row?.tpot_avg_ms),
    tpot_samples: positive(row?.tpot_sample_count),
    tpot_decode_sum_ms: metric(row?.tpot_decode_sum_ms),
    tpot_weight_tokens: positive(row?.tpot_weight_tokens),
    tpot_estimated_ms: metric(row?.tpot_estimated_avg_ms),
    tpot_estimated_samples: positive(row?.tpot_estimated_sample_count),
    tpot_estimated_decode_sum_ms: metric(row?.tpot_estimated_decode_sum_ms),
    tpot_estimated_weight_tokens: positive(row?.tpot_estimated_weight_tokens),
    tpot_histogram: row?.tpot_histogram,
    tpot_estimated_histogram: row?.tpot_estimated_histogram,
    tpot_filtered_count: positive(row?.tpot_filtered_count),
    p50_ms: metric(row?.duration_p50_ms ?? point?.duration_p50_ms),
    p95_ms: metric(row?.duration_p95_ms ?? point?.duration_p95_ms),
    input_tokens: metric(row?.input_tokens),
    output_tokens: metric(row?.output_tokens),
    total_tokens: metric(row?.total_tokens),
    token_sample_count: positive(row?.token_sample_count),
    failed_input_tokens: metric(row?.failed_input_tokens),
    failed_output_tokens: metric(row?.failed_output_tokens),
    failed_total_tokens: metric(row?.failed_total_tokens),
    failed_token_sample_count: positive(row?.failed_token_sample_count),
  };
}

function modelSeries(history, model) {
  const name = String(model || '').trim();
  if (!name) return [];
  const byDate = new Map();
  for (const entry of Object.values(history?.cases || {})) {
    for (const point of entry?.points || []) {
      const date = String(point?.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const matched = (point?.benchmark_models || []).filter((row) => benchmarkModelName(row) === name);
      if (!matched.length) continue;
      if (!byDate.has(date)) byDate.set(date, { acc: newMetricAccumulator(), version: null });
      const slot = byDate.get(date);
      for (const row of matched) mergeMetricRow(slot.acc, benchmarkRowToMetric(row, point));
      // Count the day's questions once per model, not once per model row.
      slot.acc.queries += questionCount(point);
      // Keep the freshest contributing point's provenance so the daily table
      // can attribute a day to the run / commit that produced it.
      const candidate = {
        finished_at: String(point?.finished_at || ''),
        run_id: String(point?.run_id || ''),
        commit: String(point?.commit || ''),
      };
      if (!slot.version || candidate.finished_at >= slot.version.finished_at) slot.version = candidate;
    }
  }
  return [...byDate.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, slot]) => ({
      date,
      partial: date === historyPartialDay(history),
      run_id: slot.version?.run_id || '',
      commit: slot.version?.commit || '',
      ...finalizeMetricAccumulator(slot.acc),
    }));
}

function weekStart(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return null;
  return new Date(ms - ((new Date(ms).getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
}

function addDays(date, days) {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms + days * 86400000).toISOString().slice(0, 10) : date;
}

function weekSeries(days) {
  const groups = new Map();
  for (const day of days || []) {
    const start = weekStart(day?.date);
    if (!start) continue;
    if (!groups.has(start)) groups.set(start, newMetricAccumulator());
    mergeMetricRow(groups.get(start), day);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([start, acc]) => {
      const end = addDays(start, 6);
      return {
        week_start: start,
        week_end: end,
        week_label: `${start} ~ ${end}`,
        ...finalizeMetricAccumulator(acc),
      };
    });
}

// The range control scopes every card below it: keep only rows inside the
// trailing calendar window ending at the latest data date.
function inRange(days, rangeDays, endDate = null) {
  const rows = Array.isArray(days) ? days : [];
  const span = Number(rangeDays);
  if (!Number.isFinite(span) || span <= 0 || !rows.length) return rows;
  const end = endDate || rows[rows.length - 1].date;
  const start = addDays(end, -(span - 1));
  return rows.filter((row) => row.date >= start && row.date <= end);
}

// A single-day window reads better without repeating the same date.
function spanLabel(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return '暂无数据';
  const first = list[0].date;
  const last = list[list.length - 1].date;
  return first === last ? `${first} · 1 天` : `${first} 至 ${last} · ${list.length} 天`;
}

function latestModelDate(history) {
  let latest = '';
  for (const name of benchmarkModelNames(history)) {
    const date = modelSeries(history, name).at(-1)?.date || '';
    if (date > latest) latest = date;
  }
  return latest;
}

function busiestModel(history, names = benchmarkModelNames(history)) {
  const anchor = historyCompleteThrough(history) || latestModelDate(history);
  const series = names.map(name => ({ name, days: modelSeries(history, name) }));
  // Old physical model identifiers can retain a large seven-day volume after
  // routing changes. Prefer models with observations on the current anchor.
  const active = series.filter(({ days }) => days.some(day => day.date >= anchor && day.calls > 0));
  const candidates = active.length ? active : series;
  let best = candidates[0]?.name || null;
  let bestCalls = -1;
  for (const { name, days } of candidates) {
    const calls = recentCallsForDays(days, anchor);
    if (calls > bestCalls) {
      best = name;
      bestCalls = calls;
    }
  }
  return best;
}

// SVG charts scale their whole viewBox, labels included. On a phone a fixed
// 1000-unit chart squeezes axis text into a few pixels, so size the viewBox to
// the width the card will really have and keep a 1:1 user-unit/px scale.
function chartSize(baseWidth, baseHeight, { columns = 1, hostId = 'model-trends' } = {}) {
  const host = typeof document !== 'undefined' ? document.getElementById(hostId) : null;
  const available = host && host.clientWidth > 0 ? host.clientWidth : 0;
  if (!available) return { width: baseWidth, height: baseHeight };
  const stacked = typeof window !== 'undefined' && window.innerWidth <= 860;
  const count = stacked ? 1 : columns;
  const perCard = count > 1 ? (available - 12) / 2 : available;
  const width = Math.max(260, Math.round(perCard - 26));
  const height = Math.max(baseHeight, Math.round((width * baseHeight) / baseWidth));
  return { width, height };
}

// Call volume and question failures are one "how much ran, how much broke"
// view: calls use the left count axis while the failure rate (all benchmark
// requests for the selected model) uses the right percentage axis.
function volumeTrendChart(days, failures, visibility = {}) {
  const rows = Array.isArray(days) ? days : [];
  const failureByDate = new Map(
    (Array.isArray(failures) ? failures : [])
      .map((row) => [row?.date, row])
      .filter(([date]) => Boolean(date)),
  );
  const isVisible = (key) => visibility?.[key] !== false;
  const series = [
    {
      key: 'calls',
      label: '调用数',
      layer: 'calls',
      values: rows.map((row) => (Number.isFinite(row?.calls) ? row.calls : null)),
      format: fmtCount,
      axis: 'left',
    },
    {
      key: 'failure',
      label: '模型请求失败率',
      layer: 'failure',
      values: rows.map((row) => {
        const rate = failureByDate.get(row?.date)?.failure_rate;
        return Number.isFinite(rate) ? rate : null;
      }),
      format: fmtPercent,
      axis: 'right',
    },
  ];
  const legend = series
    .map((item) => {
      const active = isVisible(item.key);
      return `<button class="legend-toggle volume-toggle${active ? '' : ' off'}" type="button" data-volume-layer="${item.key}" aria-pressed="${active}">
        <i class="legend-line ${item.layer}"></i><span>${esc(item.label)}</span>
      </button>`;
    })
    .join('');
  const head = `<div class="trend-head"><h3>调用数与模型请求失败率</h3><div class="trend-legend">${legend}</div></div>`;
  if (!rows.length || series.every((item) => item.values.every((value) => value === null))) {
    return `<div class="trend-card wide">${head}<p class="empty">暂无数据</p></div>`;
  }

  const { width, height } = chartSize(1000, 220);
  const leftValues = series[0].values.filter((value) => value !== null);
  const rightValues = series[1].values.filter((value) => value !== null);
  const hasLeft = leftValues.length > 0;
  const hasRight = rightValues.length > 0;
  const pad = { left: 52, right: hasRight ? 46 : 18, top: 14, bottom: 30 };
  const innerWidth = width - pad.left - pad.right;
  const innerHeight = height - pad.top - pad.bottom;
  const leftMax = niceMax(hasLeft ? Math.max(...leftValues) : 1);
  const rightMax = Math.min(100, niceMax(hasRight ? Math.max(...rightValues, 10) : 10));
  const x = (index) =>
    rows.length === 1 ? pad.left + innerWidth / 2 : pad.left + (index * innerWidth) / (rows.length - 1);
  const yLeft = (value) => pad.top + innerHeight - (Math.max(0, value) / leftMax) * innerHeight;
  const yRight = (value) => pad.top + innerHeight - (Math.max(0, value) / rightMax) * innerHeight;
  const ticks = 4;

  const grid = Array.from({ length: ticks + 1 }, (_, index) => {
    const fraction = index / ticks;
    const yy = pad.top + innerHeight - fraction * innerHeight;
    const leftLabel = hasLeft
      ? `<text class="axis-text" x="${pad.left - 8}" y="${yy + 3}" text-anchor="end">${esc(fmtCount(Math.round(leftMax * fraction)))}</text>`
      : '';
    const rightLabel = hasRight
      ? `<text class="axis-text axis-right" x="${width - pad.right + 8}" y="${yy + 3}">${esc(`${Math.round(rightMax * fraction)}%`)}</text>`
      : '';
    return `<line class="grid-line" x1="${pad.left}" y1="${yy}" x2="${width - pad.right}" y2="${yy}" />${leftLabel}${rightLabel}`;
  }).join('');

  const layers = series
    .map((item) => {
      const active = isVisible(item.key);
      const scale = item.axis === 'right' ? yRight : yLeft;
      let path = '';
      let open = false;
      item.values.forEach((value, index) => {
        if (value === null) {
          open = false;
          return;
        }
        path += `${open ? 'L' : 'M'}${x(index).toFixed(1)},${scale(value).toFixed(1)}`;
        open = true;
      });
      const dots = item.values
        .map((value, index) => {
          if (value === null) return '';
          const cx = x(index);
          const cy = scale(value);
          const label = pointLabel(cx, cy, value, item.values[index - 1], {
            format: item.format,
            below: item.axis === 'right',
            lowerIsBetter: item.key === 'failure',
            colorDirection: item.key !== 'failure',
          });
          return `<circle class="trend-dot" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="2.5">
            <title>${esc(`${rows[index]?.date || ''} · ${item.label} ${item.format(value)}`)}</title>
          </circle>${label}`;
        })
        .join('');
      return `<g class="volume-layer ${item.layer}${active ? '' : ' is-hidden'}" data-layer="${item.key}">
        ${path ? `<path class="trend-series" d="${path}" />` : ''}${dots}
      </g>`;
    })
    .join('');

  const labelIndexes = new Set([0, rows.length - 1, Math.floor((rows.length - 1) / 2)]);
  const xLabels = [...labelIndexes]
    .filter((index) => index >= 0 && index < rows.length)
    .sort((a, b) => a - b)
    .map((index) => {
      const date = String(rows[index]?.date || '');
      return `<text class="axis-text" x="${x(index)}" y="${height - 8}" text-anchor="middle">${esc(date.slice(5))}</text>`;
    })
    .join('');

  const anyVisible = series.some((item) => isVisible(item.key));
  const visible = series.filter((item) => isVisible(item.key));
  const zoneWidth = rows.length > 1 ? innerWidth / (rows.length - 1) : innerWidth;
  const zones = visible.length
    ? rows
        .map((row, index) => {
          if (!visible.some((item) => item.values[index] !== null)) return '';
          const cx = x(index);
          const left = Math.max(pad.left, cx - zoneWidth / 2);
          const right = Math.min(width - pad.right, cx + zoneWidth / 2);
          const tip = [String(row?.date || '')];
          for (const item of visible) {
            const value = item.values[index];
            if (value === null) {
              tip.push(`— · ${item.label}`);
              continue;
            }
            if (item.key === 'failure') {
              const detail = failureByDate.get(row?.date);
              const counts =
                detail && Number.isFinite(detail.failed)
                  ? `（失败 ${fmtCount(detail.failed)} / 请求 ${fmtCount(detail.queries)}${
                      detail.blocked ? ` · 阻塞 ${fmtCount(detail.blocked)}` : ''
                    }）`
                  : '';
              tip.push(`${item.format(value)} · ${item.label}${counts}`);
            } else {
              tip.push(`${item.format(value)} · ${item.label}`);
            }
          }
          return `<rect class="hover-zone" data-date="${esc(row.date)}" x="${left.toFixed(1)}" y="${pad.top}" width="${(right - left).toFixed(1)}" height="${innerHeight}" data-tip="${esc(tip.join('\n'))}" data-x="${cx.toFixed(1)}" />`;
        })
        .join('')
    : '';

  return `<div class="trend-card wide">${head}<svg class="trend-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="调用数与模型请求失败率趋势">
    ${grid}
    <line class="axis-line" x1="${pad.left}" y1="${pad.top + innerHeight}" x2="${width - pad.right}" y2="${pad.top + innerHeight}" />
    ${layers}
    <text class="trend-all-hidden${anyVisible ? ' is-hidden' : ''}" x="${width / 2}" y="${height / 2}" text-anchor="middle">已隐藏全部曲线</text>
    ${xLabels}
    <line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + innerHeight}" hidden />
    ${zones}
  </svg><p class="chart-note">调用数使用左侧计数轴，模型请求失败率使用右侧百分比轴（所选模型的请求）。</p></div>`;
}

// A merged row joins several models, so its P50/P95 are ranges: the lowest and
// highest request-level percentile among contributing models. A single day
// with one model collapses to one number.
function percentileRangeText(row, key) {
  const upper = row?.[`${key}_ms`];
  if (!Number.isFinite(upper)) return '—';
  const lower = Number.isFinite(row?.[`${key}_lower_ms`]) ? row[`${key}_lower_ms`] : upper;
  return lower === upper ? `${row?.duration_percentiles_approx ? '≈' : ''}${fmtDuration(upper)}` : `${fmtDuration(lower)} – ${fmtDuration(upper)}`;
}

function p50RangeText(row) {
  return percentileRangeText(row, 'p50');
}

function p95RangeText(row) {
  return percentileRangeText(row, 'p95');
}

// TTFT and P95 are both milliseconds on the left axis. TPOT joins the same
// TTFT and gateway latency percentiles share a time axis.
function latencyTrendChart(points, visibility = {}) {
  const rows = Array.isArray(points) ? points : [];
  const isVisible = (key) => visibility?.[key] !== false;
  const series = (key) => rows.map((row) => (Number.isFinite(row?.[key]) ? row[key] : null));
  const mean = series('duration_ms');
  const upper = series('p95_ms');
  const lower = rows.map((row) => {
    if (!Number.isFinite(row?.p95_ms)) return null;
    return Number.isFinite(row?.p95_lower_ms) ? row.p95_lower_ms : row.p95_ms;
  });
  const p50Upper = series('p50_ms');
  const p50Lower = rows.map((row) => {
    if (!Number.isFinite(row?.p50_ms)) return null;
    return Number.isFinite(row?.p50_lower_ms) ? row.p50_lower_ms : row.p50_ms;
  });
  // Multiple model groups can provide only a range, not a pooled percentile.
  // Plot a single point only when its bounds agree; the tooltip keeps the range.
  const p50 = p50Upper.map((value, index) => value !== null && value === p50Lower[index] ? value : null);
  const p95 = upper.map((value, index) => value !== null && value === lower[index] ? value : null);
  const leftUsable = [...mean, ...p50Upper, ...upper].filter((value) => value !== null);
  const usable = leftUsable;

  const legend = [
    { key: 'duration', label: '模型请求平均耗时', style: 'ttft' },
    { key: 'p50', label: 'P50', style: 'p50' },
    { key: 'p95', label: 'P95', style: 'p95' },
  ]
    .map((item) => {
      const active = isVisible(item.key);
      return `<button class="legend-toggle latency-toggle${active ? '' : ' off'}" type="button" data-latency-layer="${item.key}" aria-pressed="${active}">
        <i class="legend-line ${item.style}"></i><span>${item.label}</span>
      </button>`;
    })
    .join('');
  const head = `<div class="trend-head"><h3>模型请求耗时（s）</h3><div class="trend-legend">${legend}</div></div>`;
  if (!usable.length) return '';

  const { width, height } = chartSize(1000, 220);
  const pad = { left: 58, right: 18, top: 14, bottom: 30 };
  const innerWidth = width - pad.left - pad.right;
  const innerHeight = height - pad.top - pad.bottom;
  const max = niceMax(leftUsable.length ? Math.max(...leftUsable) : 1);
  const x = (index) =>
    rows.length === 1 ? pad.left + innerWidth / 2 : pad.left + (index * innerWidth) / (rows.length - 1);
  const y = (value) => pad.top + innerHeight - (Math.max(0, value) / max) * innerHeight;
  const ticks = 4;

  const grid = Array.from({ length: ticks + 1 }, (_, index) => {
    const fraction = index / ticks;
    const yy = pad.top + innerHeight - fraction * innerHeight;
    const leftLabel = leftUsable.length
      ? `<text class="axis-text" x="${pad.left - 8}" y="${yy + 3}" text-anchor="end">${esc(fmtAxis(max * fraction))}</text>`
      : '';
    return `<line class="grid-line" x1="${pad.left}" y1="${yy}" x2="${width - pad.right}" y2="${yy}" />${leftLabel}`;
  }).join('');

  const linePath = (values, scale = y) => {
    let path = '';
    let open = false;
    values.forEach((value, index) => {
      if (value === null) {
        open = false;
        return;
      }
      path += `${open ? 'L' : 'M'}${x(index).toFixed(1)},${scale(value).toFixed(1)}`;
      open = true;
    });
    return path;
  };

  const layer = (key, values, extraClass, dots = true, scale = y, pointOpts = null) => {
    const paths = linePath(values, scale);
    const marks = dots
      ? values
          .map((value, index) => {
            if (value === null) return '';
            const label = pointOpts
              ? pointLabel(x(index), scale(value), value, values[index - 1], pointOpts)
              : '';
            return `<circle class="trend-dot" cx="${x(index).toFixed(1)}" cy="${scale(value).toFixed(1)}" r="3" />${label}`;
          })
          .join('')
      : '';
    return `<g class="latency-layer ${extraClass}${isVisible(key) ? '' : ' is-hidden'}">
      ${paths ? `<path class="trend-series" d="${paths}" />` : ''}${marks}
    </g>`;
  };

  const intervalLayer = (key, lows, highs, style) => {
    const marks = highs.map((high, index) => {
      const low = lows[index];
      if (high === null || low === null || low >= high) return '';
      return `<line class="trend-series" x1="${x(index).toFixed(1)}" x2="${x(index).toFixed(1)}" y1="${y(low).toFixed(1)}" y2="${y(high).toFixed(1)}"><title>${esc(`${rows[index]?.date || ''} · ${key.toUpperCase()} ${fmtDuration(low)} – ${fmtDuration(high)}`)}</title></line>`;
    }).join('');
    return `<g class="latency-layer ${style}${isVisible(key) ? '' : ' is-hidden'}">${marks}</g>`;
  };

  const labelIndexes = new Set([0, rows.length - 1, Math.floor((rows.length - 1) / 2)]);
  const xLabels = [...labelIndexes]
    .filter((index) => index >= 0 && index < rows.length)
    .sort((a, b) => a - b)
    .map((index) => {
      const date = String(rows[index]?.date || '');
      return `<text class="axis-text" x="${x(index)}" y="${height - 8}" text-anchor="middle">${esc(date.slice(5))}</text>`;
    })
    .join('');

  const zoneWidth = rows.length > 1 ? innerWidth / (rows.length - 1) : innerWidth;
  const zones = rows
    .map((row, index) => {
      const lines = [String(row?.date || '') + (row?.partial ? ' · 部分日' : '')];
      if (isVisible('duration') && mean[index] !== null) lines.push(`${fmtDuration(mean[index])} · 模型请求平均耗时`);
      if (isVisible('p50') && p50Upper[index] !== null) lines.push(`${p50RangeText(row)} · P50`);
      if (isVisible('p95') && upper[index] !== null) lines.push(`${p95RangeText(row)} · P95`);
      if (lines.length === 1) return '';
      const cx = x(index);
      const left = Math.max(pad.left, cx - zoneWidth / 2);
      const right = Math.min(width - pad.right, cx + zoneWidth / 2);
      return `<rect class="hover-zone" data-date="${esc(row.date)}" x="${left.toFixed(1)}" y="${pad.top}" width="${(right - left).toFixed(1)}" height="${innerHeight}" data-tip="${esc(lines.join('\n'))}" data-x="${cx.toFixed(1)}" />`;
    })
    .join('');

  return `<div class="trend-card wide">${head}<svg class="trend-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="模型请求平均耗时及 P50 / P95 趋势">
    ${grid}
    <line class="axis-line" x1="${pad.left}" y1="${pad.top + innerHeight}" x2="${width - pad.right}" y2="${pad.top + innerHeight}" />
    ${layer('duration', mean, 'ttft', true, y, { format: fmtDuration, lowerIsBetter: true })}
    ${layer('p50', p50, 'p50-upper', true, y, { format: fmtDuration, lowerIsBetter: true, below: true })}
    ${intervalLayer('p50', p50Lower, p50Upper, 'p50-upper')}
    ${layer('p95', p95, 'p95-upper', true, y, { format: fmtDuration, lowerIsBetter: true })}
    ${intervalLayer('p95', lower, upper, 'p95-upper')}
    ${xLabels}
    <line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + innerHeight}" hidden />
    ${zones}
  </svg><p class="chart-note">平均耗时按成功调用量加权，不含端侧与网络；P50/P95 至少 20 个成功样本。可合并分布时显示分桶近似值；只有来源区间时显示竖线范围，不将范围冒充单值。</p></div>`;
}

function ttftTrendChart(points, visibility = {}, { columns = 1 } = {}) {
  const rows = Array.isArray(points) ? points : [];
  const defs = [
    ['ttft_est', '均值', 'ttft_estimated_ms', 'tpot-est', {}],
    ['ttft_est_p50', 'P50 区间', 'ttft_estimated_p50_ms', 'tpot-est-p50', { below: true }],
    ['ttft_est_p95', 'P95 区间', 'ttft_estimated_p95_ms', 'tpot-est-p95', {}],
  ];
  const visible = key => visibility[key] !== false;
  const legend = defs.map(([key, label, , style]) => `<button class="legend-toggle latency-toggle${visible(key) ? '' : ' off'}" type="button" data-latency-layer="${key}" aria-pressed="${visible(key)}"><i class="legend-line ${style}"></i><span>${label}</span></button>`).join('');
  const head = `<div class="trend-head"><h3>模型 TTFT（s）</h3><div class="trend-legend">${legend}</div></div>`;
  const values = defs.flatMap(([, , field]) => rows.map(row => row[field]).filter(v => Number.isFinite(v) && v >= 0));
  const cardClass = columns > 1 ? '' : ' wide';
  if (!values.length) return '';
  const {width, height} = chartSize(1000, 220, { columns });
  const pad = {left:58, right:18, top:14, bottom:30};
  const iw = width - pad.left - pad.right, ih = height - pad.top - pad.bottom;
  const max = niceMax(Math.max(...values));
  const x = index => rows.length === 1 ? pad.left + iw / 2 : pad.left + index * iw / (rows.length - 1);
  const y = value => pad.top + ih - value / max * ih;
  const grid = Array.from({length:5}, (_, i) => { const yy = pad.top + ih - i * ih / 4;
    return `<line class="grid-line" x1="${pad.left}" y1="${yy}" x2="${width-pad.right}" y2="${yy}" /><text class="axis-text" x="${pad.left-8}" y="${yy+3}" text-anchor="end">${esc(fmtAxis(max*i/4))}</text>`; }).join('');
  const layers = defs.map(([key, , field, style, pointOpts = {}]) => {
    let path = '', open = false;
    const dots = rows.map((row, i) => { const value = row[field];
      if (!Number.isFinite(value) || value < 0) { open = false; return ''; }
      path += `${open ? 'L' : 'M'}${x(i).toFixed(1)},${y(value).toFixed(1)}`; open = true;
      // Half-width cards only label the mean and P95: P50 sits next to the
      // mean and its labels would collide with it.
      const label = columns > 1 && key.endsWith('_p50')
        ? ''
        : pointLabel(x(i), y(value), value, rows[i - 1]?.[field], { format: fmtDuration, lowerIsBetter: true, ...pointOpts });
      return `<circle class="trend-dot" cx="${x(i).toFixed(1)}" cy="${y(value).toFixed(1)}" r="3" />${label}`;
    }).join('');
    return `<g class="latency-layer ${style}${visible(key) ? '' : ' is-hidden'}">${path ? `<path class="trend-series" d="${path}" />` : ''}${dots}</g>`;
  }).join('');
  const labels = [...new Set([0, rows.length - 1, Math.floor((rows.length-1)/2)])].filter(i => i >= 0 && i < rows.length).sort((a,b)=>a-b).map(i => `<text class="axis-text" x="${x(i)}" y="${height-8}" text-anchor="middle">${esc(String(rows[i]?.date || '').slice(5))}</text>`).join('');
  const zoneWidth = rows.length > 1 ? iw / (rows.length-1) : iw;
  const zones = rows.map((row,i) => {
    const lines = [String(row.date || '') + (row.partial ? ' · 部分日' : '')];
    for (const [key,label,field] of defs) if (visible(key) && Number.isFinite(row[field])) lines.push(`TTFT ${label} ${fmtDuration(row[field])}`);
    if (lines.length === 1) return '';
    const cx=x(i), left=Math.max(pad.left,cx-zoneWidth/2), right=Math.min(width-pad.right,cx+zoneWidth/2);
    return `<rect class="hover-zone" data-date="${esc(row.date)}" x="${left.toFixed(1)}" y="${pad.top}" width="${(right-left).toFixed(1)}" height="${ih}" data-tip="${esc(lines.join('\n'))}" data-x="${cx.toFixed(1)}" />`;
  }).join('');
  return `<div class="trend-card${cardClass}">${head}<svg class="trend-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="TTFT 请求级均值与 P50 P95 趋势">${grid}<line class="axis-line" x1="${pad.left}" y1="${pad.top+ih}" x2="${width-pad.right}" y2="${pad.top+ih}" />${layers}${labels}<line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top+ih}" hidden />${zones}</svg><p class="chart-note">均值按请求数加权；P50/P95 为请求级分位（分桶近似，每类至少 20 个样本）。</p></div>`;
}

function tpotTrendChart(points, visibility = {}, { columns = 1 } = {}) {
  const rows = Array.isArray(points) ? points : [];
  const defs = [
    ['tpot_est', '均值', 'tpot_estimated_ms', 'tpot-est', {}],
    ['tpot_est_p50', 'P50 区间', 'tpot_estimated_p50_ms', 'tpot-est-p50', { below: true }],
    ['tpot_est_p95', 'P95 区间', 'tpot_estimated_p95_ms', 'tpot-est-p95', {}],
  ];
  const visible = key => visibility[key] !== false;
  const legend = defs.map(([key, label, , style]) => `<button class="legend-toggle latency-toggle${visible(key) ? '' : ' off'}" type="button" data-latency-layer="${key}" aria-pressed="${visible(key)}"><i class="legend-line ${style}"></i><span>${label}</span></button>`).join('');
  const head = `<div class="trend-head"><h3>模型 TPOT（ms/token）</h3><div class="trend-legend">${legend}</div></div>`;
  const values = defs.flatMap(([, , field]) => rows.map(row => row[field]).filter(v => Number.isFinite(v) && v >= 0));
  const cardClass = columns > 1 ? '' : ' wide';
  if (!values.length) return '';
  const {width, height} = chartSize(1000, 220, { columns });
  const pad = {left:58, right:18, top:14, bottom:30};
  const iw = width - pad.left - pad.right, ih = height - pad.top - pad.bottom;
  const max = niceMax(Math.max(...values));
  const x = index => rows.length === 1 ? pad.left + iw / 2 : pad.left + index * iw / (rows.length - 1);
  const y = value => pad.top + ih - value / max * ih;
  const grid = Array.from({length:5}, (_, i) => { const yy = pad.top + ih - i * ih / 4;
    return `<line class="grid-line" x1="${pad.left}" y1="${yy}" x2="${width-pad.right}" y2="${yy}" /><text class="axis-text" x="${pad.left-8}" y="${yy+3}" text-anchor="end">${esc(String(Math.round(max*i/4*10)/10))}</text>`; }).join('');
  const layers = defs.map(([key, , field, style, pointOpts = {}]) => {
    let path = '', open = false;
    const dots = rows.map((row, i) => { const value = row[field];
      if (!Number.isFinite(value) || value < 0) { open = false; return ''; }
      path += `${open ? 'L' : 'M'}${x(i).toFixed(1)},${y(value).toFixed(1)}`; open = true;
      // Half-width cards only label the mean and P95: P50 sits next to the
      // mean and its labels would collide with it.
      const label = columns > 1 && key.endsWith('_p50')
        ? ''
        : pointLabel(x(i), y(value), value, rows[i - 1]?.[field], { format: fmtTpotBare, lowerIsBetter: true, ...pointOpts });
      return `<circle class="trend-dot" cx="${x(i).toFixed(1)}" cy="${y(value).toFixed(1)}" r="3" />${label}`;
    }).join('');
    return `<g class="latency-layer ${style}${visible(key) ? '' : ' is-hidden'}">${path ? `<path class="trend-series" d="${path}" />` : ''}${dots}</g>`;
  }).join('');
  const labels = [...new Set([0, rows.length - 1, Math.floor((rows.length-1)/2)])].filter(i => i >= 0 && i < rows.length).sort((a,b)=>a-b).map(i => `<text class="axis-text" x="${x(i)}" y="${height-8}" text-anchor="middle">${esc(String(rows[i]?.date || '').slice(5))}</text>`).join('');
  const zoneWidth = rows.length > 1 ? iw / (rows.length-1) : iw;
  const zones = rows.map((row,i) => {
    const lines = [String(row.date || '') + (row.partial ? ' · 部分日' : '')];
    for (const [key,label,field] of defs) if (visible(key) && Number.isFinite(row[field])) lines.push(`TPOT ${label} ${fmtTpot(row[field])}`);
    if (lines.length === 1) return '';
    const cx=x(i), left=Math.max(pad.left,cx-zoneWidth/2), right=Math.min(width-pad.right,cx+zoneWidth/2);
    return `<rect class="hover-zone" data-date="${esc(row.date)}" x="${left.toFixed(1)}" y="${pad.top}" width="${(right-left).toFixed(1)}" height="${ih}" data-tip="${esc(lines.join('\n'))}" data-x="${cx.toFixed(1)}" />`;
  }).join('');
  return `<div class="trend-card${cardClass}">${head}<svg class="trend-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="TPOT 加权均值与请求级 P50 P95 趋势">${grid}<line class="axis-line" x1="${pad.left}" y1="${pad.top+ih}" x2="${width-pad.right}" y2="${pad.top+ih}" />${layers}${labels}<line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top+ih}" hidden />${zones}</svg><p class="chart-note">均值按输出 Token 数减一加权；P50/P95 为请求级分位（分桶近似，每类至少 20 个样本）。</p></div>`;
}

function tokenTrendChart(points, visibility = {}, unit = 'query') {
  const rows = Array.isArray(points) ? points : [];
  const definitions = [
    { key: 'input_total', field: 'input', label: '输入 Token', layer: 'input', below: false },
    { key: 'output_total', field: 'output', label: '输出 Token', layer: 'output', below: true },
    { key: 'total_total', field: 'total', label: '总 Token', layer: 'total', below: true },
  ];
  const isVisible = (key) => visibility?.[key] !== false;
  const valuesFor = (field) =>
    rows.map((row) => (Number.isFinite(row?.[`${field}_tokens`]) ? row[`${field}_tokens`] : null));
  const series = definitions.map((definition) => ({
    ...definition,
    values: valuesFor(definition.field),
  }));
  const allValues = series.flatMap((item) => item.values).filter((value) => value !== null);

  const legend = series
    .map((item) => {
      const active = isVisible(item.key);
      return `<button class="legend-toggle${active ? '' : ' off'}" type="button" data-trend-layer="${item.key}" aria-pressed="${active}">
        <i class="legend-swatch ${item.layer}"></i><span>${esc(item.label)}</span>
      </button>`;
    })
    .join('');
  const head = `<div class="trend-head"><h3>当日累计 Token</h3>
    <div class="trend-tools">
      <div class="trend-legend">${legend}</div>
    </div></div>`;
  if (!allValues.length) return '';

  const { width, height } = chartSize(1000, 220);
  const pad = { left: 58, right: 18, top: 14, bottom: 30 };
  const innerWidth = width - pad.left - pad.right;
  const innerHeight = height - pad.top - pad.bottom;
  const max = niceMax(Math.max(...allValues, 1));
  const x = (index) =>
    rows.length === 1 ? pad.left + innerWidth / 2 : pad.left + (index * innerWidth) / (rows.length - 1);
  const y = (value) => pad.top + innerHeight - (Math.max(0, value) / max) * innerHeight;
  const ticks = 4;

  const grid = Array.from({ length: ticks + 1 }, (_, index) => {
    const value = (max / ticks) * index;
    const yy = y(value);
    return `<line class="grid-line" x1="${pad.left}" y1="${yy}" x2="${width - pad.right}" y2="${yy}" />
      <text class="axis-text" x="${pad.left - 8}" y="${yy + 3}" text-anchor="end">${esc(fmtTokenCompact(Math.round(value)))}</text>`;
  }).join('');

  const layers = series
    .map((item) => {
      const active = isVisible(item.key);
      let path = '';
      let open = false;
      item.values.forEach((value, index) => {
        if (value === null) {
          open = false;
          return;
        }
        path += `${open ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
        open = true;
      });
      const dots = item.values
        .map((value, index) => {
          if (value === null) return '';
          const label = pointLabel(x(index), y(value), value, item.values[index - 1], { format: fmtTokenCompact, below: item.below, colorDirection: true });
          return `<circle class="trend-dot" cx="${x(index).toFixed(1)}" cy="${y(value).toFixed(1)}" r="2.5">
            <title>${esc(`${rows[index]?.date || ''} · ${item.label} ${fmtTokenCompact(value)}`)}</title>
          </circle>${label}`;
        })
        .join('');
      return `<g class="trend-layer ${item.layer}${active ? '' : ' is-hidden'}" data-layer="${item.key}">
        ${path ? `<path class="trend-series" d="${path}" />` : ''}${dots}
      </g>`;
    })
    .join('');

  const labelIndexes = new Set([0, rows.length - 1, Math.floor((rows.length - 1) / 2)]);
  const xLabels = [...labelIndexes]
    .filter((index) => index >= 0 && index < rows.length)
    .sort((a, b) => a - b)
    .map((index) => {
      const date = String(rows[index]?.date || '');
      return `<text class="axis-text" x="${x(index)}" y="${height - 8}" text-anchor="middle">${esc(date.slice(5))}</text>`;
    })
    .join('');

  const anyVisible = series.some((item) => isVisible(item.key));
  const visible = series.filter((item) => isVisible(item.key));
  const zoneWidth = rows.length > 1 ? innerWidth / (rows.length - 1) : innerWidth;
  const zones = visible.length
    ? rows
        .map((row, index) => {
          if (!visible.some((item) => item.values[index] !== null)) return '';
          const cx = x(index);
          const left = Math.max(pad.left, cx - zoneWidth / 2);
          const right = Math.min(width - pad.right, cx + zoneWidth / 2);
          const tip = [
            String(row?.date || ''),
            ...visible.map(
              (item) => `${item.values[index] === null ? '—' : fmtTokenCompact(item.values[index])} · ${item.label}`,
            ),
          ].join('\n');
          return `<rect class="hover-zone" data-date="${esc(row.date)}" x="${left.toFixed(1)}" y="${pad.top}" width="${(right - left).toFixed(1)}" height="${innerHeight}" data-tip="${esc(tip)}" data-x="${cx.toFixed(1)}" />`;
        })
        .join('')
    : '';

  return `<div class="trend-card wide">${head}<svg class="trend-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="每次请求 Token 趋势">
    ${grid}
    <line class="axis-line" x1="${pad.left}" y1="${pad.top + innerHeight}" x2="${width - pad.right}" y2="${pad.top + innerHeight}" />
    ${layers}
    <text class="trend-all-hidden${anyVisible ? ' is-hidden' : ''}" id="token-all-hidden" x="${width / 2}" y="${height / 2}" text-anchor="middle">已隐藏全部曲线</text>
    ${xLabels}
    <line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + innerHeight}" hidden />
    ${zones}
  </svg></div>`;
}

function modelTrends(days, tokenVisibility = {}, latencyVisibility = {}, { tokenUnit = 'query', failures = [], volumeVisibility = {} } = {}) {
  return volumeTrendChart(days, failures, volumeVisibility)
    + latencyTrendChart(days, latencyVisibility)
    + ttftTrendChart(days, latencyVisibility, { columns: 2 })
    + tpotTrendChart(days, latencyVisibility, { columns: 2 })
    + tokenTrendChart(days, tokenVisibility, tokenUnit);
}

// The cards summarize the selected time range: one day for 当天, the trailing
// 7/30 days, or the whole history. Daily rows merge through the same weighted
// accumulator as the weekly table, so means stay sample-weighted and tokens sum
// instead of averaging daily means.
function modelSummary(days, model, { failure = null } = {}) {
  const rows = Array.isArray(days) ? days : [];
  if (!rows.length) return '<p class="empty">该模型在所选时间范围内暂无数据。</p>';
  const accumulator = newMetricAccumulator();
  for (const row of rows) mergeMetricRow(accumulator, row);
  const totals = finalizeMetricAccumulator(accumulator);
  // One block per metric family: members share a card, values joined by "/";
  // the unit lives in the label so values stay bare numbers.
  const tpotBare = (key) => {
    const confirmed = totals[`tpot_${key}_ms`];
    const estimate = totals[`tpot_estimated_${key}_ms`];
    return fmtTpotBare(Number.isFinite(confirmed) ? confirmed : estimate);
  };
  const tokenValues = [totals.input_tokens, totals.output_tokens, totals.total_tokens];
  const tokenMax = Math.max(...tokenValues.map((value) => (Number.isFinite(value) ? value : 0)));
  const [tokenDiv, tokenUnit] = tokenMax >= 1e9 ? [1e9, 'B'] : tokenMax >= 1e6 ? [1e6, 'M'] : tokenMax >= 1e3 ? [1e3, 'k'] : [1, ''];
  const tokenBare = (value) => (Number.isFinite(value) && value >= 0
    ? trimNumberZeros((value / tokenDiv).toFixed(value / tokenDiv >= 100 ? 1 : 2))
    : '—');
  const failureTone = failure ? (failure.failed ? 'failed' : 'ok') : '';
  return `
    <div class="stat-card">
      <div class="stat-label">模型侧<strong>请求数</strong> / <strong>请求失败率</strong></div>
      <div class="stat-value combo">${fmtCount(totals.calls)} / <span class="${failureTone}">${failure ? fmtPercent(failure.failure_rate) : '—'}</span></div>
      <div class="stat-hint">成功 ${fmtCount(totals.success_count)} / 失败 ${failure ? fmtCount(failure.failed) : '—（含未知状态或无数据）'}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">模型侧<strong>请求耗时</strong>平均 / P50 / P95（s）</div>
      <div class="stat-value combo">${fmtSecondsBare(totals.duration_ms)} / ${esc(fmtSecondsRangeBare(totals, 'p50'))} / ${esc(fmtSecondsRangeBare(totals, 'p95'))}</div>
      <div class="stat-hint">不含端侧与网络 · ${fmtCount(totals.duration_samples)} 个成功样本</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">模型侧<strong>TTFT</strong> 平均 / P50 / P95（s）</div>
      <div class="stat-value combo">${fmtSecondsBare(totals.ttft_estimated_ms)} / ${fmtSecondsBare(totals.ttft_estimated_p50_ms)} / ${fmtSecondsBare(totals.ttft_estimated_p95_ms)}</div>
      <div class="stat-hint">${fmtCount(totals.ttft_estimated_samples)} 个样本 · 分桶近似 · 至少 20 个样本</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">模型侧<strong>TPOT</strong> 平均 / P50 / P95（ms/token）</div>
      <div class="stat-value combo">${fmtTpotBare(totals.tpot_estimated_ms)} / ${tpotBare('p50')} / ${tpotBare('p95')}</div>
      <div class="stat-hint">Token 加权 · ${fmtCount(totals.tpot_estimated_samples)} 个样本 · 规则过滤 ${fmtCount(totals.tpot_filtered_count)} 个</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">模型侧输入 / 输出 / 总 Token${tokenUnit ? `（${tokenUnit}）` : ''}</div>
      <div class="stat-value combo">${tokenBare(totals.input_tokens)} / ${tokenBare(totals.output_tokens)} / ${tokenBare(totals.total_tokens)}</div>
      <div class="stat-hint">成功调用 ${fmtCount(totals.success_count)} 次</div>
    </div>
  `;
}

// Failure causes recorded by the gateway's spend log. The keys are stable
// contract values; the labels are the only place they become user-facing.
const MODEL_FAILURE_LABELS = {
  timeout: '超时 timeout',
  budget: '额度耗尽 budget',
  rate_limit: '限流 rate limit',
  content_blocked: '内容安全拦截',
  invalid_request: '请求参数无效',
  permission_denied: '无权限',
  other: '其他 / 未分类',
  unauthorized: '鉴权失败', forbidden: '无权限', bad_params: '请求参数无效', connection: '连接失败', internal: '服务内部错误',
};

const MODEL_FAILURE_DETAIL_LIMIT = 20;

// modelSeries() merges a day into metric accumulators for the charts, which
// drops the per-point failure and request-detail fields. Select those points
// directly so the failure card speaks about the same dates as the summary.
function modelFailurePoints(history, model, days) {
  const dates = new Set((Array.isArray(days) ? days : []).map((day) => day?.date).filter(Boolean));
  const points = [];
  for (const entry of Object.values(history?.cases || {})) {
    for (const point of entry?.points || []) {
      if (!dates.has(point?.date)) continue;
      const matched = (point.benchmark_models || []).filter((row) => benchmarkModelName(row) === model);
      if (!matched.length) continue;
      points.push({ ...point, physical: matched.map((row) => row.model).filter(Boolean).join(' / ') });
    }
  }
  return points;
}

// Failures, timeouts, maximum latency and the request identifiers needed to
// find the slowest requests in the gateway console. Only opaque ids and timing
// fields are published; prompts and message content never reach the board.
function modelFailureAnalysis(days) {
  const rows = Array.isArray(days) ? days.filter((row) => row && row.date) : [];
  if (!rows.length) return '';
  let calls = 0;
  let failures = 0;
  let timeouts = 0;
  let slowTotal = 0;
  const dates = new Set();
  const reasonDates = new Set();
  const reasons = new Map();
  const requests = new Map();
  let maximum = null;

  const addRequest = (row, item, kind) => {
    if (!item) return;
    const key = item.request_id || item.call_id || `${row.date}-${item.start_time || ''}-${item.duration_ms || ''}`;
    const existing = requests.get(key) || { ...item, date: row.date, kinds: new Set() };
    existing.kinds.add(kind);
    if (Number.isFinite(item.duration_ms) && (!Number.isFinite(existing.duration_ms) || item.duration_ms > existing.duration_ms)) {
      Object.assign(existing, item);
    }
    requests.set(key, existing);
  };

  for (const row of rows) {
    dates.add(row.date);
    calls += Number.isFinite(row.query_count) ? row.query_count : 0;
    failures += Number.isFinite(row.failed_queries) ? row.failed_queries : 0;
    timeouts += Number.isFinite(row.timeout_count) ? row.timeout_count : 0;
    slowTotal += Number.isFinite(row.slow_count) ? row.slow_count : 0;
    if (row.failure_reasons && typeof row.failure_reasons === 'object') reasonDates.add(row.date);
    for (const [key, value] of Object.entries(row.failure_reasons || {})) {
      if (Number.isFinite(value) && value > 0) reasons.set(key, (reasons.get(key) || 0) + value);
    }
    if (Number.isFinite(row.latency_max_ms) && (!maximum || row.latency_max_ms > maximum.duration_ms)) {
      const info = row.latency_max_request || {};
      maximum = { ...info, date: row.date, duration_ms: row.latency_max_ms };
    }
    for (const item of Array.isArray(row.slow_requests) ? row.slow_requests : []) addRequest(row, item, 'slow');
    for (const item of Array.isArray(row.timeout_requests) ? row.timeout_requests : []) addRequest(row, item, 'timeout');
  }

  const hasPartial = rows.some((row) => row.partial);
  const failureRate = calls > 0 ? (failures / calls) * 100 : null;
  const timeoutShare = failures > 0 ? (timeouts / failures) * 100 : null;
  const categorized = [...reasons.values()].reduce((sum, value) => sum + value, 0);
  const covered = reasonDates.size >= dates.size
    ? ''
    : ` · 原因明细覆盖 ${fmtCount(reasonDates.size)}/${fmtCount(dates.size)} 天`;
  const reasonRows = [...reasons.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => {
      const share = categorized > 0 ? (count / categorized) * 100 : 0;
      return `<tr>
        <td>${esc(MODEL_FAILURE_LABELS[key] || key)}</td>
        <td class="num">${fmtCount(count)}</td>
        <td class="num">${fmtPercent(share)}</td>
        <td><div class="anomaly-rate"><span class="anomaly-track"><span class="anomaly-fill" style="width:${Math.min(100, share).toFixed(1)}%"></span></span></div></td>
      </tr>`;
    })
    .join('') || '<tr><td colspan="4" class="muted">所选范围内没有失败请求。</td></tr>';

  const detailRows = [...requests.values()]
    .sort((a, b) => (Number.isFinite(b.duration_ms) ? b.duration_ms : -1) - (Number.isFinite(a.duration_ms) ? a.duration_ms : -1))
    .slice(0, MODEL_FAILURE_DETAIL_LIMIT)
    .map((item) => {
      const kind = item.kinds.has('timeout') && item.kinds.has('slow')
        ? '超时 · 最慢 5%'
        : item.kinds.has('timeout') ? '超时' : '最慢 5%';
      const reason = item.reason ? (MODEL_FAILURE_LABELS[item.reason] || item.reason) : (item.status || '—');
      return `<tr>
        <td>${esc(kind)}</td>
        <td>${esc(fmtDateTime(item.start_time))}</td>
        <td class="num">${fmtDuration(item.duration_ms)}</td>
        <td>${esc(reason)}</td>
        <td class="run-id" title="${esc(item.request_id || '')}">${esc(item.request_id || '—')}</td>
        <td class="run-id" title="${esc(item.call_id || '')}">${esc(item.call_id || '—')}</td>
      </tr>`;
    })
    .join('');

  const detailNote = detailRows
    ? `按耗时降序，最多展示 ${MODEL_FAILURE_DETAIL_LIMIT} 条；同一请求同时属于超时与最慢 5% 时合并为一行。`
    : (slowTotal > 0 || timeouts > 0
      ? '所选范围内的请求明细已超出 7 天保留窗口；失败原因、超时数量与最大时延仍按所选范围统计。'
      : '所选范围内没有超时或慢请求记录。');

  return `<div class="trend-card wide env-anomaly model-failure" aria-label="模型请求失败与慢请求分析">
    <div class="trend-head"><h3>模型请求失败与慢请求分析</h3><span class="muted">网关 spend log · 所选范围 ${fmtCount(dates.size)} 天${hasPartial ? '（含部分日）' : ''}</span></div>
    <p class="chart-note">失败原因取自 <code>metadata.error_information</code>；超时 = 错误文本含 timeout / timed out / deadline exceeded；慢请求 = 每个自然日按请求耗时排序的最慢 5%。请求 ID 与调用 ID 均为不透明标识，仅用于在网关定位请求，不包含消息内容。</p>
    <div class="anomaly-lead">
      <div class="stat-card">
        <div class="stat-label">失败请求</div>
        <div class="stat-value">${fmtCount(failures)} / ${fmtCount(calls)}</div>
        <div class="stat-hint">失败率 ${fmtPercent(failureRate)} · 成功 ${fmtCount(Math.max(0, calls - failures))}${covered}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">超时请求</div>
        <div class="stat-value">${fmtCount(timeouts)}</div>
        <div class="stat-hint">${timeoutShare === null ? '—' : `${fmtPercent(timeoutShare)} 的失败请求 · 已记录 request_id`}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">最大时延</div>
        <div class="stat-value">${fmtDuration(maximum?.duration_ms)}</div>
        <div class="stat-hint">${maximum ? `${esc(fmtDateTime(maximum.start_time))} · Asia/Shanghai · ${esc(maximum.status || '—')}` : '所选范围无样本'}</div>
      </div>
    </div>
    <h4 class="anomaly-subhead">失败原因</h4>
    <div class="table-wrap"><table class="history-table anomaly-table"><thead><tr><th>原因</th><th class="num">次数</th><th class="num">占有明细的失败</th><th>分布</th></tr></thead><tbody>${reasonRows}</tbody></table></div>
    <details class="slow-request-details"><summary class="anomaly-subhead">超时与最慢 5% 请求</summary>
    <div class="table-wrap"><table class="history-table anomaly-table"><thead><tr><th>类型</th><th>开始时间</th><th class="num">时延</th><th>状态 / 原因</th><th>request_id</th><th>litellm_call_id</th></tr></thead><tbody>${detailRows || `<tr><td colspan="6" class="muted">${detailNote}</td></tr>`}</tbody></table></div></details>
    <p class="chart-note">${detailNote} 明细只保留最近 7 个自然日（含当日），更早日期只保留失败原因计数、超时数量与最大时延。网关没有独立的 trace_id 字段，request_id 与 litellm_call_id 可直接用于 spend log 或控制台检索。</p>
  </div>`;
}

// Day-over-day increases at or above this percentage are treated as
// regressions worth flagging to whoever is triaging the dashboard.
const REGRESSION_THRESHOLD = 20;

function modelMetricTable(rows, { label = '日期', dateKey = 'date', unit = 'query', showVersion = false } = {}) {
  if (!Array.isArray(rows) || !rows.length) return '<p class="empty">暂无统计数据。</p>';
  const versionHead = showVersion ? '<th>版本</th>' : '';
  // One unit per Token column, picked from the column maximum so every cell in
  // that column stays a bare number and the header carries the unit.
  const tokenUnit = (field) => {
    const max = Math.max(...rows.map((row) => (Number.isFinite(row?.[field]) ? row[field] : 0)), 0);
    return max >= 1e9 ? [1e9, 'B'] : max >= 1e6 ? [1e6, 'M'] : max >= 1e3 ? [1e3, 'k'] : [1, ''];
  };
  const [inputDiv, inputUnit] = tokenUnit('input_tokens');
  const [outputDiv, outputUnit] = tokenUnit('output_tokens');
  const [totalDiv, totalUnit] = tokenUnit('total_tokens');
  const unitSuffix = (suffix) => (suffix ? `（${suffix}）` : '');
  const body = [...rows]
    .map((row, index) => {
      const prior = index > 0 ? rows[index - 1] : null;
      const previous = prior && (!row.date || addDays(prior.date, 1) === row.date) ? prior : null;
      const ttftChip = deltaChip(row?.ttft_estimated_ms, previous?.ttft_estimated_ms, { lowerIsBetter: true, label: '' });
      const tpotChip = deltaChip(row?.tpot_estimated_ms, previous?.tpot_estimated_ms, { lowerIsBetter: true, label: '' });
      const durationChip = deltaChip(row?.duration_ms, previous?.duration_ms, { lowerIsBetter: true, label: '' });
      const versionCell = showVersion
        ? `<td class="run-id" title="${esc([row?.run_id, row?.commit].filter(Boolean).join(' · '))}">${esc(shortVersion(row) || '—')}</td>`
        : '';
      const partialBadge = row?.partial ? ' <span class="badge partial" title="当日采集尚未结束">部分日</span>' : '';
      return `<tr${row?.partial ? ' class="is-partial"' : ''}>
        <td>${esc(row?.[dateKey] ?? '—')}${partialBadge}</td>${versionCell}
        <td class="num">${fmtCount(row?.calls)}</td>
        <td class="num">${fmtPercent(row?.failure_rate)}</td>
        <td class="num metric-column"><span class="metric-cell"><span>${fmtSecondsBare(row?.ttft_estimated_ms)}</span><span class="metric-change">${ttftChip}</span></span></td>
        <td class="num metric-column"><span class="metric-cell"><span>${fmtTpotBare(row?.tpot_estimated_ms)}</span><span class="metric-change">${tpotChip}</span></span></td>
        <td class="num metric-column"><span class="metric-cell"><span>${fmtSecondsBare(row?.duration_ms)}</span><span class="metric-change">${durationChip}</span></span></td>
        <td class="num">${fmtInUnit(row?.input_tokens, inputDiv)}</td>
        <td class="num">${fmtInUnit(row?.output_tokens, outputDiv)}</td>
        <td class="num">${fmtInUnit(row?.total_tokens, totalDiv)}</td>
      </tr>`;
    })
    .reverse()
    .join('');
  return `<div class="table-wrap"><table class="history-table metric-table">
    <thead><tr><th scope="col">${esc(label)}</th>${versionHead}<th scope="col" class="num">模型请求数</th><th scope="col" class="num" title="所选模型的失败请求占全部请求的比例；未知状态时不显示">模型请求失败率</th><th scope="col" class="num metric-column" title="全部请求的 TTFT 均值（分桶近似）">平均 TTFT（s）</th><th scope="col" class="num metric-column" title="全部请求的 TPOT 均值（按输出 Token 数减一加权）">平均 TPOT（ms/token）</th><th scope="col" class="num metric-column" title="按成功调用量加权，不含端侧与网络">模型请求平均耗时（s）</th><th scope="col" class="num" title="当日成功调用的输入 Token 累计数">输入 Token${unitSuffix(inputUnit)}</th><th scope="col" class="num" title="当日成功调用的输出 Token 累计数">输出 Token${unitSuffix(outputUnit)}</th><th scope="col" class="num" title="当日成功调用的总 Token 累计数">总 Token${unitSuffix(totalUnit)}</th></tr></thead>
    <tbody>${body}</tbody>
  </table></div>`;
}

// The shortest stable identifier for the run that produced a row: prefer the
// git commit, fall back to the run id, and keep nightly uuids compact.
function shortVersion(row) {
  const commit = typeof row?.commit === 'string' ? row.commit.trim() : '';
  if (commit) return commit.slice(0, 10);
  const run = typeof row?.run_id === 'string' ? row.run_id.trim() : '';
  if (!run) return '';
  return run.length <= 18 ? run : `${run.slice(0, 8)}…`;
}

// Regressions worth surfacing: day-over-day increases at or above the
// threshold for the latency-oriented metrics.
function regressionFindings(latest, previous) {
  const findings = [];
  if (!latest || !previous) return findings;
  const checks = [
    ['P95 上界', latest.p95_ms, previous.p95_ms],
  ];
  for (const [label, current, prior] of checks) {
    if (!Number.isFinite(current) || !Number.isFinite(prior) || prior <= 0) continue;
    const change = ((current - prior) / prior) * 100;
    if (change >= REGRESSION_THRESHOLD) findings.push({ label, change });
  }
  return findings;
}

// A slim banner above the model cards when the latest day regresses; an empty
// string keeps the page clean on quiet days.
function regressionBanner(days, failures = [], { model = '' } = {}) {
  if (!Array.isArray(days) || days.length < 2) return '';
  const latest = days[days.length - 1];
  const previous = previousRow(days);
  if (!previous) return '';
  const notes = regressionFindings(latest, previous).map(
    (finding) => `${finding.label} ▲${Math.round(finding.change)}%`,
  );
  const failureByDate = new Map((Array.isArray(failures) ? failures : []).map((row) => [row?.date, row]));
  const latestFailure = failureByDate.get(latest.date);
  if (latestFailure && Number.isFinite(latestFailure.failure_rate) && latestFailure.failure_rate > 0) {
    const previousRate = Number.isFinite(failureByDate.get(previous.date)?.failure_rate)
      ? failureByDate.get(previous.date).failure_rate
      : 0;
    // A jump from zero (or a doubling) is the signal; small absolute rates stay quiet.
    if (latestFailure.failure_rate >= Math.max(previousRate * 2, previousRate + 5)) {
      notes.push(
        `模型请求失败率升至 ${fmtPercent(latestFailure.failure_rate)}（失败 ${fmtCount(latestFailure.failed)} / 请求 ${fmtCount(latestFailure.queries)}）`,
      );
    }
  }
  if (!notes.length) return '';
  // The banner sits at the top of the page, away from the curve it describes,
  // so it names the model and jumps to the chart card.
  const subject = model ? `模型侧 · ${modelDisplayName(model)}` : '模型侧';
  return `<div class="insight-banner" role="status">
    <span>⚠ <strong>${esc(subject)}</strong> · ${esc(latest.date)} 较前一日：${esc(notes.join(' · '))}（回退阈值 ≥${REGRESSION_THRESHOLD}%）</span>
    <button type="button" class="insight-action" data-jump="model-trends-card">查看曲线 ↓</button>
  </div>`;
}

// Range-wide totals per model so the comparison card can sit above the
// per-model drill-down; rows reuse the same weighted merging as weekly stats.
// Unlike the per-model range control, the window is anchored at the newest
// data date across ALL models, so every row covers the same calendar days.
function modelComparison(history, rangeDays = 0) {
  const perModel = new Map();
  let end = '';
  for (const name of benchmarkModelNames(history)) {
    const days = modelSeries(history, name);
    if (days.length) end = end > days[days.length - 1].date ? end : days[days.length - 1].date;
    perModel.set(name, days);
  }
  // The comparison is anchored on the newest day every model could have
  // finished; the in-progress day never reaches a headline row.
  const anchor = Number(rangeDays) === 1 ? todayShanghai() : (historyCompleteThrough(history) || historyLatestDate(history));
  if (anchor) end = anchor;
  const span = Number(rangeDays);
  const start = Number.isFinite(span) && span > 0 && end ? addDays(end, -(Math.floor(span) - 1)) : '';
  const rows = [];
  for (const [name, days] of perModel) {
    const scoped = days.filter((day) => (!end || day.date <= end) && (!start || day.date >= start));
    const acc = newMetricAccumulator();
    for (const day of scoped) mergeMetricRow(acc, day);
    const failures = failureSeries(history, scoped, name);
    let failed = 0;
    let queries = 0;
    let complete = failures.length > 0;
    for (const row of failures) {
      if (!Number.isFinite(row.failure_rate)) complete = false;
      else {
        failed += row.failed;
        queries += row.queries;
      }
    }
    const recentCalls = recentCallsForDays(days, end);
    rows.push({
      name,
      hasData: scoped.length > 0,
      totals: finalizeMetricAccumulator(acc),
      latest: scoped.find((row) => row.date === anchor) || null,
      previous: scoped.find((row) => row.date === addDays(anchor, -1)) || null,
      recentCalls,
      lowVolume: isLowVolumeModel(name, recentCalls),
      failure_rate: complete && queries > 0 ? (failed / queries) * 100 : null,
      failed,
      queries,
    });
  }
  return rows.sort((a, b) => (Number(a.lowVolume) - Number(b.lowVolume))
    || (b.totals.calls - a.totals.calls)
    || a.name.localeCompare(b.name));
}

// The comparison is a switcher, not a second copy of the drill-down: it lists
// the models present in the selected range and points the detail below at one
// of them, so the same numbers are not repeated twice on the page.
function modelCompareCard(rows, { selected = null } = {}) {
  if (!Array.isArray(rows) || !rows.length) return '<p class="empty">暂无模型数据。</p>';
  // Stripping the provider prefix can make two distinct models read alike; in
  // that case keep the raw name so the chips stay tellable apart.
  const displayCounts = new Map();
  for (const row of rows) {
    const label = modelDisplayName(row.name);
    displayCounts.set(label, (displayCounts.get(label) || 0) + 1);
  }
  const labelFor = (row) => (displayCounts.get(modelDisplayName(row.name)) > 1 ? row.name : modelDisplayName(row.name));
  const active = rows.filter((row) => !row.lowVolume);
  if (!active.length) return '<p class="empty">所选范围内暂无足量调用的模型。</p>';
  // A single model is already named by the "当前：…" badge in the card head;
  // repeating it as a one-item list below would add a row without a choice.
  if (active.length < 2) return '';
  const chips = active.map((row) => {
    const isSelected = row.name === selected;
    const classes = ['model-chip', isSelected ? 'is-selected' : '', row.hasData ? '' : 'is-idle'].filter(Boolean).join(' ');
    return `<button type="button" class="${classes}" data-select-model="${esc(row.name)}" aria-pressed="${isSelected}"${row.hasData ? '' : ' title="所选范围内无数据"'}>${esc(labelFor(row))}</button>`;
  });
  return `<div class="compare-models" role="group" aria-label="模型选择">${chips.join('')}</div>`;
}

// The freshest point across all cases identifies the current data drop.
function latestDataPoint(history) {
  let latest = null;
  for (const entry of Object.values(history?.cases || {})) {
    for (const point of entry?.points || []) {
      if (!latest || String(point?.finished_at || '') >= String(latest.finished_at || '')) latest = point;
    }
  }
  return latest;
}

function versionLine(history) {
  const point = latestDataPoint(history);
  if (!point) return '暂无采集信息';
  const parts = [];
  if (point.run_id) parts.push(`run ${point.run_id}`);
  const commit = typeof point.commit === 'string' ? point.commit.trim() : '';
  if (commit) parts.push(`commit ${commit.slice(0, 10)}`);
  if (point.finished_at) parts.push(`完成于 ${fmtDateTime(point.finished_at)}`);
  return parts.join(' · ') || '暂无采集信息';
}

function historyTable(points) {
  const rows = [...(points || [])].reverse();
  if (!rows.length) return '<p class="empty">暂无执行历史。</p>';
  return `<div class="table-wrap"><table class="history-table">
    <thead><tr><th>日期</th><th>状态</th><th>模型请求平均耗时</th><th>调用数</th><th>运行</th><th>commit</th></tr></thead>
    <tbody>${rows
      .map(
        (point) => `<tr>
          <td>${esc(point.date)}</td>
          <td><span class="badge ${statusClass(point.status)}">${esc(statusLabel(point.status))}</span></td>
          <td class="num">${fmtDuration(point.query_ms)}</td>
          <td class="num">${point.query_count ?? 0}</td>
          <td class="run-id" title="${esc(point.run_id)}">${esc(point.run_id || '—')}</td>
          <td class="run-id">${esc((point.commit || '').slice(0, 10) || '—')}</td>
        </tr>`,
      )
      .join('')}</tbody>
  </table></div>`;
}

function renderDetail() {
  const entry = state.history?.cases?.[state.selected];
  if (!entry) {
    $('detail').innerHTML = '<div class="detail-placeholder">选择左侧用例查看性能。</div>';
    return;
  }

  const points = [...(entry.points || [])].sort((a, b) => a.date.localeCompare(b.date));
  const complete = completeDays(points, state.history);
  const point = complete.find((item) => item.date === historyCompleteThrough(state.history)) || null;
  const latest = point;
  const status = latest?.status || point?.status || 'UNKNOWN';
  const queries = Array.isArray(latest?.queries) ? latest.queries : [];
  const durations = points.map((item) => item.query_ms).filter(Number.isFinite);
  const device = latest?.device;
  const queryCount = latest?.query_count ?? queries.length;
  const latestMeta = [
    latest?.finished_at ? `完成于 ${fmtDateTime(latest.finished_at)}` : null,
    latest?.run_id ? `run ${latest.run_id}` : null,
    latest?.commit ? `commit ${latest.commit}` : null,
    device?.model ? `设备 ${device.model}` : null,
    latest?.duration_ms != null ? `E2E 总耗时 ${fmtDuration(latest.duration_ms)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const chartNote =
    points.length === 1
      ? `当前只有 1 个按日数据点（${esc(points[0].date)}）；后续每天追加一个点，形成模型请求耗时曲线。`
      : '按 Asia/Shanghai 日历日聚合；每点为当日成功调用的模型请求耗时（按调用量加权），不含端侧与网络；当天数据标记为部分日；选择当天时汇总截至采集时刻的数据。';

  $('detail').innerHTML = `
    <div class="detail-head">
      <div>
        <h2 class="detail-id">${esc(entry.title || entry.id || state.selected || '')}</h2>
        <p class="detail-title">${esc(entry.title ? (entry.id || state.selected || '') : '')}</p>
        <p class="detail-meta">${esc(latestMeta || '暂无最近一次运行信息')}</p>
      </div>
      <span class="badge ${statusClass(status)}">${esc(statusLabel(status))}</span>
    </div>

    <div class="stat-grid">
      <div class="small-stat"><div class="k">模型请求平均耗时（${esc(point?.date || '最新完整日')}）</div><div class="v">${fmtDuration(point?.query_ms)}</div></div>
      <div class="small-stat"><div class="k">日均值中位数</div><div class="v">${fmtDuration(median(durations))}</div></div>
      <div class="small-stat"><div class="k">调用次数</div><div class="v">${queryCount}</div></div>
      <div class="small-stat"><div class="k">记录天数</div><div class="v">${points.length}</div></div>
    </div>

    <section class="card">
      <div class="card-head">
        <h2>最近一次 Profiling · 模型请求耗时</h2>
        <span class="muted">${latest ? `${queryCount} 次查询 · ${esc(latest.screenshots ?? 0)} 截图 · ${esc(latest.profiling_files ?? 0)} profiling` : '—'}</span>
      </div>
      ${queryWaterfall(latest)}
    </section>

    <section class="card">
      <div class="card-head"><h2>基准用例模型性能</h2><span class="muted">仅统计已关联调用</span></div>
      ${benchmarkMetrics(latest)}
    </section>

    <section class="card">
      <div class="card-head">
        <h2>每日模型请求平均耗时</h2>
        <span class="muted">一天一个点 · Asia/Shanghai</span>
      </div>
      ${dailyChart(points)}
      <p class="chart-note">${chartNote}</p>
    </section>

    <section class="card">
      <div class="card-head">
        <h2>执行历史</h2>
        <span class="muted">${points.length} 天</span>
      </div>
      ${historyTable(points)}
    </section>
  `;
}

function syncRangeButtons(disabled = false) {
  document.querySelectorAll('.range-btn').forEach((button) => {
    const active = Number(button.dataset.range || 0) === state.rangeDays;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.disabled = disabled;
  });
  if (window.parent !== window) {
    window.parent.postMessage({ type: 'production-metrics-range-state', range: state.rangeDays, disabled }, location.origin);
  }
  if (typeof CustomEvent === 'function') {
    document.dispatchEvent(new CustomEvent('production-metrics-range-change', {
      detail: { ...cloudTraceWindow(state.rangeDays, todayShanghai(), historyCompleteThrough(state.history)),
        analysis_window: { start: state.rangeDays ? addDays(todayShanghai(), -(state.rangeDays - 1)) : '', end: todayShanghai() } },
    }));
  }
}

function currentModelDays() {
  if (!state.history || !state.model) return [];
  const rows = modelSeries(state.history, state.model);
  if (state.rangeDays === 1) return inRange(rows, 1, todayShanghai());
  const anchor = historyCompleteThrough(state.history);
  const partial = historyPartialDay(state.history);
  const completed = inRange(completeDays(rows, state.history), state.rangeDays, anchor);
  return completed.concat(rows.filter((row) => row.date === partial));
}

function renderTrends() {
  hideChartHover();
  const target = $('model-trends');
  if (!target) return;
  if (!state.history || !state.model) {
    target.innerHTML = '<p class="empty">暂无模型数据。</p>';
    return;
  }
  const days = currentModelDays();
  target.innerHTML = modelTrends(days, state.tokenVisibility, state.latencyVisibility, {
    tokenUnit: state.tokenUnit,
    failures: failureSeries(state.history, days, state.model),
    volumeVisibility: state.volumeVisibility,
  });
  refineCharts(target, state.cloudReleases);
}

function renderModels() {
  // The range control lives on this view and scopes the cloud-side section too,
  // so refresh it here: every range / hash change re-renders both halves.
  if (state.envDaily) renderEnv();
  hideChartHover();
  const history = state.history;
  if (!history) {
    syncRangeButtons(false);
    return;
  }
  const names = benchmarkModelNames(history);
  // A model named in the URL hash wins once, then falls back to the busiest.
  if (state.hashModel) {
    if (names.includes(state.hashModel)) state.model = state.hashModel;
    state.hashModel = null;
  } else if (!names.includes(state.model)) {
    // Default to the busiest recent model; an idle model with a single call
    // must not become the headline drill-down.
    state.model = busiestModel(history, names);
  }

  const granularitySelect = $('granularity-select');
  if (granularitySelect && granularitySelect.value !== state.granularity) {
    granularitySelect.value = state.granularity;
  }

  const compareCurrent = $('compare-current');
  const summary = $('model-summary');
  const trends = $('model-trends');
  const failure = $('model-failure');
  const stats = $('model-stats');
  const range = $('daily-range');
  const scope = $('model-range');
  const insights = $('model-insights');
  const compare = $('model-compare');
  const compareVersion = $('compare-version');
  const freshness = $('model-freshness');
  if (freshness) {
    const selectedThrough = modelSeries(history, state.model).at(-1)?.date || '';
    const allThrough = latestModelDate(history);
    freshness.hidden = !selectedThrough || !allThrough || selectedThrough >= allThrough;
    freshness.textContent = freshness.hidden ? ''
      : `当前模型最近上报 ${selectedThrough}；其他模型已有 ${allThrough} 数据，可在上方切换。`;
  }
  if (!names.length) {
    if (compareCurrent) compareCurrent.textContent = '';
    const empty =
      '<p class="empty">历史中没有可确认关联的基准模型调用。nightly 产生 <code>points[].benchmark_models</code> 后，这里会按天展示流式 TTFT、TPOT、请求级 P50 / P95 与 Token 曲线。</p>';
    if (summary) summary.innerHTML = '';
    if (trends) trends.innerHTML = empty;
    if (failure) failure.innerHTML = '';
    if (stats) stats.innerHTML = '<p class="empty">暂无统计数据。</p>';
    if (insights) insights.innerHTML = '';
    if (compare) compare.innerHTML = '<p class="empty">暂无模型数据。</p>';
    if (compareVersion) compareVersion.textContent = '暂无可选模型';
    if (range) range.textContent = 'Asia/Shanghai';
    if (scope) scope.textContent = '暂无可选模型';
    // These controls also select cloud metrics when no model series exists.
    syncRangeButtons(false);
    return;
  }

  const days = currentModelDays();
  const complete = state.rangeDays === 1 ? days : completeDays(days, history);
  const anchor = state.rangeDays === 1 ? todayShanghai() : (historyCompleteThrough(history) || latestModelDate(history));
  const recentCalls = recentCallsForDays(modelSeries(history, state.model), anchor);
  if (compareCurrent) {
    compareCurrent.textContent = isLowVolumeModel(state.model, recentCalls)
      ? `当前：${modelDisplayName(state.model)} · 低流量（指标仅供参考）`
      : `当前：${modelDisplayName(state.model)}`;
  }
  const weeks = weekSeries(complete);
  const failures = failureSeries(history, complete, state.model);
  const dailyRates = new Map(failureSeries(history, days, state.model).map((row) => [row.date, row.failure_rate]));
  const weeklyRates = weeklyFailureRates(failures);
  const rangeFailure = failureTotals(failures);
  const span = spanLabel(days);
  // The comparison card names the summary window: the partial current day
  // still appears in the chart and table but never in a headline total.
  const scopeSpan = complete.length ? spanLabel(complete) : span;
  if (insights) {
    // A low-volume model cannot raise a reliable regression claim either.
    insights.innerHTML = !isLowVolumeModel(state.model, recentCalls) && complete.some((row) => row.date === anchor)
      ? regressionBanner(complete, failures, { model: state.model })
      : '';
  }
  if (compare) {
    compare.innerHTML = modelCompareCard(modelComparison(history, state.rangeDays), { selected: state.model });
  }
  if (compareVersion) compareVersion.textContent = versionLine(history);
  if (summary) {
    summary.innerHTML = modelSummary(complete, state.model, { failure: rangeFailure });
    for (const card of summary.querySelectorAll('.stat-card')) {
      if (!/\d/.test(card.querySelector('.stat-value')?.textContent || '')) card.remove();
    }
  }
  if (trends) {
    const trendFailures = failureSeries(history, days, state.model);
    trends.innerHTML = modelTrends(days, state.tokenVisibility, state.latencyVisibility, {
      tokenUnit: state.tokenUnit,
      failures: trendFailures,
      volumeVisibility: state.volumeVisibility,
    });
    refineCharts(trends, state.cloudReleases);
  }
  if (failure) {
    failure.innerHTML = modelFailureAnalysis(modelFailurePoints(history, state.model, days));
    const card = failure.closest('.card');
    if (card) card.hidden = !failure.innerHTML;
  }
  if (stats) {
    stats.innerHTML =
      state.granularity === 'weekly'
        ? modelMetricTable(weeks.map((row) => ({ ...row, failure_rate: weeklyRates.get(row.week_start) ?? null })), { label: '周（周一至周日）', dateKey: 'week_label', unit: state.tokenUnit })
        : modelMetricTable(days.map((row) => ({ ...row, failure_rate: dailyRates.get(row.date) ?? null })), { label: '日期', unit: state.tokenUnit, showVersion: true });
  }
  if (range) {
    range.textContent = state.granularity === 'weekly' ? `周一至周日 · ${span}` : span;
  }
  if (scope) scope.textContent = scopeSpan;
  syncRangeButtons(false);
  // Keep the URL shareable: model, range and granularity round-trip through
  // the hash so a version manager can paste a link straight into an issue.
  if (state.view === 'models') {
    try {
      window.history.replaceState(null, '', modelsHash());
    } catch {
      // file:// and sandboxed frames may refuse history updates; tabs still work.
    }
  }
}

// The models view round-trips model / range / granularity through the hash
// (#models?model=…&range=…&granularity=…) so a link pasted into an issue or
// release note reopens the exact same view.
function modelsHash() {
  const params = new URLSearchParams();
  if (state.model) params.set('model', state.model);
  params.set('range', String(state.rangeDays));
  params.set('granularity', state.granularity);
  return `#models?${params.toString()}`;
}

function applyModelsHash() {
  const queryIndex = location.hash.indexOf('?');
  if (queryIndex < 0) return;
  const params = new URLSearchParams(location.hash.slice(queryIndex + 1));
  const model = params.get('model');
  if (model) state.hashModel = model;
  const range = Number(params.get('range'));
  if (Number.isFinite(range) && range > 0) state.rangeDays = Math.min(Math.floor(range), 365);
  const granularity = params.get('granularity');
  if (granularity === 'daily' || granularity === 'weekly') state.granularity = granularity;
}

function showView(view, { updateHash = true } = {}) {
  hideChartHover();
  const next = view === 'models' ? 'models' : 'cases';
  state.view = next;
  const models = next === 'models';
  const casesView = $('view-cases');
  const modelsView = $('view-models');
  if (casesView) casesView.hidden = models;
  if (modelsView) modelsView.hidden = !models;
  document.querySelectorAll('.tab[data-view]').forEach((tab) => {
    const active = tab.dataset.view === next;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });
  if (models) applyModelsHash();
  if (updateHash) {
    const hash = models ? modelsHash() : '#cases';
    if (location.hash !== hash) {
      try {
        history.replaceState(null, '', hash);
      } catch {
        // file:// and sandboxed frames may refuse history updates; tabs still work.
      }
    }
  }
  if (models && state.history) renderModels();
}

function viewFromHash() {
  return location.hash.startsWith('#models') ? 'models' : 'cases';
}

function render() {
  if (!state.history) return;
  renderHeader();
  renderPerfStrip();
  renderCaseList();
  renderDetail();
}

function showError(message) {
  const banner = $('error');
  banner.hidden = false;
  banner.textContent = message;
  $('case-list').innerHTML = '';
  $('detail').innerHTML = '<div class="detail-placeholder">无法加载数据。</div>';
  $('model-summary').innerHTML = '';
  $('model-trends').innerHTML = '<p class="empty">无法加载数据。</p>';
  $('model-stats').innerHTML = '';
  const insights = $('model-insights');
  if (insights) insights.innerHTML = '';
  const compare = $('model-compare');
  if (compare) compare.innerHTML = '';
}

// The dashboard ships in two layouts: standalone (a data/ directory next to
// this file) and embedded in the CI dashboard, where board data is assembled
// one level up under data/e2e-performance/. Try the standalone layout first
// and fall back to the assembled board layout.
const DATA_BASES = ['data/', '../data/e2e-performance/']

async function fetchDataJson(name, options) {
  let lastError = null
  for (const base of DATA_BASES) {
    try {
      const response = await fetch(base + name, options)
      if (response.ok) return response
      lastError = new Error(`HTTP ${response.status}`)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError || new Error(`无法加载 ${name}`)
}

// ---- 按请求 ID 查询（单请求性能诊断） -----------------------------------
// The page ships without credentials: the gateway admin key comes only from
// the user's own input (kept in localStorage) and is used for direct
// browser→gateway calls. Result rendering is restricted to an allowlist of
// metric fields; request messages and responses are never displayed.
const GATEWAY_BASE = 'https://onlineswarm.openjiuwen.com:31474'

function requestMetricsFromRow(row) {
  if (!row || typeof row !== 'object') return null
  // LiteLLM can return microseconds; Date.parse alone truncates them to milliseconds.
  const timestampUs = (value) => {
    if (typeof value !== 'string') return NaN
    const ms = Date.parse(value)
    if (!Number.isFinite(ms)) return NaN
    const fraction = /T\d{2}:\d{2}:\d{2}\.(\d+)/.exec(value)?.[1] || ''
    const micros = Number((fraction + '000000').slice(0, 6))
    return ms * 1000 + micros % 1000
  }
  const start = timestampUs(row.startTime)
  const first = timestampUs(row.completionStartTime)
  const end = timestampUs(row.endTime)
  const completionTokens = Number.isFinite(row.completion_tokens) ? row.completion_tokens : null
  const streamMetadata = row.metadata?.spend_logs_metadata
  const eligible = String(row.status || '').toLowerCase() === 'success'
    && row.stream !== false && streamMetadata?.stream !== false
    && Number.isFinite(start) && Number.isFinite(first) && Number.isFinite(end)
    && start <= first && first < end
  return {
    requestId: row.request_id || '',
    model: row.model || '',
    status: row.status || '',
    callType: row.call_type || '',
    durationMs: Number.isFinite(row.request_duration_ms) ? row.request_duration_ms : null,
    ttftMs: eligible ? (first - start) / 1000 : null,
    tpotMs:
      eligible && Number.isInteger(completionTokens) && completionTokens > 1
        ? (end - first) / 1000 / (completionTokens - 1)
        : null,
    promptTokens: Number.isFinite(row.prompt_tokens) ? row.prompt_tokens : null,
    completionTokens,
    totalTokens: Number.isFinite(row.total_tokens) ? row.total_tokens : null,
    spend: Number.isFinite(row.spend) ? row.spend : null,
    startIso: Number.isFinite(start) ? new Date(start / 1000).toISOString() : null,
    endIso: Number.isFinite(end) ? new Date(end / 1000).toISOString() : null,
  }
}

function requestMetricsFromCall(call) {
  if (!call || typeof call !== 'object') return null
  return {
    requestId: call.request_id || '',
    model: call.model || '',
    status: call.status || '',
    callType: '',
    durationMs: Number.isFinite(call.duration_ms) ? call.duration_ms : null,
    ttftMs: Number.isFinite(call.ttft_ms) ? call.ttft_ms : null,
    tpotMs: Number.isFinite(call.tpot_ms) ? call.tpot_ms : null,
    promptTokens: Number.isFinite(call.prompt_tokens) ? call.prompt_tokens : null,
    completionTokens: Number.isFinite(call.completion_tokens) ? call.completion_tokens : null,
    totalTokens: Number.isFinite(call.total_tokens) ? call.total_tokens : null,
    spend: null,
    startIso: null,
    endIso: null,
  }
}

function findLocalRequest(doc, requestId) {
  const id = String(requestId || '').trim()
  if (!id) return null
  const calls = Array.isArray(doc?.calls) ? doc.calls : []
  return calls.find((call) => call && call.request_id === id) || null
}

function requestMetricsHtml(m) {
  if (!m) return '<p class="empty">未找到该请求 ID。</p>'
  const stat = (label, value) => `<div class="small-stat"><div class="k">${label}</div><div class="v">${value}</div></div>`
  return `<div class="lookup-meta"><code>${esc(m.requestId || '—')}</code>${m.callType ? ` · ${esc(m.callType)}` : ''}</div>
  <div class="stat-grid lookup-stats">
    ${stat('模型', esc(m.model || '—'))}
    ${stat('状态', esc(m.status || '—'))}
    ${stat('模型请求总耗时', m.durationMs == null ? '—' : fmtDuration(m.durationMs))}
    ${stat('TTFT', m.ttftMs == null ? '—' : fmtDuration(m.ttftMs))}
    ${stat('TPOT', m.tpotMs == null ? '—' : fmtTpot(m.tpotMs))}
    ${stat('输入 Token', m.promptTokens == null ? '—' : fmtToken(m.promptTokens))}
    ${stat('输出 Token', m.completionTokens == null ? '—' : fmtToken(m.completionTokens))}
    ${stat('总 Token', m.totalTokens == null ? '—' : fmtToken(m.totalTokens))}
    ${m.spend != null ? stat('花费（USD）', esc(String(Math.round(m.spend * 1e6) / 1e6))) : ''}
  </div>
  ${m.startIso ? `<p class="muted lookup-time">${esc(fmtDateTime(m.startIso))} → ${esc(fmtDateTime(m.endIso))}</p>` : ''}`
}

function lookupErrorMessage(err) {
  if (err && err.message === 'gateway-auth')
    return '网关鉴权失败：请检查访问凭据是否为现网的有效 admin key。'
  if (err && err.name === 'AbortError') return '网关查询超时，请稍后重试。'
  return `网关查询失败：${esc(err && err.message ? err.message : '未知错误')}`
}

async function queryGatewayRequest(requestId, key) {
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(20000)
      : undefined
  const response = await fetch(`${GATEWAY_BASE}/spend/logs?request_id=${encodeURIComponent(requestId)}`, {
    cache: 'no-store',
    signal,
    headers: { Authorization: `Bearer ${key}` },
  })
  if (response.status === 401 || response.status === 403) throw new Error('gateway-auth')
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const rows = await response.json()
  return Array.isArray(rows) ? requestMetricsFromRow(rows.find((row) => row?.request_id === requestId)) : null
}

function bindRequestLookup() {
  const form = $('lookup-form')
  if (!form) return
  const idInput = $('lookup-id')
  const keyInput = $('lookup-key')
  const result = $('lookup-result')
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    const requestId = String(idInput?.value || '').trim()
    if (!requestId) return
    const key = String(keyInput?.value || '').trim()
    result.innerHTML = '<p class="empty">查询中…</p>'
    const local = findLocalRequest(state.productionDoc, requestId)
    if (local) {
      result.innerHTML =
        (state.productionDoc?.demo === true
          ? '<p class="muted">模拟数据 · 命中本地演示快照</p>'
          : '<p class="muted">命中看板快照（快照不含请求时间戳与花费）</p>') +
        requestMetricsHtml(requestMetricsFromCall(local))
      return
    }
    if (!key) {
      result.innerHTML =
        '<p class="empty">看板快照中未找到该请求 ID。展开「网关访问凭据」填入 admin key 可直接查询网关（仅展示性能指标，不展示消息内容）。</p>'
      return
    }
    try {
      const metrics = await queryGatewayRequest(requestId, key)
      result.innerHTML = metrics
        ? requestMetricsHtml(metrics)
        : '<p class="empty">网关中没有该请求 ID，可能已超出日志保留期或 ID 有误。</p>'
    } catch (error) {
      result.innerHTML = `<p class="error">${lookupErrorMessage(error)}</p>`
    }
  })
}

// Only cloud-side slow or timed-out requests belong in the trajectory picker.
// Model-call identifiers cannot establish a cloud-session relationship.
function slowTraceCandidates(doc) {
  const byId = new Map();
  for (const day of Array.isArray(doc?.days) ? doc.days : []) {
    const a = day.anomaly || {};
    for (const item of [...(a.latency?.slow_requests || []), ...(a.timeouts?.requests || [])]) {
      if (!item || typeof item.request_id !== 'string' || !item.request_id) continue;
      const previous = byId.get(item.request_id);
      if (!previous || (!Number.isFinite(previous.gateway) && Number.isFinite(item.gateway))) {
        byId.set(item.request_id, {...item, date: day.date, scope: 'cloud'});
      }
    }
  }
  return [...byId.values()].sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))
    || (b.gateway ?? -1) - (a.gateway ?? -1));
}

function traceRows(item, display = 'native') {
  const native = display !== 'events' && item?.scope === 'cloud' && Number.isFinite(item?.native_trajectory?.duration_ms)
    && item.native_trajectory.duration_ms > 0 && Array.isArray(item.native_trajectory.spans)
    ? item.native_trajectory : null;
  const total = native ? native.duration_ms : item?.gateway;
  if (!Number.isFinite(total) || total <= 0) return [];
  const valid = (n) => Number.isFinite(n) && n >= 0 && n <= total;
  const rows = [{label: '本轮运行', start: 0, duration: total, kind: 'total', detail: '云侧任务或请求的已记录时长'}];
  if (native) {
    rows[0].detail = 'WorkSwarm 原生根跨度，不包含完整网关耗时';
    const spans = native.spans.filter((span) => typeof span?.span_id === 'string' && valid(span?.start_ms)
      && Number.isFinite(span?.duration_ms) && span.duration_ms >= 0 && span.start_ms + span.duration_ms <= total + 0.0015
      && ['phase','agent','model','tool','event'].includes(span.kind));
    const children = new Map(), visited = new Set();
    for (const span of spans) {
      const parent = span.parent_span_id;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(span);
    }
    const append = (span, depth, orphan = false) => {
      if (visited.has(span.span_id)) return;
      visited.add(span.span_id);
      rows.push({label: typeof span.label === 'string' ? span.label : '其他阶段', start: span.start_ms,
        duration: Math.min(span.duration_ms, total - span.start_ms), kind: span.error ? 'error' : span.kind, category: span.kind, depth,
        detail: `原生跨度；状态：${span.error ? '失败' : '已结束'}；可与其他阶段重叠${orphan ? '；上级跨度未采集' : ''}`});
      for (const child of children.get(span.span_id) || []) append(child, Math.min(depth + 1, 8), orphan);
    };
    for (const span of children.get(native.root_span_id) || []) append(span, 1);
    for (const span of spans) if (!visited.has(span.span_id)) append(span, 1, true);
    return rows;
  }
  if (item.scope === 'local') {
    if (valid(item.user_event_ms)) rows.push({label: 'WorkSwarm 接收请求', start: item.user_event_ms, duration: 0, kind: 'event', detail: '用户请求进入 WorkSwarm 的事件时间点'});
    for (const tool of Array.isArray(item.tools) ? item.tools : []) {
      if (!valid(tool.start_ms) || !Number.isFinite(tool.duration_ms) || tool.duration_ms < 0 || tool.start_ms + tool.duration_ms > total) continue;
      const name = ['bash', 'grep', 'read_file', 'tool_search'].includes(tool.name) ? tool.name : '工具';
      const summary = typeof tool.summary === 'string' ? tool.summary : '';
      rows.push({label: `${String(tool.index).padStart(2, '0')} · ${name}${summary ? ` · ${summary}` : ''}`, start: tool.start_ms, duration: tool.duration_ms, kind: tool.success === false ? 'error' : 'tool', detail: `工具调用事件到结果事件；状态：${tool.success === false ? '失败' : '成功'}${Number.isFinite(tool.result_chars) ? `；结果长度：${tool.result_chars} 字符` : ''}`});
    }
    for (const model of Array.isArray(item.models) ? item.models : []) {
      if (!valid(model.time_ms)) continue;
      const counts = [['输入 Token', model.input_tokens], ['缓存读取', model.cache_read_tokens], ['缓存未命中', model.cache_miss_tokens]].filter(([, value]) => Number.isFinite(value)).map(([key, value]) => `${key}：${value}`).join('；');
      rows.push({label: `${String(model.index).padStart(2, '0')} · 模型用量记录`, start: model.time_ms, duration: 0, kind: 'model-point', detail: `调用后的记账时间点，无法推算模型耗时${counts ? `；${counts}` : ''}`});
    }
    if (valid(item.final_ms)) rows.push({label: '最终回复事件', start: item.final_ms, duration: 0, kind: 'event', detail: '最终回复事件的记录时间，不等同于首次可见文本'});
    return [rows[0], ...rows.slice(1).sort((a, b) => a.start - b.start)];
  }
  const first = item.first_token;
  const answer = item.answer_first;
  if (valid(first)) rows.push({label: '至首个文本', start: 0, duration: first, kind: 'first', detail: '网关受理至首个可见文本事件'});
  if (valid(first) && valid(answer) && answer >= first) rows.push({label: '思考与工具阶段', start: first, duration: answer - first, kind: 'react', detail: '首个文本至首个答案文本，包含思考和工具'});
  if (valid(answer)) rows.push({label: '答案输出阶段', start: answer, duration: total - answer, kind: 'answer', detail: '首个答案文本至请求结束'});
  for (const [index, tool] of (Array.isArray(item.tool_events) ? item.tool_events : []).entries()) {
    if (!valid(tool.start_ms) || !Number.isFinite(tool.duration_ms) || tool.duration_ms < 0 || tool.start_ms + tool.duration_ms > total) continue;
    const name = ['bash', 'grep', 'read_file', 'tool_search'].includes(tool.name) ? tool.name : '工具';
    rows.push({label: `${String(index + 1).padStart(2, '0')} · ${name}`, start: tool.start_ms, duration: tool.duration_ms, kind: tool.status === 'error' ? 'error' : 'tool', detail: `工具调用事件到结果事件；状态：${tool.status === 'error' ? '失败' : tool.status === 'ok' ? '成功' : '未知'}`});
  }
  return rows;
}

function traceHtml(item) {
  if (!item) return '<p class="empty">所选范围没有可选择的慢请求或超时请求。</p>';
  const rows = traceRows(item, state.traceDisplay);
  if (!rows.length) return '<p class="empty">该请求只记录了标识，暂无可绘制的耗时。</p>';
  state.currentTraceRows = rows;
  const total = rows[0].duration;
  const hasNative = item.scope === 'cloud' && Number.isFinite(item.native_trajectory?.duration_ms)
    && item.native_trajectory.duration_ms > 0 && Array.isArray(item.native_trajectory.spans);
  const native = hasNative && state.traceDisplay !== 'events';
  const filter = state.traceFilter || (native ? 'all' : 'tools');
  const visible = rows.map((row, index) => ({...row, index})).filter((row) => row.kind === 'total' || filter === 'all' || (filter === 'tools' && (native ? row.category === 'tool' : ['tool', 'error', 'event', 'first', 'react', 'answer'].includes(row.kind))) || (filter === 'models' && (native ? row.category === 'model' : ['model', 'model-point', 'event'].includes(row.kind))));
  const styleFor = (row) => `left:${(100 * row.start / total).toFixed(3)}%;width:${(100 * row.duration / total).toFixed(3)}%`;
  const marks = rows.slice(1).map((row) => `<span class="trace-overview-mark trace-${row.kind}${row.duration === 0 ? ' trace-point' : ''}" style="${styleFor(row)}" title="${esc(row.label)}"></span>`).join('');
  const bars = visible.filter((row) => row.kind !== 'total').map((row) => `<button type="button" class="trace-event-row" data-trace-row="${row.index}" data-trace-text="${esc(row.label.toLowerCase())}"><span class="trace-event-name" style="padding-left:${20 + Math.min(Math.max((row.depth || 1) - 1, 0), 7) * 14}px">${esc(row.label)}</span><span class="trace-event-track"><span class="trace-bar trace-${row.kind}${row.duration === 0 ? ' trace-point' : ''}" style="${styleFor(row)}"></span></span><span class="trace-duration">${row.duration === 0 ? '时间点' : fmtDuration(row.duration)}</span></button>`).join('');
  const filters = [['all', '全部事件'], ['tools', '工具调用'], ['models', native ? '模型调用' : '模型记账']].map(([key, label]) => `<button type="button" class="trace-filter${filter === key ? ' active' : ''}" data-trace-filter="${key}" aria-pressed="${filter === key}">${label}</button>`).join('');
  const ticks = [0, .25, .5, .75, 1].map((fraction) => `<span>${fmtDuration(total * fraction)}</span>`).join('');
  const hasTools = rows.some((row) => row.kind === 'tool' || row.kind === 'error');
  const missingPhases = item.scope === 'cloud' && (!Number.isFinite(item.first_token) || !Number.isFinite(item.answer_first));
  const note = native ? 'WorkSwarm 原生轨迹：以根跨度为时间轴，阶段可嵌套或重叠；不包含完整网关耗时。仅展示脱敏阶段和时间。'
    : item.scope === 'local' ? '本地云侧历史样例（不属于当前范围的慢请求榜单）：工具区间为调用事件到结果事件的间隔；模型记账只表示时间点，不能当作模型耗时。'
    : hasTools ? '工具区间为调用事件到结果事件的间隔；采集有文件和大小上限，明细可能不完整；模型调用时间未可靠关联。'
    : '当前快照没有逐次工具调用时间，暂无法绘制工具明细；思考与工具阶段不等于单次工具调用。';
  const nativeStatus = !native && item.scope === 'cloud' ? ({
    read_error: ' 原生轨迹数据库读取失败，当前显示请求事件。',
    unavailable: ' 原生轨迹尚不可用，当前显示请求事件。',
    ambiguous: ' 原生轨迹关联存在冲突，当前显示请求事件。',
  }[item.native_trace_state] || '') : '';
  const phaseNote = !native && missingPhases ? ' 部分阶段标记未记录，无法绘制对应区间。' : '';
  const retainedNote = native && typeof item.native_trace_retained_from === 'string'
    ? ` 原生轨迹沿用 ${fmtDateTime(item.native_trace_retained_from)} 的采集结果。` : '';
  const archiveNote = native && item.native_trace_source === 'sfs_archive'
    ? ` 原生跨度来自全量归档，采集于 ${fmtDateTime(item.native_trace_observed_at)}；只读副本一致性未经写入端确认。`
      + (item.native_trace_retained_span_count > 0 ? ` 含 ${item.native_trace_retained_span_count} 个历史保留跨度。` : '') : '';
  const emptyList = filter === 'models' ? '该请求没有可可靠关联的模型记账记录。' : '当前筛选没有可展示的事件。';
  return `<div class="trajectory-head"><div><strong>执行轨迹</strong><span class="muted">${fmtDuration(total)} · ${rows.length} 条记录 · 当前 ${visible.length} 条</span></div><p>${esc(note + nativeStatus + phaseNote + retainedNote + archiveNote)}</p></div>
    <div class="trace-overview" aria-label="轨迹总览"><div class="trace-overview-total"></div><div class="trace-overview-events">${marks}</div></div>
    <div class="trajectory-legend"><span><i class="legend-dot total-dot"></i>本轮运行</span>${native ? '<span><i class="legend-dot phase-dot"></i>运行阶段</span>' : ''}<span><i class="legend-dot event-dot"></i>事件</span><span><i class="legend-dot tool-dot"></i>工具</span><span><i class="legend-dot model-dot"></i>${native ? '模型调用' : '模型记账点'}</span></div>
    ${hasNative ? `<div class="trajectory-toolbar"><div class="trace-filters" aria-label="轨迹来源"><button type="button" class="trace-filter${native ? ' active' : ''}" data-trace-display="native" aria-pressed="${native}">原生分层轨迹</button><button type="button" class="trace-filter${!native ? ' active' : ''}" data-trace-display="events" aria-pressed="${!native}">请求阶段与工具事件</button></div></div>` : ''}
    <div class="trajectory-toolbar"><label><span class="sr-only">搜索轨迹</span><input id="trace-search" type="search" placeholder="搜索事件或工具" autocomplete="off"></label><div class="trace-filters" aria-label="轨迹筛选">${filters}</div></div>
    <div class="trajectory-table"><div class="trajectory-columns"><span>事件</span><span class="trajectory-ticks">${ticks}</span><span>耗时</span></div><details class="trace-group" open><summary class="trace-root-row"><span>${esc(rows[0].label)} <small>${visible.length - 1}</small></span><span class="trace-root-track"><span class="trace-bar trace-total"></span></span><span class="trace-duration">${fmtDuration(total)}</span></summary><div class="trace-event-list">${bars || `<p class="trace-empty">${esc(emptyList)}</p>`}</div></details></div>
    <div id="trace-detail" class="trace-detail" aria-live="polite">点击一条事件查看时间和指标。</div>`;
}

function availableTraceCandidates(doc, localTrace) {
  const cloud = slowTraceCandidates(doc);
  return localTrace ? [...cloud, localTrace] : cloud;
}

function cloudCollectionLabel(collection) {
  if (collection?.collection_source === 'production_sfs_ssh') return 'SFS 生产工作区';
  return collection?.collection_source === 'kubernetes_shared_workspace' ? 'Kubernetes 生产工作区' : '现网';
}

function renderRequestTraces(doc) {
  if (cloudEnvironment(location.search) === 'adx-jiuwen-test-7') {
    globalThis.CurrentRequestAnalysis?.renderRuns(doc, state.rangeDays, todayShanghai());
    const slow = $('legacy-slow-analysis'), all = $('native-all-analysis');
    if (slow) slow.open = true;
    if ($('legacy-slow-summary')) $('legacy-slow-summary').textContent = 'test-7 历史请求观测';
    if ($('legacy-all-analysis')) $('legacy-all-analysis').hidden = true;
    if ($('native-slow-analysis')) $('native-slow-analysis').hidden = true;
    if (all) {
      all.open = true;
      const title = all.querySelector('summary');
      if (title) title.textContent = 'test-7 历史请求明细';
    }
    $('trace-picker').innerHTML = '';
    window.Test7Analysis?.render(doc, state.rangeDays, todayShanghai());
    return;
  }
  globalThis.CurrentRequestAnalysis?.render(doc?.request_analysis, state.rangeDays, todayShanghai());
  const picker = $('trace-picker');
  const result = $('trace-result');
  if (!picker || !result) return;
  // A local, read-only collection is newer than published aggregate snapshots.
  // Keep its coverage explicit; do not mix rows from different populations.
  const publishedTraces = doc?.cloud_trace_collection;
  const traceCollection = state.localCloudTraces || (publishedTraces?.schema === 'digitalmate/cloud-traces@1' ? publishedTraces : null);
  const today = todayShanghai();
  const completeThrough = historyCompleteThrough(state.history);
  const sourceCollection = Array.isArray(traceCollection?.days) ? traceCollection : (doc || {});
  const source = { ...sourceCollection,
    days: cloudTraceScopedDays(sourceCollection.days, state.rangeDays, today, completeThrough) };
  const candidates = availableTraceCandidates(source, state.localTrace);
  const cloudCount = candidates.filter((item) => item.scope === 'cloud').length;
  state.traceCandidates = candidates;
  const traceKey = (item) => `${item.scope}:${item.request_id}`;
  if (!state.traceTouched || !candidates.some((item) => traceKey(item) === state.traceId)) {
    const next = candidates[0];
    const nextId = next ? traceKey(next) : '';
    if (state.traceId !== nextId) {
      state.traceDisplay = 'native';
      state.traceFilter = next?.native_trajectory ? 'all' : 'tools';
    }
    state.traceId = nextId;
  }
  const coverage = traceCollection
    ? `${cloudCollectionLabel(traceCollection)}只读采集于 ${fmtDateTime(traceCollection.generated_at)}：${fmtCount(traceCollection.read_log_count)} / ${fmtCount(traceCollection.binding_count)} 个绑定读取到日志；排名仅覆盖已读取日志中的已结束请求，工具明细可能不完整。`
    : '生产快照采集数据';
  const sampling = traceCollection?.slow_trace_sampling;
  const samplingNote = sampling?.ratio === .1 && sampling?.minimum === 10
    ? ' 每日按已读取日志中的已结束云侧请求数取 10%（向上取整），至少 10 条；不足 10 条时全部展示，按耗时降序选取。' : '';
  const note = (cloudCount ? `${coverage} 当前范围共 ${cloudCount} 条云侧慢请求${traceCollection ? '' : '或超时请求'}。`
    : `${coverage} 当前范围没有可用的云侧慢请求明细。${state.localTrace ? '下方历史样例不属于当前榜单。' : ''}`) + samplingNote;
  const cloudRows = candidates.map((item, index) => ({item, index})).filter(({item}) => item.scope === 'cloud');
  const groups = new Map();
  for (const row of cloudRows) {
    if (!groups.has(row.item.date)) groups.set(row.item.date, []);
    groups.get(row.item.date).push(row);
  }
  const table = cloudRows.length ? `<details class="cloud-trace-list" open><summary>云侧慢请求列表（${fmtCount(cloudRows.length)} 条 · 按日期分组）</summary><div class="cloud-trace-groups">${[...groups].map(([date, rows]) => `<section class="cloud-trace-day" data-trace-day="${esc(date)}"><h4>${esc(date)} <span>${fmtCount(rows.length)} 条 · 按耗时排序</span></h4><div class="table-wrap"><table class="history-table"><thead><tr><th>开始时间</th><th class="num">云侧耗时</th><th>轨迹数据</th><th>request_id</th><th>轨迹</th></tr></thead><tbody>${rows.map(({item,index}) => `<tr><td>${esc(item.start_time ? fmtDateTime(item.start_time) : item.date)}</td><td class="num">${fmtDuration(item.gateway)}</td><td>${Array.isArray(item.native_trajectory?.spans) ? `${fmtCount(item.native_trajectory.spans.length + 1)} 个原生跨度` : Array.isArray(item.tool_events) && item.tool_events.length ? `${fmtCount(item.tool_events.length)} 个工具事件` : '—'}</td><td class="run-id">${esc(item.request_id)}</td><td><button type="button" class="trace-link" data-cloud-select="${index}">查看轨迹</button></td></tr>`).join('')}</tbody></table></div></section>`).join('')}</div></details>` : '';
  const option = ({item, index}) => `<option value="${index}"${traceKey(item) === state.traceId ? ' selected' : ''}>${item.scope === 'local' ? '本地云侧历史样例 · Issue #1031（不受时间筛选）' : '云侧慢请求'} · ${esc(item.start_time ? fmtDateTime(item.start_time) : item.date)} · ${esc(fmtDuration(item.gateway))}${item.scope === 'cloud' ? ` · ${esc(item.request_id)}` : ''}</option>`;
  const options = [...groups].map(([date, rows]) => `<optgroup label="${esc(date)}">${rows.map(option).join('')}</optgroup>`).join('')
    + candidates.map((item, index) => ({item, index})).filter(({item}) => item.scope === 'local').map(option).join('');
  picker.innerHTML = `<p class="trace-scope"><strong>筛选范围：</strong>${esc(cloudTraceRangeLabel(state.rangeDays, today, completeThrough))}</p><p class="data-freshness">${esc(note)}</p>` + table + (candidates.length ? `<label class="trace-select-label" for="trace-select">选择云侧请求 <select id="trace-select">${options}</select></label>` : '');
  result.innerHTML = traceHtml(candidates.find((item) => traceKey(item) === state.traceId));
}

$('request-traces').addEventListener('change', (event) => {
  if (event.target.id !== 'trace-select') return;
  const item = state.traceCandidates?.[Number(event.target.value)];
  if (!item) return;
  state.traceTouched = true;
  state.traceId = `${item.scope}:${item.request_id}`;
  state.traceDisplay = 'native';
  state.traceFilter = item.native_trajectory ? 'all' : 'tools';
  $('trace-result').innerHTML = traceHtml(item);
});

$('request-traces').addEventListener('click', (event) => {
  const select = event.target.closest('[data-cloud-select]');
  if (select) {
    const index = Number(select.dataset.cloudSelect);
    const item = state.traceCandidates?.[index];
    if (!item || item.scope !== 'cloud') return;
    state.traceTouched = true;
    state.traceId = `${item.scope}:${item.request_id}`;
    state.traceDisplay = 'native';
    state.traceFilter = item.native_trajectory ? 'all' : 'tools';
    $('trace-select').value = String(index);
    $('trace-result').innerHTML = traceHtml(item);
    $('trace-result').scrollIntoView({behavior:'smooth', block:'start'});
    return;
  }
  const display = event.target.closest('[data-trace-display]');
  if (display) {
    state.traceDisplay = display.dataset.traceDisplay;
    state.traceFilter = state.traceDisplay === 'native' ? 'all' : 'tools';
    const item = state.traceCandidates?.find((row) => `${row.scope}:${row.request_id}` === state.traceId);
    $('trace-result').innerHTML = traceHtml(item);
    return;
  }
  const filter = event.target.closest('[data-trace-filter]');
  if (filter) {
    state.traceFilter = filter.dataset.traceFilter;
    const item = state.traceCandidates?.find((row) => `${row.scope}:${row.request_id}` === state.traceId);
    $('trace-result').innerHTML = traceHtml(item);
    return;
  }
  const button = event.target.closest('[data-trace-row]');
  if (!button) return;
  const row = state.currentTraceRows?.[Number(button.dataset.traceRow)];
  if (!row) return;
  $('request-traces').querySelectorAll('[data-trace-row]').forEach((node) => node.classList.toggle('selected', node === button));
  const detail = $('trace-detail');
  button.insertAdjacentElement('afterend', detail);
  detail.innerHTML = `<strong>${esc(row.label)}</strong><div>相对开始：${(row.start / 1000).toFixed(3)} 秒 · ${row.duration === 0 ? '记录类型：时间点' : `事件间隔：${(row.duration / 1000).toFixed(3)} 秒`}</div><div>${esc(row.detail || '')}</div>`;
});

$('request-traces').addEventListener('input', (event) => {
  if (event.target.id !== 'trace-search') return;
  const query = event.target.value.trim().toLowerCase();
  $('request-traces').querySelectorAll('[data-trace-row]').forEach((node) => { node.hidden = !node.dataset.traceText.includes(query); });
});

// Local diagnostic artifacts never load from the published GitHub Pages site.
async function loadLocalTrace() {
  if (cloudEnvironment(location.search) !== 'adx-jiuwen') return;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return;
  try {
    const response = await fetch('../data/request-trace-local.json', {cache: 'no-store'});
    if (!response.ok) return;
    const data = await response.json();
    if (!Number.isFinite(data.total_ms) || data.total_ms <= 0 || !Array.isArray(data.tools) || !Array.isArray(data.models)) return;
    state.localTrace = {...data, request_id: 'issue-1031', date: '2026-11-09', scope: 'local', gateway: data.total_ms};
    renderEnv();
  } catch { /* A local diagnostic is optional. */ }
}

// Local production evidence is never loaded from the public site.
async function loadLocalCloudTraces() {
  if (cloudEnvironment(location.search) !== 'adx-jiuwen') return;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return;
  try {
    const response = await fetch('../data/request-cloud-traces-local.json', {cache: 'no-store'});
    if (!response.ok) return;
    const data = await response.json();
    if (!['digitalmate/local-cloud-traces@1', 'digitalmate/cloud-traces@1'].includes(data?.schema) || !Array.isArray(data.days)) return;
    state.localCloudTraces = data;
    renderEnv();
  } catch { /* A local read-only collection is optional. */ }
}

// The production snapshot is optional and may live behind a slow private data
// path. Load it independently so it can never delay or fail the history view.
async function loadProductionMetrics() {
  const target = $('production-metrics');
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(10000)
    : undefined;
  try {
    const response = await fetchDataJson('model-request-metrics.json', { cache: 'no-store', signal });
    state.productionDoc = await response.json();
    if (target) target.innerHTML = productionMetrics(state.productionDoc);
  } catch {
    state.productionDoc = null;
    if (target) target.innerHTML = productionMetrics(null);
  }
}

// Environment latency is optional as well: a missing file or a failed fetch
// must leave the rest of the view untouched.
async function loadEnvLatency() {
  const target = $('env-latency');
  if (!target) return;
  const requestId = ++state.envRequestId;
  const environment = cloudEnvironment(location.search);
  // Two producers can publish this file. An old per-environment export has
  // the same schema but no anomaly block, and it can linger after the pooled
  // collector has moved on. Take the freshest valid document rather than the
  // first one that answers: a stale stub must not hide the analysis.
  const candidates = [];
  let failedStatus = 0;
  for (const name of cloudDailyFiles(environment)) {
    try {
      const response = await fetch(`../data/${name}`, { cache: 'no-store' });
      if (response.ok) candidates.push(await response.json());
      else if (!failedStatus || response.status >= 500) failedStatus = response.status;
    } catch {
      // A missing file simply leaves this candidate out.
    }
  }
  if (requestId !== state.envRequestId) return;
  const freshDaily = newestEnvDaily(candidates, environment);
  state.envRefreshFailed = !freshDaily;
  state.envHttpStatus = freshDaily ? 0 : failedStatus;
  // The freshest latency producer may not carry the independent SFS cache sample.
  const previous = state.envDaily?.env === environment ? state.envDaily : null;
  const prefixCache = newestPrefixCache(candidates, previous?.prefix_cache, environment);
  const hiveDaily = newestHiveDaily(candidates, previous?.hive_daily, environment);
  const cloudReplies = newestCloudReplies(candidates, previous?.cloud_reply_daily, environment);
  state.envDaily = freshDaily ? { ...freshDaily, prefix_cache: prefixCache, hive_daily: hiveDaily, cloud_reply_daily: cloudReplies } : previous;
  if (state.envDaily && environment === 'adx-jiuwen') {
    state.envDaily.request_analysis = newestRequestAnalysis(candidates, previous?.request_analysis);
  }
  syncRangeButtons(false);
  globalThis.DigitalMateBuildVersions?.register(state.envDaily?.build_labels);
  globalThis.DigitalMateBuildVersions?.register(state.envDaily?.reply_ttft_daily?.build_labels);
  const source = $('cloud-environment-source');
  if (source) source.textContent = environment === 'adx-jiuwen-test-7'
    ? 'test-7 测试环境 · 实际请求与工作区聚合；网络包含香港协议探针，用于验证采集链路，不代表手机用户网络耗时。下方模型网关统计仍为现网来源。'
    : '现网 · 不包含 test-7 测试样本。';
  if (!state.envDaily) {
    renderEnv();
    return;
  }
  // The per-environment GateWay / WorkSwarm table is parked for now; the daily
  // charts carry the same measurements in a more readable form.
  renderEnv();
}

function newestPrefixCache(candidates, previous, environment = 'adx-jiuwen') {
  let newest = previous;
  for (const doc of candidates) {
    if (doc?.schema !== 'digitalmate/env-request-latency-daily@1' || doc.env !== environment) continue;
    const cache = doc.prefix_cache;
    if (cache?.schema !== 'digitalmate/prefix-cache-daily@1' || !Array.isArray(cache.days)) continue;
    const observed = Date.parse(cache.observed_at);
    if (Number.isFinite(observed) && (!newest || observed > Date.parse(newest.observed_at))) newest = cache;
  }
  return newest;
}

function newestRequestAnalysis(candidates, previous) {
  let best = previous?.schema === 'digitalmate/production-request-analysis@1' && previous.env === 'adx-jiuwen'
    ? previous : null;
  for (const doc of candidates) {
    if (doc?.schema !== 'digitalmate/env-request-latency-daily@1' || doc.env !== 'adx-jiuwen') continue;
    const stream = doc.request_analysis;
    if (stream?.schema !== 'digitalmate/production-request-analysis@1' || stream.env !== 'adx-jiuwen'
      || !Array.isArray(stream.rows) || !Number.isFinite(Date.parse(stream.observed_at))) continue;
    if (!best || Date.parse(stream.observed_at) >= Date.parse(best.observed_at)) best = stream;
  }
  return best;
}

function newestCloudReplies(candidates, previous, environment = 'adx-jiuwen') {
  let best = previous;
  for (const doc of candidates) {
    if (doc?.schema !== 'digitalmate/env-request-latency-daily@1' || doc.env !== environment) continue;
    const replies = doc.cloud_reply_daily;
    if (replies?.schema !== 'digitalmate/cloud-reply-daily@1' || !Array.isArray(replies.days)) continue;
    if (!Number.isFinite(Date.parse(replies.observed_at))) continue;
    if (!best || Date.parse(replies.observed_at) >= Date.parse(best.observed_at)) best = replies;
  }
  return best;
}

function newestHiveDaily(candidates, previous, environment = 'adx-jiuwen') {
  let newest = previous;
  for (const doc of candidates) {
    if (doc?.schema !== 'digitalmate/env-request-latency-daily@1' || doc.env !== environment) continue;
    const hive = doc.hive_daily;
    if (hive?.schema !== 'digitalmate/hive-daily@1' || !Array.isArray(hive.days)) continue;
    const observed = Date.parse(hive.observed_at);
    if (Number.isFinite(observed) && (!newest || observed > Date.parse(newest.observed_at))) newest = hive;
  }
  return newest;
}

// Pick the freshest valid cloud-side daily document. A legacy per-environment
// export shares this schema but can sit on the data branch long after the
// pooled collector stopped writing it; a stale file must not hide the analysis.
function newestEnvDaily(candidates, environment = 'adx-jiuwen') {
  const freshness = (doc) => {
    const stamp = Date.parse(doc?.cloud_trace_collection?.generated_at || doc?.generated_at || doc?.updated_at || '');
    return Number.isFinite(stamp) ? stamp : -Infinity;
  };
  let daily = null;
  for (const doc of Array.isArray(candidates) ? candidates : []) {
    if (doc?.schema !== 'digitalmate/env-request-latency-daily@1' || doc.env !== environment) continue;
    // A recently re-published document may contain only old days. Prefer the
    // document with the latest actual data day, then its publication time.
    const latestDay = (candidate) => [...(Array.isArray(candidate?.days) ? candidate.days : []), ...(Array.isArray(candidate?.cloud_trace_collection?.days) ? candidate.cloud_trace_collection.days : [])]
      .map((row) => typeof row?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : '')
      .sort().at(-1) || '';
    if (!daily || latestDay(doc) > latestDay(daily)
      || (latestDay(doc) === latestDay(daily) && freshness(doc) > freshness(daily))) daily = doc;
  }
  return daily;
}

// The cloud-side section answers to the same range control as the model side:
// the tiles pick their anchor day and every chart is drawn from the rows of the
// selected trailing window, so both halves of the page describe one period.
function cloudDisplayRow(row) {
  if (!row || typeof row !== 'object') return row;
  let result = { ...row };
  const current = row.current_request_metrics;
  const missingHistogram = ['gateway', 'first_token'].some((key) => row[key]?.n > 0
    && !mergeMetricHistogram(new Map(), row[key]?.histogram, row[key].n));
  const currentCanReplace = ['gateway', 'first_token'].every((key) => !(row[key]?.n > 0)
    || (current?.[key]?.n > 0 && mergeMetricHistogram(new Map(), current[key].histogram, current[key].n)));
  if (current?.gateway?.n > 0 && missingHistogram && currentCanReplace
      && mergeMetricHistogram(new Map(), current.gateway.histogram, current.gateway.n)) {
    result = { ...result, ...current, date: row.date, partial: true, current_sample_used: true };
  }
  // History estimates have a separate population and never replace gateway
  // measurements. They may be newly available even when an old row is kept.
  if (current?.answer_first_history?.n > 0 && current.answer_first_history.n > (result.answer_first_history?.n || 0)) {
    result.answer_first_history = current.answer_first_history;
  }
  return result;
}

function cloudScopedDays(days, rangeDays, today, completeThrough = null) {
  const end = rangeDays === 0 || rangeDays === 1 ? today : (completeThrough || today);
  const eligible = (Array.isArray(days) ? days : []).filter((row) => row?.date <= end);
  return inRange(eligible, rangeDays, end);
}

// The slow-request list is a list of individual observations, not a headline
// aggregate. "All" includes the current partial day; bounded historical
// ranges still match the complete-day window shown on the model card.
function cloudTraceScopedDays(days, rangeDays, today, completeThrough = null) {
  return cloudScopedDays(days, rangeDays, today, Number(rangeDays) === 0 ? today : completeThrough);
}

function cloudTraceWindow(rangeDays, today, completeThrough = null) {
  const range = [0, 1, 7, 30].includes(Number(rangeDays)) ? Number(rangeDays) : 0;
  const end = range === 0 || range === 1 ? today : (completeThrough || today);
  return { range, start: range ? addDays(end, -(range - 1)) : '', end };
}

function cloudTraceRangeLabel(rangeDays, today, completeThrough = null) {
  if (Number(rangeDays) === 0) return `全部可用日期（含 ${today} 截至采集的数据）`;
  if (Number(rangeDays) === 1) return `${today}（当天截至采集）`;
  const end = completeThrough || today;
  return `${addDays(end, -(Number(rangeDays) - 1))} 至 ${end}（按完整日）`;
}

const LATENCY_DISTRIBUTION_BUCKETS = [
  [1000, '< 1 秒'], [3000, '1–3 秒'], [10000, '3–10 秒'],
  [30000, '10–30 秒'], [60000, '30–60 秒'], [180000, '1–3 分钟'],
  [300000, '3–5 分钟'], [600000, '5–10 分钟'], [Infinity, '≥ 10 分钟'],
];
const LATENCY_DISTRIBUTION_MODES = {
  failed: { title: '失败请求时延分布', scope: '已结束且具有完整耗时的网关流异常请求。' },
  slow: { title: '慢请求时延分布', scope: '各日按请求耗时取最慢 10%（向上取整），至少 10 条，不足 10 条时全取。' },
  all: { title: '全量请求时延分布', scope: '所选日期内已采集且具有完整耗时的全部已结束请求。' },
};

function aggregateAnalysisLatency(rows, mode) {
  const bins = new Map();
  let n = 0, sum = 0, validSum = true, coveredDays = 0, partial = false, retained = false;
  for (const row of rows) {
    const distribution = row.request_latency_distributions;
    const supported = distribution?.schema === 'digitalmate/request-latency-distributions@1';
    if (mode === 'slow' && (distribution?.slow_policy?.ratio !== .1 || distribution?.slow_policy?.minimum !== 10)) continue;
    const metric = supported ? distribution[mode] : mode === 'all' ? row.gateway : null;
    if (!Number.isSafeInteger(metric?.n) || metric.n < 0 || !Number.isSafeInteger(n + metric.n)) continue;
    if (metric.n > 0 && !mergeMetricHistogram(bins, metric.histogram, metric.n)) continue;
    if (!metric.n && metric.histogram?.length) continue;
    n += metric.n;
    coveredDays++;
    if (metric.n) {
      if (!Number.isFinite(metric.sum) || metric.sum < 0) validSum = false;
      else sum += metric.sum;
    }
    partial ||= Boolean(distribution?.partial || row.partial);
    retained ||= Boolean(distribution?.retained);
  }
  const sorted = [...bins.entries()].sort((a, b) => a[0] - b[0]);
  const midpoint = (index) => index === -1001 ? 0 : 1.02 ** (index + .5);
  const counts = LATENCY_DISTRIBUTION_BUCKETS.map(() => 0);
  for (const [index, count] of sorted) {
    const bucket = LATENCY_DISTRIBUTION_BUCKETS.findIndex(([upper]) => midpoint(index) < upper);
    counts[bucket] += count;
  }
  const percentile = (q) => {
    let seen = 0;
    for (const [index, count] of sorted) {
      seen += count;
      if (seen >= Math.ceil(n * q)) return midpoint(index);
    }
    return null;
  };
  return { n, counts, coveredDays, days: rows.length, partial, retained,
    mean: n && validSum && Number.isFinite(sum) ? sum / n : null,
    p50: percentile(.5), p95: percentile(.95) };
}

function analysisLatencyHtml(rows, mode) {
  const config = LATENCY_DISTRIBUTION_MODES[mode];
  const stats = aggregateAnalysisLatency(rows, mode);
  if (!stats.n) return '';
  const known = stats.coveredDays > 0;
  const approximate = (value) => Number.isFinite(value) ? `≈${fmtDuration(value)}` : '—';
  const bars = stats.n ? `<div class="latency-distribution-bars" aria-label="各时延区间的请求数与占比">
    ${LATENCY_DISTRIBUTION_BUCKETS.map(([, label], index) => {
      const count = stats.counts[index];
      const share = count / stats.n * 100;
      return `<div class="latency-distribution-row" data-latency-bucket="${index}" data-count="${count}">
        <span>${esc(label)}</span><span class="latency-distribution-track" aria-hidden="true"><span style="width:${share.toFixed(3)}%"></span></span>
        <span class="latency-distribution-count">${fmtCount(count)} <span class="muted">(${fmtPercent(share)})</span></span>
      </div>`;
    }).join('')}</div>` : `<p class="empty">${known ? '所选范围没有已采集且符合该分类的有效时延样本。' : '等待采集该分类的时延分布；缺失数据不计为零。'}</p>`;
  const notes = [
    '时延口径：网关受理 → 请求结束。', config.scope,
    '区间计数与 P50/P95 按可合并分桶近似统计；均值按样本数加权。',
    stats.coveredDays < stats.days && `另有 ${fmtCount(stats.days - stats.coveredDays)} 个日志日缺少可用分布，仅统计已有样本。`,
    stats.partial && '包含部分日或日志覆盖不全的样本。',
    stats.retained && '包含日志轮转前保留的历史分布。',
  ].filter(Boolean).join(' ');
  const range = rows.length ? `${esc(rows[0].date)} 至 ${esc(rows.at(-1).date)}` : '所选时间范围';
  return `<section class="trend-card latency-distribution" data-latency-distribution="${mode}" aria-label="${config.title}">
    <div class="trend-head"><h3>${config.title}</h3><span class="muted">${range} · 分布覆盖 ${fmtCount(stats.coveredDays)} / ${fmtCount(stats.days)} 个日志日</span></div>
    <dl class="latency-distribution-summary">
      <div><dt>有效样本</dt><dd data-latency-stat="n">${known ? fmtCount(stats.n) : '—'}</dd></div>
      <div><dt>平均时延</dt><dd data-latency-stat="mean">${fmtDuration(stats.mean)}</dd></div>
      <div><dt>P50</dt><dd data-latency-stat="p50">${approximate(stats.p50)}</dd></div>
      <div><dt>P95</dt><dd data-latency-stat="p95">${approximate(stats.p95)}</dd></div>
    </dl>${bars}<p class="stat-hint">${esc(notes)}</p>
  </section>`;
}

function renderAnalysisLatencyDistributions(doc) {
  for (const mode of Object.keys(LATENCY_DISTRIBUTION_MODES)) {
    const target = $(`analysis-${mode}-latency`);
    if (target) target.innerHTML = cloudEnvironment(location.search) === 'adx-jiuwen-test-7'
      ? '' : analysisLatencyHtml(doc?.days || [], mode);
  }
  const dates = (doc?.days || []).filter(row => row.gateway?.n > 0).map(row => row.date).sort();
  const sampleRange = dates.length ? `${dates[0]} 至 ${dates.at(-1)}` : '所选范围没有历史样本';
  for (const mode of ['slow', 'all']) {
    const summary = $(`legacy-${mode}-summary`);
    if (summary) summary.textContent = `历史网关${mode === 'slow' ? '慢请求' : '请求分布'} · ${sampleRange} · 与当前 Hive / Bee 口径分别统计`;
  }
}

function setAnalysisView(view, { focus = false } = {}) {
  const next = ['failed', 'slow', 'all'].includes(view) ? view : 'failed';
  state.analysisView = next;
  const root = $('version-analysis');
  if (!root) return;
  root.querySelectorAll('[data-analysis-view]').forEach((button) => {
    const selected = button.dataset.analysisView === next;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  });
  for (const name of ['failed', 'slow', 'all']) $(`analysis-${name}`).hidden = name !== next;
  if (next === 'slow') renderRequestTraces(state.envDaily);
  if (focus) root.querySelector(`[data-analysis-view="${next}"]`)?.focus();
}

function cloudRequestSampleStatus(doc, today) {
  const fields = ['gateway', 'first_token', 'answer_first', 'react'];
  const dates = (doc?.days || []).filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row?.date)
    && row.date <= today && fields.some((key) => Number.isSafeInteger(row[key]?.n) && row[key].n > 0))
    .map((row) => row.date).sort();
  const latest = dates.at(-1);
  const lagDays = latest ? Math.round((Date.parse(today) - Date.parse(latest)) / 86400000) : null;
  return { latest, lagDays, historical: lagDays > 1 };
}

// Select exactly this calendar day. Never fill a missing report with another day.
function dailySummary(doc, date) {
  const at = stream => (Array.isArray(stream?.days) ? stream.days : []).find(row => row?.date === date);
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const measured = value => Number.isFinite(value) && value >= 0 ? value : null;
  const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
  const retainedStreams = Array.isArray(doc?.retained_streams) ? doc.retained_streams : [];
  const stream = (key, schema) => doc?.[key]?.schema === schema ? doc[key] : null;
  const reply = stream('reply_ttft_daily', 'digitalmate/reply-ttft-daily@1');
  const hive = stream('hive_daily', 'digitalmate/hive-daily@1');
  const replyDay = at(reply), hiveDay = at(hive);
  const networkDay = doc?.schema === 'digitalmate/env-request-latency-daily@1' ? at(doc) : undefined;
  const meta = (stream, day, streamKey, missing) => {
    const network = streamKey === 'network';
    const coverage = network ? (doc?.network_coverage || {}) : (stream?.coverage || {});
    const read = count(coverage.read) ?? count(coverage.read_nodes)
      ?? (network ? count(doc?.readable_streams?.network) : null);
    const expected = count(coverage.expected) ?? count(coverage.expected_nodes)
      ?? (network ? count(doc?.coverage?.expected) : null);
    const incomplete = Boolean(day?.network_partial || (read !== null && expected !== null && read < expected)
      || ['missing', 'incomplete', 'transport_incomplete', 'read_errors', 'unresolved_bindings', 'failed']
        .some(key => Number.isFinite(coverage[key]) && coverage[key] > 0));
    // A retained row owns its original timestamp. A newer snapshot from another
    // producer must not make a retained network or reply measurement look fresh.
    const observedAt = (network ? stamp(day?.network_observed_at) : null) || stamp(day?.observed_at)
      || (network ? stamp(day?.telemetry_observed_at) : null)
      || (day && !network && !day.retained ? stamp(stream?.observed_at) : null);
    return {
      observedAt,
      coverage: {
        partial: Boolean(day && (day.partial || day.network_partial)),
        retained: Boolean(day?.retained || stream?.retained || retainedStreams.includes(streamKey)),
        incomplete, missing, read, expected,
        unit: count(coverage.read) === null && count(coverage.read_nodes) !== null ? '节点' : '工作区',
      },
    };
  };
  const rows = [];
  const timing = (key, label, value, stream, day, streamKey, source, sampleUnit, fields = ['mean_ms', 'p50_ms', 'p95_ms']) => {
    const n = count(value?.n);
    const select = row => ['reply', 'database'].includes(streamKey) ? row?.metrics?.[key] : row?.[key];
    const lastDay = (Array.isArray(stream?.days) ? stream.days : [])
      .filter(row => row?.date <= date && count(select(row)?.n) > 0)
      .sort((a, b) => a.date.localeCompare(b.date)).at(-1);
    const lastSuccess = lastDay ? { date: lastDay.date, observedAt: meta(stream, lastDay, streamKey, false).observedAt } : null;
    const metadata = meta(stream, day, streamKey, n === null);
    const missingReason = n > 0 ? '' : n === 0 ? '无有效样本'
      : metadata.coverage.incomplete || metadata.coverage.retained ? '采集不完整，未取得该指标'
      : !day ? '该日未上报' : '该指标未上报';
    const cohorts = streamKey === 'reply' ? Object.fromEntries(Object.entries(day?.metrics_by_version || {})
      .filter(([, metrics]) => count(metrics?.[key]?.n) > 0).map(([version, metrics]) => [version, metrics[key]])) : {};
    rows.push({
      key, label: CLOUD_LATENCY_METRICS.find(([metric]) => metric === key)?.[1] || label,
      n, unit: 'ms', source, sampleUnit, lastSuccess, missingReason, cohorts,
      mean: n > 0 ? measured(value[fields[0]]) : null,
      p50: n > 0 ? measured(value[fields[1]]) : null,
      p95: n > 0 ? measured(value[fields[2]]) : null,
      p99: n > 0 ? measured(value[fields[2].replace('95', '99')]) : null,
      ...metadata,
    });
  };
  // Current latency metrics use one measurement definition. Legacy wall-clock
  // quick_send records cannot fill missing reply-ttft days or last-success data.
  timing('quick_reply', 'BeeBou 快回复', replyDay?.metrics?.quick_reply,
    reply, replyDay, 'reply', '回复时序', '条用户输入');
  timing('normal_reply_bee', 'Bee 首字', replyDay?.metrics?.normal_reply_bee,
    reply, replyDay, 'reply', '回复时序', '个 Bee Run');
  timing('final_reply', 'Bee 最终答复', replyDay?.metrics?.final_reply,
    reply, replyDay, 'reply', '回复时序', '个 Bee Run');
  timing('bee_queue_wait', 'Bee 调度等待', hiveDay?.metrics?.bee_queue_wait,
    hive, hiveDay, 'database', 'Hive 调度', '个调度样本');
  for (const [key, label] of [
    ['uplink_send', '端云请求上行'],
    ['downlink_first_text', '端云首字下行'],
    ['downlink_terminal', '端云结束帧下行'],
  ]) {
    timing(key, label, networkDay?.[key], doc, networkDay, 'network',
      doc?.env === 'adx-jiuwen-test-7' ? '网络观测（含协议探针）' : '端云网络观测',
      '个校时帧', ['mean', 'p50', 'p95']);
  }
  return { date, environment: doc?.env, rows, hasData: rows.some(row => row.n > 0) };
}

function dailySummaryHtml(summary, { coverageOpen = false } = {}) {
  const duration = value => value === null ? '—'
    : value >= 1000 ? (value / 1000).toFixed(2) + ' s' : Number(value.toFixed(1)) + ' ms';
  const coverage = item => {
    const flags = [];
    if (item.coverage.missing) flags.push('暂无数据');
    else if (item.n === 0) flags.push('无有效样本');
    if (item.coverage.partial) flags.push('部分日');
    if (item.coverage.retained) flags.push('保留样本');
    if (item.coverage.incomplete) flags.push('采集覆盖不完整');
    if (item.coverage.read !== null && item.coverage.expected !== null) {
      flags.push('读取 ' + item.coverage.read + ' / ' + item.coverage.expected + ' ' + item.coverage.unit
        + (item.coverage.expected > 0 ? '（' + Math.round(item.coverage.read / item.coverage.expected * 100) + '%）' : ''));
    }
    return flags.join(' · ');
  };
  const time = item => item.observedAt
    ? '<time datetime="' + esc(item.observedAt) + '">' + esc(fmtDateTime(item.observedAt)) + '</time>'
    : '采集时间未知';
  const available = summary.rows.filter(item => item.n > 0);
  const compactRows = available.map(item => '<tr data-daily-metric="' + esc(item.key) + '">'
    + '<th scope="row">' + esc(item.label) + '</th><td class="daily-primary">' + duration(item.p50) + '</td>'
    + '<td>' + fmtCount(item.n) + '</td><td>' + esc(latencyStatus(item))
    + '</td></tr>').join('');
  const rows = summary.rows.map(item => '<tr data-daily-detail="' + esc(item.key) + '">'
    + '<th scope="row">' + esc(item.label) + '<small>' + esc(item.source) + ' · ' + esc(item.sampleUnit)
    + '</small><small class="daily-coverage">' + esc(coverage(item)) + '</small>'
    + (!(item.n > 0) ? '<small>' + esc(item.missingReason) + ' · 最近上报：' + esc(lastLatencyReport(item)) + '</small>' : '') + '</th>'
    + '<td>' + duration(item.mean) + '</td><td>' + duration(item.p50) + '</td><td>' + duration(item.p95) + '</td><td>' + duration(item.p99) + '</td>'
    + '<td>' + fmtCount(item.n) + '</td><td class="daily-observed">' + time(item) + '</td></tr>').join('');
  return '<section class="daily-yesterday" aria-label="昨日实际数据">'
    + '<p class="daily-freshness">北京时间 00:00–24:00 · 与下方核心指标同口径</p>'
    + (available.length ? '<div class="daily-table-scroll"><table class="daily-table daily-compact-table">'
    + '<thead><tr><th scope="col">指标</th><th scope="col">总体 P50</th><th scope="col">样本 n</th><th scope="col">状态</th></tr></thead>'
    + '<tbody>' + compactRows + '</tbody></table></div>' : '<p class="daily-empty" role="status">昨日核心指标暂无已采集数据。</p>')
    + '<details class="daily-details"' + (coverageOpen ? ' open' : '') + '><summary>缺样本与采集说明'
    + (available.length < summary.rows.length ? '（' + (summary.rows.length - available.length) + ' 项缺样本）' : '') + '</summary>'
    + '<div class="daily-table-scroll" role="region" aria-label="昨日详细时延指标表，可横向滚动" tabindex="0">'
    + '<table class="daily-table daily-detail-table"><caption>昨日时延与采集覆盖</caption>'
    + '<thead><tr><th scope="col">指标 / 覆盖情况</th><th scope="col">均值</th><th scope="col">P50</th>'
    + '<th scope="col">P95</th><th scope="col">P99</th><th scope="col">样本 n</th><th scope="col">采集时间（北京时间）</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>'
    + '<p class="daily-note">— 表示暂无有效数据，不计为 0。各项样本量不可相加。'
    + (summary.environment === 'adx-jiuwen-test-7' ? '网络含香港协议探针，不代表手机用户网络耗时。' : '') + '</p>'
    + '</details></section>';
}

function latencyStatus(item) {
  if (!(item.n > 0)) return item.missingReason;
  const flags = [];
  if (item.p50 === null) flags.push('缺 P50');
  if (item.n < 10) flags.push('小样本');
  if (item.coverage.partial || item.coverage.incomplete) flags.push('覆盖不完整');
  if (item.coverage.retained) flags.push('保留样本');
  return flags.join(' · ') || '已上报';
}

function lastLatencyReport(item) {
  const last = item.lastSuccess;
  return last ? last.date + ' · ' + (last.observedAt ? fmtDateTime(last.observedAt) : '采集时间未知') : '暂无记录';
}

function dailyBrief(doc, today) {
  const date = addDays(today, -1);
  const current = dailySummary(doc, date), previous = dailySummary(doc, addDays(date, -1));
  const describe = (key, label, unit = 's') => {
    const item = current.rows.find(row => row.key === key);
    const before = previous.rows.find(row => row.key === key);
    if (!(item.n > 0) || item.p50 === null) return `${label} P50 尚缺样本`;
    const formatted = (item.p50 / (unit === 's' ? 1000 : 1)).toFixed(unit === 's' ? 2 : 1);
    const lead = `${label} P50 ${formatted}${unit}（n=${item.n}）`;
    if ([item, before].some(row => row.coverage.partial || row.coverage.incomplete || row.coverage.retained))
      return `${lead}，覆盖不完整，暂不判趋势`;
    if (!(item.n >= 10 && before.n >= 10 && before.p50 > 0) || item.source !== before.source)
      return `${lead}，相邻日同口径样本不足，暂不判趋势`;
    const delta = (item.p50 / before.p50 - 1) * 100;
    return `${lead}，较前日${Math.abs(delta) < .05 ? '持平' : `${delta > 0 ? '上升' : '下降'} ${Math.abs(delta).toFixed(1)}%`}`;
  };
  return { date, sentences: [
    `${date}：${describe('quick_reply', '快回')}；${describe('final_reply', '最终答复')}。`,
    `${describe('bee_queue_wait', 'Bee 调度')}；${describe('uplink_send', '上行', 'ms')}。`,
  ] };
}

function dailyBriefHtml(doc, today, disclosure = {}) {
  const summary = dailySummary(doc, addDays(today, -1));
  const brief = dailyBrief(doc, today);
  const environment = doc?.env === 'adx-jiuwen-test-7' ? 'test-7' : '现网';
  return '<h3>日报 <span class="daily-date">' + environment + ' · ' + esc(summary.date) + ' · 昨日</span></h3>'
    + dailySummaryHtml(summary, disclosure)
    + '<details class="daily-trend-summary"' + (disclosure.changesOpen ? ' open' : '') + '><summary>较前日变化</summary>'
    + brief.sentences.map(sentence => '<p>' + esc(sentence) + '</p>').join('') + '</details>';
}

function test7RunPanel(daily, range, today) {
  const runs = daily?.agent_runs;
  if (daily?.env !== 'adx-jiuwen-test-7' || runs?.schema !== 'digitalmate/test7-agent-runs@1'
      || !Number.isFinite(Date.parse(runs.observed_at)) || !Array.isArray(runs.days)) return '';
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  if (!valid(runs.read) || !valid(runs.expected) || runs.read > runs.expected) return '';
  const days = cloudScopedDays(runs.days.filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day?.date)
    && [day.completed, day.failed, day.cancelled, day.completed_ms].every(valid)), range, today);
  const mean = row => row.completed ? Math.round(row.completed_ms / row.completed).toLocaleString('zh-CN') + ' ms' : '—';
  const max = Math.max(1, ...days.map(row => row.completed_ms / (row.completed || 1)));
  const rows = days.reverse().map(row => {
    const width = 100 * (row.completed_ms / (row.completed || 1)) / max;
    return `<tr><th scope="row">${esc(row.date)}</th><td>${fmtCount(row.completed)}</td>
      <td>${fmtCount(row.failed)}</td><td>${fmtCount(row.cancelled)}</td>
      <td class="run-duration"><span style="width:${width}%" aria-hidden="true"></span><b>${mean(row)}</b></td></tr>`;
  }).join('');
  const delayed = runs.retained || Date.now() - Date.parse(runs.observed_at) > 6 * 3600000;
  const stateLabel = delayed ? '沿用上次快照' : runs.read < runs.expected ? '采集不完整' : '采集时间';
  return `<section class="test7-runs" aria-label="test-7 服务端运行">
    <h3>test-7 · Agent 服务端运行</h3>
    <p>${stateLabel} ${esc(fmtDateTime(runs.observed_at))} · 工作区 ${runs.read}/${runs.expected} · 北京时间</p>
    ${rows ? `<div class="run-table"><table><thead><tr><th scope="col">受理日</th><th scope="col">完成</th><th scope="col">失败</th><th scope="col">取消</th><th scope="col">完成平均耗时</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p>${runs.read ? '所选时间范围没有已结束的运行。' : '本次未能读取服务端运行数据。'}</p>`}
    <p>按受理日统计最近 31 天已结束的运行。耗时从服务端受理算到运行完成，仅计算成功记录，不含手机端和网络耗时。</p>
  </section>`;
}

function test7LegacySourceNotice(daily) {
  const stamp = daily?.legacy_sources_absent_at;
  if (daily?.env !== 'adx-jiuwen-test-7' || typeof stamp !== 'string'
      || !Number.isFinite(Date.parse(stamp))) return '';
  return `${esc(fmtDateTime(stamp))} 已连接 test-7，未找到旧版数据目录。历史曲线沿用上次快照，模拟器实测单独展示`;
}

function test7PerformancePanel(daily, range, today) {
  if (daily?.env !== 'adx-jiuwen-test-7') return '';
  const check = daily.performance_check;
  const clientOnly = check?.schema === 'digitalmate/test7-client-check@1';
  if ((!clientOnly && check?.schema !== 'digitalmate/test7-performance-check@1')
      || !Number.isFinite(Date.parse(check.observed_at))) return '';
  const date = todayShanghai(new Date(check.observed_at));
  if (!cloudScopedDays([{ date }], range, today).length) return '';
  const stages = [
    ['tap_to_persist', '本地持久化'], ['tap_to_wire', '发出请求'], ['tap_to_ack', '收到受理确认'],
    ['tap_to_first_receive', '首条接收'], ['tap_to_first_visible', '首条可见'],
    ['tap_to_final_receive', '最终接收'], ['tap_to_final_visible', '最终可见'],
  ];
  const count = key => Number.isSafeInteger(check[key]) && check[key] >= 0 ? fmtCount(check[key]) : '未知';
  const measured = ms => Number.isFinite(ms) && ms >= 0 && ms <= 86400000;
  const maxMs = Math.max(0, ...stages.map(([key]) => check.ms?.[key]).filter(measured));
  const lines = stages.map(([key, label]) => {
    const ms = check.ms?.[key];
    const bar = measured(ms) && maxMs > 0 ? `<span class="duration-bar" style="width:${100 * ms / maxMs}%"></span>` : '';
    return `<tr><th scope="row">${label}</th><td aria-hidden="true">${bar}</td><td>${measured(ms) ? ms.toLocaleString('zh-CN', { maximumFractionDigits: 3 }) + ' ms' : '未采集'}</td></tr>`;
  }).join('');
  return `<section class="test7-check" aria-label="test-7 端云实测">
    <h3>test-7 模拟器单次请求 · ${esc(fmtDateTime(check.observed_at))}</h3>
    <p>${clientOnly ? '仅有端侧数据，未关联服务端记录。' : '端云已按同一操作关联。'}各阶段耗时均从点击发送起算，使用端侧时钟。此样本单独展示，不计入下方历史曲线。</p>
    <table><thead><tr><th scope="col">端侧阶段</th><th aria-hidden="true"></th><th scope="col">累计耗时</th></tr></thead><tbody>${lines}</tbody></table>
    <p>客户端 RPC ${count('rpc_spans')} 条 · 采集批次丢弃 ${count('client_dropped')} 条</p>
    ${clientOnly ? '' : `<p>服务端事件 ${count('server_facts')} 条 · 组件耗时记录 ${count('owner_spans')} 条 · 批次报告丢失 ${count('server_losses')} 条</p>`}
  </section>`;
}

function renderEnv() {
  const target = $('env-latency');
  if (!target) return;
  const daily = state.envDaily;
  const brief = $('cloud-daily-brief');
  if (brief) {
    const disclosure = {
      coverageOpen: brief.querySelector?.('.daily-details')?.open || false,
      changesOpen: brief.querySelector?.('.daily-trend-summary')?.open || false,
    };
    const runPanel = test7RunPanel(daily, state.rangeDays, todayShanghai());
    const dailyHtml = dailyBriefHtml(daily || { env: cloudEnvironment(location.search) }, todayShanghai(), disclosure);
    brief.innerHTML = runPanel && daily.legacy_sources_absent_at
      ? runPanel + '<details class="test7-history"><summary>旧版指标日报（历史快照）</summary>' + dailyHtml + '</details>'
      : runPanel + dailyHtml;
  }
  const failures = $('analysis-failures');
  const slowSummary = $('analysis-slow-summary');
  if (!daily) {
    renderAnalysisLatencyDistributions(null);
    const name = cloudEnvironment(location.search) === 'adx-jiuwen-test-7' ? 'test-7' : '现网';
    const status = state.envHttpStatus ? `（HTTP ${state.envHttpStatus}）` : '';
    target.innerHTML = `<p class="empty" role="status">${name} 采集快照读取失败${status}。请稍后重试。</p>`;
    if (failures) failures.innerHTML = envFailureAnalysis(null);
    if (slowSummary) slowSummary.innerHTML = cloudEnvironment(location.search) === 'adx-jiuwen-test-7' ? '' : envAnomaly(null);
    renderRequestTraces(null);
    return;
  }
  const all = Array.isArray(daily.days) ? daily.days.filter((row) => row && row.date) : [];
  // Match the model summary's completed-day anchor; Today still shows today.
  // Historical rows with incomplete coverage remain visible and labelled.
  const completeThrough = daily.env === 'adx-jiuwen-test-7' ? todayShanghai() : historyCompleteThrough(state.history);
  const scoped = { ...daily, days: cloudScopedDays(all, state.rangeDays, todayShanghai(), completeThrough).map(cloudDisplayRow),
    hive_daily: daily.hive_daily ? { ...daily.hive_daily, days: cloudScopedDays(daily.hive_daily.days, state.rangeDays, todayShanghai(), completeThrough) } : undefined,
    rpc_daily: daily.rpc_daily ? { ...daily.rpc_daily, days: cloudScopedDays(daily.rpc_daily.days, state.rangeDays, todayShanghai(), completeThrough) } : undefined,
    legacy_failure_daily: daily.legacy_failure_daily ? { ...daily.legacy_failure_daily, days: cloudScopedDays(daily.legacy_failure_daily.days, state.rangeDays, todayShanghai(), completeThrough) } : undefined };
  renderAnalysisLatencyDistributions(scoped);
  if (failures) { failures.innerHTML = envFailureAnalysis(scoped); refineCharts(failures); }
  if (slowSummary) { slowSummary.innerHTML = daily.env === 'adx-jiuwen-test-7' ? '' : envAnomaly(scoped); refineCharts(slowSummary); }
  renderRequestTraces(daily);
  const latestObserved = scoped.days.at(-1)?.observed_at;
  const snapshotTime = daily.generated_at || daily.updated_at;
  const ageStamp = latestObserved || snapshotTime;
  const stale = Number.isFinite(Date.parse(ageStamp)) && Date.now() - Date.parse(ageStamp) > 6 * 60 * 60 * 1000;
  const readTime = daily.cloud_trace_collection?.generated_at || latestObserved || snapshotTime;
  const timeText = readTime ? `文件读取于 ${esc(fmtDateTime(readTime))}` : '文件读取时间未知';
  const sampleStatus = cloudRequestSampleStatus(daily, todayShanghai());
  const sampleNote = sampleStatus.latest
    ? `<div class="env-data-notes" role="status"><div><strong>请求样本</strong><span>最新实际样本日 ${esc(sampleStatus.latest)}${sampleStatus.historical ? ` · 距今天 ${fmtCount(sampleStatus.lagDays)} 天 · 以下请求时延曲线为历史数据` : ''}</span></div></div>` : '';
  const requestOnly = scoped.days.some((row) => row.source === 'workspace_request_logs');
  const warnings = [
    test7LegacySourceNotice(daily),
    stale && !daily.legacy_sources_absent_at && '超过 6 小时未更新，请检查采集任务',
    state.envRefreshFailed && `刷新失败，保留上次快照${state.envHttpStatus ? '（HTTP ' + state.envHttpStatus + '）' : ''}`,
    daily.retained_streams?.length && '部分数据流读取失败，保留其旧快照；请核对各流采集时间',
    state.rangeDays === 1 && !scoped.days.length && (daily.env === 'adx-jiuwen-test-7' ? '当天暂无网络曲线样本' : '尚无当天采集数据'),
    requestOnly && '模型用量及 Token 基于日志记录，可能重复；网关流异常率不代表业务请求失败率；工具耗时尚未完整采集',
  ].filter(Boolean);
  const freshness = `<div class="env-data-notes" aria-label="数据说明"><div><strong>文件读取</strong><span>${timeText}</span></div>${warnings.length ? `<div><strong>数据限制</strong><span>${warnings.join('；')}。</span></div>` : ''}<div><strong>覆盖标记</strong><span>* 表示部分日或日志覆盖不全。</span></div></div>`;
  const sequenceOverview = sequenceOverviewPanel(daily, scoped, state.rangeDays, todayShanghai(), completeThrough);
  const lifecycleCharts = lifecycleChartsPanel(daily, scoped, state.rangeDays, todayShanghai(), completeThrough);
  const dailyTable = dailyCoverageTablePanel(daily, scoped, state.rangeDays, todayShanghai(), completeThrough);
  const prefixCache = prefixCachePanel(daily.prefix_cache, state.rangeDays, todayShanghai(), completeThrough);
  target.innerHTML = `${test7PerformancePanel(daily, state.rangeDays, todayShanghai())}${freshness}${sequenceOverview}${lifecycleCharts}${dailyTable}${prefixCache}`;
  refineCharts(target, state.cloudReleases);
}

function requireCurrentMetricsVersion(history) {
  if (!Number.isInteger(history?.metrics_version) || history.metrics_version < 6) {
    throw new Error('数据口径版本过旧，请等待采集任务完成历史数据重建');
  }
}

async function load() {
  void loadEnvLatency();
  void loadCloudReleases();
  try {
    const response = await fetch('../data/production-model-history.json', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const history = await response.json();
    if (!history || typeof history !== 'object' || !history.cases) {
      throw new Error('history.json 缺少 cases');
    }
    requireCurrentMetricsVersion(history);
    state.history = history;
    state.model = busiestModel(history);
    void loadProductionMetrics();
    void loadLocalTrace();
    void loadLocalCloudTraces();
    const cases = sortedCases();
    state.selected = cases.find((entry) => entry.id === 'DM-WF-BACK-01')?.id || cases[0]?.id || null;
    render();
    showView(viewFromHash(), { updateHash: false });
  } catch (error) {
    const hint =
      location.protocol === 'file:'
        ? '请从 dashboard/e2e-performance 目录启动本地 HTTP 服务，例如：python3 -m http.server 8787'
        : '请配置现网每日聚合数据（production-model-history.json）。';
    const isServiceError = /^HTTP 5\d\d$/.test(error.message);
    showError(isServiceError
      ? `现网模型历史读取失败（${error.message}）。请稍后重试。端到端指标按所选环境独立加载。`
      : `现网指标统计暂不可用：${error.message}。${hint}`);
  }
}

async function refreshProductionSnapshots() {
  const refreshModels = async () => {
    try {
      const response = await fetch('../data/production-model-history.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const history = await response.json();
      if (!history || typeof history !== 'object' || !history.cases) throw new Error('history missing cases');
      requireCurrentMetricsVersion(history);
      state.history = history;
      await loadCloudReleases(false);
      renderHeader();
      renderModels();
      $('error').hidden = true;
    } catch {
      const updated = $('updated');
      if (updated && !updated.textContent.includes('刷新失败')) updated.textContent += ' · 刷新失败，保留上次快照';
    }
  };
  await Promise.allSettled([loadEnvLatency(), refreshModels()]);
}
setInterval(refreshProductionSnapshots, 5 * 60 * 1000);

$('case-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-case-id]');
  if (!button) return;
  state.selected = button.dataset.caseId;
  render();
});

$('tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[data-view]');
  if (!button) return;
  showView(button.dataset.view);
});

// The comparison card doubles as a switcher: clicking a model name drills into
// that model's summary, trends and table below.
$('model-compare').addEventListener('click', (event) => {
  const button = event.target.closest('[data-select-model]');
  if (!button) return;
  state.model = button.dataset.selectModel;
  renderModels();
  const focused = [...document.querySelectorAll('[data-select-model]')].find((item) => item.dataset.selectModel === state.model);
  focused?.focus();
});

// The regression banner jumps to the curve card without touching the hash:
// the hash routes the view, so a real anchor would read as navigation.
$('model-insights').addEventListener('click', (event) => {
  const button = event.target.closest('[data-jump]');
  if (!button) return;
  document.getElementById(button.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

$('granularity-select').addEventListener('change', (event) => {
  state.granularity = event.target.value === 'weekly' ? 'weekly' : 'daily';
  renderModels();
});

$('model-section')?.addEventListener('toggle', (event) => {
  hideChartHover();
  // Measure charts after the disclosure exposes their container width.
  if (event.target.open && state.history && state.view === 'models') renderTrends();
});

function handleRangeClick(event) {
  const button = event.target.closest('[data-range]');
  if (!button || button.disabled) return;
  const value = Number(button.dataset.range);
  state.rangeDays = Number.isFinite(value) && value > 0 ? value : 0;
  state.cloudTrend.start = '';
  state.cloudTrend.end = '';
  if (state.history) renderHeader();
  renderModels();
}
$('model-controls').addEventListener('click', handleRangeClick);
$('floating-range-controls').addEventListener('click', handleRangeClick);
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin || event.source !== window.parent) return;
  if (event.data?.type === 'production-metrics-range-request') {
    syncRangeButtons(false);
  } else if (event.data?.type === 'production-metrics-range-select' && [0, 1, 7, 30].includes(event.data.range)) {
    const button = document.querySelector(`#model-controls [data-range="${event.data.range}"]`);
    if (button && !button.disabled) button.click();
  }
});
document.addEventListener('production-metrics-range-request', () => syncRangeButtons(false));

$('model-trends').addEventListener('click', (event) => {
  const latency = event.target.closest('[data-latency-layer]');
  if (latency) {
    const key = latency.dataset.latencyLayer;
    state.latencyVisibility[key] = latency.getAttribute('aria-pressed') !== 'true';
    renderTrends();
    const next = document.querySelector(`#model-trends [data-latency-layer="${key}"]`);
    if (next) next.focus();
    return;
  }
  const volume = event.target.closest('[data-volume-layer]');
  if (volume) {
    const key = volume.dataset.volumeLayer;
    state.volumeVisibility[key] = volume.getAttribute('aria-pressed') !== 'true';
    renderTrends();
    const next = document.querySelector(`#model-trends [data-volume-layer="${key}"]`);
    if (next) next.focus();
    return;
  }
  const button = event.target.closest('[data-trend-layer]');
  if (!button) return;
  const key = button.dataset.trendLayer;
  state.tokenVisibility[key] = button.getAttribute('aria-pressed') !== 'true';
  renderTrends();
  const next = document.querySelector(`#model-trends [data-trend-layer="${key}"]`);
  if (next) next.focus();
});

function handleCloudMetricClick(event) {
  const buildChoice = event.target.closest('[data-build-choice]');
  if (buildChoice) {
    const key = buildChoice.dataset.chartVersionKey;
    const version = buildChoice.dataset.buildChoice;
    const cardIndex = [...$('env-latency').querySelectorAll('.env-trend')].indexOf(buildChoice.closest('.env-trend'));
    state.chartVersions[key] = version;
    hideChartHover();
    renderEnv();
    const card = $('env-latency').querySelectorAll('.env-trend')[cardIndex];
    [...(card?.querySelectorAll('[data-build-choice]') || [])]
      .find(button => button.dataset.chartVersionKey === key && button.dataset.buildChoice === version)?.focus({ preventScroll: true });
    return;
  }
  if (event.target.closest('[data-cloud-zoom-reset]')) {
    state.cloudTrend.start = '';
    state.cloudTrend.end = '';
    hideChartHover();
    renderEnv();
    return;
  }
  const traceButton = event.target.closest('[data-trace-id]');
  if (traceButton) {
    const analysis = $('version-analysis');
    if (analysis) analysis.open = true;
    setAnalysisView('slow');
    if ($('legacy-slow-analysis')) $('legacy-slow-analysis').open = true;
    const id = `cloud:${traceButton.dataset.traceId}`;
    const index = state.traceCandidates?.findIndex((item) => `${item.scope}:${item.request_id}` === id) ?? -1;
    if (index >= 0) {
      state.traceTouched = true;
      state.traceId = id;
      state.traceDisplay = 'native';
      state.traceFilter = state.traceCandidates[index].native_trajectory ? 'all' : 'tools';
      $('trace-select').value = String(index);
      $('trace-result').innerHTML = traceHtml(state.traceCandidates[index]);
    } else {
      $('trace-result').innerHTML = `<p class="empty">请求 ${esc(traceButton.dataset.traceId)} 尚无可用轨迹明细。</p>`;
    }
    $('request-traces')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const button = event.target.closest('[data-env-layer]');
  if (!button) return;
  const key = button.dataset.envLayer;
  const hide = button.getAttribute('aria-pressed') === 'true';
  button.setAttribute('aria-pressed', String(!hide));
  button.classList.toggle('off', hide);
  document.querySelectorAll(`#env-latency [data-env-series="${key}"], #env-latency [data-env-metric="${key}"]`).forEach((node) => {
    node.classList.toggle('is-hidden', hide);
  });
}
$('env-latency').addEventListener('click', handleCloudMetricClick);
$('version-analysis')?.addEventListener('click', handleCloudMetricClick);
$('env-latency')?.addEventListener('toggle', event => {
  if (event.target.matches?.('.cloud-trend-filters')) state.cloudTrendFiltersOpen = event.target.open;
}, true);
$('env-latency')?.addEventListener('change', event => {
  const query = event.target.closest('[data-cloud-trend]');
  if (query) {
    state.cloudTrend[query.dataset.cloudTrend] = query.value;
    hideChartHover();
    void loadEnvLatency();
    return;
  }
  const control = event.target.closest('[data-chart-version]');
  if (!control) return;
  state.chartVersions[control.dataset.chartVersion] = control.value;
  renderEnv();
});
$('env-latency')?.addEventListener('submit', event => {
  const form = event.target.closest('#cloud-trend-query');
  if (!form) return;
  event.preventDefault();
  const { start, end } = form.elements;
  if (start.value && end.value && start.value > end.value) {
    end.setCustomValidity('结束日期不能早于起始日期');
    end.reportValidity();
    return;
  }
  state.cloudTrend.start = start.value;
  state.cloudTrend.end = end.value;
  hideChartHover();
  void loadEnvLatency();
});
$('env-latency')?.addEventListener('input', event => event.target.setCustomValidity?.(''));
$('version-analysis')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-analysis-view]');
  if (button) setAnalysisView(button.dataset.analysisView);
});
document.querySelector('#version-analysis .analysis-tabs')?.addEventListener('keydown', (event) => {
  const button = event.target.closest('[data-analysis-view]');
  if (!button || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = [...document.querySelectorAll('#version-analysis [data-analysis-view]')];
  const index = tabs.indexOf(button);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  setAnalysisView(tabs[next].dataset.analysisView, { focus: true });
});

// One hover readout for every chart: a crosshair snaps to the nearest date and
// a single tooltip reports that point. Values also live in the tables below.
const chartTooltip = $('chart-tooltip');
let activeChart = null;

// Post-render polish for charts: the 9px per-point labels collide when two
// series sit close together, and the methodology paragraphs push the curves
// apart. Keep the first label of each overlapping cluster and fold long notes.
async function loadCloudReleases(renderCharts = true) {
  try {
    const response = await fetch('../data/snapshot.json', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const snapshot = await response.json();
    globalThis.DigitalMateBuildVersions?.registerReleases(snapshot);
    state.cloudReleases = window.DigitalMateReleaseTimeline.normalize(snapshot);
  } catch {
    // Release metadata is independent of metrics; retain the last good timeline.
    state.cloudReleases ??= [];
  }
  if (renderCharts) {
    renderModels();
    renderEnv();
  }
}

function refineCharts(root, releases = null) {
  if (!root) return;
  if (['env-latency', 'model-trends'].includes(root.id)) {
    window.DigitalMateReleaseTimeline?.decorate(root, releases || []);
  }
  root.querySelectorAll('.trend-chart').forEach((svg) => {
    const kept = [];
    svg.querySelectorAll('text.point-label').forEach((label) => {
      let box = null;
      try {
        box = label.getBBox();
      } catch {
        return;
      }
      if (!box || !box.width) return;
      // Leave a little breathing room so near-touching labels also drop one.
      const gap = 3;
      const overlaps = kept.some((other) => (
        box.x < other.x + other.width + gap
        && other.x < box.x + box.width + gap
        && box.y < other.y + other.height + gap
        && other.y < box.y + box.height + gap
      ));
      if (overlaps) label.style.display = 'none';
      else kept.push(box);
    });
  });
  const groups = new Map();
  root.querySelectorAll('p.chart-note').forEach((note) => {
    if (note.closest('details:not(.version-analysis)')) return;
    const parent = note.parentElement;
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(note);
  });
  groups.forEach((notes) => {
    const details = document.createElement('details');
    details.className = 'chart-note-details';
    const summary = document.createElement('summary');
    summary.textContent = '统计口径';
    notes[0].replaceWith(details);
    details.append(summary, ...notes);
  });
}

function hideChartHover() {
  if (activeChart) {
    activeChart.querySelectorAll('.hover-line, .hover-dot').forEach((mark) => {
      mark.hidden = true;
    });
    activeChart = null;
  }
  if (chartTooltip) chartTooltip.hidden = true;
}

function showChartHover(zone, clientX, clientY) {
  const tip = zone.dataset.tip;
  if (!tip || !chartTooltip) return;
  const svg = zone.closest('svg');
  if (!svg) return;
  if (svg !== activeChart) {
    hideChartHover();
    activeChart = svg;
  }
  const line = svg.querySelector('.hover-line');
  if (line) {
    line.setAttribute('x1', zone.dataset.x);
    line.setAttribute('x2', zone.dataset.x);
    line.hidden = false;
  }
  const dot = svg.querySelector('.hover-dot');
  if (dot && zone.dataset.y) {
    dot.setAttribute('cx', zone.dataset.x);
    dot.setAttribute('cy', zone.dataset.y);
    dot.hidden = false;
  }
  chartTooltip.textContent = tip;
  chartTooltip.hidden = false;
  const box = chartTooltip.getBoundingClientRect();
  let left = clientX + 14;
  let top = clientY + 14;
  if (left + box.width > window.innerWidth - 10) left = clientX - box.width - 14;
  if (top + box.height > window.innerHeight - 10) top = clientY - box.height - 14;
  chartTooltip.style.left = `${Math.max(10, left)}px`;
  chartTooltip.style.top = `${Math.max(10, top)}px`;
}

let cloudZoom = null;
function cloudZoomX(svg, clientX) {
  const box = svg.getBoundingClientRect();
  return Math.max(Number(svg.dataset.plotLeft), Math.min(Number(svg.dataset.plotRight),
    (clientX - box.left) / box.width * svg.viewBox.baseVal.width));
}

document.addEventListener('pointerdown', event => {
  const svg = event.target.closest?.('svg[data-cloud-zoom]');
  if (!svg || event.button !== 0) return;
  const dates = JSON.parse(svg.dataset.cloudDates);
  if (dates.length < 2) return;
  cloudZoom = { svg, dates, start: cloudZoomX(svg, event.clientX), clientX: event.clientX, pointerId: event.pointerId };
  svg.setPointerCapture(event.pointerId);
});
document.addEventListener('pointerup', event => {
  if (!cloudZoom || cloudZoom.pointerId !== event.pointerId) return;
  const { svg, dates, start, clientX } = cloudZoom;
  cloudZoom = null;
  svg.querySelector('.zoom-selection').hidden = true;
  if (Math.abs(clientX - event.clientX) < 8) return;
  const end = cloudZoomX(svg, event.clientX);
  const index = value => Math.round((value - Number(svg.dataset.plotLeft))
    / (Number(svg.dataset.plotRight) - Number(svg.dataset.plotLeft)) * (dates.length - 1));
  state.cloudTrend.start = dates[index(Math.min(start, end))];
  state.cloudTrend.end = dates[index(Math.max(start, end))];
  hideChartHover();
  renderEnv();
});
document.addEventListener('pointercancel', () => {
  if (cloudZoom) cloudZoom.svg.querySelector('.zoom-selection').hidden = true;
  cloudZoom = null;
});
document.addEventListener('focusin', event => {
  if (!event.target.matches?.('.hover-zone')) return;
  const box = event.target.getBoundingClientRect();
  showChartHover(event.target, box.left + box.width / 2, box.top);
});
document.addEventListener('focusout', event => {
  if (event.target.matches?.('.hover-zone')) hideChartHover();
});

document.addEventListener('pointermove', (event) => {
  if (cloudZoom) {
    const end = cloudZoomX(cloudZoom.svg, event.clientX);
    const selection = cloudZoom.svg.querySelector('.zoom-selection');
    selection.setAttribute('x', Math.min(end, cloudZoom.start));
    selection.setAttribute('width', Math.abs(end - cloudZoom.start));
    selection.hidden = false;
    hideChartHover();
    return;
  }
  const zone = event.target.closest?.('.hover-zone');
  if (!zone) {
    hideChartHover();
    return;
  }
  showChartHover(zone, event.clientX, event.clientY);
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') hideChartHover();
});

window.addEventListener('scroll', hideChartHover, { passive: true });

$('tabs').addEventListener('keydown', (event) => {
  const tabs = [...document.querySelectorAll('.tab[data-view]')];
  const index = tabs.indexOf(document.activeElement);
  if (index < 0) return;
  let next = null;
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
  else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = tabs.length - 1;
  if (next === null) return;
  event.preventDefault();
  tabs[next].focus();
  showView(tabs[next].dataset.view);
});

window.addEventListener('hashchange', () => showView(viewFromHash(), { updateHash: false }));

// Chart viewBoxes are sized at render time, so redraw after the layout settles
// on a different width (rotation, window resize).
let chartResizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(chartResizeTimer);
  chartResizeTimer = setTimeout(() => {
    if (state.view === 'models') {
      if (state.envDaily) renderEnv();
      if (state.history) renderTrends();
    } else if (state.history && state.selected) renderDetail();
  }, 160);
});

setAnalysisView(state.analysisView);
const environmentPicker = $('cloud-environment');
if (cloudEnvironment(location.search) === 'adx-jiuwen-test-7') {
  $('analysis-environment-note').textContent = '当前分析环境：test-7。按实际云侧版本查看原生请求、回复 Run、Hive 轮次及 RPC；不同调用类型分别统计，不代表前置网关与网络全链路覆盖。';
  $('request-lookup').hidden = true;
  $('analysis-failures').innerHTML = envFailureAnalysis(null);
  renderRequestTraces(null);
  $('production-release-note').hidden = true;
}
if (environmentPicker) {
  // A cancelled navigation or restored form must not relabel the old dashboard.
  const syncEnvironment = () => {
    environmentPicker.value = cloudEnvironment(location.search) === 'adx-jiuwen-test-7' ? 'test7' : 'production';
  };
  syncEnvironment();
  window.addEventListener('pageshow', syncEnvironment);
  environmentPicker.addEventListener('change', () => {
    const next = new URL(location.href);
    if (environmentPicker.value === 'test7') next.searchParams.set('env', 'test7');
    else next.searchParams.set('env', 'production');
    syncEnvironment();
    location.assign(next.href);
  });
}
showView(viewFromHash(), { updateHash: false });
bindRequestLookup();
load();

// Keep the embedded view as tall as its content.
if (window.parent !== window) {
  document.documentElement.classList.add('embedded-metrics');
  const reportHeight = () => window.parent.postMessage({ type: 'production-metrics-height', height: Math.ceil(document.body.getBoundingClientRect().height) }, location.origin);
  new ResizeObserver(reportHeight).observe(document.body);
  window.addEventListener('load', reportHeight);
}
