import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

function loadHelpers(percentile) {
  const source = readFileSync(
    new URL('../single-repo/static/production-metrics/app.js', import.meta.url),
    'utf8'
  );
  // Prevent auto-boot side effects; expose top-level functions in VM context.
  const trimmed = source.replace(/\bload\(\);\s*$/, '');
  const noopEl = () => ({
    addEventListener() {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    style: {},
    innerHTML: '',
  });
  const ctx = vm.createContext({
    console,
    Date,
    Math,
    Number,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Intl,
    URLSearchParams,
    location: { hash: '', search: '' },
    window: { location: { hash: '', search: '' }, addEventListener() {}, innerWidth: 1280, parent: null },
    document: {
      getElementById: noopEl,
      querySelector: noopEl,
      querySelectorAll: () => [],
      addEventListener() {},
      documentElement: { classList: { toggle() {}, add() {} } },
    },
    fetch: async () => ({ ok: false }),
    setInterval() {},
    clearInterval() {},
    requestAnimationFrame() {},
  });
  ctx.window.parent = ctx.window;
  vm.runInContext(readFileSync(new URL('../single-repo/static/production-metrics/build-versions.js', import.meta.url), 'utf8'), ctx);
  vm.runInContext(trimmed, ctx);
  if (percentile) vm.runInContext(`state.cloudTrend.percentile=${JSON.stringify(percentile)};`, ctx);
  return ctx;
}

function chartLayers(html) {
  return [...html.matchAll(/<g\b([^>]*\bclass="latency-layer[^"]*\bversion-series"[^>]*)>([\s\S]*?)<\/g>/g)]
    .map(([, attributes, body]) => {
      const attr = name => attributes.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null;
      return {
        scope: attr('data-series-scope'), version: attr('data-build-version'),
        percentile: attr('data-percentile'), color: attr('style')?.replace('--build-color:', ''),
        path: body.match(/<path class="trend-series" d="([^"]+)"/)?.[1] || '',
        labels: [...body.matchAll(/<text class="point-label"[^>]*>([\s\S]*?)<\/text>/g)]
          .map(([, text]) => text.replace(/<[^>]*>/g, '').trim()),
        points: [...body.matchAll(/data-date="([^"]+)" data-value="([^"]+)" data-sample-n="([^"]+)" data-marker="([^"]+)"/g)]
          .map(([, date, value, n, marker]) => ({ date, value: Number(value), n: Number(n), marker })),
      };
    });
}

test('test-7 server runs use successful counts, scoped dates and independent freshness', () => {
  const c = loadHelpers();
  const today = '2026-12-15';
  const doc = { env: 'adx-jiuwen-test-7', agent_runs: {
    schema: 'digitalmate/test7-agent-runs@1', read: 1, expected: 1, observed_at: '2026-12-15T00:00:00Z',
    days: [
      { date: '2026-12-14', completed: 0, failed: 1, cancelled: 2, completed_ms: 0 },
      { date: today, completed: 2, failed: 1, cancelled: 1, completed_ms: 9810 },
      { date: '<img>', completed: 1, failed: 0, cancelled: 0, completed_ms: 12 },
    ],
  } };
  assert.match(c.test7RunPanel(doc, 1, today), /4,905 ms/);
  assert.doesNotMatch(c.test7RunPanel(doc, 1, today), /2026-12-14/);
  assert.match(c.test7RunPanel(doc, 7, today), /2026-12-14/);
  assert.match(c.test7RunPanel(doc, 7, today), /<b>—<\/b>/);
  assert.doesNotMatch(c.test7RunPanel(doc, 0, today), /<img>/);
  assert.equal(c.test7RunPanel({ ...doc, env: 'adx-jiuwen' }, 0, today), '');
  doc.agent_runs.retained = true;
  assert.match(c.test7RunPanel(doc, 1, today), /沿用上次快照/);
});

test('only a dated test-7 layout check can explain retained history', () => {
  const c = loadHelpers();
  const daily = { env: 'adx-jiuwen-test-7', legacy_sources_absent_at: '2026-12-14T16:04:00Z' };
  assert.match(c.test7LegacySourceNotice(daily), /已连接 test-7，未找到旧版数据目录/);
  assert.equal(c.test7LegacySourceNotice({ ...daily, env: 'adx-jiuwen' }), '');
  assert.equal(c.test7LegacySourceNotice({ ...daily, legacy_sources_absent_at: '<img>' }), '');
  assert.equal(c.test7LegacySourceNotice({ env: daily.env }), '');
});

test('test-7 keeps empty and sparse calendar windows and respects narrower filters', () => {
  const c = loadHelpers();
  const today = '2026-12-14';
  const dates = (rows, range, filter = {}) => Array.from(c.cloudTrendDates(rows, range, today, filter, true));
  assert.deepEqual(dates([], 1), [today]);
  assert.equal(dates([], 7).length, 7);
  assert.equal(dates([], 7)[0], '2026-12-08');
  assert.equal(dates(['2026-12-04'], 30).length, 30);
  assert.equal(dates(['2026-12-04'], 30).at(-1), today);
  assert.deepEqual(dates([], 7, { start: '2026-12-13', end: today }), ['2026-12-13', today]);
  assert.deepEqual(dates(['2026-12-04'], 0), ['2026-12-04']);
  assert.deepEqual(Array.from(c.cloudTrendDates(['2026-12-04'], 30, today, {})), ['2026-12-04']);
  const daily = { env: 'adx-jiuwen-test-7', days: [] };
  const html = c.lifecycleChartsPanel(daily, daily, 7, today, today);
  assert.equal((html.match(/有效日 0\/7/g) || []).length, 7);
});

test('simulator check is scoped by environment and China date, missing spans stay missing', () => {
  const c = loadHelpers();
  const sample = { env: 'adx-jiuwen-test-7', performance_check: {
    schema: 'digitalmate/test7-performance-check@1', observed_at: '2026-12-13T16:01:00Z',
    ms: { tap_to_wire: 0, tap_to_persist: '<private>' }, server_facts: '<unsafe>',
  } };
  const panel = c.test7PerformancePanel(sample, 1, '2026-12-14');
  assert.match(panel, />0 ms</);
  assert.equal((panel.match(/未采集/g) || []).length, 6);
  assert.doesNotMatch(panel, /private|unsafe/);
  assert.equal(c.test7PerformancePanel(sample, 1, '2026-12-15'), '');
  assert.equal(c.test7PerformancePanel({ ...sample, env: 'production' }, 0, '2026-12-14'), '');
  sample.performance_check.schema = 'digitalmate/test7-client-check@1';
  const partial = c.test7PerformancePanel(sample, 1, '2026-12-14');
  assert.match(partial, /仅有端侧数据/);
  assert.doesNotMatch(partial, /端云已按同一操作关联|服务端事件/);
});

function productionQueueHistory() {
  return { schema: 'digitalmate/hive-daily@1', observed_at: '2026-12-03T16:00:00Z', days: [
    ['2026-11-24', 11, 906, 29928], ['2026-11-25', 177, 787, 66675],
    ['2026-11-26', 77, 680, 1251], ['2026-11-27', 23, 711, 1045],
    ['2026-11-28', 38, 709, 9164], ['2026-11-29', 16, 729, 1027, 1027],
    ['2026-11-30', 51, 734, 1882], ['2026-12-01', 56, 884, 44808, 118968],
    ['2026-12-02', 47, 589, 41911, 66159], ['2026-12-03', 27, 707, 1767, 2008],
  ].map(([date, n, p50_ms, p95_ms, p99_ms]) => ({ date, metrics: {
    bee_queue_wait: { n, p50_ms, p95_ms, ...(p99_ms === undefined ? {} : { p99_ms }) },
  } })) };
}

test('default core view preserves a measured mean without inventing P50 or P95 samples', () => {
  const ctx = loadHelpers();
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1',
    days: [{ date: '2026-12-01', metrics: { quick_reply: { n: 3, mean_ms: 1200 } } }] } };
  const html = ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-02', '2026-12-01');
  const layers = chartLayers(html);
  assert.deepEqual(layers.map(layer => layer.percentile), ['mean', 'p50', 'p95']);
  assert.deepEqual(layers[0].points.map(({value,n}) => [value,n]), [[1200,3]]);
  assert.equal(layers[1].points.length, 0);
  assert.equal(layers[2].points.length, 0);
  assert.match(html, /P50：0\/1 天有值/);
  assert.match(html, /P95：0\/1 天有值/);
  assert.doesNotMatch(html, /data-percentile="p99"/);
});

test('default core chart keeps mean, P50 and P95 in one plot with independent values and build filtering', () => {
  const ctx = loadHelpers();
  assert.equal(vm.runInContext('state.cloudTrend.percentile', ctx), 'core');
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date: '2026-12-01', metrics: { quick_reply: { n: 30, mean_ms: 1500, p50_ms: 1000, p95_ms: 4000, p99_ms: 7000 } }, metrics_by_version: {
      buildA: { quick_reply: { n: 10, mean_ms: 500, p50_ms: 300, p95_ms: 1000 } },
      buildB: { quick_reply: { n: 20, mean_ms: 2000, p50_ms: 1200, p95_ms: 4000 } },
    } },
    { date: '2026-12-02', metrics: { quick_reply: { n: 30, p50_ms: 1100, p95_ms: 4100, p99_ms: 7100 } }, metrics_by_version: {
      buildA: { quick_reply: { n: 10, mean_ms: 600, p50_ms: 400, p95_ms: 1100 } },
      buildB: { quick_reply: { n: 20, mean_ms: 2200, p50_ms: 1300, p95_ms: 4100 } },
    } },
    { date: '2026-12-03', metrics: { quick_reply: { n: 30, mean_ms: 1700, p50_ms: 1200, p95_ms: 4200, p99_ms: 7200 } }, metrics_by_version: {
      buildA: { quick_reply: { n: 10, mean_ms: 700, p50_ms: 500, p95_ms: 1200 } },
      buildB: { quick_reply: { n: 20, mean_ms: 2200, p50_ms: 1400, p95_ms: 4200 } },
    } },
  ] } };
  const before = JSON.stringify(daily);
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-04', '2026-12-03');
  const quick = html => html.match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  const full = render(), html = quick(full), layers = chartLayers(html);
  assert.equal((html.match(/<svg /g) || []).length, 1);
  assert.equal((html.match(/data-env-layer=/g) || []).length, 3);
  assert.deepEqual(layers.map(layer => layer.percentile), ['mean', 'p50', 'p95']);
  assert(layers.every(layer => layer.scope === 'overall' && layer.color === `var(--percentile-${layer.percentile})`));
  assert.equal(new Set(layers.map(layer => layer.color)).size, 3);
  assert.deepEqual(layers.map(layer => layer.points.map(point => point.value)), [[1500,1700], [1000,1100,1200], [4000,4100,4200]]);
  assert.equal((layers[0].path.match(/M/g) || []).length, 2);
  assert(!layers[0].path.includes('L'), 'missing mean is not replaced by P50 or an average of cohort means');
  assert.match(html, /均值：2\/3 天有值/);
  assert.doesNotMatch(html, /data-percentile="p99"/);
  for (const option of ['core', 'split', 'mean', 'p50', 'p95', 'p99']) assert(full.includes(`value="${option}"`));
  assert.match(full, /value="core" selected/);
  vm.runInContext('state.chartVersions.quick="buildA";', ctx);
  const selected = chartLayers(quick(render()));
  assert(selected.every(layer => layer.scope === 'build' && layer.version === 'buildA'));
  assert.deepEqual(selected.map(layer => layer.points.map(point => [point.value,point.n])),
    [[[500,10],[600,10],[700,10]], [[300,10],[400,10],[500,10]], [[1000,10],[1100,10],[1200,10]]]);
  vm.runInContext('state.cloudTrend.percentile="mean";', ctx);
  const meanOnly = chartLayers(quick(render()));
  assert.deepEqual(meanOnly.map(layer => layer.percentile), ['mean']);
  assert.deepEqual(meanOnly[0].points.map(point => point.value), [500,600,700]);
  assert.equal(JSON.stringify(daily), before);
});

test('small multi-day cloud samples keep observed percentiles and expose their coverage', () => {
  const ctx = loadHelpers();
  const bucket = (n, value) => ({n,sum_ms:n*value,mean_ms:value,p50_ms:value,p95_ms:value,
    histogram:[[Math.floor(Math.log(value)/Math.log(1.02)),n]]});
  const daily = {reply_ttft_daily:{schema:'digitalmate/reply-ttft-daily@1',coverage:{read:3,expected:5},days:[
    {date:'2026-12-02',metrics:{quick_reply:bucket(5,1000)}},
    {date:'2026-12-03',metrics:{quick_reply:bucket(5,2000)}},
  ]}};
  const metric = ctx.hiveMetric(daily.reply_ttft_daily.days,'quick_reply');
  assert.equal(metric.n,10);assert.equal(metric.mean_ms,1500);
  assert(metric.p50_ms>990&&metric.p50_ms<1010);
  assert(metric.p95_ms>1980&&metric.p95_ms<2020);
  const html = ctx.sequenceOverviewPanel(daily,{days:[]},0,'2026-12-03','2026-12-02');
  assert.match(html,/1.50 \/ ≈[\d.]+ \/ ≈[\d.]+/);
  assert.match(html,/10 样本.*小样本.*覆盖 3\/5/s);
  assert.match(html,/三联数值为均值 \/ P50 \/ P95/);
  // The TPOT/model minimum remains unchanged; cloud distributions opt in explicitly.
  assert.equal(ctx.tpotPercentile(new Map([[350,10]]),10,true,.5),null);
});

test('incomplete distributions never borrow or average daily percentiles', () => {
  const ctx = loadHelpers();
  const metric = ctx.hiveMetric([
    {metrics:{quick_reply:{n:5,sum_ms:5000,p50_ms:1000,p95_ms:1000,histogram:[[348,5]]}}},
    {metrics:{quick_reply:{n:5,sum_ms:10000,p50_ms:2000,p95_ms:2000}}},
  ],'quick_reply');
  assert.equal(metric.mean_ms,1500);assert.equal(metric.n,10);
  assert.equal(metric.p50_ms,null);assert.equal(metric.p95_ms,null);
});

test('metric charts trim unrelated empty history while retaining internal gaps and explicit bounds', () => {
  const ctx = loadHelpers('split');
  const timing = {n:25,mean_ms:1000,p50_ms:700,p95_ms:44808,p99_ms:118968};
  const daily = {hive_daily:{schema:'digitalmate/hive-daily@1',days:[
    {date:'2026-11-27',metrics:{bee_queue_wait:timing}},
    {date:'2026-11-29',metrics:{bee_queue_wait:timing}},
  ]}};
  const scoped = {days:[{date:'2026-11-01',uplink_send:{n:0}}]};
  const queue = html => html.match(/data-cloud-metric="bee_queue_wait">([\s\S]*?)<\/section>/)[1];
  const html = queue(ctx.lifecycleChartsPanel(daily,scoped,0,'2026-12-03','2026-12-02'));
  assert.match(html,/绘图 2026-11-27 至 2026-11-29/);
  assert.doesNotMatch(html,/data-date="2026-11-01"/);
  assert.match(html,/data-date="2026-11-28"/);
  assert.match(html,/data-percentile="p99"/);
  assert.match(html,/data-value="118968"/);
  assert.match(html,/P99 118\.968s/);
  assert.match(html,/P95 为实线，P99 为虚线/);
  vm.runInContext('state.cloudTrend.start="2026-11-01";state.cloudTrend.end="2026-11-29";',ctx);
  const explicit = queue(ctx.lifecycleChartsPanel(daily,scoped,0,'2026-12-03','2026-12-02'));
  assert.match(explicit,/绘图 2026-11-01 至 2026-11-29/);
  assert.match(explicit,/data-date="2026-11-01"/);
});

test('production B1 tail coverage explains six missing P99 dates without filling or changing the four observed points', () => {
  const ctx = loadHelpers('split');
  const daily = { hive_daily: productionQueueHistory() };
  const before = JSON.stringify(daily);
  const scoped = { days: [{ date: '2026-11-01', uplink_send: { n: 0 } }] };
  const render = doc => ctx.lifecycleChartsPanel(doc || daily, scoped, 0, '2026-12-04', '2026-12-03')
    .match(/data-cloud-metric="bee_queue_wait">([\s\S]*?)<\/section>/)[1];
  const html = render();
  assert.match(html, /class="percentile-coverage"/);
  assert.match(html, /P95：10\/10 天有值/);
  assert.match(html, /P99：4\/10 天有值/);
  assert.match(html, /class="percentile-missing" data-percentile="p99">[^<]*11-24～11-28、11-30/);
  assert.match(html, /class="percentile-sample-note">[^<]*少于 100/);
  assert.match(html, /n=523/);
  const layers = chartLayers(html), p95 = layers.find(layer => layer.percentile === 'p95');
  const p99 = layers.find(layer => layer.percentile === 'p99');
  assert.deepEqual(p99.points.map(({date,n,value}) => [date,n,value]), [
    ['2026-11-29',16,1027], ['2026-12-01',56,118968], ['2026-12-02',47,66159], ['2026-12-03',27,2008],
  ]);
  assert.equal((p99.path.match(/M/g) || []).length, 2);
  assert.equal((p99.path.match(/L/g) || []).length, 2);
  assert(p99.points.every(point => point.value > 0 && point.marker === 'diamond'));
  assert.equal(p95.points.length, 10);
  const coordinates = layer => [...layer.path.matchAll(/[ML]([\d.]+),[\d.]+/g)]
    .map((match, index) => [layer.points[index].date, Number(match[1])]);
  const p95x = new Map(coordinates(p95));
  for (const [date, x] of coordinates(p99)) assert.equal(x, p95x.get(date), `${date} has one shared date coordinate`);
  for (const value of ['1.027s', '118.968s', '66.159s', '2.008s']) assert(html.includes(value));
  assert.doesNotMatch(html, /1m 59s|1m 06s|1027ms/);
  assert.equal(JSON.stringify(daily), before);

  // A complete distribution still does not authorize a new estimated P99 in this UI change.
  const withHistogram = JSON.parse(before);
  withHistogram.hive_daily.days[0].metrics.bee_queue_wait.histogram = [
    [Math.floor(Math.log(906) / Math.log(1.02)), 6],
    [Math.floor(Math.log(29928) / Math.log(1.02)), 5],
  ];
  assert.deepEqual(chartLayers(render(withHistogram)).find(layer => layer.percentile === 'p99').points, p99.points);
  vm.runInContext('state.cloudTrend.start="2026-11-01";state.cloudTrend.end="2026-12-03";', ctx);
  assert.match(render(), /P99：4\/10 天有值/, '33 calendar days do not become the percentile population');
  vm.runInContext('state.cloudTrend.start="2026-12-01";', ctx);
  const ranged = render();
  assert.match(ranged, /P95：3\/3 天有值/);
  assert.match(ranged, /P99：3\/3 天有值/);
  assert.doesNotMatch(ranged, /class="percentile-missing" data-percentile="p99"/);
});

test('percentile coverage follows the selected build and date range using only positive-sample days', () => {
  const ctx = loadHelpers('split');
  const metric = (n, p95, p99) => ({ n, p50_ms: 500, p95_ms: p95, ...(p99 === undefined ? {} : { p99_ms: p99 }) });
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date: '2026-12-01', metrics: { quick_reply: metric(100, 2000, 2500) }, metrics_by_version: {
      buildA: { quick_reply: metric(10, 1200) }, buildB: { quick_reply: metric(90, 2000, 2500) },
    } },
    { date: '2026-12-02', metrics: { quick_reply: metric(120, 2100, 2600) }, metrics_by_version: {
      buildA: { quick_reply: metric(20, 1300, 1600) }, buildB: { quick_reply: metric(100, 2100, 2600) },
    } },
    { date: '2026-12-03', metrics: { quick_reply: metric(100, 2200, 2700) }, metrics_by_version: {
      buildB: { quick_reply: metric(100, 2200, 2700) },
    } },
  ] } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-04', '2026-12-03')
    .match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  assert.match(render(), /P99：3\/3 天有值/);
  assert.doesNotMatch(render(), /class="percentile-sample-note"/);
  vm.runInContext('state.chartVersions.quick="buildA";state.cloudTrend.end="2026-12-03";', ctx);
  const selected = render();
  assert.match(selected, /P95：2\/2 天有值/);
  assert.match(selected, /P99：1\/2 天有值/);
  assert.match(selected, /class="percentile-missing" data-percentile="p99">[^<]*12-01/);
  assert.doesNotMatch(selected, /class="percentile-missing" data-percentile="p99">[^<]*12-03/);
  assert.match(selected, /class="percentile-sample-note">[^<]*少于 100/);
  const layers = chartLayers(selected), p99 = layers.find(layer => layer.percentile === 'p99');
  assert.deepEqual(p99.points.map(({date,n,value}) => [date,n,value]), [['2026-12-02',20,1600]]);
  assert.equal(p99.points[0].marker, layers.find(layer => layer.percentile === 'p95').points[0].marker, 'selected-build shapes remain stable across percentiles');
  vm.runInContext('state.cloudTrend.start="2026-12-02";', ctx);
  const ranged = render();
  assert.match(ranged, /P99：1\/1 天有值/);
  assert.doesNotMatch(ranged, /class="percentile-missing" data-percentile="p99"/);
});

test('equal P95 and P99 keep the same date coordinates and independently visible labels in seconds', () => {
  const ctx = loadHelpers('split');
  const daily = { hive_daily: { schema: 'digitalmate/hive-daily@1', days: Array.from({ length: 7 }, (_, index) => ({
    date: `2026-12-0${index + 1}`, metrics: { bee_queue_wait: { n: 100, p50_ms: 500, p95_ms: 707, p99_ms: 707 } },
  })) } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-08', '2026-12-07')
    .match(/data-cloud-metric="bee_queue_wait">([\s\S]*?)<\/section>/)[1];
  const html = render(), layers = chartLayers(html);
  const p95 = layers.find(layer => layer.percentile === 'p95'), p99 = layers.find(layer => layer.percentile === 'p99');
  assert.equal(p95.path, p99.path);
  assert.equal(p95.points.length, 7);
  assert.equal(p99.points.length, 7);
  assert(p95.points.every(point => point.marker === 'circle'));
  assert(p99.points.every(point => point.marker === 'diamond'));
  assert(p95.labels.some(label => label.includes('P95 0.707s')));
  assert(p99.labels.some(label => label.includes('P99 0.707s')), 'collision avoidance must not erase all P99 labels');
  assert.match(html, /总体 P99：0\.707s（n=100）/);
  assert.doesNotMatch(html, /707ms|class="percentile-sample-note"/);
  daily.hive_daily.days[0].metrics.bee_queue_wait.n = 99;
  assert.match(render(), /class="percentile-sample-note">[^<]*1 天样本数少于 100/);
  assert.equal(ctx.fmtChartSeconds(118968), '118.968s');
  assert.equal(ctx.fmtChartSeconds(0), '0s');
  assert(Number.parseFloat(ctx.fmtChartSeconds(0.0004)) > 0, 'a positive submillisecond duration must not round to zero');
});

test('network empty state describes the whole window and probe-only samples stay identifiable', () => {
  const ctx = loadHelpers();
  const metric = {n:1,mean:24,p50:24,p95:24};
  const day = {date:'2026-12-02',uplink_send:metric,downlink_first_text:metric,downlink_terminal:metric};
  const daily = {network_sample_sources:{hk_protocol_probe:{'2026-12-02':{uplink_send:1,downlink_first_text:1,downlink_terminal:1}}}};
  const html = ctx.sequenceOverviewPanel(daily,{days:[day]},0,'2026-12-03','2026-12-02');
  assert.match(html,/仅香港协议探针/);
  assert.match(html,/含 1 条香港协议探针/);
  const empty = ctx.lifecycleChartsPanel({}, {days:[{date:'2026-11-01'}]},0,'2026-12-03','2026-12-02');
  const network = empty.match(/data-cloud-metric="uplink_send">([\s\S]*?)<\/section>/)[1];
  assert.match(network,/所选时间范围未采集到有效端云测量样本/);
  assert.doesNotMatch(network,/该日未上报/);
});

test('optional split view gives P50 an independent axis when tail latency is much higher', () => {
  const ctx = loadHelpers('split');
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date: '2026-12-01', metrics: { quick_reply: { n: 14, mean_ms: 2000, p50_ms: 800, p95_ms: 60000, p99_ms: 90000 } } },
  ] } };
  const html = ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-02', '2026-12-01');
  const axes = [...html.matchAll(/data-axis-max="([^"]+)"/g)].map(match => Number(match[1]));
  assert.equal(axes.length, 2);
  assert(axes[0] < 2000);
  assert(axes[1] >= 90000);
  assert.equal((html.match(/data-cloud-metric=/g) || []).length, 7);
  assert.match(html, /独立线性纵轴/);
  assert.match(html, /n=14/);
});

test('Hive timings expose their unassociated build identity without inventing a release', () => {
  const ctx = loadHelpers();
  const bucket = value => ({ n: 1, mean_ms: value, p50_ms: value, p95_ms: value });
  const daily = { hive_daily: { schema: 'digitalmate/hive-daily@1', days: [
    { date: '2026-11-27', metrics: { bee_queue_wait: bucket(1900) } },
    { date: '2026-11-28', metrics: { bee_queue_wait: bucket(897) } },
  ] } };
  const html = ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02');
  const queue = html.match(/data-cloud-metric="bee_queue_wait">([\s\S]*?)<\/section>/)[1];
  assert.match(queue, /Hive 调度数据库样本尚未关联构建版本/);
  assert.match(queue, /n=1.*小样本/s);
  assert.match(queue, /data-sample-builds="true"/);
  assert.match(queue, /版本未关联/);
  assert.doesNotMatch(queue, /data-release-context="publication"|chart-build-label|▲|▼/);
});

test('known build cohorts stay selectable and partial version coverage remains explicit', () => {
  const ctx = loadHelpers('split');
  const bucket = n => ({ n, mean_ms: 2000, p50_ms: 800, p95_ms: 40000 });
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date: '2026-12-02', metrics: { quick_reply: bucket(30) },
      metrics_by_version: { buildA: { quick_reply: bucket(20) }, unknown: { quick_reply: bucket(10) } } },
  ] } };
  const html = ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02');
  assert.match(html, /构建版本覆盖 20\/30 个样本/);
  assert.match(html, /value="buildA"/);
  assert.match(html, /总体 P50：0\.8s（n=30）/);
  assert.match(html, /buildA：P50 0\.8s（n=20）/);
  assert.match(html, /版本未关联：P50 0\.8s（n=10）/);
  assert.doesNotMatch(html, /未标注版本|版本未标注/);
  vm.runInContext('state.chartVersions.quick = "unknown";', ctx);
  const missing = ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02');
  assert.match(missing, /已筛选缺少构建版本的样本/);
  assert.doesNotMatch(missing, /版本 unknown|按 unknown/);
});

test('unknown selection retains unassociated historical days alongside explicit unknown cohorts', () => {
  const ctx = loadHelpers();
  const bucket = (n, p50) => ({ n, mean_ms: p50, p50_ms: p50, p95_ms: p50 * 2 });
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date: '2026-12-01', metrics: { quick_reply: bucket(5, 100) } },
    { date: '2026-12-02', metrics: { quick_reply: bucket(20, 250) }, metrics_by_version: {
      buildA: { quick_reply: bucket(10, 200) }, unknown: { quick_reply: bucket(10, 300) },
    } },
  ] } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02')
    .match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  vm.runInContext('state.chartVersions.quick = "unknown";', ctx);
  const selected = render();
  assert.match(selected, /data-date="2026-12-01" data-value="100" data-sample-n="5"/);
  assert.match(selected, /data-date="2026-12-02" data-value="300" data-sample-n="10"/);
  assert.match(selected, /有效日 2\/2 · n=15/);
  assert.doesNotMatch(selected, /data-value="250"/);
  assert(chartLayers(selected).every(layer => layer.scope === 'build' && layer.version === 'unknown'));

  // Older days can be the only unassociated samples; they still need a choice.
  delete daily.reply_ttft_daily.days[1].metrics_by_version.unknown;
  daily.reply_ttft_daily.days[1].metrics.quick_reply = bucket(10, 200);
  vm.runInContext('state.chartVersions.quick = "";', ctx);
  assert.match(render(), /data-build-choice="unknown"/);
  vm.runInContext('state.chartVersions.quick = "unknown";', ctx);
  const historical = render();
  assert.match(historical, /data-date="2026-12-01" data-value="100" data-sample-n="5"/);
  assert.doesNotMatch(historical, /data-date="2026-12-02" data-value=/);
  assert.match(historical, /n=5/);
});

test('trend percentage requires adjacent complete days, enough samples and matching cohorts', () => {
  const render = change => {
    const ctx = loadHelpers();
    const rows = [
      { date: '2026-12-01', source: 'reply', timing: { n: 20, p50: 1000 } },
      { date: '2026-12-02', source: 'reply', timing: { n: 20, p50: 1500 } },
    ];
    change?.(rows);
    return ctx.envTrendChart({ days: rows }, { title: 'P50', ariaLabel: 'P50', compact: true,
      series: [{ key: 'p50', label: 'P50', group: 'timing', field: 'p50', style: 'distribution-p50' }],
      sample: row => ({ n: row.timing.n }), note: '' });
  };
  assert.match(render(), /▲50%/);
  for (const change of [
    rows => { rows[0].timing.n = 1; },
    rows => { rows[1].partial = true; },
    rows => { rows[0].retained = true; },
    rows => { rows[1].date = '2026-12-03'; },
    rows => { rows[1].source = 'legacy'; },
    rows => { rows[0].build_versions = { buildA: 20 }; rows[1].build_versions = { buildB: 20 }; },
  ]) assert.doesNotMatch(render(change), /▲|▼/);
});

test('all-version curves use reported overall percentiles while selected builds keep independent values and stable shapes', () => {
  const ctx = loadHelpers('split');
  const bucket = (n, p50, p95 = p50 * 2) => ({ n, mean_ms: p50, p50_ms: p50, p95_ms: p95 });
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date: '2026-12-01', metrics: { quick_reply: bucket(20, 1000) }, metrics_by_version: { buildA: { quick_reply: bucket(20, 1000) } } },
    { date: '2026-12-02', metrics: { quick_reply: bucket(30, 3000), final_reply: bucket(30, 3000) }, metrics_by_version: {
      buildA: { quick_reply: bucket(10, 1000), final_reply: bucket(10, 1000) },
      buildB: { quick_reply: bucket(20, 3000), final_reply: bucket(20, 3000) },
    } },
  ] } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02');
  const quick = html => html.match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  const html = render(), all = chartLayers(quick(html));
  assert.equal(all.length, 3, 'one daily population series per percentile');
  assert(all.every(row => row.scope === 'overall' && row.version === null));
  assert(all.every(row => row.color === `var(--percentile-${row.percentile})`));
  assert(all.every(layer => layer.points.every(point => point.marker === (layer.percentile === 'p99' ? 'diamond' : 'circle'))));
  const p50 = all.find(row => row.percentile === 'p50');
  assert.deepEqual(p50.points.map(({date,n,value}) => [date,n,value]),
    [['2026-12-01',20,1000], ['2026-12-02',30,3000]], 'use the reported population quantile, not an average of build quantiles');
  assert.match(html, /总体 P50：3s（n=30）/);
  assert.match(html, /buildA：P50 1s（n=10）/);
  assert.match(html, /buildB：P50 3s（n=20）/);
  assert.match(html, /data-sample-builds="true"/);
  assert.match(html, /data-build-versions=/);
  assert.doesNotMatch(html, /data-release-context="publication"/);
  assert.match(html, /观测构建/);
  assert.match(html, /data-build-choice="buildA"/);
  vm.runInContext('state.chartVersions.quick="buildA";state.chartVersions.bee_final="buildA";', ctx);
  const buildA = chartLayers(render()).filter(row => row.scope === 'build');
  assert(buildA.every(row => row.version === 'buildA' && row.color === `var(--percentile-${row.percentile})`));
  const markersA = [...new Set(buildA.flatMap(row => row.points).map(point => point.marker))];
  assert.equal(markersA.length, 1, 'the same build keeps its point shape across percentiles and metrics');
  assert.deepEqual(chartLayers(quick(render())).find(row => row.percentile === 'p50').points.map(({date,n,value}) => [date,n,value]),
    [['2026-12-01',20,1000], ['2026-12-02',10,1000]]);
  vm.runInContext('state.cloudTrend.start="2026-12-02";state.cloudTrend.end="2026-12-02";', ctx);
  assert(chartLayers(quick(render())).flatMap(row => row.points).every(point => point.marker === markersA[0]));
  vm.runInContext('state.chartVersions.quick="buildB";', ctx);
  const buildB = chartLayers(quick(render())).find(row => row.percentile === 'p50');
  assert.equal(buildB.scope, 'build');
  assert.equal(buildB.version, 'buildB');
  assert.deepEqual(buildB.points.map(({date,n,value}) => [date,n,value]), [['2026-12-02',20,3000]]);
  assert.notEqual(buildB.points[0].marker, markersA[0]);
});

test('daily overall lines connect adjacent dates across disjoint builds and preserve calendar and percentile gaps', () => {
  const ctx = loadHelpers('split');
  const bucket = (n, p50) => ({ n, p50_ms: p50, p95_ms: p50 * 2, p99_ms: p50 * 3 });
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date: '2026-12-01', metrics: { quick_reply: bucket(10, 1000) },
      metrics_by_version: { buildA: { quick_reply: bucket(10, 1000) } } },
    { date: '2026-12-02', metrics: { quick_reply: bucket(12, 2000) },
      metrics_by_version: { buildB: { quick_reply: bucket(12, 2000) } } },
  ] } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02')
    .match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  const connected = chartLayers(render());
  assert.equal(connected.length, 3);
  for (const row of connected) {
    assert.equal(row.scope, 'overall');
    assert.equal(row.version, null);
    assert.deepEqual(row.points.map(({date,n}) => [date,n]), [['2026-12-01',10], ['2026-12-02',12]]);
    assert.equal((row.path.match(/M/g) || []).length, 1);
    assert.equal((row.path.match(/L/g) || []).length, 1, `${row.percentile} connects the successive observed days`);
  }
  for (const [version, date, n, value] of [['buildA','2026-12-01',10,1000], ['buildB','2026-12-02',12,2000]]) {
    vm.runInContext(`state.chartVersions.quick=${JSON.stringify(version)};`, ctx);
    const selected = chartLayers(render()).find(row => row.percentile === 'p50');
    assert.equal(selected.scope, 'build');
    assert.equal(selected.version, version);
    assert.deepEqual(selected.points.map(point => [point.date,point.n,point.value]), [[date,n,value]]);
    assert(!selected.path.includes('L'), 'a selected build cannot connect to another build’s samples');
  }
  vm.runInContext('state.chartVersions.quick="";', ctx);
  daily.reply_ttft_daily.days[1].date = '2026-12-03';
  const gap = render();
  assert.match(gap, /data-date="2026-12-02"/);
  for (const row of chartLayers(gap)) {
    assert.equal((row.path.match(/M/g) || []).length, 2);
    assert(!row.path.includes('L'), 'missing calendar days remain gaps after a build change');
  }
  daily.reply_ttft_daily.days.splice(1, 0, { date: '2026-12-02', metrics: { quick_reply: { n: 7, p50_ms: 1500 } },
    metrics_by_version: { buildC: { quick_reply: { n: 7, p50_ms: 1500 } } } });
  const missingPercentile = chartLayers(render());
  assert.equal((missingPercentile.find(row => row.percentile === 'p50').path.match(/L/g) || []).length, 2);
  for (const row of missingPercentile.filter(row => row.percentile !== 'p50')) {
    assert.equal((row.path.match(/M/g) || []).length, 2);
    assert(!row.path.includes('L'), 'an observed day without the percentile still breaks that percentile’s line');
    assert(!row.points.some(point => point.date === '2026-12-02'));
  }

  // Call the renderer directly too: it must not rely on its caller inserting empty rows.
  const direct = ctx.envTrendChart({ days: [
    { date: '2026-12-01', source: 'reply', timing: { n: 10, p50: 1000 } },
    { date: '2026-12-03', source: 'reply', timing: { n: 12, p50: 2000 } },
  ] }, { title: 'P50', ariaLabel: 'P50', versionKey: 'quick', colorByPercentile: true,
    series: [{ key: 'p50', label: 'P50', group: 'timing', field: 'p50', style: 'distribution-p50' }], note: '' });
  assert.equal((chartLayers(direct)[0].path.match(/M/g) || []).length, 2);
  assert(!chartLayers(direct)[0].path.includes('L'));
});

test('an unobserved version subset never borrows the overall day percentile', () => {
  const ctx = loadHelpers('p50');
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date:'2026-12-02', metrics:{quick_reply:{n:30,p50_ms:999}}, metrics_by_version:{
      buildA:{quick_reply:{n:20,p50_ms:1000}}, unknown:{quick_reply:{n:10,mean_ms:2000}},
    } },
  ] } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days:[] }, 0, '2026-12-03', '2026-12-02')
    .match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  const html = render();
  assert.match(html, /data-value="999" data-sample-n="30"/);
  assert.match(html, /版本未关联：P50 未上报（n=10）/);
  vm.runInContext('state.chartVersions.quick="unknown";', ctx);
  const unknown = render();
  assert.doesNotMatch(unknown, /data-value=|<svg/);
  assert.match(unknown, /分位数未上报/);
  assert.match(unknown, /class="build-version-all"/);
  vm.runInContext('state.chartVersions.quick="buildA";', ctx);
  assert.match(render(), /data-value="1000" data-sample-n="20"/);
  assert.doesNotMatch(render(), /data-value="999"/);
});

test('missing overall percentiles are not synthesized from cohorts and keep a choice to view reported build values', () => {
  const ctx = loadHelpers();
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [{
    date: '2026-12-02', metrics: { quick_reply: { n: 30, mean_ms: 2000 } },
    metrics_by_version: {
      buildA: { quick_reply: { n: 10, p50_ms: 1000 } },
      buildB: { quick_reply: { n: 20, p50_ms: 3000 } },
    },
  }] } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02')
    .match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  vm.runInContext('state.cloudTrend.percentile="p50";', ctx);
  const empty = render();
  assert.match(empty, /每日总体.*P50.*分位数未上报/s);
  assert.match(empty, /data-build-choice="buildA"/);
  assert.match(empty, /data-build-choice="buildB"/);
  assert.doesNotMatch(empty, /data-value=|<svg/);
  vm.runInContext('state.chartVersions.quick="buildA";', ctx);
  const selected = render();
  assert.match(selected, /data-value="1000" data-sample-n="10"/);
  assert.match(selected, /data-series-scope="build"/);
  assert.match(selected, /class="build-version-all"/);
  vm.runInContext('state.chartVersions.quick="";', ctx);
  assert.doesNotMatch(render(), /data-value=|<svg/);
});

test('a sole full-day unknown cohort keeps the same observed percentiles when selected and can be cleared', () => {
  const ctx = loadHelpers();
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [{
    date: '2026-12-02', metrics: { quick_reply: { n: 10, mean_ms: 1500, p50_ms: 1000, p95_ms: 2000 } },
    metrics_by_version: { unknown: { quick_reply: { n: 10, mean_ms: 1500 } } },
  }] } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02')
    .match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  const points = html => [...html.matchAll(/data-date="([^"]+)" data-value="([^"]+)" data-sample-n="([^"]+)"/g)]
    .map(([, date, value, n]) => [date, Number(value), Number(n)]);
  const before = points(render());
  assert.deepEqual(before, [['2026-12-02', 1500, 10], ['2026-12-02', 1000, 10], ['2026-12-02', 2000, 10]]);
  vm.runInContext('state.chartVersions.quick = "unknown";', ctx);
  const selected = render();
  assert.deepEqual(points(selected), before, 'the whole-day unknown cohort is the same measured population');
  assert.match(selected, /class="build-version-all"/);
  assert.match(selected, /data-build-choice=""/);
  vm.runInContext('state.chartVersions.quick = "";', ctx);
  assert.deepEqual(points(render()), before);
});

test('a selected build without the requested percentile keeps controls to recover from the empty chart', () => {
  const ctx = loadHelpers();
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [{
    date: '2026-12-02', metrics: { quick_reply: { n: 20, p50_ms: 100, p99_ms: 1000 } },
    metrics_by_version: {
      buildA: { quick_reply: { n: 10, p50_ms: 100 } },
      buildB: { quick_reply: { n: 10, p50_ms: 200, p99_ms: 1000 } },
    },
  }] } };
  const render = () => ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02')
    .match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  vm.runInContext('state.cloudTrend.percentile = "p99"; state.chartVersions.quick = "buildA";', ctx);
  const empty = render();
  assert.match(empty, /P99.*未上报/s);
  assert.match(empty, /class="build-version-all"/);
  assert.match(empty, /data-build-choice="buildB"/);
  assert.doesNotMatch(empty, /data-value="1000"/);
  vm.runInContext('state.chartVersions.quick = "buildB";', ctx);
  assert.match(render(), /data-value="1000" data-sample-n="10"/);
});

test('readable release names keep historical test builds distinct and raw IDs in details', () => {
  const ctx = loadHelpers();
  vm.runInContext(readFileSync(new URL('../single-repo/static/production-metrics/build-versions.js', import.meta.url), 'utf8'), ctx);
  const names = ctx.DigitalMateBuildVersions;
  assert.equal(names.label('22a2f764d101'), 'v0.1.13（测试构建1）');
  assert.equal(names.label('ca37396040f2977281c86cc18289718361770fc1'), 'v0.1.13（测试构建2）');
  assert.equal(names.label('19a5ad43543e111a62d74d2abad437675e1c1448'), 'v0.1.13（测试构建3）');
  assert.match(names.detail('22a2f764d101'), /构建标识：22a2f764d101/);
  names.registerReleases({ releases: [{ tag: 'v0.1.14', target_commitish: '505f4e139e1628618c0284977eb5447db4313826' },
    { tag: 'v9.9.9', target_commitish: 'main', published_at: '2026-12-03T00:00:00Z' }] });
  assert.equal(names.label('505f4e139e16'), 'v0.1.14');
  assert.equal(names.label('v0.1.14'), 'v0.1.14');
  assert.match(names.label('bbbbbbbbbbbb'), /版本待确认/);
  assert.notEqual(names.label('bbbbbbbbbbbb'), names.label('cccccccccccc'));
  names.register({ aaaaaaa00000: 'v0.1.14', aaaaaaa11111: 'v0.1.15' });
  assert.match(names.label('aaaaaaa'), /版本待确认/, 'ambiguous prefixes must not invent a release');
  assert.doesNotThrow(() => names.register({ dddddddddddd: { version: ['v9.9.9'] } }));

  const metric = n => ({ n, p50_ms: 1000, p95_ms: 3000 });
  const daily = { reply_ttft_daily: { schema:'digitalmate/reply-ttft-daily@1', days:[{
    date:'2026-12-02', metrics:{quick_reply:metric(5)}, metrics_by_version:{
      '22a2f764d101':{quick_reply:metric(4)}, 'ca37396040f2':{quick_reply:metric(1)},
    },
  }] } };
  const html = ctx.lifecycleChartsPanel(daily, {days:[]}, 0, '2026-12-03', '2026-12-02');
  const chips = [...html.matchAll(/<button\b[^>]*class="[^"]*\bbuild-version-chip\b[^"]*"[^>]*>([\s\S]*?)<\/button>/g)]
    .map(match => match[1].replace(/<[^>]*>/g, '').trim());
  assert(chips.includes('v0.1.13（测试构建1）'));
  assert(chips.includes('v0.1.13（测试构建2）'));
  assert(chips.every(label => !/[0-9a-f]{12}/.test(label)));
  assert.match(html, /data-build-version="22a2f764d101"/);
  assert.match(html, /构建标识：22a2f764d101/);
});

test('sequenceOverviewPanel renders 3 lifecycle stages and live SVG annotations', () => {
  const ctx = loadHelpers();
  const bucket = (n, mean, p50, p95) => ({
    n, sum_ms: n * mean, mean_ms: mean, p50_ms: p50, p95_ms: p95, histogram: [[400, n]],
  });
  const daily = {
    reply_ttft_daily: {
      schema: 'digitalmate/reply-ttft-daily@1',
      observed_at: '2026-12-01T08:00:00+00:00',
      coverage: { expected: 10, read: 10, with_reply_ttft: 4 },
      non_observed: { missing_source: 1, missing_start: 0, invalid_clock: 0 },
      days: [{
        date: '2026-12-01',
        partial: true,
        metrics: {
          quick_reply: bucket(12, 1400, 1200, 2100),
          normal_reply_bee: bucket(8, 6200, 5800, 9100),
          final_reply: bucket(8, 18500, 17200, 29400),
        },
      }],
    },
    cloud_reply_daily: {
      schema: 'digitalmate/cloud-reply-daily@1',
      days: [{
        date: '2026-12-01',
        partial: true,
        normal_response: bucket(20, 3200, 2900, 5100),
        quick_send: bucket(10, 1500, 1300, 2200),
        normal_push: bucket(0, 0, 0, 0),
      }],
    },
    hive_daily: {
      schema: 'digitalmate/hive-daily@1',
      days: [{
        date: '2026-12-01',
        partial: true,
        metrics: {
          bee_queue_wait: bucket(8, 1100, 900, 2000),
          bee_run_natural: bucket(8, 12000, 11000, 21000),
        },
      }],
    },
  };
  const scoped = {
    days: [{
      date: '2026-12-01',
      uplink_send: { n: 25, sum: 1250, mean: 50, p50: 42, p95: 110, histogram: [[180, 25]] },
      downlink_first_text: { n: 20, sum: 700, mean: 35, p50: 30, p95: 80, histogram: [[160, 20]] },
      downlink_terminal: { n: 20, sum: 800, mean: 40, p50: 36, p95: 95, histogram: [[170, 20]] },
    }],
  };

  const overviewHtml = ctx.sequenceOverviewPanel(daily, scoped, 0, '2026-12-01', '2026-11-30');
  assert.match(overviewHtml, /data-stage="edge-cloud"/);
  assert.match(overviewHtml, /data-stage="beebou"/);
  assert.match(overviewHtml, /data-stage="bee"/);
  assert.match(overviewHtml, /class="sequence-svg"/);
  const svgHtml = overviewHtml.match(/<svg class="sequence-svg"[\s\S]*?<\/svg>/)?.[0] || '';
  const laneTitles = [...svgHtml.matchAll(/class="seq-title">([\s\S]*?)<\/text>/g)].map((m) => m[1]);
  const svgTexts = [...svgHtml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)].map((m) => m[1]).join(' | ');
  assert.deepEqual(laneTitles, ['端侧 Phone', 'Mobile Gateway', 'BeeBou', 'Bee']);
  assert.doesNotMatch(svgTexts, /Hive \/ Store|气泡上屏|请求转发|M2|P50|\(|（/);
  assert.match(svgTexts, /N1 请求上行/);
  assert.match(svgTexts, /M1 快回/);
  assert.match(svgTexts, /N2 快回下行/);
  assert.match(svgTexts, /普通回复 · B1 调度 Bee/);
  assert.match(svgTexts, /普通回复 · M3 首吐字/);
  assert.match(svgTexts, /普通回复 · N2 首字下行/);
  assert.match(svgTexts, /普通回复 · M4 最终答复/);
  assert.match(svgTexts, /普通回复 · N3 最终答复下行/);
  assert.match(overviewHtml, /50 \/ 42 \/ 110/);
  assert.match(overviewHtml, /1\.40 \/ 1\.20 \/ 2\.10/);
  assert.match(overviewHtml, /1\.10 \/ 0\.90 \/ 2\.00/);
  assert.match(overviewHtml, /6\.20 \/ 5\.80 \/ 9\.10/);
  assert.match(overviewHtml, /18\.50 \/ 17\.20 \/ 29\.40/);

  const chartsHtml = ctx.lifecycleChartsPanel(daily, scoped, 0, '2026-12-01', '2026-12-01');
  assert.match(chartsHtml, /M1 快回 · 均值 \/ P50 \/ P95（s）/);
  assert.match(chartsHtml, /B1 调度 Bee · 均值 \/ P50 \/ P95（s）/);
  assert.doesNotMatch(chartsHtml, /M1 快回 vs B1/);
  assert.match(chartsHtml, /M3 首吐字/);
  for (const label of ['N1 请求上行', 'N2 首字下行', 'N3 最终答复下行']) assert(chartsHtml.includes(label));
  assert.doesNotMatch(chartsHtml, /M2|B2/);

  const ttftHtml = ctx.replyTtftPanel(daily.reply_ttft_daily, 0, '2026-12-01');
  assert.match(ttftHtml, /data-reply-ttft-metric="quick_reply"/);
  assert.match(ttftHtml, /data-reply-ttft-metric="normal_reply_bee"/);
  assert.match(ttftHtml, /data-reply-ttft-metric="final_reply"/);
  assert.match(ttftHtml, /缺来源 1/);
});

test('legacy-only reply and gateway history cannot create current points, counts, dates, coverage rows or overview values', () => {
  const ctx = loadHelpers();
  const daily = {
    cloud_reply_daily: {
      schema: 'digitalmate/cloud-reply-daily@1',
      observed_at: '2026-12-01T10:00:00Z',
      coverage: { read_nodes: 6, expected_nodes: 6, matched_environments: 9, expected_bindings: 10 },
      days: [{
        date: '2026-12-01',
        partial: true,
        normal_response: { n: 5, sum_ms: 15000, mean_ms: 3000, p50_ms: 2800, p95_ms: 4100, histogram: [[400, 5]] },
        quick_send: { n: 3, sum_ms: 4200, mean_ms: 1400, p50_ms: 1350, p95_ms: 1700, histogram: [[360, 3]] },
        build_versions: { 'legacy-build': 3 },
      }],
    },
  };
  const before = JSON.stringify(daily);
  const scoped = { days: [{ date: '2026-11-01', n: 500,
    gateway: { n: 500, mean: 99000, p50: 98000, p95: 99900 },
    first_token: { n: 500, mean: 88000, p50: 87000, p95: 89900 },
  }] }, emptyScoped = { days: [] }, today = '2026-12-03', complete = '2026-12-02';
  const html = ctx.sequenceOverviewPanel(daily, scoped, 0, today, complete);
  assert.equal(html, ctx.sequenceOverviewPanel({}, emptyScoped, 0, today, complete));
  assert.match(html, /暂无当前口径快回样本/);
  assert.doesNotMatch(html, /runtime-logs|1\.40 \/|3 样本|legacy-build/);
  assert.match(html, /等待 v0\.1\.14 reply-ttft 样本/);
  assert.match(html, /尚无有效端云测量样本/);
  const charts = ctx.lifecycleChartsPanel(daily, scoped, 0, today, complete);
  assert.equal(charts, ctx.lifecycleChartsPanel({}, emptyScoped, 0, today, complete));
  const quick = charts.match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  assert.match(quick, /有效日 0\/1 · n=0.*最近有效上报：暂无记录/s);
  assert.doesNotMatch(quick, /data-value=|data-date=|绘图|build-version-chip/);
  assert.equal(ctx.dailyCoverageTablePanel(daily, scoped, 0, today, complete), '');
  assert.equal(JSON.stringify(daily), before, 'legacy documents remain available as archives');
});

test('current zero-sample network dates and B1 remain valid while Gateway history and Hive Run cannot fill N1 or M4', () => {
  const ctx = loadHelpers();
  const scoped = { days: [
    { date: '2026-11-01', gateway: { n: 500, mean: 99000, p50: 98000, p95: 99900 } },
    { date: '2026-11-26', uplink_send: { n: 0 } },
  ] };
  const daily = { schema: 'digitalmate/env-request-latency-daily@1', days: scoped.days,
    hive_daily: { schema: 'digitalmate/hive-daily@1', days: [{ date: '2026-11-27', metrics: {
      bee_queue_wait: { n: 2, mean_ms: 900, p50_ms: 800, p95_ms: 1000 },
      bee_run_natural: { n: 3, mean_ms: 66666, p50_ms: 66666, p95_ms: 77777 },
    } }] },
  };
  const args = [scoped, 0, '2026-11-29', '2026-11-28'];
  const charts = ctx.lifecycleChartsPanel(daily, ...args);
  assert.match(charts, /2026-11-26 至 2026-11-27 · 北京时间/);
  assert.doesNotMatch(charts, /2026-11-01|data-value="98000"|data-value="66666"/);
  const queue = charts.match(/data-cloud-metric="bee_queue_wait">([\s\S]*?)<\/section>/)[1];
  assert.match(queue, /有效日 1\/2 · n=2/);
  assert.match(queue, /data-date="2026-11-27" data-value="800" data-sample-n="2"/);
  const zero = ctx.dailySummary(daily, '2026-11-26').rows.find(row => row.key === 'uplink_send');
  assert.equal(zero.n, 0);
  assert.equal(zero.p50, null);
  const table = ctx.dailyCoverageTablePanel(daily, ...args);
  assert.match(table, /2026-11-26/);
  assert.match(table, /2026-11-27/);
  assert.match(table, /0\.80 \/ 1\.00（n=2）/);
  assert.doesNotMatch(table, /2026-11-01|66\.67|98\.00/);
  const overview = ctx.sequenceOverviewPanel(daily, ...args);
  assert.match(overview, /0\.90 \/ 0\.80 \/ 1\.00/);
  assert.match(overview, /2 个调度样本/);
  assert.match(overview, /等待当前口径最终答复样本（reply-ttft）/);
  assert.doesNotMatch(overview, /纯 Run|66\.67|66\.66|77\.78|98\.00|500 样本/);
});

test('mixed history uses only current M1 samples while legacy dates and versions cannot alter any current summary', () => {
  const ctx = loadHelpers();
  const timing = (n, value) => ({ n, mean_ms: value, p50_ms: value, p95_ms: value * 2 });
  const current = { reply_ttft_daily: {
    schema: 'digitalmate/reply-ttft-daily@1', observed_at: '2026-12-03T10:00:00Z',
    coverage: { read: 1, expected: 2 }, days: [
      { date: '2026-12-01', metrics: { quick_reply: timing(10, 1000) }, build_versions: { 'current-build': 10 } },
      { date: '2026-12-03', metrics: { quick_reply: timing(12, 2000) }, build_versions: { 'current-build': 12 } },
    ],
  } };
  const mixed = { ...current, cloud_reply_daily: {
    schema: 'digitalmate/cloud-reply-daily@1', observed_at: '2026-12-04T10:00:00Z',
    coverage: { read_nodes: 99, expected_nodes: 99 }, days: [
      { date: '2026-11-01', quick_send: timing(90, 411111), build_versions: { 'legacy-build': 90 } },
      { date: '2026-12-02', quick_send: timing(91, 422222), build_versions: { 'legacy-build': 91 } },
      { date: '2026-12-03', quick_send: timing(92, 433333), build_versions: { 'legacy-build': 92 } },
      { date: '2026-12-04', quick_send: timing(93, 444444), build_versions: { 'legacy-build': 93 } },
    ],
  } };
  const before = JSON.stringify(mixed);
  const args = [{ days: [] }, 0, '2026-12-04', '2026-12-03'];
  const charts = ctx.lifecycleChartsPanel(mixed, ...args);
  assert.equal(charts, ctx.lifecycleChartsPanel(current, ...args), 'legacy prefix, gap and newest day cannot extend the current chart window');
  assert.match(charts, /2026-12-01 至 2026-12-03 · 北京时间/);
  const quick = charts.match(/data-cloud-metric="quick_reply">([\s\S]*?)<\/section>/)[1];
  assert.match(quick, /有效日 2\/3 · n=22.*最近有效上报：2026-12-03/s);
  assert.match(quick, /绘图 2026-12-01 至 2026-12-03/);
  const p50 = chartLayers(quick).find(layer => layer.percentile === 'p50');
  assert.deepEqual(p50.points.map(({date,n,value}) => [date,n,value]), [['2026-12-01',10,1000], ['2026-12-03',12,2000]]);
  assert.equal((p50.path.match(/M/g) || []).length, 2);
  assert(!p50.path.includes('L'), 'a legacy-only middle day remains a missing current measurement');
  assert.doesNotMatch(quick, /legacy-build|411111|422222|433333|444444/);
  for (const render of [ctx.sequenceOverviewPanel, ctx.dailyCoverageTablePanel]) {
    const html = render(mixed, ...args);
    assert.equal(html, render(current, ...args));
    assert.doesNotMatch(html, /Runtime 日志|runtime-logs|legacy-build|2026-11-01|2026-12-04/);
  }
  assert.equal(ctx.dailyBriefHtml(mixed, '2026-12-04'), ctx.dailyBriefHtml(current, '2026-12-04'));
  const last = ctx.dailySummary(mixed, '2026-12-04').rows.find(row => row.key === 'quick_reply');
  assert.equal(last.n, null);
  assert.equal(last.lastSuccess.date, '2026-12-03');
  assert.equal(last.lastSuccess.observedAt, current.reply_ttft_daily.observed_at);
  assert.equal(JSON.stringify(mixed), before);
});

test('missing days remain gaps and unknown percentiles are never replaced by means', () => {
  const ctx = loadHelpers('split');
  const metric = n => ({ n, mean_ms: 2000, p50_ms: 800, p95_ms: 40000 });
  const daily = { reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [
    { date: '2026-11-30', metrics: { quick_reply: metric(1) } },
    { date: '2026-12-02', metrics: { quick_reply: metric(14) } },
  ] } };
  const html = ctx.lifecycleChartsPanel(daily, { days: [] }, 0, '2026-12-03', '2026-12-02');
  assert.match(html, /data-date="2026-12-01"/);
  assert.match(html, /P50：该日未上报/);
  assert.match(html, /P99：分位数未上报/);
  assert.match(html, /low-sample/);
  assert.match(html, /小样本/);
  const path = html.match(/data-env-series="dp_quick_p50"[^>]*><path class="trend-series" d="([^"]+)"/)[1];
  assert.equal((path.match(/M/g) || []).length, 2);
  assert(!path.includes('L'));
  assert.deepEqual(Array.from(ctx.cloudTrendDates(['2026-12-01','2026-12-03'], 0, '2026-12-03', {})),
    ['2026-12-01','2026-12-02','2026-12-03']);
  assert.deepEqual(Array.from(ctx.cloudTrendDates(['2026-12-01','2026-12-03'], 0, '2026-12-03', { start:'2026-12-02', end:'2026-12-02' })),
    ['2026-12-02']);
});
