import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('test-7 is the default and only explicit production selects the production data files', () => {
  assert.equal(h.cloudEnvironment(), 'adx-jiuwen-test-7');
  assert.equal(h.cloudEnvironment(''), 'adx-jiuwen-test-7');
  assert.equal(h.cloudEnvironment('?env='), 'adx-jiuwen-test-7');
  assert.equal(h.cloudEnvironment('?env=test7'), 'adx-jiuwen-test-7');
  assert.equal(h.cloudEnvironment('?env=../../private'), 'adx-jiuwen-test-7');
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

test('default and invalid environment parameters leave the production archive untouched', async () => {
  const archive = readFileSync(new URL('../single-repo/static/production-metrics/trajectory-archive.js', import.meta.url), 'utf8');
  for (const search of ['', '?env=', '?env=test7', '?env=../../private']) {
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

test('default test-7 works without production history and can switch explicitly to production and back', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.clock.setFixedTime(new Date('2026-12-02T10:00:00Z'));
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
          metrics_by_version: { buildA: { quick_reply: { ...cloud, n: 5, mean_ms: 1200 } },
            buildB: { quick_reply: { ...cloud, n: 5, mean_ms: 2800 } } } }] },
      prefix_cache: { schema: 'digitalmate/prefix-cache-daily@1', source: 'test7_console_read_only',
        observed_at: '2026-12-02T10:00:00Z', workspaces: 5, coverage: {beebou:{read:1,with_calls:1},bees:{read:0,with_calls:0}},
        days: [{date:'2026-12-02',groups:[{source:'beebou',model:'test/model',cohort:'returning',calls:10,known:10,
          input_tokens:100000,cache_read_tokens:75000,miss_eligible:10,near_miss:0,histogram:[[750,10]]}],sessions:{},watch:{}}]},
      request_analysis: { schema: 'digitalmate/test7-request-analysis@1', observed_at:'2026-12-02T10:00:00Z',
        coverage:{read:1,expected:5},native_coverage:{read:1,databases:1},rows:Array.from({length:25},(_,i)=>({
          id:i.toString(16).padStart(64,'0'),kind:'native',date:'2026-12-02',start_time:'2026-12-02T09:00:00Z',
          status:i===24?'incomplete':'observed',latency_ms:i===24?null:1000*(i+1),
          build_version:i<12?'buildA':'unknown',build_versions:[i<12?'buildA':'unknown'],
          phases:[{name:'模型调用',start_ms:0,duration_ms:1000}]}))} };
    const site = new URL('../single-repo/static/production-metrics/', import.meta.url);
    let reads = 0;
    let productionReady = false;
    let test7Available = true;
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      requested.push(url.pathname);
      if (url.hostname !== '127.0.0.1') return route.abort();
      if (url.pathname.startsWith('/data/')) {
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
    await page.goto('http://127.0.0.1:16831/production-metrics/?v=20261203.2#models');
    await page.locator('#env-latency .timeline-stage').first().waitFor();
    assert.equal(await page.locator('#cloud-environment').inputValue(), 'test7');
    const text = await page.locator('#env-latency .timeline-stage-grid').innerText();
    assert.doesNotMatch(text, /等待|— \/ —/);
    for (const tag of ['N1', 'N2', 'N3', 'M1', 'B1', 'M3', 'M4']) assert(text.includes(tag), tag);
    assert.equal(await page.locator('#version-analysis').isVisible(), true);
    await page.locator('#version-analysis > summary').click();
    assert.match(await page.locator('#analysis-failures').innerText(), /未采集不代表失败数为 0/);
    await page.getByRole('tab', { name: '慢请求分析' }).click();
    assert.match(await page.locator('#trace-result').innerText(), /慢请求 10 条/);
    assert.match(await page.locator('#test7-detail-slow').innerText(), /模型调用/);
    await page.getByLabel('slow 云侧版本',{exact:true}).selectOption('buildA');
    assert.match(await page.locator('#trace-result').innerText(), /12\.00s/);
    assert.doesNotMatch(await page.locator('#test7-detail-slow').innerText(), /24\.00s/);
    await page.getByRole('tab', { name: '全量分析' }).click();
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
    assert.equal(await cards.count(), 5);
    const boxes = await cards.evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, bottom: box.bottom };
    }));
    for (let i = 1; i < boxes.length; i++) {
      assert.equal(boxes[i].x, boxes[0].x);
      assert.equal(boxes[i].width, boxes[0].width);
      assert(boxes[i].y >= boxes[i - 1].bottom, 'each chart has its own row');
    }
    for (let i = 0; i < 4; i++) {
      assert.equal(await cards.nth(i).locator('.legend-toggle').count(), 3);
      assert.match(await cards.nth(i).innerText(), /均值.*P50.*P95/s);
      const hover = await cards.nth(i).locator('.hover-zone').first().getAttribute('data-tip');
      assert.match(hover, /2\.0s.*均值/s);
      assert.match(hover, /1\.0s.*P50/s);
      assert.match(hover, /4\.0s.*P95/s);
    }
    assert.equal(await page.locator('#cloud-daily-brief .daily-trend-summary p').count(), 3);
    assert.match(await page.locator('#cloud-daily-brief').innerText(), /test-7.*当日截至采集时/s);
    assert.match(await cards.nth(0).innerText(), /M1 快回/);
    assert.doesNotMatch(await cards.nth(0).innerText(), /B1 调度/);
    assert.match(await cards.nth(1).innerText(), /B1 调度/);
    assert(await cards.first().locator('.legend-toggle').first().evaluate(node => parseFloat(getComputedStyle(node).fontSize)) >= 16);
    assert(await cards.first().locator('.axis-text').first().evaluate(node => parseFloat(getComputedStyle(node).fontSize)) >= 14);
    assert.match(await cards.first().innerText(), /buildA.*buildB.*2 个版本混合/s);
    await cards.first().getByRole('combobox').selectOption('buildA');
    assert.match(await cards.first().locator('.hover-zone').first().getAttribute('data-tip'), /buildA.*n=5.*1\.2s/s);
    assert.doesNotMatch(await cards.first().locator('.hover-zone').first().getAttribute('data-tip'), /buildB/);
    await page.evaluate(() => refreshProductionSnapshots());
    assert.equal(reads, 2, 'refresh remains independent of the failing production history');
    assert(!requested.some(path => path.startsWith('/data/') && /trajectory-archive|request-trace-local|request-cloud-traces-local|production-request-latency|env-request-latency/.test(path)));
    productionReady = true;
    await page.locator('#cloud-environment').selectOption('production');
    await page.waitForFunction(() => document.querySelector('#cloud-environment-source')?.textContent.startsWith('现网'));
    const productionUrl = new URL(page.url());
    assert.equal(productionUrl.searchParams.get('env'), 'production');
    assert.equal(productionUrl.searchParams.get('v'), '20261203.2');
    assert.equal(productionUrl.hash, '#models');
    assert.equal(await page.locator('#cloud-environment').inputValue(), 'production');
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
    await page.locator('#cloud-daily-brief .daily-today-table').waitFor();
    const missingDaily = await page.locator('#cloud-daily-brief').innerText();
    assert.match(missingDaily, /test-7.*2026-12-02/s);
    assert.match(missingDaily, /暂无数据/);
    assert.equal(requested.filter(path => /\/(production|env)-request-latency-daily\.json$/.test(path)).length, productionReads);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
