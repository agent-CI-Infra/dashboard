import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
const source = readFileSync(new URL('../single-repo/static/production-metrics/app.js', import.meta.url), 'utf8');
// Load definitions without fetching snapshots or booting the browser UI.
const context = vm.createContext({
  document: { getElementById: () => ({ addEventListener() {} }) },
});
vm.runInContext(source.slice(0, source.indexOf('setInterval(refreshProductionSnapshots'))
  + ';globalThis.brief=dailyBrief;', context);
const metric = p50 => ({ n: 20, p50_ms: p50, mean_ms: p50 * 2 });
const doc = () => ({ env: 'adx-jiuwen-test-7', reply_ttft_daily: { days: [
  { date: '2026-12-01', metrics: { quick_reply: metric(2000), final_reply: metric(20000) } },
  { date: '2026-12-02', metrics: { quick_reply: metric(1000), final_reply: metric(30000) } },
] } });
test('three sentences compare adjacent complete same-source days with actual P50', () => {
  const brief = context.brief(doc(), '2026-12-03');
  assert.equal(brief.sentences.length, 3);
  assert.match(brief.sentences[0], /快回 P50 1.00s.*下降 50.0%/);
  assert.match(brief.sentences[0], /最终答复 P50 30.00s.*上升 50.0%/);
  assert.match(brief.sentences[2], /缺失不代表零失败/);
});
test('today, missing previous calendar day, partial coverage and small cohorts have no trend claim', () => {
  assert.match(context.brief(doc(), '2026-12-02').sentences[0], /当日截至采集时.*暂不判趋势/);
  for (const change of [d => d.reply_ttft_daily.days.shift(), d => d.reply_ttft_daily.days[1].partial = true,
    d => d.reply_ttft_daily.days[1].metrics.quick_reply.n = 1,
    d => delete d.reply_ttft_daily.days[1].metrics.quick_reply.p50_ms]) {
    const d = doc(); change(d);
    assert.doesNotMatch(context.brief(d, '2026-12-03').sentences[0].split('；')[0], /下降|上升/);
  }
});
test('legacy quick wall-clock and TTFT sources are not compared', () => {
  const d = doc(); d.reply_ttft_daily.days.shift();
  d.cloud_reply_daily = { days: [{ date: '2026-12-01', quick_send: metric(2000) }] };
  assert.match(context.brief(d, '2026-12-03').sentences[0], /同口径样本不足/);
  assert.equal(context.brief(null, '2026-12-03').sentences.length, 3);
});

const today = '2026-12-03';
const timing = (n, mean, p50, p95) => ({ n, mean_ms: mean, p50_ms: p50, p95_ms: p95 });
const row = (summary, key) => summary.rows.find(item => item.key === key);
const count = (summary, key) => summary.counts.find(item => item.key === key);
const snapshot = () => ({
  schema: 'digitalmate/env-request-latency-daily@1', env: 'adx-jiuwen-test-7',
  generated_at: '2026-12-03T00:05:00Z',
  days: [{ date: today, n: 0, partial: true, network_partial: true,
    observed_at: '2026-12-03T00:01:00Z', source: 'test7_workspace_telemetry',
    network_sources: { hk_protocol_probe: 5 },
    uplink_send: { n: 5, mean: 30, p50: 20, p95: 60 },
    downlink_first_text: { n: 2, mean: 40, p50: 30, p95: 50 },
    downlink_terminal: { n: 2, mean: 50, p50: 40, p95: 60 } }],
  cloud_reply_daily: { schema: 'digitalmate/cloud-reply-daily@1',
    observed_at: '2026-12-03T00:01:30Z', days: [{ date: today, partial: true,
      quick_send: timing(8, 900, 800, 950), normal_response: timing(3, 2300, 2000, 3000) }] },
  reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1',
    observed_at: '2026-12-03T00:02:00Z', coverage: { read: 2, expected: 3 },
    days: [{ date: today, partial: true, metrics: {
      quick_reply: timing(4, 1900, 1200, 2700),
      normal_reply_bee: timing(2, 9000, 8000, 10000),
      final_reply: timing(2, 24000, 20000, 28000),
    } }] },
  hive_daily: { schema: 'digitalmate/hive-daily@1', observed_at: '2026-12-03T00:03:00Z',
    days: [{ date: today, partial: true, metrics: { bee_queue_wait: timing(2, 100, 80, 120) },
      counts: { user_inputs: 4, runs_started: 2, runs_unended: 1, failure_attempts: 3 } }] },
  rpc_daily: { schema: 'digitalmate/rpc-results-daily@1', observed_at: '2026-12-03T00:04:00Z',
    days: [{ date: today, partial: true, succeeded: 4, failed: 1, cancelled: 7,
      latest_event_at: '2026-12-03T00:03:01Z' }] },
});

test('today overview shows absolute values and each metric population independently', () => {
  const summary = context.todayDailySummary(snapshot(), today);
  assert.equal(summary.date, today);
  assert.equal(summary.hasData, true);
  const expected = [
    ['quick_reply', 4, 1900, 1200, 2700],
    ['normal_response', 3, 2300, 2000, 3000],
    ['normal_reply_bee', 2, 9000, 8000, 10000],
    ['final_reply', 2, 24000, 20000, 28000],
    ['bee_queue_wait', 2, 100, 80, 120],
    ['uplink_send', 5, 30, 20, 60],
    ['downlink_first_text', 2, 40, 30, 50],
    ['downlink_terminal', 2, 50, 40, 60],
  ];
  for (const [key, n, mean, p50, p95] of expected) {
    const actual = row(summary, key);
    assert(actual, key);
    assert.deepEqual([actual.n, actual.mean, actual.p50, actual.p95], [n, mean, p50, p95], key);
    assert.equal(actual.unit, 'ms', key);
  }
  assert.equal(count(summary, 'hive_failure_attempts').value, 3);
});

test('historical and future rows never fill today, even when the snapshot was just collected', () => {
  const daily = snapshot();
  for (const stream of [daily, daily.cloud_reply_daily, daily.reply_ttft_daily, daily.hive_daily, daily.rpc_daily]) {
    stream.days[0].date = '2026-12-02';
    stream.days.push({ ...stream.days[0], date: '2026-12-04' });
  }
  const summary = context.todayDailySummary(daily, today);
  assert.equal(summary.date, today);
  assert.equal(summary.hasData, false);
  for (const value of summary.rows) {
    assert.deepEqual([value.n, value.mean, value.p50, value.p95], [null, null, null, null], value.key);
    assert.equal(value.coverage.missing, true, value.key);
  }
  for (const value of summary.counts) assert.equal(value.value, null, value.key);
  assert.equal(context.todayDailySummary(null, today).hasData, false);
});

test('Shanghai midnight changes the selected report day rather than the browser UTC day', () => {
  const before = context.todayShanghai(new Date('2026-12-02T15:59:59Z'));
  const after = context.todayShanghai(new Date('2026-12-02T16:00:00Z'));
  assert.equal(before, '2026-12-02');
  assert.equal(after, today);
  assert.equal(context.todayDailySummary(snapshot(), before).hasData, false);
  assert.equal(row(context.todayDailySummary(snapshot(), after), 'quick_reply').p50, 1200);
});

test('missing percentiles stay unavailable, while measured zero is retained', () => {
  const daily = snapshot();
  daily.reply_ttft_daily.days[0].metrics.final_reply = { n: 2, mean_ms: 1234 };
  daily.days[0].uplink_send = { n: 1, mean: 0, p50: 0, p95: 0 };
  const summary = context.todayDailySummary(daily, today);
  assert.deepEqual([row(summary, 'final_reply').mean, row(summary, 'final_reply').p50,
    row(summary, 'final_reply').p95], [1234, null, null]);
  assert.deepEqual([row(summary, 'uplink_send').n, row(summary, 'uplink_send').mean,
    row(summary, 'uplink_send').p50, row(summary, 'uplink_send').p95], [1, 0, 0, 0]);
});

test('zero samples do not make zero latency or borrow another response category', () => {
  const daily = snapshot();
  daily.reply_ttft_daily.days[0].metrics.final_reply = timing(0, 0, 0, 0);
  delete daily.cloud_reply_daily.days[0].normal_response;
  const summary = context.todayDailySummary(daily, today);
  assert.deepEqual([row(summary, 'final_reply').n, row(summary, 'final_reply').mean,
    row(summary, 'final_reply').p50, row(summary, 'final_reply').p95], [0, null, null, null]);
  assert.equal(row(summary, 'normal_response').n, null);
  assert.equal(row(summary, 'normal_response').p50, null);
  assert.equal(row(summary, 'normal_reply_bee').p50, 8000);
});

test('same-day legacy quick reply fallback remains identifiable and does not replace other metrics', () => {
  const daily = snapshot();
  daily.reply_ttft_daily.days[0].metrics.quick_reply = timing(0, 0, 0, 0);
  const summary = context.todayDailySummary(daily, today);
  assert.equal(row(summary, 'quick_reply').p50, 800);
  assert.equal(row(summary, 'quick_reply').observedAt, daily.cloud_reply_daily.observed_at);
  assert.notEqual(row(summary, 'quick_reply').source,
    row(context.todayDailySummary(snapshot(), today), 'quick_reply').source);
  assert.equal(row(summary, 'final_reply').p50, 20000);
});

test('RPC rate uses ended success and failure attempts, with cancellation counted separately', () => {
  const summary = context.todayDailySummary(snapshot(), today);
  assert.equal(count(summary, 'rpc_succeeded').value, 4);
  assert.equal(count(summary, 'rpc_failed').value, 1);
  assert.equal(count(summary, 'rpc_cancelled').value, 7);
  assert.equal(count(summary, 'rpc_success_rate').value, 80);
  assert.equal(count(summary, 'rpc_failed').observedAt, '2026-12-03T00:04:00Z');
});

test('RPC missing evidence differs from observed zero and a zero denominator has no rate', () => {
  const daily = snapshot();
  const rpc = daily.rpc_daily.days[0];
  rpc.failed = 0;
  let summary = context.todayDailySummary(daily, today);
  assert.equal(count(summary, 'rpc_failed').value, 0);
  assert.equal(count(summary, 'rpc_success_rate').value, 100);
  rpc.succeeded = 0;
  summary = context.todayDailySummary(daily, today);
  assert.equal(count(summary, 'rpc_success_rate').value, null);
  delete rpc.failed;
  summary = context.todayDailySummary(daily, today);
  assert.equal(count(summary, 'rpc_failed').value, null);
  assert.equal(count(summary, 'rpc_success_rate').value, null);
  assert.equal(count(summary, 'rpc_cancelled').value, 7);
  rpc.failed = -1;
  assert.equal(count(context.todayDailySummary(daily, today), 'rpc_failed').value, null);
});

test('each stream retains its own observation time and coverage even after other streams refresh', () => {
  const daily = snapshot();
  const reply = daily.reply_ttft_daily.days[0];
  reply.retained = true;
  reply.observed_at = '2026-12-02T16:15:00Z';
  daily.reply_ttft_daily.observed_at = '2026-12-03T00:10:00Z';
  const summary = context.todayDailySummary(daily, today);
  const quick = row(summary, 'quick_reply');
  assert.equal(quick.observedAt, reply.observed_at);
  assert.equal(quick.coverage.retained, true);
  assert.equal(quick.coverage.partial, true);
  assert.equal(quick.coverage.incomplete, true);
  assert.equal(quick.coverage.read, 2);
  assert.equal(quick.coverage.expected, 3);
  assert.equal(row(summary, 'normal_response').observedAt, '2026-12-03T00:01:30Z');
  assert.equal(row(summary, 'uplink_send').observedAt, '2026-12-03T00:01:00Z');
});

test('collector retained-stream flags remain visible without giving network a fresh snapshot timestamp', () => {
  const daily = snapshot();
  daily.retained_streams = ['network', 'rpc', 'database', 'reply'];
  delete daily.days[0].observed_at;
  const summary = context.todayDailySummary(daily, today);
  for (const key of ['uplink_send', 'quick_reply', 'bee_queue_wait']) {
    assert.equal(row(summary, key).coverage.retained, true, key);
  }
  assert.equal(count(summary, 'rpc_failed').coverage.retained, true);
  assert.equal(row(summary, 'uplink_send').observedAt, null);
  assert.equal(count(summary, 'rpc_failed').observedAt, daily.rpc_daily.observed_at);
  const html = context.todayDailySummaryHtml(summary);
  assert.match(html, /保留样本/);
  assert.match(html, /采集时间未知/);
});

test('retained rows without an original timestamp stay unknown when their stream is refreshed', () => {
  const daily = snapshot();
  daily.reply_ttft_daily.days[0].retained = true;
  const summary = context.todayDailySummary(daily, today);
  assert.equal(row(summary, 'quick_reply').p50, 1200);
  assert.equal(row(summary, 'quick_reply').observedAt, null);
  assert.equal(row(summary, 'quick_reply').coverage.retained, true);
});

test('complete workspace counts do not hide transport or RPC read errors', () => {
  const daily = snapshot();
  daily.reply_ttft_daily.coverage = { read: 3, expected: 3, transport_incomplete: 1 };
  const quick = row(context.todayDailySummary(daily, today), 'quick_reply');
  assert.equal(quick.coverage.read, 3);
  assert.equal(quick.coverage.expected, 3);
  assert.equal(quick.coverage.incomplete, true);
  daily.rpc_daily.coverage = { read: 3, expected: 3, read_errors: 1 };
  assert.equal(count(context.todayDailySummary(daily, today), 'rpc_failed').coverage.incomplete, true);
});

test('today table precedes a separately dated trend summary and does not depend on production models', () => {
  vm.runInContext('state.history={cases:{production:{points:[{date:"2026-12-03",query_count:999999,ttft_ms:999999}]}}};state.rangeDays=30;', context);
  const html = context.dailyBriefHtml(snapshot(), today);
  assert.match(html, /daily-today-table/);
  assert.match(html, /data-daily-metric="quick_reply"/);
  assert.match(html, /data-daily-count="rpc_success_rate"/);
  assert.match(html, /test-7/);
  assert.match(html, /2026-12-03/);
  assert.match(html, /北京时间|Asia\/Shanghai/);
  assert.match(html, /香港|协议探针/);
  assert(html.indexOf('daily-today-table') < html.indexOf('daily-trend-summary'));
  assert.doesNotMatch(html, /999999|999,999/);
  const historical = doc();
  const historicalHtml = context.dailyBriefHtml(historical, today);
  const boundary = historicalHtml.indexOf('daily-trend-summary');
  assert(boundary > 0);
  assert.match(historicalHtml.slice(boundary), /2026-12-02/);
  assert.match(historicalHtml.slice(0, boundary), /2026-12-03/);
  assert.doesNotMatch(historicalHtml.slice(0, boundary), /30\.00s|1\.00s/);
});
