// Content-free full archive; independent of the sampled slow-request view.
export const PAGE_SIZE = 50;
const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const statusNames = {final:'已结束', running:'运行中', abandoned:'已中断', pending_descendants:'子跨度待补齐', root_unresolved:'根跨度待确认'};
export function traceDay(value) {
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? new Date(stamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10) : '';
}
export function selectTraces(traces, query, lifecycle, day = '', period = {}) {
  const needle = query.trim().toLowerCase();
  return traces.filter(row => (!lifecycle || row.lifecycle === lifecycle)
    && (!day || traceDay(row.start_time) === day)
    && (!period.start || traceDay(row.start_time) >= period.start)
    && (!period.end || (traceDay(row.start_time) && traceDay(row.start_time) <= period.end))
    && (!needle || [row.request_id, row.key, row.trace_key, ...(row.request_ids || [])].some(id => String(id || '').toLowerCase().includes(needle))));
}
export function coverageText(doc) {
  const c = doc.coverage || {};
  const states = c.statuses || {};
  return `${archiveTimeText(doc)} 每小时增量采集 · 归档刷新 ${formatTime(doc.generated_at)}。授权工作区 ${c.authorized_workspaces ?? 0}/${c.bindings ?? 0}，已读完 ${c.observed_databases ?? 0}/${c.discovered_databases ?? 0} 个库，待采或待重试 ${c.pending_databases ?? 0} 个（回滚日志或旧版侧文件跳过 ${(states.rollback_journal ?? 0) + (states.active_sidecars ?? 0)}，读取失败 ${states.read_error ?? 0}，大小超限 ${states.size_limit ?? 0}，复制中变化 ${states.changing ?? 0}）。授权映射失败 ${Object.values(c.scope_errors || {}).reduce((a,b)=>a+b,0)}，目录错误 ${c.inventory_errors ?? 0}，历史库本轮未发现 ${c.not_seen_databases ?? 0} 个，无效记录 ${c.invalid_records ?? 0}。累计归档 ${c.archived_traces ?? 0} 条轨迹、${c.archived_spans ?? 0} 个跨度。只读文件副本一致性未经写入端确认，不代表全量无遗漏，历史结果保留原采集时间。`;
}
export function archiveTimeText(doc) {
  let earliest = Infinity, latest = -Infinity;
  for (const row of doc.traces || []) {
    const stamp = Date.parse(row.start_time);
    if (!Number.isFinite(stamp)) continue;
    earliest = Math.min(earliest, stamp);
    latest = Math.max(latest, stamp);
  }
  if (!Number.isFinite(latest)) return '尚无已归档轨迹。';
  return `轨迹起始日期 ${traceDay(new Date(earliest).toISOString())} 至 ${traceDay(new Date(latest).toISOString())} · 最新轨迹 ${formatTime(latest)}（北京时间）。`;
}
export function slowArchiveTraces(traces, period = {}) {
  return selectTraces(traces, '', 'final', '', period)
    .filter(row => Number.isFinite(row.duration_ms) && row.duration_ms >= 0)
    .sort((a, b) => b.duration_ms - a.duration_ms || Date.parse(b.start_time) - Date.parse(a.start_time))
    .slice(0, 10);
}
const formatTime = value => value ? new Date(value).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false}) : '未知';
const duration = value => Number.isFinite(value) ? `${(value / 1000).toFixed(3)} 秒` : '—';
export function detailPath(path) {
  if (!/^traces\/[0-9a-f]{64}\/\d+\.json$/.test(path)) throw new Error('invalid detail path');
  return path;
}

export function reconciliationHtml(doc, query = '', day = '', period = {}) {
  const data = doc.request_reconciliation;
  if (data?.schema !== 'digitalmate/request-reconciliation@1' || data.state !== 'available') {
    return '<p class="muted">请求日志对账尚未采集，等待下一次成功采集更新。</p>';
  }
  const start = [data.window.start, period.start, day].filter(Boolean).sort().at(-1);
  const end = [data.window.end, period.end, day].filter(Boolean).sort()[0];
  if (start > end) {
    return '<p class="muted">该日期超出逐请求日志对账范围，历史原生轨迹可继续查看。</p>';
  }
  const requests = selectTraces(data.requests, query, '', day, {start, end});
  const traces = selectTraces(doc.traces, query, '', day, {start, end});
  const loggedIds = new Set(data.requests.map(row => row.request_id));
  const nativeOnly = traces.filter(row => ![row.request_id, ...(row.request_ids || [])].some(id => loggedIds.has(id))).length;
  const count = state => requests.filter(row => row.match_state === state).length;
  const ended = requests.filter(row => row.log_state === 'finished').length;
  const unfinished = requests.filter(row => row.log_state === 'unfinished').length;
  const attention = requests.filter(row => row.match_state !== 'matched'
    || row.cancel_tail_ms > 0 || (row.log_state === 'finished' && row.native_lifecycle !== 'final'));
  const names = {missing: '未归档轨迹', pending_archive: '等待轨迹采集补齐', ambiguous: '请求 ID 关联不唯一', timing_conflict: '请求与轨迹时间待核对'};
  const interval = start === end ? start : `${start} 至 ${end}`;
  const partial = data.read_log_count < data.binding_count || Object.values(data.errors || {}).some(value => value > 0) || data.invalid_requests > 0;
  const detail = attention.length ? `
    <details class="archive-reconciliation-details">
      <summary>查看 ${attention.length} 条待核对请求</summary>
      <div class="table-wrap"><table class="history-table">
        <thead><tr><th>请求开始（北京时间）</th><th>请求 ID</th><th>对账结果</th><th></th></tr></thead>
        <tbody>${attention.map(row => `
          <tr>
            <td>${escape(formatTime(row.start_time))}</td>
            <td>${escape(row.request_id)}</td>
            <td>${escape(row.match_state === 'matched'
              ? row.cancel_tail_ms > 0 ? `已关联 · 取消后收尾 ${(row.cancel_tail_ms / 1000).toFixed(3)} 秒`
                : `已关联 · ${statusNames[row.native_lifecycle] || '状态待确认'}`
              : names[row.match_state] || '待核对')}</td>
            <td>${row.trace_key ? `<button type="button" data-archive-key="${escape(row.trace_key)}">查看轨迹</button>` : ''}</td>
          </tr>`).join('')}
        </tbody>
      </table></div>
    </details>` : '';
  return `<div class="archive-reconciliation">
    <p><strong>请求日志 ${requests.length} 条</strong>（已结束 ${ended}，未见结束日志 ${unfinished}）
      · 已关联 ${count('matched')} · 未归档 ${count('missing')} · 等待采集 ${count('pending_archive')}
      · 关联待确认 ${count('ambiguous') + count('timing_conflict')} · 仅见轨迹 ${nativeOnly}</p>
    <p class="muted">对账范围 ${escape(interval)}
      · 工作区日志覆盖 ${data.read_log_count}/${data.binding_count}${partial ? ' · 部分覆盖' : ''}。
      请求日志采集于 ${escape(formatTime(data.request_observed_at))}，轨迹采集于 ${escape(formatTime(data.archive_observed_at))}。
      对账从工作区收到请求开始。网关接入层的拒绝与转发失败需结合网关入站日志核验。</p>
    ${detail}
  </div>`;
}

export function spanBar(span, total) {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(span.start_ms)
      || !Number.isFinite(span.duration_ms)) return '';
  const left = Math.max(0, Math.min(100, 100 * span.start_ms / total));
  const width = Math.max(0, Math.min(100 - left, 100 * span.duration_ms / total));
  const colors = {phase:'#6476dc', agent:'#9b6bd2', model:'#d39a30', tool:'#35a798', event:'#8593a7'};
  const color = span.error ? '#cc5260' : colors[span.kind] || colors.event;
  return `<span class="archive-track"><span class="archive-bar" style="left:${left}%;width:${width}%;background:${color}"></span></span>`;
}

export async function startArchive() {
  const host = document.getElementById('trajectory-archive');
  if (new URLSearchParams(location.search).get('env') === 'test7') {
    // Test-7 uses its independently scoped snapshot and renderer in test7-analysis.js.
    return;
  }
  if (!host) return;
  const base = new URL('../data/trajectory-archive/', location.href);
  const slowHost = document.getElementById('slow-native-archive');
  let doc, page = 0;
  const views = {archive: {selected: '', generation: 0}, slow: {selected: '', generation: 0}};
  let period = {}, periodKey = '';
  const get = async path => {
    const res = await fetch(new URL(path, base), {cache:'no-store'});
    if (!res.ok) throw Object.assign(new Error('archive unavailable'), {status: res.status});
    const value = await res.json();
    if (value.schema !== 'digitalmate/trajectory-archive@1') throw new Error('invalid archive');
    return value;
  };
  host.innerHTML = '<div class="card-head"><h2>全部原生轨迹</h2><span class="muted">按已落库轨迹归档 · 每页 50 条</span></div><p class="data-freshness" id="archive-coverage">正在读取全量采集状态…</p><form id="archive-form" class="lookup-form"><input id="archive-query" type="search" placeholder="搜索请求 ID 或轨迹编号" aria-label="搜索全部轨迹"><input id="archive-day" type="date" aria-label="按北京时间日期筛选"><select id="archive-lifecycle" aria-label="轨迹状态"><option value="">全部状态</option><option value="final">已结束</option><option value="running">运行中</option><option value="abandoned">已中断</option><option value="pending_descendants">子跨度待补齐</option><option value="root_unresolved">根跨度待确认</option></select><button type="submit">查询</button></form><div id="archive-reconciliation" aria-live="polite"></div><div id="archive-list"></div><div id="archive-detail" aria-live="polite"></div>';
  if (slowHost) {
    slowHost.hidden = false;
    slowHost.innerHTML = '<div class="card-head"><h2>原生轨迹耗时排序</h2><span class="muted">当前范围 · 已结束轨迹前 10 条</span></div><p class="section-note">来源：SFS 原生轨迹归档。按 WorkSwarm 原生跨度耗时排序，与上方请求日志的云侧耗时分别统计。</p><p id="slow-archive-coverage" class="data-freshness"></p><div id="slow-archive-list"></div><div id="slow-archive-detail" aria-live="polite"></div>';
  }
  const node = id => (id.startsWith('slow-') ? slowHost : host)?.querySelector(`#${id}`);
  function clearDetail(view = 'archive') {
    views[view].selected = '';
    ++views[view].generation;
    const detail = node(view === 'slow' ? 'slow-archive-detail' : 'archive-detail');
    if (detail) detail.innerHTML = '';
  }
  function renderSlow() {
    if (!slowHost) return;
    const rows = slowArchiveTraces(doc.traces, period);
    if (views.slow.selected && !rows.some(row => row.key === views.slow.selected)) clearDetail('slow');
    node('slow-archive-coverage').textContent = archiveTimeText(doc);
    node('slow-archive-list').innerHTML = rows.length
      ? `<div class="table-wrap"><table class="history-table"><thead><tr><th>开始时间（北京时间）</th><th>原生耗时</th><th>跨度</th><th>请求 / 轨迹</th><th></th></tr></thead><tbody>${rows.map(row => `<tr><td>${escape(formatTime(row.start_time))}</td><td>${escape(duration(row.duration_ms))}</td><td>${row.span_count}</td><td>${escape(row.request_id || row.request_ids?.join(', ') || row.key.slice(0,16))}</td><td><button type="button" data-archive-key="${escape(row.key)}">查看轨迹</button></td></tr>`).join('')}</tbody></table></div>`
      : '<p class="empty">当前时间范围没有已结束的归档轨迹；可选择更早的时间范围查看历史轨迹。</p>';
  }
  function render() {
    const filtered = selectTraces(doc.traces, node('archive-query').value, node('archive-lifecycle').value, node('archive-day').value, period);
    node('archive-reconciliation').innerHTML = reconciliationHtml(doc, node('archive-query').value, node('archive-day').value, period);
    if (views.archive.selected && !filtered.some(row => row.key === views.archive.selected)) clearDetail();
    page = Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1));
    const rows = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    node('archive-list').innerHTML = `<p class="muted">符合筛选 ${filtered.length} 条 / 累计归档 ${doc.traces.length} 条 · 第 ${page + 1} / ${Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))} 页</p><div class="table-wrap"><table class="history-table"><thead><tr><th>开始时间（北京时间）</th><th>状态</th><th>跨度</th><th>原生耗时</th><th>请求 / 轨迹</th><th></th></tr></thead><tbody>${rows.map(r => `<tr><td>${escape(formatTime(r.start_time))}</td><td>${escape(statusNames[r.lifecycle] || '未知')}</td><td>${r.span_count}</td><td>${escape(duration(r.duration_ms))}</td><td>${escape(r.request_id || r.request_ids?.join(', ') || r.key.slice(0,16))}</td><td><button type="button" data-archive-key="${escape(r.key)}">查看轨迹</button></td></tr>`).join('')}</tbody></table></div>${rows.length ? '' : '<p class="empty">暂无匹配的归档轨迹。请结合上方采集覆盖率判断，不能据此断定源端没有轨迹。</p>'}<div class="trajectory-toolbar"><button type="button" data-archive-page="-1" ${page === 0 ? 'disabled' : ''}>上一页</button><button type="button" data-archive-page="1" ${(page + 1) * PAGE_SIZE >= filtered.length ? 'disabled' : ''}>下一页</button></div>`;
    renderSlow();
  }
  async function showDetail(key, part = 0, view = 'archive') {
    const entry = doc.traces.find(r => r.key === key);
    if (!entry || !entry.pages[part]) return;
    const selection = views[view];
    selection.selected = key;
    const generation = ++selection.generation;
    const detail = node(view === 'slow' ? 'slow-archive-detail' : 'archive-detail');
    detail.textContent = '正在读取轨迹…';
    try {
      const data = await get(detailPath(entry.pages[part]));
      if (generation !== selection.generation) return;
      if (data.key !== key) throw new Error('identity mismatch');
      detail.innerHTML = `<h3>原生轨迹 · ${escape(entry.request_id || entry.key.slice(0,16))}</h3><p class="muted">采集于 ${escape(formatTime(entry.observed_at))} · 一致性未经写入端确认 · ${escape(statusNames[entry.lifecycle] || '未知')}。保留历史跨度 ${entry.retained_spans || 0} 个。本页展示第 ${data.offset + 1}–${data.offset + data.spans.length} / ${data.total} 个跨度；跨度可能嵌套或并行，不能相加。运行中跨度的结束耗时尚未确定。</p><div class="table-wrap"><table class="history-table"><thead><tr><th>阶段</th><th>状态</th><th>相对开始</th><th>时间轴</th><th>耗时</th><th>跨度 / 父跨度</th></tr></thead><tbody>${data.spans.map(s => `<tr><td>${escape(s.label)}</td><td>${escape(statusNames[s.lifecycle] || '未知')}${s.error ? ' · 错误' : ''}</td><td>${escape(duration(s.start_ms))}</td><td>${spanBar(s, entry.duration_ms)}</td><td>${s.lifecycle === 'running' ? '待结束' : escape(duration(s.duration_ms))}</td><td><code>${escape(s.span_id)}</code><br><small>${escape(s.parent_span_id || '根跨度')}</small></td></tr>`).join('')}</tbody></table></div><div class="trajectory-toolbar"><button type="button" data-archive-part="${part - 1}" ${part === 0 ? 'disabled' : ''}>上一页跨度</button><button type="button" data-archive-part="${part + 1}" ${part + 1 >= entry.pages.length ? 'disabled' : ''}>下一页跨度</button></div>`;
    } catch (error) {
      if (generation === selection.generation) detail.textContent = error.status === 404
        ? '该轨迹索引存在，但明细文件未发布（404）。需要同步完整归档目录；刷新索引不能补齐明细。'
        : '轨迹明细暂时读取失败，请稍后重试。';
    }
  }
  node('archive-form').addEventListener('submit', event => {event.preventDefault(); if (doc) {page = 0; render();}});
  document.addEventListener('production-metrics-range-change', event => {
    const value = event.detail;
    if (![0, 1, 7, 30].includes(value?.range) || !/^\d{4}-\d{2}-\d{2}$/.test(value.end)
        || (value.start && !/^\d{4}-\d{2}-\d{2}$/.test(value.start))) return;
    const key = JSON.stringify(value);
    if (key === periodKey) return;
    periodKey = key;
    const analysisWindow = value.analysis_window;
    period = analysisWindow && /^\d{4}-\d{2}-\d{2}$/.test(analysisWindow.end)
      && (!analysisWindow.start || /^\d{4}-\d{2}-\d{2}$/.test(analysisWindow.start))
      ? {start: analysisWindow.start || '', end: analysisWindow.end}
      : {start: value.start || '', end: value.end};
    node('archive-day').min = period.start;
    node('archive-day').max = period.end;
    node('archive-day').value = value.range === 1 ? period.end : '';
    page = 0;
    clearDetail();
    clearDetail('slow');
    if (doc) render();
  });
  document.dispatchEvent(new CustomEvent('production-metrics-range-request'));
  host.addEventListener('click', event => {
    const target = event.target.closest('button');
    if (!target || target.disabled || !doc) return;
    if (target.dataset.archivePage) {page += Number(target.dataset.archivePage); render();}
    if (target.dataset.archiveKey) showDetail(target.dataset.archiveKey);
    if (target.dataset.archivePart !== undefined) showDetail(views.archive.selected, Number(target.dataset.archivePart));
  });
  slowHost?.addEventListener('click', event => {
    const target = event.target.closest('button');
    if (!target || target.disabled || !doc) return;
    if (target.dataset.archiveKey) showDetail(target.dataset.archiveKey, 0, 'slow');
    if (target.dataset.archivePart !== undefined) showDetail(views.slow.selected, Number(target.dataset.archivePart), 'slow');
  });
  async function refresh() {
    try {doc = await get('index.json'); node('archive-coverage').textContent = coverageText(doc); render();}
    catch {
      node('archive-coverage').textContent = '全量轨迹归档尚未发布或暂时不可访问；慢请求日志样本仍可使用。';
      if (slowHost) node('slow-archive-coverage').textContent = '原生轨迹归档暂时不可访问，请稍后刷新。';
    }
  }
  await refresh();
  setInterval(refresh, 300000);
}
if (typeof document !== 'undefined') startArchive();
