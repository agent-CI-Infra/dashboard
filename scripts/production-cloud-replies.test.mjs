import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';

test('legacy quick replies stay archived while current cards, curves and summaries use only TTFT samples', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.clock.setFixedTime(new Date('2026-11-27T02:00:00Z'));
    const bucket = (n) => ({ n, sum_ms: n * 5000, mean_ms: 5000, p50_ms: 4000, p95_ms: 6000, histogram: [[430, n]] });
    const base = { schema: 'digitalmate/env-request-latency-daily@1', env: 'adx-jiuwen',
      days: [{ date: '2026-11-24', n: 1, gateway: { n: 1, mean: 1000, p50: 1000, p95: 1000 } }] };
    const snapshots = {
      'production-model-history.json': { metrics_version: 7, cases: {}, complete_through: '2026-11-26' },
      'production-request-latency-daily.json': { ...base, generated_at: '2026-11-27T02:00:00Z' },
      'env-request-latency-daily.json': { ...base, generated_at: '2026-11-27T01:00:00Z', cloud_reply_daily: {
        schema: 'digitalmate/cloud-reply-daily@1', observed_at: '2026-11-27T02:00:00Z',
        coverage: { read_nodes: 6, expected_nodes: 6, matched_environments: 194, expected_bindings: 217 },
        days: [
          { date: '2026-11-26', normal_response: bucket(20), quick_send: bucket(5), normal_push: bucket(0), build_versions: { 'legacy-build': 5 } },
          { date: '2026-11-27', partial: true, normal_response: bucket(20), quick_send: bucket(5), normal_push: bucket(0), build_versions: { 'legacy-build': 5 } },
        ],
      } },
    };
    await page.route('**/*', async (route) => {
      const { pathname, hostname } = new URL(route.request().url());
      if (hostname !== '127.0.0.1') return route.abort();
      if (pathname.startsWith('/data/')) {
        const data = snapshots[pathname.split('/').at(-1)];
        return data ? route.fulfill({ json: data }) : route.fulfill({ status: 404 });
      }
      const asset = pathname.split('/').at(-1) || 'index.html';
      if (!/^(index\.html|[a-z.-]+\.(css|js))$/.test(asset)) return route.fulfill({ status: 404 });
      return route.fulfill({ path: fileURLToPath(new URL(`../single-repo/static/production-metrics/${asset}`, import.meta.url)) });
    });
    await page.goto('http://127.0.0.1:16831/production-metrics/?env=production#models');
    const overview = page.locator('.timeline-overview');
    await overview.locator('.sequence-svg').waitFor();
    assert.equal(await overview.locator('.timeline-stage').count(), 3);
    assert.match(await overview.locator('[data-stage="beebou"]').innerText(), /暂无当前口径快回样本/);
    assert.doesNotMatch(await overview.innerText(), /runtime-logs|legacy-build|5 样本|10 样本/);
    assert.equal(await page.locator('.lifecycle-charts .trend-chart').count(), 0);
    const quick = page.locator('[data-cloud-metric="quick_reply"]');
    assert.match(await quick.locator('.data-freshness').innerText(), /n=0.*最近有效上报：暂无记录/);
    assert.equal(await page.locator('#cloud-daily-brief [data-daily-metric="quick_reply"]').count(), 0);
    assert.equal(await page.locator('.metric-drilldown').count(), 0, 'legacy gateway and reply dates do not create empty current coverage rows');
    const archived = await page.evaluate(() => JSON.stringify(state.envDaily.cloud_reply_daily));
    assert.deepEqual(JSON.parse(archived).days.map(day => day.quick_send.n), [5, 5]);

    snapshots['production-request-latency-daily.json'].reply_ttft_daily = {
      schema: 'digitalmate/reply-ttft-daily@1', observed_at: '2026-11-27T02:00:00Z',
      coverage: { read: 1, expected: 1 }, days: [{ date: '2026-11-26',
        metrics: { quick_reply: { n: 4, mean_ms: 1200, p50_ms: 900, p95_ms: 1500 } } }],
    };
    await page.evaluate(() => refreshProductionSnapshots());
    assert.equal(await page.locator('.lifecycle-charts .trend-chart').count(), 2);
    assert.equal(await quick.locator('[data-percentile="p50"] .trend-dot').count(), 1);
    const currentPoint = quick.locator('[data-percentile="p50"] .trend-dot');
    assert.equal(await currentPoint.getAttribute('data-date'), '2026-11-26');
    assert.equal(await currentPoint.getAttribute('data-value'), '900');
    assert.equal(await currentPoint.getAttribute('data-sample-n'), '4');
    assert.match(await quick.locator('.chart-window').innerText(), /绘图 2026-11-26 至 2026-11-26/);
    assert.match(await quick.locator('.data-freshness').innerText(), /n=4.*最近有效上报：2026-11-26/);
    assert.match(await overview.locator('[data-stage="beebou"]').innerText(), /4 样本.*reply-ttft 单调时钟/s);
    assert.match(await page.locator('#cloud-daily-brief [data-daily-metric="quick_reply"]').innerText(), /900 ms.*4/s);
    assert.equal(await page.locator('.metric-drilldown:not([open])').count(), 1);
    assert.match(await page.locator('.metric-drilldown').textContent(), /2026-11-26/);
    assert.doesNotMatch(await page.locator('.metric-drilldown').textContent(), /2026-11-24|2026-11-27|Runtime 日志|legacy-build/);
    assert.equal(await page.evaluate(() => JSON.stringify(state.envDaily.cloud_reply_daily)), archived, 'refresh preserves the legacy archive without using it as a fallback');
    for (const range of [1, 7, 30, 0]) {
      await page.locator(`#floating-range-controls [data-range="${range}"]`).click();
      assert.equal(await overview.locator('.timeline-stage').count(), 3);
      assert.match(await overview.innerText(), /Mobile Gateway/);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('the production refresh workflow persists the dedup cursor and runs the real reader', () => {
  const workflow = readFileSync(new URL('../.github/workflows/collect-cloud-request-metrics.yml', import.meta.url), 'utf8');
  assert.match(workflow, /python3 -B scripts\/collect-production-cloud-replies\.py/);
  assert.match(workflow, /cp .*cloud-reply-state\.json \.sync\/cloud-reply-state\.json/);
});
