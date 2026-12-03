'use strict';

// Test-7 populations are deliberately selected separately, never pooled into a request rate.
window.Test7Analysis = (() => {
  const kinds = { native: 'WorkSwarm 原生请求', bee_run: 'Bee 回复 Run', input: '用户输入 / 快回', hive_turn: 'Hive 处理轮次', rpc: '应用 RPC 尝试' };
  const phases = { quick_reply: 'M1 快回', normal_reply_bee: 'M3 首吐字', final_reply: 'M4 最终答复', 'application.dispatch': '应用调用处理' };
  const status = { observed: '已观测完成', succeeded: '调用成功', failed: '失败', raised: '异常', returned: '处理返回', cancelled: '取消', incomplete: '结束点未齐' };
  const filters = { slow: { page: 0 }, all: { page: 0 } };
  let current = null;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const version = value => globalThis.DigitalMateBuildVersions?.label(value)
    || (value === 'unknown' ? '未标注版本' : value === 'mixed' ? '跨版本' : value);
  const duration = value => Number.isFinite(value) ? `${(value / 1000).toFixed(2)}s` : '—';
  const time = value => { const date = new Date(Date.parse(value) + 8*3600000); return Number.isNaN(date.getTime()) ? '—' : date.toISOString().slice(0,19).replace('T',' '); };
  const quantile = (values, q) => values.length ? values[Math.ceil(values.length*q)-1] : null;
  function detail(row) {
    if (!row) return '';
    const items = row.phases || [];
    const total = Math.max(row.latency_ms || 0, ...items.map(p => p.start_ms + p.duration_ms), 1);
    return `<section class="test7-detail"><h4>${esc(kinds[row.kind])} · ${esc(row.id.slice(0,16))}</h4>
      <p class="stat-hint">${esc(time(row.start_time))}（北京时间） · 云侧版本 ${esc((row.build_versions || [row.build_version]).map(version).join(' / '))} · ${esc(status[row.status] || '未知')}。</p>
      <p class="stat-hint">${row.kind === 'native' ? '原生跨度的脱敏阶段；采用读取前后校验稳定的数据库副本，并非原子快照。' : '应用观测阶段，不包含前置鉴权与端云网络耗时。'}阶段可能重叠；回复阶段是同一起点的累计耗时，不能相加。</p>
      ${items.length ? `<div class="test7-phases">${items.map(p => `<div class="test7-phase"><span>${esc(phases[p.name] || p.name)}</span><span class="test7-phase-track"><i style="left:${Math.max(0,100*p.start_ms/total).toFixed(3)}%;width:${Math.min(100,100*p.duration_ms/total).toFixed(3)}%"></i></span><span>${duration(p.duration_ms)}</span></div>`).join('')}</div>` : '<p class="empty">该记录尚无已结束阶段。</p>'}
      ${row.phases_truncated ? '<p class="stat-hint">阶段数超过上限，当前显示前 300 个已结束阶段。</p>' : ''}</section>`;
  }
  function view(mode) {
    const host = document.getElementById(mode === 'slow' ? 'trace-result' : 'trajectory-archive');
    if (!host || !current) return;
    const { doc, range, today } = current;
    const data = doc?.request_analysis;
    if (data?.schema !== 'digitalmate/test7-request-analysis@1') {
      host.innerHTML = '<p class="empty">等待 test-7 逐请求观测快照；尚未采集不代表没有请求。</p>';
      return;
    }
    const cutoff = range ? new Date(Date.parse(today) - (range-1)*86400000).toISOString().slice(0,10) : '';
    const available = (data.rows || []).filter(r => Object.hasOwn(kinds,r.kind) && r.date <= today && (!cutoff || r.date >= cutoff));
    const choices = Object.keys(kinds).filter(kind => available.some(r => r.kind===kind));
    const f = filters[mode];
    if (!choices.includes(f.kind)) f.kind = choices[0] || 'native';
    const population = available.filter(r => r.kind === f.kind);
    const versions = [...new Set(population.map(r => r.build_version))].sort();
    if (f.version && !versions.includes(f.version)) f.version = '';
    const selected = population.filter(r => (!f.version || r.build_version===f.version) && (!f.search || r.id.includes(f.search)));
    const ended = selected.filter(r => Number.isFinite(r.latency_ms));
    let rows = mode === 'slow' ? [...ended].sort((a,b)=>b.latency_ms-a.latency_ms).slice(0,Math.max(10,Math.ceil(ended.length*.1))) : selected;
    const pages = Math.max(1,Math.ceil(rows.length/20));
    f.page = Math.max(0,Math.min(f.page,pages-1));
    const page = rows.slice(f.page*20,(f.page+1)*20);
    const coverage = data.coverage || {}, native = data.native_coverage || {};
    const stats = versions.filter(v=>!f.version || f.version===v).map(v=>{
      const cohort = selected.filter(r=>r.build_version===v);
      const values = cohort.map(r=>r.latency_ms).filter(Number.isFinite).sort((a,b)=>a-b);
      return `<tr><td>${esc(version(v))}</td><td>${cohort.length}</td><td>${values.length}</td><td>${duration(values.length?values.reduce((a,b)=>a+b,0)/values.length:null)}</td><td>${duration(quantile(values,.5))}</td><td>${duration(quantile(values,.95))}</td></tr>`;
    }).join('');
    host.innerHTML = `<h3>${mode==='slow'?'test-7 慢请求分析':'test-7 全量已观测请求'}</h3>
      <p class="data-freshness">采集于 ${esc(time(data.observed_at))} · 观测文件覆盖 ${coverage.read || 0}/${coverage.expected || 0} 工作区 · 原生轨迹库读取 ${native.read || 0}/${native.databases || 0}。</p>
      <p class="stat-hint">${mode==='slow'?'按当前类型、版本与时间范围内已结束样本的耗时降序，取最慢 10%，至少 10 条；不足时全部展示。':'展示所选范围内已采集的全部记录，含结束点未齐的记录；不同调用类型分别查看。'}${data.omitted_records || native.omitted_databases ? ' 本次读取达到上限，覆盖不完整。' : ''}${coverage.read_errors || coverage.transport_incomplete || native.errors ? ' 部分来源未能完整读取。' : ''}未标注版本保留未知，不按发布日期猜测。</p>
      <div class="test7-filters"><label>调用类型 <select data-test7-filter="kind" data-mode="${mode}" aria-label="${mode} 调用类型">${choices.map(k=>`<option value="${k}"${k===f.kind?' selected':''}>${kinds[k]}</option>`).join('')}</select></label>
      <label>云侧版本 <select data-test7-filter="version" data-mode="${mode}" aria-label="${mode} 云侧版本"><option value="">全部版本</option>${versions.map(v=>`<option value="${esc(v)}"${v===f.version?' selected':''}>${esc(version(v))}</option>`).join('')}</select></label>
      <label>脱敏标识 <input data-test7-filter="search" data-mode="${mode}" value="${esc(f.search || '')}" placeholder="输入哈希或前缀" aria-label="${mode} 脱敏标识" maxlength="64"></label></div>
      <div class="table-wrap"><table class="history-table"><thead><tr><th>云侧版本</th><th>记录数</th><th>耗时样本</th><th>均值</th><th>P50</th><th>P95</th></tr></thead><tbody>${stats || '<tr><td colspan="6">所选范围没有该类型样本。</td></tr>'}</tbody></table></div>
      <p>${mode==='slow'?'慢请求':'全部记录'} ${rows.length} 条 · 第 ${f.page+1}/${pages} 页</p>
      <div class="table-wrap"><table class="history-table"><thead><tr><th>开始时间（北京）</th><th>脱敏标识</th><th>云侧版本</th><th>状态</th><th>耗时</th><th>阶段</th></tr></thead><tbody>${page.map(r=>`<tr><td>${esc(time(r.start_time))}</td><td><code>${esc(r.id.slice(0,16))}</code></td><td>${esc(version(r.build_version))}</td><td>${esc(status[r.status] || '未知')}</td><td>${duration(r.latency_ms)}</td><td><button data-test7-detail="${esc(r.id)}" data-mode="${mode}">查看阶段</button></td></tr>`).join('') || '<tr><td colspan="6">所选条件没有可展示记录，缺失不计为零。</td></tr>'}</tbody></table></div>
      <div class="test7-filters"><button data-test7-page="-1" data-mode="${mode}"${f.page===0?' disabled':''}>上一页</button><button data-test7-page="1" data-mode="${mode}"${f.page===pages-1?' disabled':''}>下一页</button></div>
      <div id="test7-detail-${mode}">${detail(rows.find(r=>r.id===f.selected) || page[0])}</div>`;
  }
  function render(doc, range, today) { current={doc,range,today}; view('slow'); view('all'); }
  document.addEventListener('change', event=>{
    const control=event.target.closest('[data-test7-filter]'); if (!control)return;
    const mode=control.dataset.mode, key=control.dataset.test7Filter;
    filters[mode][key]=control.value; filters[mode].page=0; view(mode);
  });
  document.addEventListener('click', event=>{
    const button=event.target.closest('[data-test7-page],[data-test7-detail]'); if(!button)return;
    const mode=button.dataset.mode;
    if(button.dataset.test7Page){filters[mode].page+=Number(button.dataset.test7Page);view(mode);}
    else { filters[mode].selected=button.dataset.test7Detail;const row=current?.doc?.request_analysis?.rows?.find(r=>r.id===button.dataset.test7Detail);document.getElementById(`test7-detail-${mode}`).innerHTML=detail(row); }
  });
  return { render };
})();
