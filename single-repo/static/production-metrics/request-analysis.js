'use strict';

// Current observations never inherit a legacy gateway request's clock or unit.
globalThis.CurrentRequestAnalysis = (() => {
  const kinds = {
    bee_run: ['Bee 最终答复', '原始用户输入 → 服务端提交最终答复；同一 Bee Run 的首条 delta 单列。'],
    input: ['用户输入 / 快回', '本次用户消息处理入口 → 首条非空快回发送回调完成。'],
    bee_schedule: ['Bee 调度等待', '持久化入队 → 同一作用域、会话和 Run 启动；跨天等待如实保留。'],
    hive_turn: ['Beebou 处理轮次', '一次已观测 Hive 处理轮次；包含本轮应用阶段。'],
    rpc: ['应用 RPC 尝试', '应用 dispatch 入口 → 返回，不包含前置鉴权与端云网络。'],
    tool: ['工具调用', '应用侧已匹配的工具调用与返回。'],
    profile_turn: ['Beebou 运行轮次', '运行日志中已记录的处理轮次。'],
    profile_prepare: ['轮次准备', '运行日志中已记录的准备阶段。'],
    profile_model: ['Beebou 模型调用', '模型调用的应用计时，含快回与正常轮。'],
    profile_tool: ['Beebou 工具调用', '工具调用的应用计时；不包含工具参数与结果。'],
    runtime_wait: ['Runtime 锁等待', '等待 Runtime 会话锁；与持久化 B1 入队等待分别观测。'],
    bee_runtime: ['Bee Runtime 执行', '一次已记录的 Runtime 执行；保留来源计时。'],
    runtime_bridge: ['Bee 执行关联点', '已记录的 Run 与 Runtime 请求关联边界。'],
  };
  const phaseNames = {quick_reply: 'M1 快回回调完成', normal_reply_bee: 'M3 Bee 首条 delta',
    final_reply: 'M4 服务端提交最终答复', 'bee.queue': 'B1 入队至启动', 'bee.execution': 'Bee Run 执行',
    'application.dispatch': '应用 RPC 处理', 'application.tool': '工具调用', 'hive.turn': 'Beebou 处理轮次', 'hive.home.response': '回复处理',
    'profile.turn': 'Beebou 运行轮次', 'profile.prepare': '轮次准备',
    'profile.model': 'Beebou 模型调用', 'profile.model.quick': '快回模型调用', 'profile.model.normal': '正常轮模型调用',
    'profile.host_first_text': 'Host 首段流式正文', 'profile.tool': 'Beebou 工具调用', 'runtime.lock_wait': 'Runtime 会话锁等待',
    'bee.runtime': 'Bee Runtime 执行', 'bee.lane': 'Bee Run 关联点', 'bee.request': 'Runtime 请求准备',
    classify: '意图识别', brief: '上下文整理', execute: '执行', posted: '回复提交'};
  const statusNames = {observed: '已观测完成', succeeded: '成功', failed: '失败', raised: '异常',
    returned: '已返回', cancelled: '取消', incomplete: '结束点未齐'};
  const sourceGapNames = {store_image_limit:'来源数据库超过读取上限',store_changing:'来源持续写入，未获得稳定副本',
    store_not_snapshotable:'来源数据库暂不满足副本读取条件',store_read_failed:'来源数据库读取失败'};
  const boundaries = [['端侧实际发出 / 回复可见', 'client_timeline'], ['Gateway 入站转发', 'gateway_uplink'],
    ['Gateway 回传 / 端侧收帧', 'gateway_downlink'], ['Bee 模型与工具子跨度', 'bee_model_tool_spans']];
  const buckets = [[1000,'< 1 秒'],[3000,'1–3 秒'],[10000,'3–10 秒'],[30000,'10–30 秒'],
    [60000,'30–60 秒'],[180000,'1–3 分钟'],[300000,'3–5 分钟'],[600000,'5–10 分钟'],[Infinity,'≥ 10 分钟']];
  const filters = {slow: {page: 0}, all: {page: 0}};
  let current;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const duration = value => !finite(value) ? '未采集' : value < 1000 ? `${value.toFixed(1)} ms`
    : value < 60000 ? `${(value/1000).toFixed(3)} s` : value < 3600000 ? `${(value/60000).toFixed(2)} 分钟` : `${(value/3600000).toFixed(2)} 小时`;
  const time = value => Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)+8*3600000).toISOString().slice(0,19).replace('T',' ') : '未采集';
  const version = value => globalThis.DigitalMateBuildVersions?.label(value) || (value === 'unknown' ? '版本未关联' : value === 'mixed' ? '跨版本' : value);
  const dayBefore = (today, days) => new Date(Date.parse(today) - days*86400000).toISOString().slice(0,10);

  function validRows(data) {
    if (data?.schema !== 'digitalmate/production-request-analysis@1' || data.env !== 'adx-jiuwen') return [];
    return (Array.isArray(data.rows) ? data.rows : []).filter(row => row && Object.hasOwn(kinds, row.kind)
      && /^[a-f0-9]{64}$/.test(row.id) && /^\d{4}-\d{2}-\d{2}$/.test(row.date)
      && Number.isFinite(Date.parse(row.start_time)) && (row.latency_ms === null || finite(row.latency_ms)));
  }
  function selectRows(rows, mode, filter, range, today) {
    const start = [filter.day, range ? dayBefore(today, range-1) : ''].filter(Boolean).sort().at(-1) || '';
    const end = [filter.day, today].filter(Boolean).sort()[0];
    const population = rows.filter(row => row.date >= start && row.date <= end && row.kind === filter.kind
      && (!filter.version || row.build_version === filter.version)
      && (!filter.status || row.status === filter.status)
      && (!filter.search || row.id.includes(filter.search.trim().toLowerCase())));
    if (mode === 'all') return {population, rows: [...population].sort((a,b) => b.start_time.localeCompare(a.start_time))};
    const groups = new Map();
    for (const row of population.filter(row => finite(row.latency_ms))) {
      if (!groups.has(row.date)) groups.set(row.date, []);
      groups.get(row.date).push(row);
    }
    const selected = [...groups.values()].flatMap(group => group.sort((a,b) => b.latency_ms-a.latency_ms)
      .slice(0, Math.max(10, Math.ceil(group.length*.1))));
    return {population, rows: selected.sort((a,b) => b.latency_ms-a.latency_ms || b.start_time.localeCompare(a.start_time))};
  }
  function summary(rows) {
    const values = rows.map(row => row.latency_ms).filter(finite).sort((a,b) => a-b);
    return {n: values.length, mean: values.length ? values.reduce((a,b)=>a+b,0)/values.length : null,
      p50: values.length ? values[Math.ceil(values.length*.5)-1] : null,
      p95: values.length ? values[Math.ceil(values.length*.95)-1] : null,
      max: values.at(-1) ?? null,
      counts: buckets.map(([upper], index) => values.filter(value => value < upper && (!index || value >= buckets[index-1][0])).length)};
  }
  function freshness(rows, today) {
    const latest = rows.map(row=>row.date).sort().at(-1);
    return {latest, lag: latest ? Math.floor((Date.parse(today)-Date.parse(latest))/86400000) : null};
  }
  function distribution(rows, mode, runs = false) {
    const stats = summary(rows);
    return `<section class="current-distribution" aria-label="当前${mode === 'slow' ? '慢请求' : '全量'}时延分布">
      <dl class="latency-distribution-summary">
        ${[['完整耗时样本', stats.n],['均值', duration(stats.mean)],['P50', duration(stats.p50)],['P95', duration(stats.p95)],['最大耗时',duration(stats.max)]].map(([name,value])=>`<div><dt>${name}</dt><dd>${value}</dd></div>`).join('')}
      </dl><div class="latency-distribution-bars">${buckets.map(([,label],i)=>`<div class="latency-distribution-row"><span>${label}</span><span class="latency-distribution-track"><span style="width:${stats.n ? 100*stats.counts[i]/stats.n : 0}%"></span></span><span>${stats.counts[i]} <small>(${stats.n ? (100*stats.counts[i]/stats.n).toFixed(1) : '0.0'}%)</small></span></div>`).join('')}</div>
      <p class="stat-hint">${runs ? '仅按列表内已结束的 Agent 运行计算分位数。完成、失败和取消可按状态筛选。' : `只统计当前列表中起点一致、已观测最终答复的请求，分位数按逐条请求直接计算。总耗时未齐 ${rows.length-stats.n} 条不参与耗时分布；已测得的 0 保留。`}</p>
    </section>`;
  }
  function phases(row) {
    return (Array.isArray(row.phases) ? row.phases : []).filter(p => p && typeof p.name === 'string'
      && finite(p.start_ms) && finite(p.duration_ms) && Number.isFinite(p.start_ms+p.duration_ms));
  }
  function observationDetail(row) {
    if (!row) return '<p class="empty">所选条件没有已采集记录，不能据此认定现网没有请求。</p>';
    const items = phases(row);
    const total = Math.max(row.latency_ms || 0, ...items.map(p=>p.start_ms+p.duration_ms), 1);
    const clock = row.clock === 'hive_persisted_wall' ? 'Hive 持久化时钟' : '应用单调时钟';
    return `<section class="current-request-detail" aria-label="当前请求链路详情"><div class="card-head"><h3>请求链路 · ${esc(kinds[row.kind][0])}</h3><span>${duration(row.latency_ms)}</span></div>
      <p class="stat-hint">${time(row.start_time)}（北京时间） · ${esc(statusNames[row.status] || '未知')} · ${esc(version(row.build_version))} · <code>${esc(row.id.slice(0,16))}</code></p>
      ${row.long_wait ? '<p class="current-freshness warning">本条含超过 1 小时的持久化调度等待，可能跨天。均值保留这条记录；请结合入队与启动边界核查恢复或排队过程。</p>' : ''}
      <p class="stat-hint">${esc(kinds[row.kind][1])} 缺少端侧与 Gateway 转发证据时，不能算作完整端到端时延。不同调用类型、不同起点分别统计。</p>
      <div class="current-lanes"><div class="current-lane-heading"><strong>${clock}</strong><span>0 → ${duration(total)}</span></div>
      ${items.length ? items.map(p=>`<details class="current-phase"><summary><span>${esc(phaseNames[p.name] || p.name)}</span><span class="current-phase-track"><i style="left:${100*p.start_ms/total}%;width:${100*p.duration_ms/total}%"></i></span><span>${duration(p.duration_ms)}</span></summary><p class="stat-hint">相对开始 ${duration(p.start_ms)} · 结束 ${duration(p.start_ms+p.duration_ms)} · ${esc(clock)}。阶段可能并行或为同一起点累计值，不能相加。</p></details>`).join('') : '<p class="empty">本记录尚无完整阶段。</p>'}
      ${boundaries.map(([label])=>`<div class="current-missing-lane"><span>${label}</span><span>未采集</span></div>`).join('')}</div>
      <div class="trajectory-toolbar"><button type="button" data-current-export="${esc(row.id)}">下载 Perfetto 轨迹</button><span class="muted">仅导出已采集阶段；时钟分轨</span></div>
    </section>`;
  }
  function observationPerfetto(row) {
    const clock = row.clock || 'application_monotonic';
    return {displayTimeUnit:'ms', metadata:{schema:'digitalmate/request-evidence@1', clock_alignment:'independent_source_origins', boundaries:'incomplete'},
      traceEvents:[{ph:'M',name:'thread_name',pid:1,tid:1,args:{name:clock}},...phases(row).map(p=>({name:phaseNames[p.name] || p.name,cat:row.kind,ph:'X',pid:1,tid:1,
        ts:p.start_ms*1000,dur:p.duration_ms*1000,args:{observation:row.id,clock,source:'observed'}}))]};
  }
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const milestone = name => ['quick_reply','normal_reply_bee','final_reply','bee.lane','bee.request','profile.host_first_text'].includes(name);

  function assembleRequests(data) {
    const rows = validRows(data), grouped = new Map(), used = new Set();
    const hasLinks = rows.some(row=>['input','bee_run'].includes(row.kind) && hash(row.request_key));
    const fallbackKind = rows.some(row=>row.kind==='bee_run') ? 'bee_run' : 'input';
    for (const row of rows) {
      const key = hash(row.request_key) ? row.request_key : !hasLinks && row.kind===fallbackKind ? row.id : null;
      if (!key) continue;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(row);
    }
    const requests = [];
    for (const [id, components] of grouped) {
      const anchors = components.filter(row=>['input','bee_run'].includes(row.kind));
      if (!anchors.length) continue;
      anchors.sort((a,b)=>a.start_time.localeCompare(b.start_time));
      const origin = anchors[0], bees = anchors.filter(row=>row.kind==='bee_run');
      const finals = bees.map(row=>phases(row).find(p=>p.name==='final_reply'));
      const complete = bees.length>0 && finals.every(Boolean);
      const aligned = bees.every(row=>Math.abs(Date.parse(row.start_time)-Date.parse(origin.start_time))<=1);
      const versions = [...new Set(anchors.flatMap(row=>row.build_versions?.length ? row.build_versions : [row.build_version || 'unknown']))]
        .filter(v=>v!=='unknown' && v!=='mixed').sort();
      components.forEach(row=>used.add(row.id));
      requests.push({id,kind:'request',date:origin.date,start_time:origin.start_time,
        status:complete?'observed':'incomplete',latency_ms:complete&&aligned?Math.max(...finals.map(p=>p.duration_ms)):null,
        origin_aligned:aligned,legacy_linkage:!hasLinks,build_versions:versions,
        build_version:versions.length===1?versions[0]:versions.length?'mixed':'unknown',
        components:[...components].sort((a,b)=>a.start_time.localeCompare(b.start_time)||a.id.localeCompare(b.id)),
        source_gaps:Object.assign({},...anchors.map(row=>row.source_gaps||{})),
        long_wait:components.some(row=>row.long_wait),omitted_components:data.request_components_omitted?.[id] || 0});
    }
    return {requests,unlinked:rows.filter(row=>!used.has(row.id)),observation_count:rows.length,has_links:hasLinks};
  }
  function selectRequests(rows, mode, filter, range, today) {
    const start = [filter.day,range?dayBefore(today,range-1):''].filter(Boolean).sort().at(-1)||'';
    const end = [filter.day,today].filter(Boolean).sort()[0];
    const query = (filter.search || '').trim().toLowerCase();
    const population = rows.filter(row=>row.date>=start && row.date<=end
      && (!filter.version || row.build_version===filter.version || row.build_versions.includes(filter.version))
      && (!filter.status || row.status===filter.status)
      && (!query || row.id.includes(query) || row.components.some(component=>component.id.includes(query))));
    if(mode==='all')return {population,rows:[...population].sort((a,b)=>b.start_time.localeCompare(a.start_time))};
    const days=new Map();
    for(const row of population.filter(row=>finite(row.latency_ms))){if(!days.has(row.date))days.set(row.date,[]);days.get(row.date).push(row);}
    const slow=[...days.values()].flatMap(day=>day.sort((a,b)=>b.latency_ms-a.latency_ms).slice(0,Math.max(10,Math.ceil(day.length*.1))));
    return {population,rows:slow.sort((a,b)=>b.latency_ms-a.latency_ms || b.start_time.localeCompare(a.start_time))};
  }
  function segments(component, origin) {
    const offset=Date.parse(component.start_time)-origin;
    if(!Number.isFinite(offset))return [];
    if(['input','bee_run','bee_schedule'].includes(component.kind) || component.clock==='runtime_profile_monotonic')return phases(component).map(p=>({...p,
      start:offset+p.start_ms+(milestone(p.name)?p.duration_ms:0),
      end:offset+p.start_ms+p.duration_ms,point:milestone(p.name)}));
    return finite(component.latency_ms)?[{name:component.kind==='tool'?'application.tool':component.kind==='rpc'?'application.dispatch':'hive.turn',
      start:offset,end:offset+component.latency_ms,duration_ms:component.latency_ms}]:[];
  }
  function requestDetail(row) {
    const origin=Date.parse(row.start_time), pieces=row.components.flatMap(c=>segments(c,origin));
    const children=row.components.flatMap(c=>phases(c).map(p=>Date.parse(c.start_time)-origin+p.start_ms+p.duration_ms));
    const low=pieces.reduce((value,p)=>Math.min(value,p.start),0);
    const high=children.reduce((value,end)=>Math.max(value,end),pieces.reduce((value,p)=>Math.max(value,p.end),Math.max(1,row.latency_ms||0)));
    const width=high-low;
    const stamp=n=>n<0?'−'+duration(-n):duration(n);
    const track=items=>`<span class="current-trace-track" aria-label="已观测阶段">${items.map(p=>`<i class="${p.point?'milestone':''}" style="left:${100*(p.start-low)/width}%;width:${p.point?0:100*(p.end-p.start)/width}%" title="${esc(phaseNames[p.name]||p.name)} · ${duration(p.duration_ms)}"></i>`).join('')}</span>`;
    const axis=(label,note,kind,observed=false)=>`<div class="current-trace-axis kind-${kind}"><div><strong>${label}</strong><small>${note}</small></div>${observed?`<div class="current-trace-ticks">${[0,.25,.5,.75,1].map(v=>`<span style="--tick:${100*v}%">${stamp(low+width*v)}</span>`).join('')}</div>`:'<span class="current-trace-unavailable">暂无可定位数据</span>'}</div>`;
    const missing=(label,note='逐请求数据尚未接入',kind='missing')=>`<details class="current-trace-lane current-trace-missing kind-${kind}"><summary><strong>${label}</strong><span class="current-trace-unavailable">未采集</span></summary><p class="current-trace-note">${esc(note)}；没有已观测边界，不绘制时间点或耗时条。</p></details>`;
    const spanRow=(p,c)=>`<details class="current-trace-child kind-${c.kind}"><summary><span>${esc(phaseNames[p.name]||p.name)}<small>${duration(p.duration_ms)}</small></span>${track([p])}</summary>
      <dl class="current-span-detail"><div><dt>观测标识</dt><dd><code>${esc(c.id.slice(0,16))}</code></dd></div><div><dt>来源开始</dt><dd>${time(c.start_time)}</dd></div><div><dt>状态</dt><dd>${esc(statusNames[c.status]||'未知')}</dd></div><div><dt>来源时钟</dt><dd>${esc(c.clock||'application_monotonic')}</dd></div><div><dt>相对云侧输入</dt><dd>${stamp(p.start)} → ${stamp(p.end)}</dd></div><div><dt>来源</dt><dd>${esc(kinds[c.kind][0])}${c.request_linkage==='task'?' · 唯一任务关联':''}</dd></div></dl>
      <p class="current-trace-note">按来源记录时间定位，跨来源未校时；并行阶段和累计里程碑耗时不相加。</p></details>`;
    const lane=(kind,label)=>{
      const memberKinds=Array.isArray(kind)?kind:[kind];
      const members=row.components.filter(c=>memberKinds.includes(c.kind));
      const colorKind=memberKinds[0];
      if(!members.length)return missing(label,memberKinds.map(k=>sourceGapNames[row.source_gaps?.[k]]).find(Boolean)||'缺少可靠关联记录',colorKind);
      const allSegments=members.flatMap(c=>segments(c,origin));
      return `<details class="current-trace-lane kind-${colorKind}"><summary><strong>${label}<small>${members.length} 条观测</small></strong>${allSegments.length?track(allSegments):'<span class="current-trace-unavailable">结束点未齐</span>'}</summary>
        <div class="current-trace-children">${members.map(c=>{
          const observed=segments(c,origin);
          if(c.kind==='hive_turn' && phases(c).length) {
            const base=Date.parse(c.start_time)-origin;
            observed.push(...phases(c).map(p=>({...p,start:base+p.start_ms,end:base+p.start_ms+p.duration_ms})));
          }
          return observed.length?observed.map(p=>spanRow(p,c)).join(''):`<p class="current-trace-note">${esc(kinds[c.kind][0])} · ${esc(statusNames[c.status]||'未知')} · <code>${esc(c.id.slice(0,16))}</code> · 尚无已结束阶段。</p>`;
        }).join('')}</div></details>`;
    };
    return `<section class="current-request-detail current-roundtrip" aria-label="请求总轨迹"><div class="card-head"><h3>端云请求总图</h3><span>云侧答复 <strong>${duration(row.latency_ms)}</strong></span></div>
      <p class="stat-hint">${time(row.start_time)}（北京时间） · ${row.status==='observed'?'最终答复已观测':'最终答复未采集'} · 请求 <code>${row.id.slice(0,16)}</code> · 已关联 ${row.components.length} 条观测。</p>
      ${row.legacy_linkage?'<p class="current-freshness warning">当前快照缺少请求关联键，暂按已有答复边界展示；新采集接入后会自动串联其他阶段。</p>':''}
      ${row.long_wait?'<p class="current-freshness warning">本请求包含超过 1 小时的持久化调度等待。入队、启动和执行分别展示；长等待不能当作连续模型计算。</p>':''}
      ${!row.origin_aligned?'<p class="current-freshness warning">答复与输入的测量起点未对齐，总耗时不作推算。</p>':''}
      ${row.omitted_components?`<p class="current-freshness warning">本请求另有 ${row.omitted_components} 条观测超过当前快照上限，当前轨迹不是完整采集。</p>`:''}
      <p class="stat-hint">端侧发出 → Gateway 入站 → 用户沙箱 → Gateway 回传 → 端侧收帧</p>
      <p class="stat-hint">云侧以已观测输入为 0，跨来源未校时。Gateway 建连使用独立时间轴。端侧和 Gateway 缺失时，云侧答复耗时不代表完整端到端耗时。点击阶段原位展开，点击子项查看 Span；阶段可能并行，耗时不相加。</p>
      <div class="trajectory-toolbar current-trace-toolbar"><strong>端云往返总图</strong><button type="button" data-current-expand="true">展开全部阶段</button><button type="button" data-current-expand="false">收起全部阶段</button><button type="button" data-current-export="${row.id}">下载总轨迹 Perfetto</button></div>
      <div class="current-total-trace" tabindex="0" role="region" aria-label="端云分组请求时间轴">
        ${axis('鸿蒙端侧','实际发出时刻未采集','input')}
        ${missing('端侧发出请求','端侧实际发送事件逐请求数据尚未接入','input')}
        ${missing('端侧收到首个 Bee 结果','端侧收帧事件逐请求数据尚未接入','input')}
        ${missing('端侧最终回复开始可见','端侧可见边界逐请求数据尚未接入','input')}
        ${axis('ADX Gateway · 建连','从连接开始起 · 独立时间轴','gateway')}
        ${missing('Gateway 建连','本请求缺少可靠关联的 Gateway 建连记录','gateway')}
        ${axis('ADX Gateway · 转发','逐消息转发未采集','gateway')}
        ${missing('Gateway 入站转发','Gateway 入站逐请求数据尚未接入','gateway')}
        ${missing('Gateway 回传最终答复','Gateway 回传逐请求数据尚未接入','gateway')}
        ${axis('用户沙箱 · Beebou / Bee','从云侧输入起 · 跨来源未校时','hive_turn',true)}
        <div class="current-trace-origin"><strong>云侧输入起点<small>0 ms</small></strong>${track([{name:'云侧输入起点',start:0,end:0,duration_ms:0,point:true}])}</div>
        ${lane('input','输入与快回复')}
        ${lane(['hive_turn','profile_turn','profile_prepare','profile_model'],'Beebou 处理轮次 · 模型与准备')}
        ${lane('bee_schedule','Bee 调度与执行')}${lane('runtime_wait','Runtime 锁等待')}
        ${lane(['bee_runtime','runtime_bridge','rpc','tool','profile_tool'],'Bee 执行 · 应用 RPC 与工具调用')}
        ${lane('bee_run','Bee 首字与最终答复')}
        ${missing('Bee 模型与工具原生 Span','Bee 原生子跨度逐请求数据尚未接入','bee_runtime')}
      </div></section>`;
  }
  function detail(row) {
    if(!row)return '<p class="empty">所选条件没有已采集请求。</p>';
    return row.kind==='request'?requestDetail(row):observationDetail(row);
  }
  function perfetto(row) {
    if (row.kind === 'agent_run' && row.trace) return globalThis.Test7Trace.perfetto(row);
    if(row.kind!=='request')return observationPerfetto(row);
    const origin=Date.parse(row.start_time), lanes=new Map(), events=[];
    for(const component of row.components){
      const lane=component.kind+':'+(component.clock||'application_monotonic');
      if(!lanes.has(lane)){lanes.set(lane,lanes.size+1);events.push({ph:'M',name:'thread_name',pid:1,tid:lanes.get(lane),args:{name:kinds[component.kind][0]+' · '+(component.clock||'application_monotonic')}});}
      const observed=segments(component,origin);
      if(component.kind==='hive_turn')for(const p of phases(component))observed.push({...p,start:Date.parse(component.start_time)-origin+p.start_ms,end:Date.parse(component.start_time)-origin+p.start_ms+p.duration_ms});
      for(const p of observed)events.push({name:phaseNames[p.name]||p.name,cat:component.kind,pid:1,tid:lanes.get(lane),ts:p.start*1000,
        ...(p.point?{ph:'i',s:'t'}:{ph:'X',dur:(p.end-p.start)*1000}),args:{request:row.id,observation:component.id,source_start_time:component.start_time,clock:component.clock,alignment:'recorded_wall_time_uncalibrated'}});
    }
    return {displayTimeUnit:'ms',metadata:{schema:'digitalmate/request-evidence@1',clock_alignment:'recorded_wall_time_uncalibrated',boundaries:'incomplete',request:row.id},traceEvents:events};
  }
  const runStates = {completed:'完成',failed:'失败',cancelled:'取消'};
  function runRows(doc) {
    const data = doc?.agent_runs;
    if (doc?.env !== 'adx-jiuwen-test-7' || data?.schema !== 'digitalmate/test7-agent-runs@1'
        || !Array.isArray(data.rows)) return [];
    return data.rows.filter(r => hash(r?.id) && Object.hasOwn(runStates, r.status)
      && typeof r.start_time === 'string' && Number.isFinite(Date.parse(r.start_time))
      && finite(r.latency_ms)).map(r => ({
        kind:'agent_run', id:r.id, date:time(r.start_time).slice(0,10), start_time:r.start_time,
        status:r.status, latency_ms:r.latency_ms, build_version:'unknown', build_versions:[], components:[],
        trace:globalThis.Test7Trace?.match(data, r),
        clock:'agent_service_wall', phases:[{name:'Agent 受理至结束',start_ms:0,duration_ms:r.latency_ms}],
      }));
  }
  function renderRuns(doc, range, today) {
    const data = doc?.env === 'adx-jiuwen-test-7' ? doc.agent_runs : null;
    render(data, range, today, {requests:runRows(doc),unlinked:[]});
  }
  function runDetail(row) {
    if (!row) return '<p class="empty">所选条件没有已采集运行。</p>';
    const end = new Date(Date.parse(row.start_time)+row.latency_ms).toISOString();
    return `<section class="current-request-detail"><div class="card-head"><h3>Agent 运行明细</h3><span>${duration(row.latency_ms)}</span></div>
      <p class="stat-hint">北京时间 ${time(row.start_time)} 受理，${time(end)} 结束 · ${runStates[row.status]} · <code>${row.id.slice(0,16)}</code></p>
      <div class="current-lanes"><div class="current-lane-heading"><strong>服务端受理至结束</strong><span>0 → ${duration(row.latency_ms)}</span></div>
      <span class="current-phase-track"><i style="left:0;width:100%"></i></span></div>
      ${row.trace ? globalThis.Test7Trace.detail(row) : `<div class="trajectory-toolbar">
        <button type="button" data-current-export="${row.id}">下载运行耗时（Perfetto）</button>
        <span class="muted">未关联授权轨迹，仅有服务端受理和结束时间。无法从总耗时还原分阶段打点。</span></div>`}</section>`;
  }
  function view(mode) {
    const host = typeof document === 'undefined' ? null : document.getElementById(`analysis-${mode}-current`);
    if (!host || !current) return;
    const {data, range, today, bundle, runs} = current;
    const all = bundle.requests;
    if (runs && (data?.schema !== 'digitalmate/test7-agent-runs@1' || !Array.isArray(data.rows))) {
      host.innerHTML = '<p class="empty">等待 test-7 服务端运行明细。</p>';
      return;
    }
    if (!runs && (!data || data.schema !== 'digitalmate/production-request-analysis@1' || data.env !== 'adx-jiuwen')) {
      host.innerHTML = '<section class="current-analysis"><h3>当前请求观测</h3><p class="current-freshness warning">当前 Hive / Bee 逐请求数据尚未接入。下方历史数据已单独收起，请核对其实际样本日期；文件刷新不代表有新请求。</p></section>';
      return;
    }
    const f = filters[mode];
    const available = all.filter(row=>row.date <= today && (!range || row.date >= dayBefore(today,range-1)));
    const versions = [...new Set(available.flatMap(row=>[row.build_version,...row.build_versions]))].sort();
    if (f.version && !versions.includes(f.version)) f.version = '';
    const selected = selectRequests(all, mode, f, range, today);
    const rows = selected.rows, pages = Math.max(1, Math.ceil(rows.length/20));
    f.page = Math.max(0, Math.min(f.page,pages-1));
    const page = rows.slice(f.page*20,(f.page+1)*20);
    if (!page.some(row=>row.id===f.selected)) f.selected = page.find(row=>row.trace)?.id ?? page[0]?.id;
    const {latest, lag} = freshness(selected.population, f.day || today);
    const c = data.coverage || {};
    const profileCoverage=data.runtime_profile_coverage;
    const partial = profileCoverage?.pending_files || profileCoverage?.read_errors || profileCoverage?.oversized_archives || profileCoverage?.omitted_records || c.read_errors || c.database_errors || c.invalid_records || c.unvisited_workspaces || c.unresolved_bindings || data.omitted_records;
    const unlinked = bundle.unlinked.filter(row=>row.date<=today && (!range||row.date>=dayBefore(today,range-1)) && (!f.day||row.date===f.day));
    const unlinkedCounts = Object.entries(kinds).map(([kind,[label]])=>`${label} ${unlinked.filter(row=>row.kind===kind).length} 条`).join(' · ');
    const statusChoices = runs ? Object.entries(runStates) : [['observed','最终答复已观测'],['incomplete','最终答复未采集']];
    const unit = runs ? '运行' : '请求';
    const timing = runs ? '服务端运行耗时' : '云侧答复耗时';
    host.innerHTML = `<section class="current-analysis"><div class="card-head"><h3>${mode==='slow'?'当前慢请求分析':'当前全量观测分析'}</h3><span class="current-source-badge">${runs ? 'Agent Service · test-7' : 'Hive / Bee · 现网'}</span></div>
      ${runs ? `<p class="current-freshness${data.retained || data.omitted || data.read !== data.expected ? ' warning' : ''}" role="status">最新样本日 ${latest || '暂无'} · 采集于 ${time(data.observed_at)} · 工作区 ${Number(data.read)} / ${Number(data.expected)}${data.retained?' · 读取不完整，沿用上次快照':''}${data.omitted?` · 达到明细上限，另有 ${Number(data.omitted)} 条仅计入每日汇总`:''}</p>
      <p class="stat-hint">按北京时间受理日筛选最近 31 个日历日。${mode==='slow'?'逐日取耗时最长的 10%，向上取整，至少 10 条，不足时全部展示。':'列出已采集且已结束的运行。'}一次用户请求可能对应多次运行。构建版本未关联。只有单独授权采集并匹配到该运行的打点才会显示分阶段轨迹。</p>` : `
      <p class="current-freshness${lag > 1 || partial ? ' warning' : ''}" role="status">实际样本最新日期：<strong>${latest || '暂无'}</strong>${lag > 1 ? ` · 距今天 ${lag} 天，属于历史样本` : ''} · 采集于 ${time(data.observed_at)}。${partial ? '部分覆盖，不能视作现网完整请求总体。' : ''}</p>
      <p class="stat-hint">时间范围 ${range ? dayBefore(today,range-1) : data.window?.start || '全部可用日期'} 至 ${today}，含当天截至采集数据。每条记录对应一次已观测用户请求，点击查看已关联的完整轨迹。${mode==='slow'?'按筛选后每个自然日取云侧答复最慢 10%（向上取整），至少 10 条；不足时全取。':'全部包含最终答复尚未采集的请求。'}</p>`}
      <form class="current-analysis-filters" data-current-form="${mode}">
        <label>构建版本 <select data-current-filter="version" data-mode="${mode}"><option value="">全部版本</option>${versions.map(v=>`<option value="${esc(v)}"${f.version===v?' selected':''}>${esc(version(v))}</option>`).join('')}</select></label>
        <label>${runs?'运行状态':'答复状态'} <select data-current-filter="status" data-mode="${mode}"><option value="">全部状态</option>${statusChoices.map(([k,label])=>`<option value="${k}"${f.status===k?' selected':''}>${label}</option>`).join('')}</select></label>
        <label>日期 <input type="date" data-current-filter="day" data-mode="${mode}" min="${range?dayBefore(today,range-1):''}" max="${today}" value="${esc(f.day || '')}"></label>
        <label>脱敏标识 <input type="search" name="search" value="${esc(f.search || '')}" placeholder="哈希或前缀" maxlength="64"></label><button type="submit">筛选</button>
      </form><p class="stat-hint">筛选范围内 ${selected.population.length} 个${unit} · 本列表 ${rows.length} 个${unit}。${runs?'耗时从服务端受理计至结束，不含端侧显示时间。':'总耗时采用输入至服务端提交最终答复的累计测量，关联阶段可能重叠，不能相加。'}</p>
      ${runs ? `<p class="stat-hint">本列表 <strong>${rows.filter(row=>row.trace).length} / ${rows.length}</strong> 条运行已关联分阶段轨迹。${rows.some(row=>row.trace) ? '点击「查看轨迹」可展开组件和下载 Perfetto。' : '当前筛选范围仅有运行摘要，试试扩大时间范围。'}</p>` : ''}
      ${distribution(rows,mode,runs)}
      ${runs ? '' : `
      <details class="current-coverage"><summary>采集覆盖与数据边界</summary><p>目标工作区 ${c.expected ?? '未知'}，读取到观测文件 ${c.read ?? '未知'}，数据库读取 ${c.database_read ?? '未知'}；文件读取错误 ${c.read_errors || 0}，数据库读取错误 ${c.database_errors || 0}，无效记录 ${c.invalid_records || 0}，未访问 ${c.unvisited_workspaces || 0}，超过读取上限 ${data.omitted_records || 0}。缺失值不补零，未标注版本不按发布日期猜测。</p>${profileCoverage?`<p>运行日志采集于 ${time(profileCoverage.observed_at)}，读取 ${profileCoverage.nodes_read ?? '未知'} 个节点、${profileCoverage.files ?? '未知'} 个文件；待续采 ${profileCoverage.pending_files || 0}，读取错误 ${profileCoverage.read_errors || 0}，超过解压上限 ${profileCoverage.oversized_archives || 0}。运行日志按游标续采，保留已读取的近期阶段。</p>`:''}<p>仅通过同一工作区内明确的消息、Run、请求关联键串联；任务键还要求唯一请求及时间边界匹配。端侧实际发送、回复可见与 Gateway 逐消息转发尚未接入。轨迹按来源记录时间排列，跨来源未校时。</p></details>
      <details class="current-coverage"><summary>未关联到请求的观测 · ${unlinked.length} 条</summary><p>${unlinkedCounts}</p><p>缺少关联键或关联到多个请求的观测保留在这里，不通过时间接近推断所属请求。本项按上方时间范围统计。</p><div class="current-unlinked-list">${unlinked.slice(0,50).map(row=>`<details><summary>${time(row.start_time)} · ${esc(kinds[row.kind][0])} · ${esc(statusNames[row.status]||'未知')} · <code>${row.id.slice(0,12)}</code></summary>${observationDetail(row)}</details>`).join('')}</div>${unlinked.length>50?'<p>仅展开最近 50 条；完整观测保留在当前采集快照。</p>':''}</details>`}
      <div class="table-wrap"><table class="history-table current-request-table"><thead><tr><th>${unit}开始（北京时间）</th><th>${runs?'运行':'答复'}状态</th><th>${timing}</th><th>${runs?'阶段打点':'关联观测'}</th><th>云侧构建</th><th>${unit}标识</th><th></th></tr></thead><tbody>${page.map(row=>`<tr${row.id===f.selected?' class="selected"':''}><td>${time(row.start_time)}</td><td>${runs?runStates[row.status]:row.status==='observed'?'最终答复已观测':'最终答复未采集'}${row.long_wait?' · 长等待待核查':''}</td><td>${duration(row.latency_ms)}</td><td>${runs?(row.trace?.count ?? '仅摘要'):row.components.length}</td><td>${esc(version(row.build_version))}</td><td><code>${row.id.slice(0,16)}</code></td><td><button type="button" data-current-detail="${row.id}" data-mode="${mode}">${runs?(row.trace?'查看轨迹':'查看运行'):'查看总轨迹'}</button></td></tr>`).join('') || '<tr><td colspan="7">所选条件没有已采集请求。</td></tr>'}</tbody></table></div>
      <div class="trajectory-toolbar"><span>第 ${f.page+1} / ${pages} 页 · 每页 20 条</span><button type="button" data-current-page="-1" data-mode="${mode}"${f.page===0?' disabled':''}>上一页</button><button type="button" data-current-page="1" data-mode="${mode}"${f.page===pages-1?' disabled':''}>下一页</button></div>
      <div id="current-detail-${mode}">${(runs?runDetail:detail)(rows.find(row=>row.id===f.selected))}</div></section>`;
  }
  // Phase populations can include valid observations that have no request key.
  // Never join them to a nearby request or use them for request-level percentiles.
  function phaseCoverage(data, bundle, runs, range, today) {
    const start = range ? dayBefore(today, range-1) : '';
    const included = row => row.date >= start && row.date <= today;
    const groups = new Map();
    function add(label, row, ms, linked, status) {
      if (!groups.has(label)) groups.set(label, {values:[], total:0, linked:0, failures:0, cancelled:0, last:''});
      const g = groups.get(label);
      g.total++;
      if (finite(ms)) g.values.push({latency_ms:ms});
      if (linked) g.linked++;
      if (['failed','raised'].includes(status)) g.failures++;
      if (status === 'cancelled') g.cancelled++;
      if (row.date > g.last) g.last = row.date;
    }
    const selected = bundle.requests.filter(included);
    let sampleCount = 0;
    if (runs) {
      if (data?.schema !== 'digitalmate/test7-agent-runs@1') return '';
      const labels = {
        tap_to_wire:'端侧点击 → 发出', tap_to_ack:'端侧点击 → 确认',
        tap_to_first_receive:'端侧点击 → 首次收到', tap_to_first_visible:'端侧点击 → 首次可见',
        tap_to_final_receive:'端侧点击 → 最终收到', tap_to_final_visible:'端侧点击 → 最终可见',
        rpc_round_trip:'端侧 RPC 往返', queue_wait:'受理提交 → 首次出队', harness_readiness:'Harness 就绪',
        host_model_call:'Host 模型调用', host_first_text:'H5 入口 → 首段流式正文', host_tool_call:'Host 工具调用',
        provider_first_response:'模型请求 → 首个有效响应', provider_attempt:'模型服务调用', execution:'Beebou 执行',
      };
      for (const row of selected) {
        add('Agent 受理 → 结束',row,row.latency_ms,true,row.status);
        if (!row.trace) continue;
        sampleCount++;
        for (const g of row.trace.groups) for (const e of g.events) {
          if (!Object.hasOwn(labels,e.stage) || e.duration === null) continue;
          add(e.component === 'plugin_gateway' ? '插件调用' : labels[e.stage],row,e.duration/1e6,true);
        }
      }
    } else {
      if (data?.env !== 'adx-jiuwen' || data?.schema !== 'digitalmate/production-request-analysis@1') return '';
      const linked = new Set(bundle.requests.flatMap(r => r.components.map(c => c.id)));
      const sources = [...bundle.requests.flatMap(r => r.components), ...bundle.unlinked];
      const seen = new Set();
      for (const row of sources) {
        if (!included(row) || seen.has(row.id)) continue;
        seen.add(row.id);
        const associated = linked.has(row.id);
        const items = phases(row);
        const milestones = {input:['quick_reply'],bee_run:['normal_reply_bee','final_reply'],
          bee_schedule:['bee.queue','bee.execution']};
        if (Object.hasOwn(milestones, row.kind)) {
          for (const key of milestones[row.kind]) {
            const item = items.find(p => p.name === key);
            add(phaseNames[key],row,item?.duration_ms,associated);
          }
        } else {
          const label = kinds[row.kind][0];
          add(label,row,row.latency_ms,associated,row.status);
          if (row.kind === 'profile_model') {
            const text = items.find(p=>p.name === 'profile.host_first_text' && p.start_ms === 0
              && finite(row.latency_ms) && p.duration_ms <= row.latency_ms);
            if (text) add('模型调用 → Host 首段流式正文',row,text.duration_ms,associated);
          }
        }
      }
      sampleCount = seen.size;
    }
    const cell = v => finite(v) ? duration(v) : '—';
    const rows = [...groups].map(([label,g]) => {
      const stats = summary(g.values);
      return `<tr><td>${esc(label)}</td><td>${esc(g.last)}</td><td>${stats.n} / ${g.total}</td>
        <td>${g.linked}</td><td>${cell(stats.mean)}</td><td>${cell(stats.p50)}</td><td>${cell(stats.p95)}</td>
        <td>${g.failures || g.cancelled ? `失败 ${g.failures} · 取消 ${g.cancelled}` : '—'}</td></tr>`;
    });
    const retained = !runs && data.refresh?.state === 'retained';
    const stale = retained || (!runs && Number.isFinite(Date.parse(data.observed_at))
      && Date.now()-Date.parse(data.observed_at) > 6*3600000);
    return `<section aria-label="阶段采集覆盖" class="phase-coverage">
      ${stale ? `<p class="current-freshness warning" role="status">${retained ? '本次现网请求采集未更新，沿用上次快照。' : '现网请求快照已超过 6 小时。'}${retained && data.refresh.reason === 'inventory_503' ? 'ADX 绑定服务返回 HTTP 503。' : ''}最近采集于 ${time(data.observed_at)}（北京时间）。模型侧独立更新。</p>` : ''}
      <details class="metric-drilldown"><summary><span>阶段采集覆盖 · ${runs ? 'test-7' : '现网'}</span>
      <span class="muted">${runs ? `${selected.length} 条运行 · ${sampleCount} 条有轨迹` : `${sampleCount} 条观测 · ${bundle.unlinked.filter(included).length} 条未关联`} · 展开查看</span></summary>
      <div class="metric-drilldown-body"><p class="data-freshness">按北京时间和顶部时间范围统计已保留明细。${runs ? '仅有运行摘要时无法推算端侧时延。' : '样本受采集上限影响，未关联观测只计入各自阶段，不计入请求总耗时。'}并行与累计阶段不能相加。缺值显示为 —。</p>
      ${rows.length ? `<div class="table-wrap"><table class="history-table"><thead><tr><th>阶段</th><th>最新样本日</th><th>有耗时 / 观测</th><th>已关联</th><th>均值</th><th>P50</th><th>P95</th><th>已记录异常</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>` : '<p class="empty">所选日期没有可用观测。</p>'}
      <p class="stat-hint">${runs ? '模型首响应可能包含推理、工具调用或非流式结果。端侧、服务端和 Beebou 使用独立时钟。' : 'Host 首段仅计明确记录的流式正文。端侧与网关需要同一请求的收发事件及校时证据，缺失时不推算 N1、N2、N3。'}</p></div></details></section>`;
  }

  function render(data, range, today, runBundle = null) {
    if (current && (current.range !== range || current.today !== today)) {
      for (const f of Object.values(filters)) {
        if (f.day && (f.day > today || (range && f.day < dayBefore(today,range-1)))) f.day = '';
        f.page = 0;
        if (runBundle) f.selected = undefined;
      }
    }
    current = {data, range, today, runs:!!runBundle, bundle:runBundle || assembleRequests(data)};
    const target = typeof document === 'undefined' ? null : document.getElementById('phase-coverage');
    if (target) {
      const wasOpen = target.querySelector?.('details')?.open;
      target.innerHTML = phaseCoverage(data,current.bundle,current.runs,range,today);
      const panel = target.querySelector?.('details');
      if (panel && wasOpen) panel.open = true;
    }
    view('slow'); view('all');
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('change', event=>{
      const el=event.target.closest('[data-current-filter]'); if (!el) return;
      const f=filters[el.dataset.mode]; f[el.dataset.currentFilter]=el.value; f.page=0; view(el.dataset.mode);
    });
    document.addEventListener('submit', event=>{
      const form=event.target.closest('[data-current-form]'); if(!form)return;
      event.preventDefault(); const mode=form.dataset.currentForm;
      filters[mode].search = new FormData(form).get('search'); filters[mode].page=0; view(mode);
    });
    document.addEventListener('click', event=>{
      const expand=event.target.closest('[data-current-expand]');
      if(expand){expand.closest('.current-roundtrip')?.querySelectorAll('.current-trace-lane').forEach(lane=>{lane.open=expand.dataset.currentExpand==='true';});return;}
      const button=event.target.closest('[data-current-page],[data-current-detail],[data-current-export]'); if(!button || button.disabled || !current)return;
      if (button.dataset.currentPage) { filters[button.dataset.mode].page+=Number(button.dataset.currentPage); view(button.dataset.mode); }
      else if(button.dataset.currentDetail) {
        const mode = button.dataset.mode;
        filters[mode].selected=button.dataset.currentDetail;
        view(mode);
        if (current.runs) document.getElementById(`current-detail-${mode}`)?.scrollIntoView?.({block:'center'});
      }
      else {
        const row=current.bundle.requests.find(row=>row.id===button.dataset.currentExport) || current.bundle.unlinked.find(row=>row.id===button.dataset.currentExport); if(!row)return;
        const url=URL.createObjectURL(new Blob([JSON.stringify(perfetto(row))],{type:'application/json'}));
        const link=document.createElement('a'); link.href=url; link.download=`digitalmate-${row.id.slice(0,16)}.perfetto.json`; link.click(); URL.revokeObjectURL(url);
      }
    });
  }
  return {render, renderRuns, phaseCoverage, runRows, validRows, selectRows, assembleRequests, selectRequests, summary, freshness, detail, perfetto};
})();
