import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
const source = readFileSync(new URL('../single-repo/static/production-metrics/app.js', import.meta.url), 'utf8');
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf('function dailyBrief('), source.indexOf('function dailyBriefHtml(')) + ';globalThis.brief=dailyBrief;', context);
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
