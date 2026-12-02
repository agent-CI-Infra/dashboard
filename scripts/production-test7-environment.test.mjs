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

test('test-7 has an allowlisted file and cannot fall back to production', () => {
  assert.equal(h.cloudEnvironment('?env=test7'), 'adx-jiuwen-test-7');
  assert.equal(h.cloudEnvironment('?env=../../private'), 'adx-jiuwen');
  assert.deepEqual(Array.from(h.cloudDailyFiles('adx-jiuwen-test-7')), ['test7-request-latency-daily.json']);
  const production = { schema: 'digitalmate/env-request-latency-daily@1', env: 'adx-jiuwen', generated_at: '2026-12-03T00:00:00Z' };
  assert.equal(h.newestEnvDaily([production], 'adx-jiuwen-test-7'), null);
  const test7 = { ...production, env: 'adx-jiuwen-test-7', generated_at: '2026-12-02T00:00:00Z' };
  assert.equal(h.newestEnvDaily([production, test7], 'adx-jiuwen-test-7'), test7);
  assert.equal(h.newestEnvDaily([test7, production]), production);
  assert.equal(h.newestHiveDaily([{ ...production, hive_daily: { schema: 'digitalmate/hive-daily@1', days: [], observed_at: production.generated_at } }], undefined, 'adx-jiuwen-test-7'), undefined);
});

test('test-7 renders and refreshes all seven metrics when production history is unavailable', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.clock.setFixedTime(new Date('2026-12-02T10:00:00Z'));
    const errors = [], requested = [];
    page.on('pageerror', error => errors.push(error.message));
    const metric = { n: 1, sum: 20, mean: 20, p50: 20, p95: 20, histogram: [[151, 1]] };
    const cloud = { n: 1, sum_ms: 2000, mean_ms: 2000, p50_ms: 2000, p95_ms: 2000, histogram: [[383, 1]] };
    const daily = { schema: 'digitalmate/env-request-latency-daily@1', env: 'adx-jiuwen-test-7',
      generated_at: '2026-12-02T10:00:00Z', days: [{ date: '2026-12-02',
        uplink_send: metric, downlink_first_text: metric, downlink_terminal: metric }],
      hive_daily: { schema: 'digitalmate/hive-daily@1', observed_at: '2026-12-02T10:00:00Z', coverage: {},
        days: [{ date: '2026-12-02', metrics: { bee_queue_wait: cloud } }] },
      reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', observed_at: '2026-12-02T10:00:00Z', coverage: {},
        days: [{ date: '2026-12-02', metrics: { quick_reply: cloud, normal_reply_bee: cloud, final_reply: cloud } }] } };
    const site = new URL('../single-repo/static/production-metrics/', import.meta.url);
    let reads = 0;
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      requested.push(url.pathname);
      if (url.hostname !== '127.0.0.1') return route.abort();
      if (url.pathname.startsWith('/data/')) {
        if (url.pathname.endsWith('/test7-request-latency-daily.json')) {
          reads++;
          return route.fulfill({ json: daily });
        }
        return route.fulfill({ status: 404 });
      }
      const name = url.pathname.split('/').at(-1) || 'index.html';
      if (!/^(index\.html|[a-z.-]+\.(css|js))$/.test(name)) return route.fulfill({ status: 404 });
      return route.fulfill({ path: fileURLToPath(new URL(name, site)) });
    });
    await page.goto('http://127.0.0.1:16831/production-metrics/?env=test7#models');
    await page.locator('#env-latency .timeline-stage').first().waitFor();
    const text = await page.locator('#env-latency .timeline-stage-grid').innerText();
    assert.doesNotMatch(text, /等待|— \/ —/);
    for (const tag of ['N1', 'N2', 'N3', 'M1', 'B1', 'M3', 'M4']) assert(text.includes(tag), tag);
    assert.equal(await page.locator('#version-analysis').isVisible(), false);
    assert.match(await page.locator('#cloud-environment-source').innerText(), /香港协议探针/);
    await page.evaluate(() => refreshProductionSnapshots());
    assert.equal(reads, 2, 'refresh remains independent of the failing production history');
    assert(!requested.some(path => path.startsWith('/data/') && /trajectory-archive|request-trace-local|request-cloud-traces-local|production-request-latency|env-request-latency/.test(path)));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
