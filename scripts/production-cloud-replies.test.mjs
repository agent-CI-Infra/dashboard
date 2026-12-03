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
        metrics: { quick_reply: { n: 4, mean_ms: 1200, p50_ms: 900, p95_ms: 1500 } }, metrics_by_version: {
          buildA: { quick_reply: { n: 2, mean_ms: 900, p50_ms: 900, p95_ms: 900 } },
          buildB: { quick_reply: { n: 2, mean_ms: 1500, p50_ms: 1500, p95_ms: 1500 } },
        } }],
    };
    await page.evaluate(() => refreshProductionSnapshots());
    assert.equal(await page.locator('.lifecycle-charts .trend-chart').count(), 1);
    const coreLayers = await quick.locator('.latency-layer').evaluateAll(nodes => nodes.map(node => ({
      field: node.dataset.percentile, value: Number(node.querySelector('.trend-dot')?.dataset.value),
      color: getComputedStyle(node.querySelector('.trend-series')).stroke,
    })));
    assert.deepEqual(coreLayers.map(({field,value}) => [field,value]), [['mean',1200], ['p50',900], ['p95',1500]]);
    assert.equal(new Set(coreLayers.map(layer => layer.color)).size, 3);
    assert.equal(await quick.locator('.latency-layer[data-percentile="p99"]').count(), 0);
    for (const field of ['mean', 'p50', 'p95']) {
      await quick.locator(`[data-env-layer="dp_quick_${field}"]`).click();
      assert.deepEqual(await quick.locator('.latency-layer.is-hidden').evaluateAll(nodes => nodes.map(node => node.dataset.percentile)), [field]);
      await quick.locator(`[data-env-layer="dp_quick_${field}"]`).click();
    }
    await quick.locator('.build-version-chip[data-build-choice="buildA"]').click();
    assert.equal(await quick.locator('[data-percentile="mean"] .trend-dot').getAttribute('data-value'), '900');
    assert.equal(await quick.locator('[data-percentile="mean"] .trend-dot').getAttribute('data-sample-n'), '2');
    await quick.locator('.build-version-all').click();
    assert.equal(await quick.locator('[data-percentile="mean"] .trend-dot').getAttribute('data-value'), '1200');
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

test('B1 P99 gaps and sample warnings stay visible after chart refinement, filtering and mobile resizing', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(new Date('2026-12-04T01:00:00Z'));
    const hive = { schema: 'digitalmate/hive-daily@1', observed_at: '2026-12-03T16:00:00Z', days: [
      ['2026-11-24', 11, 906, 29928], ['2026-11-25', 177, 787, 66675],
      ['2026-11-26', 77, 680, 1251], ['2026-11-27', 23, 711, 1045],
      ['2026-11-28', 38, 709, 9164], ['2026-11-29', 16, 729, 1027, 1027],
      ['2026-11-30', 51, 734, 1882], ['2026-12-01', 56, 884, 44808, 118968],
      ['2026-12-02', 47, 589, 41911, 66159], ['2026-12-03', 27, 707, 1767, 2008],
    ].map(([date, n, p50_ms, p95_ms, p99_ms]) => ({ date, metrics: {
      bee_queue_wait: { n, p50_ms, p95_ms, ...(p99_ms === undefined ? {} : { p99_ms }) },
    } })) };
    const quickMetric = { n: 100, p50_ms: 500, p95_ms: 707, p99_ms: 707 };
    const daily = { schema: 'digitalmate/env-request-latency-daily@1', env: 'adx-jiuwen',
      generated_at: '2026-12-04T01:00:00Z', days: [], hive_daily: hive,
      reply_ttft_daily: { schema: 'digitalmate/reply-ttft-daily@1', days: [{ date: '2026-12-03',
        metrics: { quick_reply: quickMetric }, metrics_by_version: { buildB: { quick_reply: quickMetric } },
      }] },
    };
    await page.route('**/*', route => {
      const { pathname, hostname } = new URL(route.request().url());
      if (hostname !== '127.0.0.1') return route.abort();
      if (pathname.startsWith('/data/')) {
        if (/\/(production|env)-request-latency-daily\.json$/.test(pathname)) return route.fulfill({ json: daily });
        if (pathname.endsWith('/production-model-history.json')) return route.fulfill({ json: {
          metrics_version: 7, cases: {}, complete_through: '2026-12-03',
        } });
        return route.fulfill({ status: 404 });
      }
      const asset = pathname.split('/').at(-1) || 'index.html';
      if (!/^(index\.html|[a-z.-]+\.(css|js))$/.test(asset)) return route.fulfill({ status: 404 });
      return route.fulfill({ path: fileURLToPath(new URL(`../single-repo/static/production-metrics/${asset}`, import.meta.url)) });
    });
    await page.goto('http://127.0.0.1:16831/production-metrics/?env=production#models');
    const queue = page.locator('[data-cloud-metric="bee_queue_wait"]');
    await queue.locator('.trend-card').waitFor();
    assert.equal(await queue.locator('.trend-card').count(), 1, 'the default core view uses one chart per metric');
    assert.equal(await queue.locator('.latency-layer[data-percentile="p99"]').count(), 0);
    await page.locator('.cloud-trend-filters > summary').click();
    await page.getByLabel('趋势统计值', { exact: true }).selectOption('split');
    const tail = queue.locator('.trend-card').nth(1);
    await tail.locator('.percentile-coverage').waitFor();
    const initialPoints = await tail.locator('[data-percentile="p99"] .trend-dot').evaluateAll(nodes => nodes.map(node => ({
      date: node.dataset.date, n: Number(node.dataset.sampleN), value: Number(node.dataset.value), marker: node.dataset.marker,
    })));
    assert.deepEqual(initialPoints, [
      { date: '2026-11-29', n: 16, value: 1027, marker: 'diamond' },
      { date: '2026-12-01', n: 56, value: 118968, marker: 'diamond' },
      { date: '2026-12-02', n: 47, value: 66159, marker: 'diamond' },
      { date: '2026-12-03', n: 27, value: 2008, marker: 'diamond' },
    ]);
    const initialPath = await tail.locator('[data-percentile="p99"] .trend-series').getAttribute('d');
    assert.equal((initialPath.match(/M/g) || []).length, 2);
    assert.equal((initialPath.match(/L/g) || []).length, 2);
    for (let pass = 0; pass < 2; pass++) {
      await page.evaluate(() => refineCharts(document.getElementById('env-latency'), state.cloudReleases));
      assert.equal(await tail.locator('.percentile-coverage').count(), 1);
      assert.match(await tail.locator('.percentile-coverage').innerText(), /P95：10\/10 天有值.*P99：4\/10 天有值/s);
      assert.match(await tail.locator('.percentile-missing[data-percentile="p99"]').innerText(), /11-24～11-28、11-30/);
      assert.match(await tail.locator('.percentile-sample-note').innerText(), /少于 100/);
      for (const selector of ['.percentile-coverage', '.percentile-missing', '.percentile-sample-note']) {
        assert.equal(await tail.locator(selector).isVisible(), true);
        assert.equal(await tail.locator(selector).evaluate(node => Boolean(node.closest('.chart-note-details'))), false,
          'missing-data explanations must not be folded into 统计口径');
      }
    }
    const positions = await tail.locator('.trend-dot[data-date="2026-11-29"]').evaluateAll(nodes => nodes.map(node => {
      const box = node.getBBox();
      return { percentile: node.closest('[data-percentile]').dataset.percentile, x: box.x + box.width / 2 };
    }));
    assert.equal(positions.length, 2);
    assert(Math.abs(positions[0].x - positions[1].x) < 0.1, 'equal same-day percentiles share one date coordinate');
    assert.match(await tail.locator('.hover-zone[data-date="2026-12-01"]').getAttribute('data-tip'), /P99：118\.968s/);
    assert.match(await tail.locator('.hover-zone[data-date="2026-11-29"]').getAttribute('data-tip'), /P99：1\.027s/);
    assert.equal(await page.evaluate(() => JSON.stringify(state.envDaily.hive_daily)), JSON.stringify(hive));
    await tail.locator('[data-env-layer="dp_bee_queue_p95"]').click();
    assert.equal(await tail.locator('.latency-layer[data-percentile="p95"]').evaluate(node => node.classList.contains('is-hidden')), true);
    assert.equal(await tail.locator('.latency-layer[data-percentile="p99"]').evaluate(node => node.classList.contains('is-hidden')), false);
    assert(await tail.locator('.latency-layer[data-percentile="p99"] .point-label').count() > 0);
    await tail.locator('[data-env-layer="dp_bee_queue_p95"]').click();

    const assertTailOutlines = async (card, date, version, marker) => {
      const styles = await card.locator(`.latency-layer[data-build-version="${version}"] .trend-dot[data-date="${date}"]`)
        .evaluateAll(nodes => nodes.map(node => {
          const style = getComputedStyle(node), box = node.getBBox();
          return { percentile: node.closest('[data-percentile]').dataset.percentile, marker: node.dataset.marker,
            stroke: style.stroke, width: Number.parseFloat(style.strokeWidth), x: box.x + box.width / 2 };
        }));
      assert.deepEqual(styles.map(({percentile,marker,width}) => ({percentile,marker,width})),
        [{ percentile: 'p95', marker, width: 4 }, { percentile: 'p99', marker, width: 2 }]);
      assert.notEqual(styles[0].stroke, styles[1].stroke, 'the orange outer edge remains visible around the purple outline');
      assert(Math.abs(styles[0].x - styles[1].x) < 0.1);
    };
    await tail.locator('.build-version-chip[data-build-choice="unknown"]').click();
    await assertTailOutlines(tail, '2026-11-29', 'unknown', 'cross');
    await tail.locator('.build-version-all').click();
    const quickTail = page.locator('[data-cloud-metric="quick_reply"] .trend-card').nth(1);
    const diamondChoice = quickTail.locator('.build-version-chip[data-build-choice="buildB"]');
    assert.equal(await diamondChoice.getAttribute('data-build-marker'), 'diamond');
    await diamondChoice.click();
    await assertTailOutlines(quickTail, '2026-12-03', 'buildB', 'diamond');
    await quickTail.locator('.build-version-all').click();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => renderEnv());
    await tail.scrollIntoViewIfNeeded();
    assert.equal(await tail.locator('.percentile-coverage').isVisible(), true);
    assert.equal(await tail.locator('.percentile-missing').isVisible(), true);
    assert.equal(await tail.locator('.percentile-sample-note').isVisible(), true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(await tail.locator('.percentile-coverage').evaluate(node => node.scrollWidth <= node.clientWidth + 1));

    if (!await page.locator('.cloud-trend-filters').evaluate(node => node.open)) {
      await page.locator('.cloud-trend-filters > summary').click();
    }
    await page.getByLabel('趋势起始日期', { exact: true }).fill('2026-12-01');
    await page.getByLabel('趋势结束日期', { exact: true }).fill('2026-12-03');
    await page.getByRole('button', { name: '查询 / 刷新', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-cloud-metric="bee_queue_wait"] .chart-window')?.textContent.includes('2026-12-01 至 2026-12-03'));
    assert.match(await tail.locator('.percentile-coverage').innerText(), /P95：3\/3 天有值.*P99：3\/3 天有值/s);
    assert.equal(await tail.locator('.percentile-missing').count(), 0);
    assert.equal(await tail.locator('[data-percentile="p99"] .trend-dot').count(), 3);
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
