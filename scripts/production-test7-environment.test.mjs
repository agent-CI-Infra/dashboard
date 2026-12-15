import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';

const source = readFileSync(new URL('../single-repo/static/production-metrics/app.js', import.meta.url), 'utf8');
const extract = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const context = vm.createContext({ URLSearchParams });
vm.runInContext(extract('function cloudEnvironment(', 'function esc(')
  + extract('function newestPrefixCache(', '// The cloud-side section')
  + ';globalThis.helpers={cloudEnvironment,cloudDailyFiles,newestEnvDaily,newestHiveDaily};', context);
const h = context.helpers;

test('embedded default production keeps disclosures open and exposes native details without model history', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1440,height:1000}});
    await page.clock.setFixedTime(new Date('2026-12-03T01:00:00Z'));
    const errors = [], requested = [];
    page.on('pageerror', error => errors.push(error.message));
    const timing = {n:14,mean_ms:1000,p50_ms:900,p95_ms:4000};
    const daily = {schema:'digitalmate/env-request-latency-daily@1',env:'adx-jiuwen',days:[],
      generated_at:'2026-12-03T00:00:00Z',reply_ttft_daily:{schema:'digitalmate/reply-ttft-daily@1',
        observed_at:'2026-12-03T00:00:00Z',coverage:{read:1,expected:2},days:[
          {date:'2026-12-01',metrics:{quick_reply:timing}}, {date:'2026-12-02',metrics:{quick_reply:timing}},
        ]}};
    const key = 'a'.repeat(64), olderKey = 'b'.repeat(64), runningKey = 'c'.repeat(64);
    const archive = {schema:'digitalmate/trajectory-archive@1',generated_at:'2026-12-03T00:00:00Z',
      coverage:{archived_traces:3,archived_spans:3},traces:[
        {key,request_id:'fixture-native-slowest',start_time:'2026-11-26T15:00:00Z',lifecycle:'final',
          duration_ms:10000,span_count:2,pages:[`traces/${key}/0.json`,`traces/${key}/1.json`]},
        {key:olderKey,request_id:'fixture-native-older',start_time:'2026-11-25T00:00:00Z',lifecycle:'final',
          duration_ms:1000,span_count:1,pages:[]},
        {key:runningKey,request_id:'fixture-native-running',start_time:'2026-11-26T16:00:00Z',lifecycle:'running',
          duration_ms:999999,span_count:1,pages:[]},
      ]};
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== '127.0.0.1') return route.abort();
      requested.push(url.pathname);
      if (url.pathname === '/embedded-fixture.html') return route.fulfill({contentType:'text/html',body:`
        <!doctype html><html><body style="margin:0"><p>Browser regression fixture</p>
        <iframe id="metrics" title="fixture metrics" style="width:100%;height:500px;border:0" src="/production-metrics/index.html#models"></iframe>
        <script>window.heightUpdates=0;addEventListener('message',e=>{
          const frame=document.getElementById('metrics');
          if(e.origin===location.origin&&e.source===frame.contentWindow&&e.data.type==='production-metrics-height'){
            window.heightUpdates++;frame.style.height=Math.min(20000,Math.ceil(e.data.height))+'px';
          }
        });</script></body></html>`});
      if (url.pathname.startsWith('/data/')) {
        if (/\/(production|env)-request-latency-daily\.json$/.test(url.pathname)) return route.fulfill({json:daily});
        if (url.pathname.endsWith('/trajectory-archive/index.json')) return route.fulfill({json:archive});
        const part = url.pathname.match(new RegExp(`/traces/${key}/([01])\\.json$`));
        if (part) return route.fulfill({json:{schema:archive.schema,key,offset:Number(part[1]),total:2,
          spans:[{span_id:'s'+part[1],parent_span_id:null,label:'fixture-stage-'+part[1],
            kind:'phase',lifecycle:'final',start_ms:0,duration_ms:1000}]}});
        return route.fulfill({status:404});
      }
      const asset = url.pathname.split('/').at(-1) || 'index.html';
      if (!/^(index\.html|[a-z0-9.-]+\.(css|js))$/.test(asset)) return route.fulfill({status:404});
      return route.fulfill({path:fileURLToPath(new URL(`../single-repo/static/production-metrics/${asset}`,import.meta.url))});
    });
    await page.goto('http://127.0.0.1:16831/embedded-fixture.html');
    const frame = await page.locator('#metrics').elementHandle().then(handle=>handle.contentFrame());
    const brief = frame.locator('#cloud-daily-brief');
    await brief.locator('.daily-compact-table').waitFor();
    assert.equal(await frame.locator('#cloud-environment').inputValue(),'production');
    assert.match(await brief.innerText(),/现网.*2026-12-02.*昨日/s);
    assert(requested.some(path=>path.endsWith('/production-model-history.json')));
    assert(requested.some(path=>path.endsWith('/production-request-latency-daily.json')));
    assert(!requested.some(path=>path.includes('test7-request-latency')));
    await frame.evaluate(()=>{
      const original=renderEnv;window.reportRedraws=0;
      renderEnv=function(...args){window.reportRedraws++;return original(...args);};
    });
    await brief.locator('.daily-details > summary').click();
    await frame.waitForFunction(()=>window.reportRedraws>0);
    assert.equal(await brief.locator('.daily-details').evaluate(node=>node.open),true,'iframe height feedback must preserve expansion');
    await brief.locator('.daily-trend-summary > summary').click();
    await frame.evaluate(()=>refreshProductionSnapshots());
    assert.equal(await brief.locator('.daily-details').evaluate(node=>node.open),true);
    assert.equal(await brief.locator('.daily-trend-summary').evaluate(node=>node.open),true);
    await frame.locator('#version-analysis > summary').click();
    await frame.getByRole('tab',{name:'慢请求分析'}).click();
    await frame.locator('#native-slow-analysis > summary').click();
    const slow = frame.locator('#slow-native-archive');
    await slow.locator('tbody tr').first().waitFor();
    assert.equal(await slow.locator('tbody tr').count(),2,'running traces cannot enter completed native ranking');
    assert.match(await slow.locator('tbody tr').first().innerText(),/fixture-native-slowest/);
    assert.match(await slow.innerText(),/最新轨迹.*2026\/11\/27/);
    await slow.getByRole('button',{name:'查看轨迹'}).first().click();
    await slow.getByText('fixture-stage-0',{exact:true}).waitFor();
    await slow.getByRole('button',{name:'下一页跨度'}).click();
    await slow.getByText('fixture-stage-1',{exact:true}).waitFor();
    await frame.getByRole('tab',{name:'全量分析'}).click();
    await frame.locator('#native-all-analysis > summary').click();
    const all = frame.locator('#trajectory-archive');
    assert.match(await all.innerText(),/累计归档 3 条/);
    assert.match(await all.locator('#archive-coverage').innerText(),/最新轨迹.*2026\/11\/27.*归档刷新.*2026\/12\/3/s);
    await all.getByRole('button',{name:'查看轨迹'}).first().click();
    await all.getByText('fixture-stage-0',{exact:true}).waitFor();
    await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({type:'production-metrics-range-select',range:1},location.origin));
    await all.getByText('符合筛选 0 条',{exact:false}).waitFor();
    assert.equal(await all.locator('#archive-detail').innerText(),'');
    await frame.getByRole('tab',{name:'慢请求分析'}).click();
    assert.match(await slow.innerText(),/当前时间范围没有已结束的归档轨迹/);
    assert.equal(await slow.locator('#slow-archive-detail').innerText(),'');
    assert.equal(await brief.locator('.daily-details').evaluate(node=>node.open),true);
    assert.equal(await brief.locator('.daily-trend-summary').evaluate(node=>node.open),true);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('production is the default and only explicit test7 selects the test-7 data files', () => {
  assert.equal(h.cloudEnvironment(), 'adx-jiuwen');
  assert.equal(h.cloudEnvironment(''), 'adx-jiuwen');
  assert.equal(h.cloudEnvironment('?env='), 'adx-jiuwen');
  assert.equal(h.cloudEnvironment('?env=test7'), 'adx-jiuwen-test-7');
  assert.equal(h.cloudEnvironment('?env=../../private'), 'adx-jiuwen');
  assert.equal(h.cloudEnvironment('?env=production'), 'adx-jiuwen');
  assert.deepEqual(Array.from(h.cloudDailyFiles('adx-jiuwen-test-7')), ['test7-request-latency-daily.json']);
  assert.deepEqual(Array.from(h.cloudDailyFiles(h.cloudEnvironment('?env=production'))),
    ['production-request-latency-daily.json', 'env-request-latency-daily.json']);
  const production = { schema: 'digitalmate/env-request-latency-daily@1', env: 'adx-jiuwen', generated_at: '2026-12-03T00:00:00Z' };
  assert.equal(h.newestEnvDaily([production], 'adx-jiuwen-test-7'), null);
  const test7 = { ...production, env: 'adx-jiuwen-test-7', generated_at: '2026-12-02T00:00:00Z' };
  assert.equal(h.newestEnvDaily([production, test7], 'adx-jiuwen-test-7'), test7);
  assert.equal(h.newestEnvDaily([test7, production]), production);
  assert.equal(h.newestHiveDaily([{ ...production, hive_daily: { schema: 'digitalmate/hive-daily@1', days: [], observed_at: production.generated_at } }], undefined, 'adx-jiuwen-test-7'), undefined);
});

test('explicit test7 leaves the production archive untouched', async () => {
  const archive = readFileSync(new URL('../single-repo/static/production-metrics/trajectory-archive.js', import.meta.url), 'utf8');
  for (const search of ['?env=test7']) {
    const host = { innerHTML: 'test-7 analysis' };
    let reads = 0;
    const scope = vm.createContext({ URL, URLSearchParams, location: { search },
      document: { getElementById: () => host }, fetch: () => { reads++; } });
    vm.runInContext(archive.slice(0, archive.indexOf("if (typeof document !== 'undefined')"))
      .replace(/^export /gm, ''), scope);
    await vm.runInContext('startArchive()', scope);
    assert.equal(reads, 0, search);
    assert.equal(host.innerHTML, 'test-7 analysis', search);
  }
});

test('explicit test-7 works without production history and can switch to production and back', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.clock.setFixedTime(new Date('2026-12-03T01:00:00Z'));
    const errors = [], requested = [];
    page.on('pageerror', error => errors.push(error.message));
    const metric = { n: 1, sum: 20, mean: 20, p50: 20, p95: 20, histogram: [[151, 1]] };
    const cloud = { n: 10, sum_ms: 20000, mean_ms: 2000, p50_ms: 1000, p95_ms: 4000, histogram: [[383, 10]] };
    const daily = { schema: 'digitalmate/env-request-latency-daily@1', env: 'adx-jiuwen-test-7',
      generated_at: '2026-12-02T10:00:00Z', days: [{ date: '2026-12-02', source: 'test7_workspace_telemetry',
        uplink_send: metric, downlink_first_text: metric, downlink_terminal: metric }],
      hive_daily: { schema: 'digitalmate/hive-daily@1', observed_at: '2026-12-02T10:00:00Z', coverage: {},
        days: [{ date: '2026-12-02', metrics: { bee_queue_wait: cloud } }] },
      reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', observed_at: '2026-12-02T10:00:00Z', coverage: {},
        days: [{ date: '2026-12-02', metrics: { quick_reply: cloud, normal_reply_bee: cloud, final_reply: cloud },
          metrics_by_version: { buildA: { quick_reply: { ...cloud, n: 5, mean_ms: 1200, p50_ms: 1200 } },
            buildB: { quick_reply: { ...cloud, n: 5, mean_ms: 2800 } } } }] },
      prefix_cache: { schema: 'digitalmate/prefix-cache-daily@1', source: 'test7_console_read_only',
        observed_at: '2026-12-02T10:00:00Z', workspaces: 5, coverage: {beebou:{read:1,with_calls:1},bees:{read:0,with_calls:0}},
        days: [{date:'2026-12-02',groups:[{source:'beebou',model:'test/model',cohort:'returning',calls:10,known:10,
          input_tokens:100000,cache_read_tokens:75000,miss_eligible:10,near_miss:0,histogram:[[750,10]]}],sessions:{},watch:{}}]},
      agent_runs: {schema:'digitalmate/test7-agent-runs@1', read:1,expected:1,days:[],observed_at:'2026-12-03T00:00:00Z',
        rows:Array.from({length:26},(_,i)=>({id:i.toString(16).padStart(64,'a'),
          start_time:i<25?'2026-12-02T03:00:00Z':'2026-12-02T16:00:00Z',
          status:i===25?'failed':'completed',latency_ms:i*1000}))},
      request_analysis: { schema: 'digitalmate/test7-request-analysis@1', observed_at:'2026-12-02T10:00:00Z',
        coverage:{read:1,expected:5},native_coverage:{read:1,databases:1},rows:Array.from({length:25},(_,i)=>({
          id:i.toString(16).padStart(64,'0'),kind:'native',date:'2026-12-02',start_time:'2026-12-02T09:00:00Z',
          status:i===24?'incomplete':'observed',latency_ms:i===24?null:1000*(i+1),
          build_version:i<12?'buildA':'unknown',build_versions:[i<12?'buildA':'unknown'],
          phases:[{name:'模型调用',start_ms:0,duration_ms:1000}]}))} };
    daily.agent_runs.traces = [{ ...daily.agent_runs.rows[18], schema:'digitalmate/test7-run-trace@1',
      skipped:1, events:[
        {component:'client',stage:'tap_to_final_visible',offset_ns:0,duration_ns:1234000000},
        {component:'model_gateway',stage:'provider_attempt',offset_ns:20000,duration_ns:2300000},
        {component:'session_store',stage:'claim_queue_dequeue',offset_ns:0,duration_ns:null},
      ] }];
    const site = new URL('../single-repo/static/production-metrics/', import.meta.url);
    let reads = 0;
    let productionReady = false;
    let test7Available = true;
    let serviceDown = false;
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      requested.push(url.pathname);
      if (url.hostname !== '127.0.0.1') return route.abort();
      if (url.pathname.startsWith('/data/')) {
        if (serviceDown && /\/(test7-request-latency-daily|production-model-history)\.json$/.test(url.pathname)) {
          return route.fulfill({ status: 530 });
        }
        if (url.pathname.endsWith('/snapshot.json')) return route.fulfill({ json: { releases: [
          {tag:'v0.1.13',published_at:'2026-11-01T00:00:00Z'},
          {tag:'v0.1.14',published_at:'2026-12-02T05:00:00Z'},
        ] } });
        if (url.pathname.endsWith('/test7-request-latency-daily.json')) {
          reads++;
          return test7Available ? route.fulfill({ json: daily }) : route.fulfill({ status: 404 });
        }
        if (productionReady && url.pathname.endsWith('/production-model-history.json')) {
          return route.fulfill({ json: { metrics_version: 7, cases: {}, complete_through: '2026-12-01' } });
        }
        if (productionReady && /\/(production|env)-request-latency-daily\.json$/.test(url.pathname)) {
          return route.fulfill({ json: { ...daily, env: 'adx-jiuwen' } });
        }
        return route.fulfill({ status: 404 });
      }
      const name = url.pathname.split('/').at(-1) || 'index.html';
      if (!/^(index\.html|[a-z0-9.-]+\.(css|js))$/.test(name)) return route.fulfill({ status: 404 });
      return route.fulfill({ path: fileURLToPath(new URL(name, site)) });
    });
    await page.goto('http://127.0.0.1:16831/production-metrics/?env=test7&v=20261203.14#models');
    await page.locator('#env-latency .timeline-stage').first().waitFor();
    assert.equal(await page.locator('#cloud-environment').inputValue(), 'test7');
    const text = await page.locator('#env-latency .timeline-stage-grid').innerText();
    assert.doesNotMatch(text, /等待|— \/ —/);
    for (const tag of ['N1', 'N2', 'N3', 'M1', 'B1', 'M3', 'M4']) assert(text.includes(tag), tag);
    assert.equal(await page.locator('#version-analysis').isVisible(), true);
    await page.locator('#version-analysis > summary').click();
    assert.match(await page.locator('#analysis-failures').innerText(), /未采集不代表失败数为 0/);
    await page.getByRole('tab', { name: '慢请求分析' }).click();
    const slowRuns = page.locator('#analysis-slow-current');
    assert.match(await slowRuns.innerText(), /本列表 11 个运行/);
    assert.equal(await slowRuns.locator('[data-current-detail]').count(),11);
    assert.match(await slowRuns.locator('#current-detail-slow').innerText(), /18\.000 s/);
    const checkTrace = async box => {
      assert.match(await page.locator('#phase-coverage').innerText(),/阶段采集覆盖 · test-7[\s\S]*1 条有轨迹/);
      await box.getByRole('button', {name:'查看轨迹', exact:true}).click();
      const trace = box.locator('.test7-trace');
      assert.match(await trace.innerText(), /1\.234 s/);
      assert.equal(await trace.locator('.current-trace-axis').count(), 2);
      await trace.getByText('展开全部阶段').click();
      assert.equal(await trace.locator('.current-trace-lane[open]').count(), 3);
      await trace.locator('[data-trace-component=model_gateway] .current-trace-child summary').click();
      assert.match(await trace.innerText(), /provider_attempt/);
      const [download] = await Promise.all([page.waitForEvent('download'),trace.locator('[data-current-export]').click()]);
      const data = JSON.parse(readFileSync(await download.path(), 'utf8'));
      assert.equal(data.metadata.clock_alignment, 'independent_source_origins');
      assert.deepEqual(data.traceEvents.filter(e=>e.ph==='X').map(e=>[e.pid,e.ts,e.dur]), [[1,0,1234000],[2,20,2300]]);
      assert.equal(data.traceEvents.filter(e=>e.ph==='i').length,1);
      await download.delete();
      await box.getByRole('button',{name:'查看运行',exact:true}).first().click();
      assert.equal(await trace.count(),0);
      assert.match(await box.innerText(),/未关联授权轨迹/);
    };
    await checkTrace(slowRuns);
    assert.match(await slowRuns.locator('#current-detail-slow').innerText(), /25\.000 s/);
    await slowRuns.locator('[data-current-filter=status]').selectOption('failed');
    assert.equal(await slowRuns.locator('[data-current-detail]').count(),1);
    assert.doesNotMatch(await slowRuns.innerText(), /Hive \/ Bee · 现网/);
    assert.match(await page.locator('#trace-result').innerText(), /慢请求 10 条/);
    assert.match(await page.locator('#test7-detail-slow').innerText(), /模型调用/);
    await page.getByLabel('slow 云侧版本',{exact:true}).selectOption('buildA');
    assert.match(await page.locator('#trace-result').innerText(), /12\.00s/);
    assert.doesNotMatch(await page.locator('#test7-detail-slow').innerText(), /24\.00s/);
    await page.getByRole('tab', { name: '全量分析' }).click();
    const allRuns = page.locator('#analysis-all-current');
    assert.match(await allRuns.innerText(), /本列表 26 个运行/);
    await checkTrace(allRuns);
    await allRuns.locator('[data-current-page="1"]').click();
    assert.equal(await allRuns.locator('[data-current-detail]').count(),6);
    await allRuns.locator('[data-current-filter=day]').fill('2026-12-03');
    assert.equal(await allRuns.locator('[data-current-detail]').count(),1);
    assert.match(await allRuns.innerText(), /服务端运行耗时/);
    assert.match(await page.locator('#trajectory-archive').innerText(), /全部记录 25 条.*第 1\/2 页/s);
    await page.locator('#trajectory-archive').getByRole('button',{name:'下一页'}).click();
    assert.match(await page.locator('#trajectory-archive').innerText(), /第 2\/2 页/);
    assert.match(await page.locator('#trajectory-archive').innerText(), /结束点未齐/);
    await page.getByLabel('all 脱敏标识',{exact:true}).fill('0000000000000000000000000000000000000000000000000000000000000001');
    await page.getByLabel('all 脱敏标识',{exact:true}).press('Tab');
    assert.match(await page.locator('#trajectory-archive').innerText(), /全部记录 1 条/);
    assert.match(await page.locator('[data-cache-source="beebou"]').innerText(), /75\.0%/);
    assert.match(await page.locator('[data-cache-source="bees"]').innerText(), /命中率未知/);
    assert.equal(await page.locator('#request-lookup').isVisible(), false);
    assert.match(await page.locator('#cloud-environment-source').innerText(), /香港协议探针/);
    const cards = page.locator('.lifecycle-charts .trend-card');
    assert.equal(await page.getByLabel('趋势统计值', { exact: true }).inputValue(), 'core');
    assert.equal(await cards.count(), 7, 'each metric defaults to one mean/P50/P95 chart');
    const boxes = await cards.evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, bottom: box.bottom };
    }));
    for (let i = 1; i < boxes.length; i++) {
      assert.equal(boxes[i].x, boxes[0].x);
      assert.equal(boxes[i].width, boxes[0].width);
      assert(boxes[i].y >= boxes[i - 1].bottom, 'each chart has its own row');
    }
    for (const i of [0, 1, 2, 3]) {
      assert.deepEqual((await cards.nth(i).locator('.legend-toggle').allTextContents()).map(text => text.trim()), ['均值', 'P50', 'P95']);
      assert.deepEqual(await cards.nth(i).locator('.latency-layer').evaluateAll(nodes => nodes.map(node => node.dataset.percentile)), ['mean', 'p50', 'p95']);
      const hover = await cards.nth(i).locator('.hover-zone').first().getAttribute('data-tip');
      assert.match(hover, /总体 均值：2s（n=10/);
      assert.match(hover, /总体 P50：1s（n=10/);
      assert.match(hover, /总体 P95：4s（n=10/);
      assert.doesNotMatch(hover, /P99/);
    }
    assert.equal(await cards.first().locator('.latency-layer[data-percentile="p99"]').count(), 0);
    assert.match(await cards.first().locator('.latency-layer[data-percentile="mean"] .point-label').textContent(), /均值 2s/);
    const defaultColors = await cards.first().locator('.trend-series').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).stroke));
    assert.equal(new Set(defaultColors).size, 3, 'mean, P50 and P95 have three distinct colors by default');
    assert.equal(await page.locator('#cloud-daily-brief .daily-trend-summary p').count(), 2);
    assert.match(await page.locator('#cloud-daily-brief').innerText(), /test-7.*2026-12-02.*昨日/s);
    assert.match(await cards.nth(0).innerText(), /M1 快回/);
    assert.doesNotMatch(await cards.nth(0).innerText(), /B1 调度/);
    assert.match(await cards.nth(1).innerText(), /B1 调度/);
    assert(await cards.first().locator('.legend-toggle').first().evaluate(node => parseFloat(getComputedStyle(node).fontSize)) >= 16);
    assert(await cards.first().locator('.axis-text').first().evaluate(node => parseFloat(getComputedStyle(node).fontSize)) >= 14);
    assert.match(await cards.first().innerText(), /buildA.*buildB/s);
    assert.equal(await cards.first().locator('.chart-build-label').count(), 0);
    assert.equal(await cards.nth(1).locator('.chart-version-tools').count(), 0);
    assert.match(await page.locator('[data-cloud-metric="bee_queue_wait"] .chart-version-note').innerText(), /尚未关联构建版本/);
    const points = (card, percentile = 'p50') => card.locator(`.version-series[data-percentile="${percentile}"]`).evaluateAll(nodes => nodes.map(node => {
      const dot = node.querySelector('.trend-dot');
      return { scope: node.dataset.seriesScope, version: node.dataset.buildVersion ?? null, color: node.style.getPropertyValue('--build-color'),
        marker: dot?.dataset.marker,
        n: Number(dot?.dataset.sampleN), value: Number(dot?.dataset.value) };
    }));
    const overallPoints = await points(cards.first());
    assert.deepEqual(overallPoints, [{ scope: 'overall', version: null, color: 'var(--percentile-p50)', marker: 'circle', n: 10, value: 1000 }]);
    assert.deepEqual(await points(cards.first(), 'mean'), [{ scope: 'overall', version: null, color: 'var(--percentile-mean)', marker: 'circle', n: 10, value: 2000 }]);
    assert.equal(await cards.first().locator('.release-band, .release-legend').count(), 0);
    assert.equal(await cards.first().locator('.build-version-band[data-build-kind="mixed"]').count(), 1);
    assert.match(await cards.first().locator('.hover-zone').getAttribute('data-tip'), /当日观测构建.*多版本并存/s);
    assert.doesNotMatch(await cards.first().locator('.hover-zone').getAttribute('data-tip'), /发布阶段|v0\.1\.14/);
    const buildMarkers = await cards.first().locator('.build-version-chip[data-build-version]').evaluateAll(nodes =>
      Object.fromEntries(nodes.map(node => [node.dataset.buildVersion, node.dataset.buildMarker])));
    assert.notEqual(buildMarkers.buildA, buildMarkers.buildB);
    assert.match(await cards.first().locator('.hover-zone').getAttribute('data-tip'), /buildA：均值 1\.2s \/ P50 1\.2s \/ P95 4s（n=5.*buildB：均值 2\.8s \/ P50 1s \/ P95 4s（n=5/s);
    await cards.first().locator('[data-env-layer="dp_quick_p50"]').click();
    assert.equal(await cards.first().locator('.version-series.is-hidden').count(), 1, 'the metric toggle covers the daily overall series');
    assert.equal(await cards.first().locator('.version-series:not(.is-hidden)').count(), 2);
    await cards.first().locator('[data-env-layer="dp_quick_p50"]').click();
    assert.equal(await cards.first().locator('.version-series.is-hidden').count(), 0);
    assert.deepEqual((await points(cards.first(), 'p95')).map(({scope,version,marker,n,value}) => ({scope,version,marker,n,value})),
      [{ scope: 'overall', version: null, marker: 'circle', n: 10, value: 4000 }]);
    assert((await points(cards.first(), 'p95')).every(row => row.color === 'var(--percentile-p95)'));
    const lineColor = field => cards.first().locator('.latency-layer[data-percentile="' + field + '"] .trend-series').evaluate(node => getComputedStyle(node).stroke);
    assert.notEqual(await lineColor('p50'), await lineColor('p95'), 'line and point colors identify the statistic');
    assert((await points(cards.nth(1))).every(row => row.scope === 'overall' && row.version === null && row.color === 'var(--percentile-p50)'));
    assert.equal(await cards.nth(1).locator('.build-version-band[data-build-kind="unknown"]').count(), 1);
    const buildAChoice = cards.first().locator('.build-version-chip[data-build-choice="buildA"]');
    const buildColor = await buildAChoice.evaluate(node => getComputedStyle(node).getPropertyValue('--build-color'));
    await buildAChoice.click();
    assert.equal(await buildAChoice.getAttribute('aria-pressed'), 'true');
    assert.equal(await cards.first().locator('.build-version-band[data-build-kind="single"][data-build-version="buildA"]').count(), 1);
    assert.equal(await cards.first().locator('.build-version-band[data-build-kind="mixed"]').count(), 0);
    const selectedA = [{ scope: 'build', version: 'buildA', color: 'var(--percentile-p50)', marker: buildMarkers.buildA, n: 5, value: 1200 }];
    assert.deepEqual(await points(cards.first()), selectedA);
    assert.equal((await points(cards.first(), 'mean'))[0].value, 1200, 'selected means use the build sample rather than the overall mean');
    assert.deepEqual((await points(cards.first(), 'p95')).map(({scope,version,marker,n}) => ({scope,version,marker,n})),
      [{ scope: 'build', version: 'buildA', marker: buildMarkers.buildA, n: 5 }], 'selected-build shape is stable across percentiles');
    await cards.first().locator('.build-version-chip[data-build-choice="buildB"]').click();
    assert.deepEqual(await points(cards.first()), [{ scope: 'build', version: 'buildB', color: 'var(--percentile-p50)', marker: buildMarkers.buildB, n: 5, value: 1000 }]);
    assert.equal((await points(cards.first(), 'mean'))[0].value, 2800);
    await cards.first().locator('.build-version-all').click();
    assert.equal(await cards.first().locator('.build-version-all').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await points(cards.first()), overallPoints);
    assert.equal(await cards.first().locator('.build-version-band[data-build-kind="mixed"]').count(), 1);
    assert.equal(await buildAChoice.evaluate(node => getComputedStyle(node).getPropertyValue('--build-color')), buildColor);
    await cards.first().getByRole('combobox').selectOption('buildA');
    assert.match(await cards.first().locator('.hover-zone').first().getAttribute('data-tip'), /buildA · P50：1\.2s（n=5/s);
    assert.doesNotMatch(await cards.first().locator('.hover-zone').first().getAttribute('data-tip'), /buildB/);
    assert.deepEqual(await points(cards.first()), selectedA);
    await cards.first().locator('.build-version-all').click();
    daily.reply_ttft_daily.days.unshift({ date: '2026-12-01', metrics: {
      quick_reply: { n: 5, sum_ms: 500, mean_ms: 100, p50_ms: 100, p95_ms: 200 },
    } });
    await page.evaluate(() => refreshProductionSnapshots());
    assert.equal(reads, 2, 'refresh remains independent of the failing production history');
    const overallPath = await cards.first().locator('.version-series[data-series-scope="overall"][data-percentile="p50"] .trend-series').getAttribute('d');
    assert.equal((overallPath.match(/M/g) || []).length, 1);
    assert.equal((overallPath.match(/L/g) || []).length, 1, 'adjacent overall days connect even when their build sets do not overlap');
    assert.equal(await cards.first().locator('.version-series[data-series-scope="overall"][data-percentile="p50"] .trend-dot').count(), 2);
    await cards.first().locator('.build-version-chip[data-build-choice="unknown"]').click();
    const historicalUnknown = await points(cards.first());
    assert.deepEqual(historicalUnknown.map(({ version, n, value }) => [version, n, value]), [['unknown', 5, 100]]);
    assert.equal(await cards.first().locator('.build-version-band[data-build-kind="unknown"][data-date="2026-12-01"]').count(), 1);
    assert.match(await page.locator('[data-cloud-metric="quick_reply"] .data-freshness').innerText(), /n=5/);
    assert.match(await cards.first().locator('.hover-zone[data-date="2026-12-01"]').getAttribute('data-tip'), /版本未关联/);
    assert(!requested.some(path => path.startsWith('/data/') && /trajectory-archive|request-trace-local|request-cloud-traces-local|production-request-latency|env-request-latency/.test(path)));
    productionReady = true;
    await page.locator('#cloud-environment').selectOption('production');
    await page.waitForFunction(() => document.querySelector('#cloud-environment-source')?.textContent.startsWith('现网'));
    const productionUrl = new URL(page.url());
    assert.equal(productionUrl.searchParams.get('env'), 'production');
    assert.equal(productionUrl.searchParams.get('v'), '20261203.14');
    assert.equal(productionUrl.hash, '#models');
    assert.equal(await page.locator('#cloud-environment').inputValue(), 'production');
    assert.equal(await page.locator('#cloud-environment option[value="production"]').textContent(), '现网');
    assert.match(await page.locator('#cloud-daily-brief').innerText(), /现网/);
    assert(requested.some(path => path.endsWith('/production-request-latency-daily.json')));
    const productionReads = requested.filter(path => /\/(production|env)-request-latency-daily\.json$/.test(path)).length;
    await page.locator('#cloud-environment').selectOption('test7');
    await page.waitForFunction(() => document.querySelector('#cloud-environment-source')?.textContent.startsWith('test-7'));
    assert.equal(new URL(page.url()).searchParams.get('env'), 'test7');
    assert.equal(await page.locator('#cloud-environment').inputValue(), 'test7');
    assert.equal(reads, 3);
    assert.equal(requested.filter(path => /\/(production|env)-request-latency-daily\.json$/.test(path)).length, productionReads);
    test7Available = false;
    await page.reload();
    await page.locator('#cloud-daily-brief .daily-yesterday').waitFor();
    const missingDaily = await page.locator('#cloud-daily-brief').innerText();
    assert.match(missingDaily, /test-7.*2026-12-02/s);
    assert.match(missingDaily, /昨日核心指标暂无已采集数据/);
    serviceDown = true;
    await page.reload();
    await page.locator('#env-latency').getByText(/test-7 采集快照读取失败（HTTP 530）/).waitFor();
    if (!await page.locator('#version-analysis').evaluate(el => el.open)) {
      await page.locator('#version-analysis > summary').click();
    }
    assert.match(await page.locator('#analysis-environment-note').innerText(), /当前分析环境：test-7/);
    assert.match(await page.locator('#error').innerText(), /现网模型历史读取失败（HTTP 530）/);
    assert.doesNotMatch(await page.locator('#error').innerText(), /请配置/);
    await page.evaluate(() => {
      document.querySelector('#cloud-environment').value = 'production';
      window.dispatchEvent(new Event('pageshow'));
    });
    assert.equal(await page.locator('#cloud-environment').inputValue(), 'test7');
    assert.match(await page.locator('#cloud-daily-brief').innerText(), /test-7/);
    assert.equal(requested.filter(path => /\/(production|env)-request-latency-daily\.json$/.test(path)).length, productionReads);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('yesterday report, real percentile filters, hover counts and drag zoom work together', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.clock.setFixedTime(new Date('2026-12-03T01:00:00Z'));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const timing = (n, p50) => ({ n, mean_ms: 2000, p50_ms: p50, p95_ms: 60000, p99_ms: 90000 });
    const daily = {
      schema: 'digitalmate/env-request-latency-daily@1', env: 'adx-jiuwen-test-7',
      generated_at: '2026-12-03T01:00:00Z', days: [],
      reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1',
        observed_at: '2026-12-03T00:00:00Z', coverage: { read: 1, expected: 2 }, days: [
          { date: '2026-11-30', metrics: { quick_reply: timing(14, 800) } },
          { date: '2026-12-02', metrics: { quick_reply: timing(1, 900), final_reply: timing(14, 19000) } },
          { date: '2026-12-03', partial: true, metrics: { quick_reply: timing(99, 12345) } },
        ] },
      cloud_reply_daily: { schema: 'digitalmate/cloud-reply-daily@1', observed_at: '2026-12-01T10:00:00Z',
        days: [
          { date: '2026-11-01', quick_send: timing(30, 44000) },
          { date: '2026-12-01', observed_at: '2026-12-01T10:00:00Z', normal_response: timing(10, 3000), quick_send: timing(20, 33000) },
          { date: '2026-12-02', quick_send: timing(40, 55000) },
        ] },
    };
    let reads = 0;
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== '127.0.0.1') return route.abort();
      if (url.pathname.startsWith('/data/')) {
        if (url.pathname.endsWith('/test7-request-latency-daily.json')) {
          reads++;
          return route.fulfill({ json: daily });
        }
        if (url.pathname.endsWith('/production-model-history.json')) return route.fulfill({ json: {
          metrics_version: 7, cases: {}, complete_through: '2026-12-02',
        } });
        return route.fulfill({ status: 404 });
      }
      const asset = url.pathname.split('/').at(-1) || 'index.html';
      if (!/^(index\.html|[a-z0-9.-]+\.(css|js))$/.test(asset)) return route.fulfill({ status: 404 });
      return route.fulfill({ path: fileURLToPath(new URL(`../single-repo/static/production-metrics/${asset}`, import.meta.url)) });
    });
    await page.goto('http://127.0.0.1:16831/production-metrics/?env=test7#models');
    const brief = page.locator('#cloud-daily-brief');
    await brief.locator('.daily-compact-table').waitFor();
    assert.match(await brief.innerText(), /2026-12-02 · 昨日/);
    assert.equal(await brief.locator('[data-daily-metric]').count(), 2);
    assert.match(await brief.locator('[data-daily-metric="quick_reply"]').innerText(), /900 ms.*1.*小样本/s);
    assert.equal(await brief.locator('[data-daily-metric="normal_response"]').count(), 0);
    assert.doesNotMatch(await brief.innerText(), /普通回复准备|RPC|Hive/);
    const dailyKeys = await brief.locator('[data-daily-metric]').evaluateAll(nodes => nodes.map(node => node.dataset.dailyMetric));
    const chartKeys = await page.locator('[data-cloud-metric]').evaluateAll(nodes => nodes.map(node => node.dataset.cloudMetric));
    assert(dailyKeys.every(key => chartKeys.includes(key)));
    assert.doesNotMatch(await brief.innerText(), /12\.35|12345|60\.00 s|90\.00 s/);
    assert.equal(await brief.locator('.daily-details').getAttribute('open'), null);
    assert.equal(await brief.locator('.daily-trend-summary').getAttribute('open'), null);
    await brief.locator('.daily-details > summary').click();
    await brief.locator('.daily-trend-summary > summary').click();
    await page.evaluate(() => renderEnv());
    assert.equal(await brief.locator('.daily-details').evaluate(node => node.open), true);
    assert.equal(await brief.locator('.daily-trend-summary').evaluate(node => node.open), true);
    await brief.locator('.daily-details > summary').click();
    await page.evaluate(() => renderEnv());
    assert.equal(await brief.locator('.daily-details').evaluate(node => node.open), false, 'a user close remains closed');
    assert.equal(await brief.locator('.daily-trend-summary').evaluate(node => node.open), true);
    assert.equal(await page.locator('[data-cloud-metric]').count(), 7);
    const quick = page.locator('[data-cloud-metric="quick_reply"]');
    assert.match(await page.locator('.cloud-trend-window').innerText(), /2026-11-30 至 2026-12-03/);
    assert.match(await quick.locator('.data-freshness').innerText(), /有效日 3\/4 · n=114/);
    assert.equal(await quick.locator('.trend-dot[data-date="2026-12-01"], .trend-dot[data-date="2026-11-01"]').count(), 0);
    assert.equal(await quick.locator('.trend-dot[data-value="33000"], .trend-dot[data-value="44000"], .trend-dot[data-value="55000"]').count(), 0);
    assert.equal(await page.getByLabel('趋势统计值', { exact: true }).inputValue(), 'core');
    assert.equal(await quick.locator('svg').count(), 1);
    assert.deepEqual(await quick.locator('.latency-layer').evaluateAll(nodes => nodes.map(node => node.dataset.percentile)), ['mean', 'p50', 'p95']);
    assert.deepEqual(await quick.locator('.latency-layer[data-percentile="mean"] .trend-dot').evaluateAll(nodes => nodes.map(node => Number(node.dataset.value))), [2000, 2000, 2000]);
    assert.match(await quick.locator('.latency-layer[data-percentile="mean"] .point-label').first().textContent(), /均值 2s/);
    assert.equal(await quick.locator('.latency-layer[data-percentile="p99"]').count(), 0, 'P99 is available through the statistic selector rather than the default plot');
    const defaultColors = await quick.locator('.trend-series').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).stroke));
    assert.equal(new Set(defaultColors).size, 3, 'default mean/P50/P95 retain distinct colors without build metadata');
    for (const field of ['mean', 'p50', 'p95']) {
      const stroke = await quick.locator('.latency-layer[data-percentile="' + field + '"] .trend-series').evaluate(node => getComputedStyle(node).stroke);
      const legend = await quick.locator('.legend-line.distribution-' + field).evaluate(node => getComputedStyle(node).borderTopColor);
      assert.equal(legend, stroke, 'the default legend matches its statistic line');
    }
    assert.equal(await page.locator('.cloud-trend-filters').getAttribute('open'), null);
    await page.locator('.cloud-trend-filters > summary').click();
    await page.getByLabel('趋势统计值', { exact: true }).selectOption('split');
    await page.waitForFunction(() => document.querySelectorAll('[data-cloud-metric="quick_reply"] svg').length === 2);
    await page.locator('.cloud-trend-filters > summary').click();
    const axes = await quick.locator('svg').evaluateAll(nodes => nodes.map(node => Number(node.dataset.axisMax)));
    // The chart intentionally includes today's 12.345s sample; even that cannot share the tail axis.
    assert(axes[0] < 20000);
    assert(axes[1] >= 90000);
    const lineColors = await quick.locator('.trend-series').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).stroke));
    assert.equal(new Set(lineColors).size, 3, 'P50, P95 and P99 have distinct colors even without build metadata');
    for (const color of lineColors) {
      const channels = color.match(/\d+/g).map(Number);
      assert(Math.max(...channels)-Math.min(...channels)>50, 'measured cloud curves must not fall back to gray');
    }
    for (const percentile of ['p50','p95','p99']) {
      const stroke = await quick.locator(`[data-percentile="${percentile}"] .trend-series`).first().evaluate(node => getComputedStyle(node).stroke);
      const legend = await quick.locator(`.legend-line.distribution-${percentile}`).evaluate(node => getComputedStyle(node).borderTopColor);
      assert.equal(legend,stroke,'legend color must match the line');
    }
    const labelBounds = await quick.locator('svg').last().locator('.point-label').evaluateAll(nodes => nodes.map(node => {
      const box = node.getBBox(), svg = node.ownerSVGElement;
      return {left:box.x,right:box.x+box.width,min:Number(svg.dataset.plotLeft),max:Number(svg.dataset.plotRight)};
    }));
    assert(labelBounds.length>0);
    assert(labelBounds.every(box=>box.left>=box.min&&box.right<=box.max),'numeric labels must stay inside the plot and clear the axes');
    await quick.locator('.hover-zone[data-date="2026-12-02"]').first().hover();
    assert.match(await page.locator('#chart-tooltip').innerText(), /n=1.*小样本/s);
    assert.match(await page.locator('#chart-tooltip').innerText(), /P50/);

    if (process.env.DASHBOARD_VISUAL_DIR) {
      mkdirSync(process.env.DASHBOARD_VISUAL_DIR, { recursive: true });
      await brief.evaluate(node => { node.dataset.previewKind = '测试样本，仅用于验证布局'; node.insertAdjacentHTML('afterbegin', '<p class="fixture-label">测试样本，仅用于验证布局</p>'); });
      await brief.screenshot({ path: path.join(process.env.DASHBOARD_VISUAL_DIR, 'test-fixture-daily-desktop.png') });
    }
    const previousReads = reads;
    const filters = page.locator('.cloud-trend-filters');
    assert.equal(await filters.getAttribute('open'), null, 'advanced controls stay folded by default');
    assert.equal(await page.getByLabel('趋势指标', { exact: true }).isVisible(), false);
    await filters.locator('summary').click();
    await page.getByLabel('趋势指标', { exact: true }).selectOption('quick_reply');
    await page.waitForFunction(() => document.querySelectorAll('[data-cloud-metric]').length === 1);
    assert.equal(await page.getByLabel('趋势指标', { exact: true }).isVisible(), true, 'filter panel remains open after rerender');
    assert(reads > previousReads, 'metric changes fetch a fresh environment snapshot');
    await page.getByLabel('趋势统计值', { exact: true }).selectOption('p99');
    await quick.locator('svg[aria-label*="P99"]').waitFor();
    assert.equal(await quick.locator('svg').count(), 1);
    assert.match(await quick.locator('.hover-zone').first().getAttribute('data-tip'), /总体 P99：90s/);

    await page.getByLabel('趋势统计值', { exact: true }).selectOption('p95');
    await quick.locator('svg[aria-label*="P95"]').waitFor();
    assert(Number(await quick.locator('svg').getAttribute('data-axis-max')) < 90000);

    await page.getByLabel('趋势统计值', { exact: true }).selectOption('p50');
    await quick.locator('svg[aria-label*="P50"]').waitFor();
    await page.getByLabel('趋势起始日期').fill('2026-11-30');
    await page.getByLabel('趋势结束日期').fill('2026-12-02');
    await page.getByRole('button', { name: '查询 / 刷新' }).click();
    await page.waitForFunction(() => document.querySelector('.cloud-trend-window').textContent.includes('2026-11-30 至 2026-12-02'));
    assert.equal(await quick.locator('.hover-zone').count(), 3, 'a missing calendar day stays visible');
    const gapPath = await quick.locator('.trend-series').getAttribute('d');
    assert.equal((gapPath.match(/M/g) || []).length, 2);
    assert(!gapPath.includes('L'), 'legacy quick_send samples cannot fill a missing current TTFT day');
    assert(Number(await quick.locator('svg').getAttribute('data-axis-max')) < 2000);
    const svg = quick.locator('svg');
    await svg.scrollIntoViewIfNeeded();
    const geometry = await svg.evaluate(node => {
      const box = node.getBoundingClientRect();
      const scale = box.width / node.viewBox.baseVal.width;
      return { left: box.left + Number(node.dataset.plotLeft) * scale,
        width: (Number(node.dataset.plotRight) - Number(node.dataset.plotLeft)) * scale,
        y: box.top + box.height / 2 };
    });
    await page.mouse.move(geometry.left + geometry.width * .4, geometry.y);
    await page.mouse.down();
    await page.mouse.move(geometry.left + geometry.width * .99, geometry.y, { steps: 8 });
    await page.mouse.up();
    assert.match(await page.locator('.cloud-trend-window').innerText(), /2026-12-01 至 2026-12-02/);
    assert.equal(await quick.locator('.hover-zone').count(), 2);
    // Chart filters never change the calendar day or values in the report.
    assert.match(await brief.locator('[data-daily-metric="quick_reply"]').innerText(), /900 ms/);

    await page.getByRole('button', { name: '重置缩放' }).click();
    assert.equal(await page.getByLabel('趋势起始日期').inputValue(), '');
    assert.equal(await quick.locator('.hover-zone').count(), 4);
    await quick.locator('.hover-zone').first().focus();
    assert.match(await page.locator('#chart-tooltip').innerText(), /n=14/);
    await page.getByLabel('趋势指标', { exact: true }).selectOption('normal_reply_bee');
    await page.locator('[data-cloud-metric="normal_reply_bee"]').waitFor();
    assert.match(await page.locator('[data-cloud-metric="normal_reply_bee"]').innerText(), /采集不完整，未取得该指标/);

    await page.getByLabel('趋势指标', { exact: true }).selectOption('quick_reply');
    await page.locator('[data-cloud-metric="quick_reply"] svg').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.querySelector('[data-cloud-metric="quick_reply"] svg').viewBox.baseVal.width <= 350);
    assert.equal(await brief.locator('.daily-details').evaluate(node => node.open), false);
    assert.equal(await brief.locator('.daily-trend-summary').evaluate(node => node.open), true, 'report stays open through fetches, filters and resize');
    const axisFont = await page.locator('[data-cloud-metric="quick_reply"] .axis-text').first().evaluate(node => {
      const svg = node.ownerSVGElement;
      return parseFloat(getComputedStyle(node).fontSize) * svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
    });
    assert(axisFont >= 12, 'responsive redraw keeps actual axis text readable');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.DASHBOARD_VISUAL_DIR) {
      await brief.screenshot({ path: path.join(process.env.DASHBOARD_VISUAL_DIR, 'test-fixture-daily-mobile.png') });
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('trace data cannot transfer between environments, run identities or malformed inputs', () => {
  const box = vm.createContext({});
  for (const asset of ['test7-trace.js','request-analysis.js']) {
    vm.runInContext(readFileSync(new URL('../single-repo/static/production-metrics/'+asset, import.meta.url),'utf8'),box);
  }
  const row = {id:'a'.repeat(64),start_time:'2026-12-14T20:01:00Z',status:'completed',latency_ms:500};
  const trace = {...row, schema:'digitalmate/test7-run-trace@1', skipped:0,
    events:[{component:'beebou',stage:'execution',offset_ns:0,duration_ns:12345}]};
  const doc = {env:'adx-jiuwen-test-7',agent_runs:{schema:'digitalmate/test7-agent-runs@1',rows:[row],traces:[trace]}};
  const rows = () => box.CurrentRequestAnalysis.runRows(doc);
  assert.equal(rows()[0].trace.count,1);
  assert.equal(box.CurrentRequestAnalysis.runRows({...doc,env:'adx-jiuwen'}).length,0);
  for (const invalid of [{latency_ms:499},{status:'failed'},{start_time:row.start_time+'x'},
    {id:'b'.repeat(64)}, {events:[{...trace.events[0],stage:'<svg>'}]},
    {events:[{...trace.events[0],duration_ns:-1}]}, {events:[]}]) {
    doc.agent_runs.traces = [{...trace,...invalid}];
    assert.equal(rows()[0].trace,null);
  }
  doc.agent_runs.traces = [trace,trace];
  assert.equal(rows()[0].trace,null);
});

test('retained observations keep their own clocks and never fill missing production requests', () => {
  const box = vm.createContext({});
  vm.runInContext(readFileSync(new URL('../single-repo/static/production-metrics/request-analysis.js', import.meta.url),'utf8'),box);
  const api = box.CurrentRequestAnalysis;
  const row = {date:'2026-12-15',start_time:'2026-12-15T00:00:00Z',latency_ms:900,request_key:'f'.repeat(64)};
  const model = {...row,id:'b'.repeat(64),kind:'profile_model',clock:'runtime_profile_monotonic',phases:[
    {name:'profile.model.normal',start_ms:0,duration_ms:900},
    {name:'profile.host_first_text',start_ms:0,duration_ms:0}]};
  const rpc = {...row,id:'c'.repeat(64),kind:'rpc',latency_ms:123,status:'failed',request_key:null};
  const data = {schema:'digitalmate/production-request-analysis@1',env:'adx-jiuwen',
    refresh:{state:'retained',reason:'inventory_503'},observed_at:row.start_time,
    rows:[{...row,id:'a'.repeat(64),kind:'input',phases:[]},model,rpc,
      {...rpc,date:'2026-12-14',id:'d'.repeat(64)}, {...rpc,kind:'PRIVATE',id:'e'.repeat(64)}]};
  const bundle = api.assembleRequests(data);
  const html = api.phaseCoverage(data,bundle,false,1,row.date);
  assert.match(html,/3 条观测 · 1 条未关联/);
  assert.match(html,/HTTP 503/);
  assert.match(html,/应用 RPC 尝试[^]*?1 \/ 1<\/td>\s*<td>0<\/td><td>123\.0 ms/);
  assert.match(html,/Host 首段流式正文[^]*?1 \/ 1<\/td>\s*<td>1<\/td><td>0\.0 ms/);
  assert.match(html,/M1 快回回调完成[^]*?0 \/ 1/);
  assert.doesNotMatch(html,/PRIVATE|test-7/);
  assert.equal(bundle.requests[0].latency_ms,null);
  assert.ok(api.perfetto(bundle.requests[0]).traceEvents.some(e=>e.name==='Host 首段流式正文' && e.ph==='i' && e.ts===0));
  assert.equal(api.phaseCoverage({...data,env:'adx-jiuwen-test-7'},bundle,false,1,row.date),'');
  model.phases[1].duration_ms = 901;
  assert.doesNotMatch(api.phaseCoverage(data,bundle,false,1,row.date),/Host 首段流式正文/);
});
