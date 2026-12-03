import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const app = readFileSync(new URL('../single-repo/static/app.js', import.meta.url), 'utf8')

function loadUiE2eModule(stateOverrides = {}) {
  const start = app.indexOf('  // --- UI E2E Full (35-scenario nightly cluster) ---')
  const end = app.indexOf('  // --- End UI E2E Full ---')
  assert.ok(start >= 0 && end > start, 'UI E2E Full section markers must exist in app.js')

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const n = (v) => (v == null ? '—' : Number(v).toLocaleString('zh-CN'))
  const pct = (v) => (v == null ? '—' : `${Number(v).toFixed(1)}%`)
  const dur = (s) => (s == null ? '—' : `${Math.round(s)}s`)
  const msText = (v) => (v == null ? '—' : `${Math.round(v)}ms`)
  const shortDateTime = (iso) => String(iso || '—').slice(0, 16)
  const scoreDay = (iso) => {
    const ts = Date.parse(iso)
    return Number.isFinite(ts) ? new Date(ts + 8 * 3600000).toISOString().slice(0, 10) : null
  }
  const badge = (text, tone = '') => `<span class="badge ${tone}">${esc(text)}</span>`
  const conclusionBadge = (c) => badge(c || 'unknown', c === 'success' ? 'good' : 'bad')
  const tip = (text) => ` data-tip="${esc(text)}"`
  const link = (href, text, extra = '') => `<a href="${esc(href)}"${extra}>${text}</a>`
  const card = (title, body, opts = {}) => `<div class="card"><h3>${esc(title)}${opts.sub ? `<span class="sub">${opts.sub}</span>` : ''}</h3>${body}</div>`
  const empty = (text) => `<div class="empty">${esc(text)}</div>`
  const sectionHead = (title, sub = '') => `<div class="section-head"><h2>${esc(title)}</h2><span class="sub">${sub}</span></div>`
  const tiles = (items) => `<div class="tiles">${items.map((t) => `<div class="tile ${t.tone || ''}">${esc(t.label)}:${t.value}:${t.tag || ''}:${t.sub || ''}</div>`).join('')}</div>`
  const ratioBar = (v, tone = '') => `<span class="ratio ${tone}" data-v="${v}"></span>`
  const table = (id, cols, rows) => `<table id="${id}">${rows.map((r) => `<tr>${cols.map((c) => `<td>${c.render ? c.render(r) : esc(r[c.key])}</td>`).join('')}</tr>`).join('')}</table>`
  const dmVersionOf = () => 'v0.1.19-beta2'
  const dmVersionBadge = () => '<span class="badge none">v0.1.19-beta2</span> '

  const STATE = {
    snap: { repo: 'openJiuwen-ai/DigitalMate' },
    uiE2eFull: null,
    uiE2eView: { branches: [], range: 14, runId: '', filter: 'all', category: '', q: '' },
    ...stateOverrides,
  }

  const context = vm.createContext({
    STATE,
    esc,
    n,
    pct,
    dur,
    msText,
    shortDateTime,
    scoreDay,
    badge,
    conclusionBadge,
    tip,
    link,
    card,
    empty,
    sectionHead,
    tiles,
    ratioBar,
    table,
    dmVersionOf,
    dmVersionBadge,
    document: { querySelector: () => null, activeElement: null },
  })
  vm.runInContext(
    `${app.slice(start, end)}\nglobalThis.exports = { uiE2eRunSeries, uiE2eClusterLayout, uiE2eDailySeries, uiE2eAnalyzeDiff, uiE2ePassTrendChart, uiE2eScoreTrendChart, uiE2eFullSection };`,
    context,
  )
  return { ...context.exports, STATE }
}

function makeHistory() {
  return {
    schema: 'digitalmate/ui-e2e-full-history@1',
    repository: 'openJiuwen-ai/DigitalMate',
    updatedAt: '2026-12-03T02:00:00Z',
    catalog: [
      { id: 'wf_chat_01', name: '基础对话', category: 'ui_e2e/chat' },
      { id: 'wf_file_03', name: '超大产物重试', category: 'ui_e2e/files' },
      { id: 'wf_mem_01', name: '多轮记忆', category: 'ui_e2e/conversation' },
    ],
    runs: [
      {
        runId: 202,
        runNumber: 2,
        branch: 'release_v0.1.13',
        headSha: 'bbbb22223333',
        conclusion: 'failure',
        createdAt: '2026-12-02T16:30:00Z',
        day: '2026-12-03',
        url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/202',
        poolJobId: 'pjob-20261202-222752-64684b',
        controlPlaneUrl: 'https://dm-eval.llmbots.co',
        deployBuilds: ['release_v0.1.13@bbbb222'],
        scenarioSource: { source: 'git', branch: 'release_v0.1.13', commit: 'bbbb222', path: 'tests/e2e/lab' },
        startup: { id: 'st-2', status: 'ready', ready: 6, total: 6, elapsedS: 140 },
        wallDurationS: 1200,
        counts: { expected: 3, executed: 3, pass: 1, fail: 1, blocked: 1, stepOk: 2, passRate: 33.3 },
        checkpoints: { total: 6, passed: 4, failed: 2, passRate: 66.7, scriptTotal: 4, scriptPassed: 3, agentTotal: 2, agentPassed: 1 },
        ai: { avgScore: 7.4, scoredCount: 2, abnormalTurns: 1, dimensions: { answer_quality: 7.5, speed: 8.1 } },
        latency: { e2eMedianMs: 4200, firstFeedbackMedianMs: 1100 },
        instances: { 'dm-01': { runs: 2, pass: 1, fail: 1, blocked: 0, durationS: 90 } },
        issues: [],
        cases: [
          { id: 'wf_chat_01', name: '基础对话', category: 'ui_e2e/chat', instanceId: 'dm-01', execRunId: 'r1', uid: 'dm-01__r1', outcome: 'pass', statusBadge: 'PASS', stepsPassed: 2, stepsTotal: 2, cpPassed: 2, cpTotal: 2, cpFailed: 0, durationS: 30, aiScore: 9.1, reportPath: '/runs/dm-01__r1/web/index.html' },
          { id: 'wf_file_03', name: '超大产物重试', category: 'ui_e2e/files', instanceId: 'dm-01', execRunId: 'r2', outcome: 'fail', statusBadge: 'FAIL', stepsPassed: 2, stepsTotal: 3, cpPassed: 1, cpTotal: 2, cpFailed: 1, durationS: 60, aiScore: 5.7, failedCheckpoints: ['重试覆盖成功'], verdict: '文件未刷新', reportPath: '/i/dm-01/runs/r2/web/index.html' },
          { id: 'wf_mem_01', name: '多轮记忆', category: 'ui_e2e/conversation', instanceId: 'dm-02', execRunId: 'r3', outcome: 'blocked', statusBadge: 'BLOCKED', stepsPassed: 0, stepsTotal: 2, cpPassed: 1, cpTotal: 2, cpFailed: 1, durationS: 12, aiScore: null, blockedReason: 'Gateway 503', failedCheckpoints: [], verdict: '', reportPath: '/i/dm-02/runs/r3/web/index.html' },
        ],
      },
      {
        runId: 201,
        runNumber: 1,
        branch: 'release_v0.1.13',
        headSha: 'aaaa11112222',
        conclusion: 'failure',
        createdAt: '2026-12-01T16:30:00Z',
        day: '2026-12-02',
        url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/201',
        controlPlaneUrl: 'https://dm-eval.llmbots.co',
        wallDurationS: 1150,
        counts: { expected: 3, executed: 3, pass: 2, fail: 1, blocked: 0, stepOk: 2, passRate: 66.7 },
        checkpoints: { total: 6, passed: 5, failed: 1, passRate: 83.3 },
        ai: { avgScore: 8.5, scoredCount: 3, abnormalTurns: 0, dimensions: { answer_quality: 8.6, speed: 8.4 } },
        latency: { e2eMedianMs: 3900 },
        instances: {},
        issues: [],
        cases: [
          { id: 'wf_chat_01', name: '基础对话', category: 'ui_e2e/chat', outcome: 'fail', statusBadge: 'FAIL', stepsPassed: 1, stepsTotal: 2, cpPassed: 1, cpTotal: 2, cpFailed: 1, durationS: 35, aiScore: 6.2 },
          { id: 'wf_file_03', name: '超大产物重试', category: 'ui_e2e/files', outcome: 'pass', statusBadge: 'PASS', stepsPassed: 3, stepsTotal: 3, cpPassed: 2, cpTotal: 2, cpFailed: 0, durationS: 50, aiScore: 9.0 },
          { id: 'wf_mem_01', name: '多轮记忆', category: 'ui_e2e/conversation', outcome: 'pass', statusBadge: 'PASS', stepsPassed: 2, stepsTotal: 2, cpPassed: 2, cpTotal: 2, cpFailed: 0, durationS: 25, aiScore: 8.8 },
        ],
      },
    ],
  }
}

test('data file loads via shared 10-minute cache bucket and non-DigitalMate boards omit section', () => {
  assert.ok(app.includes("'./data/ui-e2e-full/history.json?m='+bucket"), 'ui-e2e-full history uses the shared cache bucket')
  const { uiE2eFullSection } = loadUiE2eModule({ snap: { repo: 'other/repo' }, uiE2eFull: null })
  assert.equal(uiE2eFullSection(), '')
})

test('DigitalMate empty state renders clear onboarding guidance before first collection', () => {
  const { uiE2eFullSection } = loadUiE2eModule({ uiE2eFull: null })
  const html = uiE2eFullSection()
  assert.match(html, /等待首次 UI E2E Full 数据同步/)
  assert.match(html, /ui-e2e-full-nightly\.yml/)
})

test('uiE2eFullSection detects regressions, recoveries, renders dual SVG charts, separated FAIL/BLOCKED issues, and filterable matrix', () => {
  const history = makeHistory()
  const { uiE2eFullSection, uiE2eAnalyzeDiff, uiE2eDailySeries, STATE } = loadUiE2eModule({ uiE2eFull: history })
  const daily = uiE2eDailySeries(history.runs)
  const diff = uiE2eAnalyzeDiff(history.runs[0], history.runs[1], daily.desc)
  assert.deepEqual([...diff.regressedIds].sort(), ['wf_file_03', 'wf_mem_01'])
  assert.deepEqual([...diff.recoveredIds], ['wf_chat_01'])

  const html = uiE2eFullSection()
  assert.match(html, /E2E 通过率与三态分布趋势（按次）/)
  assert.match(html, /关键质量分数趋势/)
  assert.match(html, /ue2e-dot-reg-halo/, 'pass rate drop >= 5pp draws a regression halo marker')
  assert.match(html, /回答质量/)
  assert.match(html, /产品失败 · FAIL/)
  assert.match(html, /环境 \/ 平台阻塞 · BLOCKED/)
  assert.match(html, /本次新增退化/)
  assert.match(html, /重试覆盖成功/)
  assert.match(html, /Gateway 503/)
  assert.match(html, /https:\/\/dm-eval\.llmbots\.co\/runs\?pool_job_id=pjob-20261202-222752-64684b/, 'top bar and daily table link directly to Control Plane batch history & logs')
  assert.match(html, /https:\/\/dm-eval\.llmbots\.co\/runs\?pool_job_id=pjob-20261202-222752-64684b&amp;q=r2&amp;view=flat/, 'issue card links to Control Plane per-case logs')
  assert.match(html, /https:\/\/dm-eval\.llmbots\.co\/runs\/dm-01__r1\/web\/index\.html/, 'central reportPath renders directly')
  assert.match(html, /https:\/\/dm-eval\.llmbots\.co\/runs\/dm-01__r2\/web\/index\.html/, 'legacy reportPath upgrades to centralized Control Plane archive URL')
  assert.match(html, /平台日志与报告 ↗/)
  assert.match(html, /平台日志 ↗/)
  assert.doesNotMatch(html, /v0\.1\.19-beta2/, 'calendar-guessed plan version badge must not appear in UI E2E Full')
  assert.match(html, /release_v0\.1\.13@bbbb222/, 'real deploy build is shown')
  assert.match(html, /data-ue2e-branch-all/)
  assert.match(html, /data-ue2e-branch-toggle="release_v0\.1\.13"/)

  // Filtering matrix to FAIL shows only wf_file_03
  STATE.uiE2eView.filter = 'fail'
  const filteredHtml = uiE2eFullSection()
  const matrixPart = filteredHtml.slice(filteredHtml.indexOf('id="ui-e2e-matrix"'))
  assert.match(matrixPart, /wf_file_03/)
  assert.doesNotMatch(matrixPart, /<tr><th scope="row" class="ue2e-sc-col"><div class="ue2e-sc-name">基础对话/)
})

test('branch multi-select supports selecting one, multiple, or all branches', () => {
  const history = makeHistory()
  history.runs.push({
    ...history.runs[1],
    runId: 200,
    runNumber: 0,
    branch: 'release_v0.1.14',
    createdAt: '2026-11-30T16:30:00Z',
    day: '2026-12-01',
    deployBuilds: ['release_v0.1.14@cccc333'],
  })
  history.runs[1] = { ...history.runs[1], branch: 'main', deployBuilds: ['main@aaaa111'] }

  const { uiE2eFullSection, STATE } = loadUiE2eModule({ uiE2eFull: history })

  // Select 2 of 3 branches simultaneously
  STATE.uiE2eView.branches = ['release_v0.1.13', 'release_v0.1.14']
  const multiHtml = uiE2eFullSection()
  assert.match(multiHtml, /data-ue2e-branch-toggle="release_v0\.1\.13" aria-pressed="true"/)
  assert.match(multiHtml, /data-ue2e-branch-toggle="release_v0\.1\.14" aria-pressed="true"/)
  assert.match(multiHtml, /data-ue2e-branch-toggle="main" aria-pressed="false"/)
  const dailyTable = multiHtml.slice(multiHtml.indexOf('id="t-ue2e-daily"'))
  assert.match(dailyTable, /release_v0\.1\.13@bbbb222/)
  assert.match(dailyTable, /release_v0\.1\.14@cccc333/)
  assert.doesNotMatch(dailyTable, /main@aaaa111/)
})

test('same-day smoke run does not displace full ui_e2e_full.json run as headline', () => {
  const history = makeHistory()
  history.runs[0].suite = 'ui_e2e_full.json'
  history.runs.unshift({
    ...history.runs[0],
    runId: 299,
    runNumber: 9,
    branch: 'agy/smoke-check',
    suite: 'quick_qa_smoke.json',
    createdAt: '2026-12-03T12:11:47Z',
    day: '2026-12-03',
    poolJobId: 'pjob-smoke-1',
    counts: { expected: 1, executed: 1, pass: 0, fail: 1, blocked: 0, stepOk: 0, passRate: 0 },
    cases: [history.runs[0].cases[1]],
  })
  const { uiE2eFullSection, uiE2eDailySeries, uiE2eRunSeries } = loadUiE2eModule({ uiE2eFull: history })
  const daily = uiE2eDailySeries(history.runs)
  assert.equal(daily.desc[0].runId, 202, 'daily representative prefers full suite over same-day smoke run')
  const series = uiE2eRunSeries(history.runs)
  assert.deepEqual(series.asc.map((r) => r.runId), [201, 202], 'per-run full trend excludes 1-case smoke runs when full runs exist')
  const html = uiE2eFullSection()
  assert.match(html, /pjob-20261202-222752-64684b/, 'default headline shows full run')
})

test('same-day multiple full runs plot individually in chronological order without daily averaging', () => {
  const history = makeHistory()
  // Four full runs across two Beijing days: two on 2026-12-02 and two on 2026-12-03
  history.runs = [
    {
      ...history.runs[0],
      runId: 304,
      runNumber: 4,
      suite: 'ui_e2e_full.json',
      createdAt: '2026-12-03T12:55:00Z', // 2026-12-03 20:55 CST
      day: '2026-12-03',
      counts: { expected: 35, executed: 35, pass: 16, fail: 16, blocked: 3, stepOk: 23, passRate: 45.7 },
      ai: { avgScore: 6.39, scoredCount: 35, abnormalTurns: 10 },
      checkpoints: { total: 100, passed: 70, failed: 30, passRate: 70.0 },
    },
    {
      ...history.runs[0],
      runId: 303,
      runNumber: 3,
      suite: 'ui_e2e_full.json',
      createdAt: '2026-12-02T22:01:00Z', // 2026-12-03 06:01 CST
      day: '2026-12-03',
      counts: { expected: 35, executed: 35, pass: 21, fail: 12, blocked: 2, stepOk: 25, passRate: 60.0 },
      ai: { avgScore: 7.04, scoredCount: 35, abnormalTurns: 7 },
      checkpoints: { total: 100, passed: 78, failed: 22, passRate: 78.0 },
    },
    {
      ...history.runs[1],
      runId: 302,
      runNumber: 2,
      suite: 'ui_e2e_full.json',
      createdAt: '2026-12-02T09:54:00Z', // 2026-12-02 17:54 CST
      day: '2026-12-02',
      counts: { expected: 35, executed: 35, pass: 28, fail: 7, blocked: 0, stepOk: 28, passRate: 80.0 },
      ai: { avgScore: 7.55, scoredCount: 35, abnormalTurns: 3 },
      checkpoints: { total: 100, passed: 88, failed: 12, passRate: 88.0 },
    },
    {
      ...history.runs[1],
      runId: 301,
      runNumber: 1,
      suite: 'ui_e2e_full.json',
      createdAt: '2026-12-02T08:26:00Z', // 2026-12-02 16:26 CST
      day: '2026-12-02',
      counts: { expected: 35, executed: 35, pass: 19, fail: 16, blocked: 0, stepOk: 20, passRate: 54.3 },
      ai: { avgScore: 5.69, scoredCount: 35, abnormalTurns: 9 },
      checkpoints: { total: 100, passed: 65, failed: 35, passRate: 65.0 },
    },
  ]

  const { uiE2eRunSeries, uiE2eClusterLayout, uiE2ePassTrendChart, uiE2eScoreTrendChart, uiE2eFullSection } = loadUiE2eModule({ uiE2eFull: history })
  const series = uiE2eRunSeries(history.runs)
  assert.deepEqual(
    series.asc.map((r) => `${r.runId}@${r.day} ${r.time} (${r.daySeq}/${r.dayRuns})`),
    [
      '301@2026-12-02 16:26 (1/2)',
      '302@2026-12-02 17:54 (2/2)',
      '303@2026-12-03 06:01 (1/2)',
      '304@2026-12-03 20:55 (2/2)',
    ],
  )

  const layout = uiE2eClusterLayout(series.asc, 44, 580)
  const intraDay1 = layout.xs[1] - layout.xs[0]
  const intraDay2 = layout.xs[3] - layout.xs[2]
  const interDay = layout.xs[2] - layout.xs[1]
  assert.ok(intraDay1 > 0 && intraDay1 <= 36, `same-day runs sit tightly clustered (${intraDay1}px)`)
  assert.ok(intraDay2 > 0 && intraDay2 <= 36, `same-day runs sit tightly clustered (${intraDay2}px)`)
  assert.ok(interDay > intraDay1 * 3, `gap between different days (${interDay}px) is much wider than intra-day gap (${intraDay1}px)`)
  assert.equal(layout.dayBands.length, 2, 'four runs across two days form exactly two day clusters')

  const passSvg = uiE2ePassTrendChart(series.asc, 304)
  const hitIds = [...passSvg.matchAll(/data-ue2e-pick-run="(\d+)"/g)].map((m) => Number(m[1]))
  assert.deepEqual(hitIds, [301, 302, 303, 304], 'pass chart plots all 4 runs chronologically left-to-right')
  assert.equal((passSvg.match(/<text class="ue2e-axis-txt"[^>]*>12\/02/g) || []).length, 1, 'one centered 12/02 label for the day cluster')
  assert.equal((passSvg.match(/<text class="ue2e-axis-txt"[^>]*>12\/03/g) || []).length, 1, 'one centered 12/03 label for the day cluster')
  assert.match(passSvg, /2次/)
  assert.match(passSvg, /16:26/)
  assert.match(passSvg, /17:54/)
  assert.match(passSvg, /06:01/)
  assert.match(passSvg, /20:55/)
  assert.match(passSvg, /当日第 1\/2 次/)
  assert.match(passSvg, /当日第 2\/2 次/)
  assert.match(passSvg, /54\.3%/)
  assert.match(passSvg, /80\.0%/)
  assert.match(passSvg, /60\.0%/)
  assert.match(passSvg, /45\.7%/)
  assert.match(passSvg, /ue2e-day-band/, 'day cluster band visually groups same-day runs')
  assert.match(passSvg, /ue2e-day-bracket/, 'day cluster bracket ties same-day runs under one date')
  assert.match(passSvg, /ue2e-slot-active/, 'active run slot is highlighted')

  const scoreSvg = uiE2eScoreTrendChart(series.asc, 304)
  const scoreHits = [...scoreSvg.matchAll(/data-ue2e-pick-run="(\d+)"/g)].map((m) => Number(m[1]))
  assert.deepEqual(scoreHits, [301, 302, 303, 304], 'score chart plots all 4 runs chronologically left-to-right')
  assert.match(scoreSvg, /5\.69/)
  assert.match(scoreSvg, /7\.55/)
  assert.match(scoreSvg, /7\.04/)
  assert.match(scoreSvg, /6\.39/)

  const html = uiE2eFullSection()
  // Delta on KPI compares 20:55 (45.7%) against same-day 06:01 (60.0%) = -14.3%
  assert.match(html, /-14\.3%/, 'KPI delta compares against immediately previous same-day run, not prior calendar day')
  const dailyTable = html.slice(html.indexOf('id="t-ue2e-daily"'))
  assert.match(dailyTable, /20:55/)
  assert.match(dailyTable, /06:01/)
  assert.match(dailyTable, /17:54/)
  assert.match(dailyTable, /16:26/)
})
