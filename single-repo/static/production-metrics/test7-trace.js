'use strict';

// Explicitly scoped, pre-reduced evidence only. No raw-capture fetches in the browser.
globalThis.Test7Trace = (() => {
  const sources = [
    ['鸿蒙端侧', 'input', { client: '端侧交互' }],
    ['服务端', 'gateway', {
      mobile_gateway: 'Mobile Gateway', agent_service_delivery: '请求受理', session_store: '会话存储',
      session_manager: '会话调度', agent_service_backend: '执行准备与交接', harness: 'Harness 就绪',
      agent_service: 'Agent Service', model_gateway: '模型网关', plugin_gateway: '插件网关',
    }],
    ['Beebou Harness', 'profile_turn', { beebou: 'Beebou 执行' }],
  ];
  const colors = {session_store:'runtime_wait', session_manager:'bee_schedule', harness:'hive_turn',
    agent_service_backend:'bee_runtime', agent_service:'rpc', model_gateway:'profile_model'};
  const names = {
    tap_to_persist:'点击 → 本地持久化', tap_to_wire:'点击 → 发出', tap_to_ack:'点击 → 确认',
    tap_to_first_receive:'点击 → 首次收到', tap_to_first_visible:'点击 → 首次可见',
    tap_to_final_receive:'点击 → 最终收到', tap_to_final_visible:'点击 → 最终可见', rpc_round_trip:'RPC 往返',
    frame_decode:'帧解码', request_handling:'请求处理', operation_register:'操作注册',
    delivery_invoke:'发起投递', operation_receipt_read:'读取回执', delivery_reconcile:'核对投递状态',
    reply_read:'读取答复', terminal_response_prepare:'准备最终响应', response_send_prepare:'准备发包',
    response_socket_write:'写入响应', terminal_projection_commit:'提交终态投影',
    state_changed_socket_write:'写入状态变更', terminal_reply_read:'读取最终答复',
    terminal_state_sync_read:'同步终态', home_command_resolve:'解析指令', home_admission:'受理请求',
    admission_lock:'受理加锁', admission_transaction:'受理事务', admission_commit:'提交受理',
    admission_rollback:'受理回滚', claim_queue_dequeue:'出队', queue_wait:'受理提交 → 首次出队', claim_lock:'领取加锁', claim_commit:'提交领取',
    claim_transaction:'领取事务', start_seal_lock:'启动确认加锁', start_seal_commit:'提交启动确认',
    start_seal_transaction:'启动确认事务', home_final_lock:'终态加锁', home_final_commit:'提交终态',
    home_final_transaction:'终态事务', run_claim:'领取运行', wake_dispatch:'唤醒调度',
    claim_current_check:'检查领取状态', start_preparation:'启动准备', start_dispatch_prepare:'准备派发',
    home_terminal_commit:'提交运行终态', bee_report_schedule_wait:'等待报告调度',
    home_dispatch_set_sealed:'派发集合已确认', bee_report_prepare:'准备报告', start_preflight:'启动预检',
    start_seal_readback:'回读启动确认', start_seal:'启动确认', run_start_prepare:'准备运行',
    harness_acquire:'获取 Harness', harness_launch_prepare:'准备启动 Harness', harness_h1:'Harness H1',
    terminal_handoff_prepare:'准备终态交接', harness_readiness:'等待 Harness 就绪', host_model_call:'模型调用',
    host_h8_candidate:'候选答复 H8', host_first_text:'H5 入口 → 首段流式正文', host_tool_call:'Host 工具调用',
    provider_first_response:'模型请求 → 首个有效响应', provider_attempt:'模型服务调用', context_commit:'提交上下文',
    execution:'执行', h8:'H8',
  };
  const integer = n => Number.isSafeInteger(n) && n >= 0;
  const ms = ns => ns >= 1e9 ? (ns / 1e9).toFixed(3) + ' s' : (ns / 1e6).toFixed(3) + ' ms';
  function match(data, row) {
    if (!Array.isArray(data.traces)) return null;
    const matches = data.traces.filter(t => t?.id === row.id);
    const t = matches[0];
    if (matches.length !== 1 || t.schema !== 'digitalmate/test7-run-trace@1'
        || t.start_time !== row.start_time || t.status !== row.status || t.latency_ms !== row.latency_ms
        || !integer(t.skipped) || t.skipped > 2048 || !Array.isArray(t.events)
        || t.events.length === 0 || t.events.length > 2048) return null;
    const groups = sources.map(([label, color, components]) => ({label, color, components, events:[]}));
    for (const e of t.events) {
      if (typeof e?.component !== 'string' || typeof e.stage !== 'string' || !Object.hasOwn(names, e.stage)
          || !integer(e.offset_ns) || !(e.duration_ns === null || integer(e.duration_ns))
          || e.offset_ns + (e.duration_ns ?? 0) > 86400e9) return null;
      const group = groups.find(g => Object.hasOwn(g.components, e.component));
      if (!group) return null;
      group.events.push({component:e.component, stage:e.stage, start:e.offset_ns, duration:e.duration_ns});
    }
    for (const g of groups) g.events.sort((a,b) => a.start - b.start);
    return {groups:groups.filter(g => g.events.length), count:t.events.length, skipped:t.skipped};
  }

  function labelOf(e) {
    return e.component === 'plugin_gateway' ? '插件调用' : names[e.stage];
  }

  function timeline({label, color, components, events}) {
    const end = Math.max(1, ...events.map(e => e.start + (e.duration ?? 0)));
    const elapsed = e => e.duration === null ? '时间点' : ms(e.duration);
    const track = items => `<span class="current-trace-track">${items.map(e =>
      `<i class="${e.duration === null ? 'milestone' : ''}" style="left:${100 * e.start / end}%;width:${100 * (e.duration ?? 0) / end}%"
        title="${labelOf(e)} · ${ms(e.start)} · ${elapsed(e)}"></i>`).join('')}</span>`;
    const child = e => `<details class="current-trace-child"><summary>
      <span>${labelOf(e)}<small>${elapsed(e)}</small></span>${track([e])}</summary>
      <dl class="current-span-detail"><div><dt>打点</dt><dd><code>${e.stage}</code></dd></div>
      <div><dt>组件</dt><dd>${e.component}</dd></div><div><dt>相对${label}首个观测</dt>
      <dd>${ms(e.start)}${e.duration === null ? '' : ' → ' + ms(e.start + e.duration)}</dd></div></dl></details>`;
    const lanes = Object.entries(components).map(([key, title]) => {
      const items = events.filter(e => e.component === key);
      if (!items.length) return '';
      return `<details class="current-trace-lane kind-${colors[key] || color}" data-trace-component="${key}">
        <summary><strong>${title}<small>${items.length} 条</small></strong>${track(items)}</summary>
        <div class="current-trace-children">${items.map(child).join('')}</div></details>`;
    });
    return `<div class="current-trace-axis kind-${color}"><div><strong>${label}</strong>
      <small>独立时间轴 · ${events.length} 条观测</small></div>
      <div class="current-trace-ticks">${[0,.25,.5,.75,1].map(f =>
        `<span style="--tick:${100*f}%">${ms(f*end)}</span>`).join('')}</div></div>${lanes.join('')}`;
  }

  function detail(row) {
    const {groups, count, skipped} = row.trace;
    const events = groups.flatMap(g => g.events);
    const highlights = ['tap_to_first_visible','tap_to_final_visible','queue_wait','provider_first_response','host_first_text','provider_attempt'].map(stage => {
      const items = events.filter(e => e.stage === stage && e.component !== 'plugin_gateway' && e.duration !== null);
      return items.length === 1 ? `<div><dt>${names[stage]}</dt><dd><strong>${ms(items[0].duration)}</strong></dd></div>` : '';
    });
    return `<section class="current-roundtrip test7-trace" aria-label="test-7 分阶段轨迹">
      <div class="trajectory-toolbar current-trace-toolbar"><strong>分阶段轨迹 · ${count} 条观测</strong>
      <button type="button" data-current-expand="true">展开全部阶段</button>
      <button type="button" data-current-expand="false">收起全部阶段</button>
      <button type="button" data-current-export="${row.id}">下载 Perfetto 轨迹</button></div>
      <dl class="current-span-detail">${highlights.join('')}</dl>
      <p class="stat-hint">点击组件展开打点，再点打点查看起止时间。各时钟独立从首个观测起算，跨轨未校时。累计和并行阶段不能相加。菱形仅表示时间点。模型首响应可含推理、工具或非流式结果。Host 首段仅计流式正文。排队指本次运行受理事务提交至首次出队。</p>
      <div class="current-total-trace" tabindex="0" role="region" aria-label="按时钟分组的打点">${groups.map(timeline).join('')}</div>
      <p class="stat-hint">只显示本次授权采集且能关联的阶段。Cloud Gateway、ADX 和子任务轨迹未接入。${skipped ? `另有 ${skipped} 条记录缺少时间或不在可展示范围。` : ''}</p>
      </section>`;
  }

  function perfetto(row) {
    const traceEvents = [];
    // Parallel intervals may cross. Allocate another track rather than faking nesting.
    row.trace.groups.forEach(({label, components, events}, i) => {
      const pid = i + 1, lanes = [];
      traceEvents.push({ph:'M', name:'process_name', pid, tid:0, args:{name:label + ' · 独立起点'}});
      for (const e of events) {
        let lane = lanes.find(l => l.key === e.component && l.until <= e.start);
        if (!lane) {
          lane = {key:e.component, tid:lanes.length+1};
          lanes.push(lane);
          traceEvents.push({ph:'M', name:'thread_name', pid, tid:lane.tid, args:{name:components[e.component]}});
        }
        lane.until = e.start + (e.duration ?? 0);
        traceEvents.push({name:e.stage, cat:e.component, pid, tid:lane.tid, ts:e.start/1000,
          ...(e.duration === null ? {ph:'i',s:'t'} : {ph:'X',dur:e.duration/1000}), args:{label:labelOf(e)}});
      }
    });
    return {displayTimeUnit:'ms', metadata:{schema:'digitalmate/test7-run-trace@1',
      clock_alignment:'independent_source_origins', server_latency_ms:row.latency_ms, skipped:row.trace.skipped}, traceEvents};
  }
  return {match, detail, perfetto};
})();
