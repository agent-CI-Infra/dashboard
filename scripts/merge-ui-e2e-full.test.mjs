import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SCHEMA,
  beijingDay,
  buildEntry,
  buildErrorEntry,
  merge,
  redact,
  safeLogsZipPath,
  safeReportPath,
  safeUid,
} from './merge-ui-e2e-full.mjs'

function sampleJob() {
  return {
    id: 'pjob-20261202-001',
    title: 'GHA workflow_dispatch ui_e2e_full.json (#46980663459 @ release_v0.1.13)',
    kind: 'dynamic_suite',
    status: 'failed',
    max_parallel: 6,
    created_ms: Date.parse('2026-12-02T22:05:00Z'),
    started_ms: Date.parse('2026-12-02T22:05:10Z'),
    ended_ms: Date.parse('2026-12-02T22:28:10Z'),
    scenario_source: {
      source: 'git',
      branch: 'release_v0.1.13',
      commit: '6a457d888e19e3bb1e279cef2a483ddc3f899f73',
      path: 'tests/e2e/lab',
    },
    shards: [
      { id: 'sh-1', instance_id: 'dm-01', status: 'passed', scenarios: ['sc_01'] },
      { id: 'sh-2', instance_id: 'dm-02', status: 'failed', scenarios: ['sc_02'] },
      { id: 'sh-3', instance_id: 'dm-03', status: 'failed', scenarios: ['sc_03'] },
    ],
    summary: {
      total_runs: 3,
      passed_runs: 2,
      strict_passed_runs: 1,
      failed_runs: 1,
      blocked_runs: 1,
      checkpoints_total: 6,
      checkpoints_passed: 4,
      checkpoints_failed: 2,
      ai_avg_score: 7.75,
      ai_abnormal_turns: 1,
      instance_stats: {
        'dm-01': { tasks: 1, runs: 1, passed: 1, strict_passed: 1, failed: 0, blocked: 0, duration_s: 40.2 },
        'dm-02': { tasks: 1, runs: 1, passed: 1, strict_passed: 0, failed: 1, blocked: 0, duration_s: 55.0 },
        'dm-03': { tasks: 1, runs: 1, passed: 0, strict_passed: 0, failed: 0, blocked: 1, duration_s: 12.4 },
      },
      results: [
        {
          run_id: 'run_01',
          instance_id: 'dm-01',
          ok: true,
          outcome: 'pass',
          passed: 3,
          total_steps: 3,
          duration_s: 40.2,
          scenario: { id: 'sc_01', name: '日常问答', category: 'chat', tags: ['core'] },
          deployment: { branch: 'release_v0.1.13', commit: '6a457d888e19' },
          scenario_source: { source: 'git', branch: 'release_v0.1.13', commit: '6a457d888e19', path: 'tests/e2e/lab' },
          checkpoints: {
            summary: { total: 2, passed: 2, failed: 0, script_total: 1, script_passed: 1, agent_total: 1, agent_passed: 1 },
            results: [
              { checkpoint_id: 'cp1', title: '发送成功', type: 'script', status: 'pass', ok: true },
              { checkpoint_id: 'cp2', title: '回复准确', type: 'agent', status: 'pass', ok: true },
            ],
          },
          evaluation: {
            score: 9.2,
            verdict: '全部满足预期',
            ai_abnormal_turns: 0,
            dimensions: { accuracy: 9.5, latency: 8.9 },
          },
          metrics: { e2e_median_ms: 4200, first_feedback_median_ms: 900 },
          uid: 'dm-01__run_01',
          artifacts: {
            central_web_url: '/runs/dm-01__run_01/web/index.html',
            central_logs_zip_url: '/api/runs/dm-01__run_01/download/logs.zip',
            proxy_web_url: '/i/dm-01/runs/run_01/web/index.html',
          },
        },
        {
          run_id: 'run_02',
          instance_id: 'dm-02',
          ok: true,
          outcome: 'fail',
          passed: 4,
          total_steps: 4,
          duration_s: 55.0,
          scenario: { id: 'sc_02', name: '文档生成', category: 'files', tags: ['doc'] },
          deployment: { branch: 'release_v0.1.13', commit: '6a457d888e19' },
          checkpoints: {
            summary: { total: 2, passed: 1, failed: 1, script_total: 1, script_passed: 1, agent_total: 1, agent_passed: 0 },
            results: [
              { checkpoint_id: 'cp1', title: '触发生成', type: 'script', status: 'pass', ok: true },
              { checkpoint_id: 'cp2', title: '文件内容完整', type: 'agent', status: 'fail', ok: false },
            ],
          },
          evaluation: {
            score: 6.3,
            verdict: '生成的 Word 缺少第二章内容，疑似 token sk-secret1234567890abcdef 泄露测试',
            ai_abnormal_turns: 1,
            dimensions: { accuracy: 6.5, latency: 7.5 },
          },
          metrics: { e2e_median_ms: 8200, first_feedback_median_ms: 1500 },
          artifacts: { proxy_web_url: '/i/dm-02/runs/run_02/web/index.html' },
        },
        {
          run_id: 'run_03',
          instance_id: 'dm-03',
          ok: false,
          outcome: 'blocked',
          blocked_reason: 'Gateway HTTP 503 with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
          passed: 0,
          total_steps: 3,
          duration_s: 12.4,
          scenario: { id: 'sc_03', name: '多轮记忆', category: 'memory', tags: [] },
          deployment: { branch: 'release_v0.1.13', commit: '6a457d888e19' },
          checkpoints: {
            summary: { total: 2, passed: 1, failed: 1 },
            results: [
              { checkpoint_id: 'cp1', title: '连接恢复', type: 'script', status: 'fail', ok: false },
              { checkpoint_id: 'cp2', title: '历史保留', type: 'agent', status: 'pass', ok: true },
            ],
          },
          evaluation: { score: null, verdict: '' },
          metrics: { e2e_median_ms: null },
          artifacts: { proxy_web_url: 'javascript:alert(1)' },
        },
      ],
    },
  }
}

const sampleRun = {
  id: 46980663459,
  run_number: 1,
  run_attempt: 1,
  event: 'workflow_dispatch',
  head_branch: 'release_v0.1.13',
  head_sha: '6a457d888e19e3bb1e279cef2a483ddc3f899f73',
  conclusion: 'failure',
  created_at: '2026-12-02T22:01:44Z',
  html_url: 'https://github.com/openJiuwen-ai/DigitalMate/actions/runs/46980663459',
}

const sampleStartup = {
  id: 'strup-001',
  status: 'ready',
  branch: 'release_v0.1.13',
  scenario_branch: 'release_v0.1.13',
  elapsed_ms: 185400,
  instances: {
    'dm-01': { status: 'ready' },
    'dm-02': { status: 'ready' },
    'dm-03': { status: 'failed' },
  },
}

test('beijingDay converts UTC ISO timestamps to Asia/Shanghai calendar dates', () => {
  assert.equal(beijingDay('2026-12-02T15:59:59Z'), '2026-12-02')
  assert.equal(beijingDay('2026-12-02T16:00:00Z'), '2026-12-03')
  assert.equal(beijingDay('not-a-date'), null)
})

test('redact scrubs secret-looking tokens and path validators prefer central paths while rejecting unsafe URLs', () => {
  assert.ok(!redact('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9').includes('eyJ'))
  assert.ok(!redact('key ghp_1234567890abcdef1234567890').includes('ghp_'))
  assert.equal(safeUid('dm-01__run_01', 'dm-01', 'run_01'), 'dm-01__run_01')
  assert.equal(safeUid('', 'dm-02', 'run_02'), 'dm-02__run_02')
  assert.equal(safeUid('../bad__run', '../bad', 'run'), '')
  assert.equal(
    safeReportPath('/i/dm-01/runs/run_01/web/index.html', 'dm-01', 'run_01', '/runs/dm-01__run_01/web/index.html'),
    '/runs/dm-01__run_01/web/index.html',
  )
  assert.equal(safeReportPath('/i/dm-01/runs/run_01/web/index.html', 'dm-01', 'run_01'), '/runs/dm-01__run_01/web/index.html')
  assert.equal(safeReportPath('/i/dm-01/runs/run_01/web/index.html', '', ''), '/i/dm-01/runs/run_01/web/index.html')
  assert.equal(safeReportPath('javascript:alert(1)', 'dm-03', 'run_03'), '/runs/dm-03__run_03/web/index.html')
  assert.equal(safeReportPath('https://evil.example/x', '../bad', 'run'), '')
  assert.equal(
    safeLogsZipPath('/api/runs/dm-01__run_01/download/logs.zip', '', 'dm-01', 'run_01'),
    '/api/runs/dm-01__run_01/download/logs.zip',
  )
  assert.equal(safeLogsZipPath('javascript:alert(1)', '', 'dm-03', 'run_03'), '/api/runs/dm-03__run_03/download/logs.zip')
  assert.equal(safeLogsZipPath('https://evil.example/x', '', '../bad', 'run'), '')
})

test('buildEntry aggregates strict pass rate, checkpoints, AI scores/dimensions, latency, and startup', () => {
  const entry = buildEntry({ job: sampleJob(), startup: sampleStartup, run: sampleRun })
  assert.equal(entry.day, '2026-12-03')
  assert.equal(entry.suite, 'ui_e2e_full.json')
  assert.equal(entry.wallDurationS, 1380)
  assert.deepEqual(entry.counts, {
    expected: 3,
    executed: 3,
    pass: 1,
    fail: 1,
    blocked: 1,
    stepOk: 2,
    passRate: 33.3,
  })
  assert.deepEqual(entry.checkpoints, {
    total: 6,
    passed: 4,
    failed: 2,
    passRate: 66.7,
    scriptTotal: 3,
    scriptPassed: 2,
    agentTotal: 3,
    agentPassed: 2,
  })
  assert.equal(entry.ai.avgScore, 7.75)
  assert.equal(entry.ai.scoredCount, 2)
  assert.equal(entry.ai.abnormalTurns, 1)
  assert.deepEqual(entry.ai.dimensions, { accuracy: 8, latency: 8.2 })
  assert.deepEqual(entry.latency, { e2eMedianMs: 6200, firstFeedbackMedianMs: 1200 })
  assert.deepEqual(entry.startup, {
    id: 'strup-001',
    status: 'ready',
    branch: 'release_v0.1.13',
    scenarioBranch: 'release_v0.1.13',
    ready: 2,
    total: 3,
    elapsedS: 185,
  })
  assert.equal(entry.cases[0].uid, 'dm-01__run_01')
  assert.equal(entry.cases[0].reportPath, '/runs/dm-01__run_01/web/index.html')
  assert.equal(entry.cases[0].logsZipPath, '/api/runs/dm-01__run_01/download/logs.zip')
  assert.equal(entry.cases[0].verdict, '')
  assert.equal(entry.cases[1].statusBadge, 'STEP_OK/CP_FAIL')
  assert.equal(entry.cases[1].reportPath, '/runs/dm-02__run_02/web/index.html')
  assert.equal(entry.cases[1].logsZipPath, '/api/runs/dm-02__run_02/download/logs.zip')
  assert.deepEqual(entry.cases[1].failedCheckpoints, ['文件内容完整'])
  assert.ok(!entry.cases[1].verdict.includes('sk-secret'))
  assert.equal(entry.cases[2].outcome, 'blocked')
  assert.ok(!entry.cases[2].blockedReason.includes('eyJ'))
  assert.equal(entry.cases[2].reportPath, '/runs/dm-03__run_03/web/index.html')
  assert.equal(entry.cases[2].logsZipPath, '/api/runs/dm-03__run_03/download/logs.zip')
})

test('merge deduplicates by runId+attempt, orders newest-first, and preserves union catalog', () => {
  const older = buildEntry({
    job: sampleJob(),
    run: { ...sampleRun, id: 1001, created_at: '2026-12-01T16:10:00Z' },
  })
  const newer = buildErrorEntry({
    run: { ...sampleRun, id: 1002, created_at: '2026-12-02T16:10:00Z', conclusion: 'failure' },
    message: 'startup failed',
  })
  const first = merge({ entry: older, previous: null })
  const second = merge({ entry: newer, previous: first })
  assert.equal(second.schema, SCHEMA)
  assert.equal(second.runs.length, 2)
  assert.equal(second.runs[0].runId, 1002)
  assert.equal(second.runs[1].runId, 1001)
  assert.deepEqual(second.catalog.map((c) => c.id), ['sc_01', 'sc_02', 'sc_03'])

  // Re-merging run 1002 with real data replaces the earlier error entry.
  const fixed = buildEntry({
    job: sampleJob(),
    run: { ...sampleRun, id: 1002, created_at: '2026-12-02T16:10:00Z' },
  })
  const third = merge({ entry: fixed, previous: second })
  assert.equal(third.runs.length, 2)
  assert.equal(third.runs[0].counts.executed, 3)
})
