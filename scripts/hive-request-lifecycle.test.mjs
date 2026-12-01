import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const src = readFileSync(new URL('../single-repo/static/production-metrics/app.js', import.meta.url), 'utf8');
const start = src.indexOf('function hiveTraceRows(item)');
const end = src.indexOf('function summarizePrefixCache(groups)', start);
const context = vm.createContext({});
vm.runInContext(`
  const state = {hiveTraceId: ''};
  const esc = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const fmtDuration = (value) => value + 'ms';
  const fmtCount = (value) => Number.isFinite(value) ? String(value) : '—';
  const fmtDateTime = (value) => value;
  const addDays = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
  const cloudTraceScopedDays = (rows, range, today, completeThrough = null) => {
    const end = range === 0 || range === 1 ? today : (completeThrough || today);
    const start = range > 1 ? addDays(end, -(range - 1)) : end;
    return (Array.isArray(rows) ? rows : []).filter((row) => row?.date <= end && row?.date >= start);
  };
  ${src.slice(start, end)}
  globalThis.rows = hiveTraceRows;
  globalThis.html = hiveTraceHtml;
  globalThis.panel = hiveRequestTracePanel;
  globalThis.state = state;
`, context);

const full = {
  request_id: 'digitalmate-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  date: '2026-11-25',
  duration_ms: 107000,
  chain: 'beebou+bee',
  end_kind: 'natural',
  spans: [
    {label: 'Beebou 普通回合认领', layer: 'beebou', start_ms: 0, duration_ms: 10, detail: '用户输入入库 → 普通回合认领'},
    {label: 'Beebou 快回提交', layer: 'beebou', start_ms: 0, duration_ms: 2000, detail: '用户输入入库 → 快回提交'},
    {label: 'Beebou 处理与派发', layer: 'beebou', start_ms: 10, duration_ms: 4990, detail: '认领后 → 向 Bee 派发任务'},
    {label: 'Bee 排队等待', layer: 'bee', start_ms: 6000, duration_ms: 1000, detail: '任务入队 → Run 开始'},
    {label: 'Bee Run 执行', layer: 'bee', start_ms: 7000, duration_ms: 100000, detail: 'Run 开始 → 结束'},
  ],
};

test('hive lifecycle rows keep the root clock and reject out-of-range spans', () => {
  const rows = context.rows({...full, spans: [...full.spans, {label: '越界', start_ms: 106000, duration_ms: 5000}]});
  assert.equal(rows.length, 6);
  assert.equal(rows[0].duration, 107000);
  assert.deepEqual(Array.from(rows.slice(1), (row) => row.label), [
    'Beebou 普通回合认领', 'Beebou 快回提交', 'Beebou 处理与派发', 'Bee 排队等待', 'Bee Run 执行']);
  assert.equal(rows[1].kind, 'lifecycle');
  assert.equal(rows[1].layer, 'beebou');
  assert.equal(rows.at(-1).layer, 'bee');
});

test('hive lifecycle waterfall labels the source and never claims OTel spans', () => {
  const html = context.html(full);
  assert.match(html, /Hive 生命周期轨迹/);
  assert.match(html, /107000ms/);
  assert.match(html, /BeeBou 认领与派发/);
  assert.match(html, /不是 OTel span/);
  assert.match(html, /Bee 排队等待/);
  assert.doesNotMatch(html, /越界/);
});

test('hive lifecycle panel scopes requests and keeps the selected request', () => {
  const doc = {
    schema: 'digitalmate/hive-request-lifecycle@1',
    observed_at: '2026-12-01T02:00:00Z',
    window: {start: '2026-11-25', end: '2026-12-01'},
    coverage: {expected: 2, read: 2, beebou_chain: 1},
    requests: [full, {...full, request_id: 'digitalmate-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', date: '2026-11-20'}],
  };
  const panel = context.panel(doc, 1, '2026-11-25', '2026-11-24');
  assert.match(panel, /digitalmate-aaaaaaaa/);
  assert.doesNotMatch(panel, /digitalmate-bbbbbbbb/);
  assert.match(panel, /含 BeeBou 派发链 1 条/);
});

test('hive lifecycle panel says when no sample exists', () => {
  const panel = context.panel({schema: 'digitalmate/hive-request-lifecycle@1', observed_at: 'x', window: {}, coverage: {}, requests: []}, 1, '2026-11-25');
  assert.match(panel, /没有可用的 Hive 请求生命周期样本/);
});
