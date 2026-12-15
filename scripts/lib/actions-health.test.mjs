import assert from 'node:assert/strict'
import test from 'node:test'

import {
  analyzeActionsHealth,
  describePagesSource,
  evaluateDeployFreshness,
  findHeadRunGap,
  findStuckRuns,
  formatAge,
  formatHealthReport,
  lastSuccessfulRun,
  planRecovery,
} from './actions-health.mjs'

const NOW = new Date('2026-12-15T07:00:00Z')
const minutesAgo = (minutes) =>
  new Date(NOW.valueOf() - minutes * 60 * 1000).toISOString()

function run(overrides = {}) {
  return {
    id: 1,
    name: 'Deploy to GitHub Pages',
    event: 'schedule',
    status: 'queued',
    conclusion: null,
    created_at: minutesAgo(5),
    head_sha: '2d088208',
    head_branch: 'main',
    html_url: 'https://github.com/acme/dashboard/actions/runs/1',
    ...overrides,
  }
}

const HEAD = {
  sha: '6982f13ff347d3050012af05975ff79b708859c2',
  committedAt: '2026-12-15T03:05:00Z',
  message: 'Merge pull request #147 from acme/fix-test7',
}

/** The state of issue #148: six queued runs, no run for HEAD, stale site. */
function incident() {
  return {
    repository: 'agent-CI-Infra/dashboard',
    branch: 'main',
    deployWorkflow: 'deploy.yml',
    now: NOW,
    notStartedRuns: [
      run({ id: 49345911510, name: 'Collect DigitalMate test-7 metrics', created_at: '2026-12-14T17:18:04Z' }),
      run({ id: 49432563776, created_at: '2026-12-15T00:49:02Z' }),
      run({ id: 49400000001, created_at: '2026-12-14T16:01:48Z' }),
      run({ id: 49400000002, created_at: '2026-12-14T13:03:21Z' }),
      run({ id: 49400000003, created_at: '2026-12-14T10:02:05Z' }),
      run({ id: 49300000000, name: 'Collect DigitalMate cloud request metrics', created_at: '2026-12-13T12:18:23Z' }),
    ],
    headRuns: [],
    deployRuns: [
      run({ id: 49432563776, created_at: '2026-12-15T00:49:02Z' }),
      run({
        id: 49100000000,
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-12T05:02:00Z',
        updated_at: '2026-12-12T05:08:00Z',
      }),
    ],
    head: HEAD,
    pages: {
      build_type: 'workflow',
      source: { branch: 'main', path: '/' },
      html_url: 'https://agent-ci-infra.github.io/dashboard/',
    },
    site: {
      url: 'https://agent-ci-infra.github.io/dashboard/',
      generatedAt: '2026-12-12T05:01:30Z',
    },
  }
}

function healthy() {
  return {
    repository: 'agent-CI-Infra/dashboard',
    now: NOW,
    notStartedRuns: [run({ id: 10, created_at: minutesAgo(2) })],
    headRuns: [run({ id: 11, status: 'in_progress', created_at: minutesAgo(4), head_sha: HEAD.sha })],
    deployRuns: [
      run({ id: 11, status: 'in_progress', created_at: minutesAgo(4), head_sha: HEAD.sha }),
      run({ id: 9, status: 'completed', conclusion: 'success', created_at: minutesAgo(64) }),
    ],
    head: { ...HEAD, committedAt: minutesAgo(4) },
    pages: { build_type: 'workflow', source: { branch: 'main', path: '/' } },
    site: { url: 'https://agent-ci-infra.github.io/dashboard/', generatedAt: minutesAgo(63) },
  }
}

function check(report, id) {
  return report.checks.find((entry) => entry.id === id)
}

test('formats ages for the report', () => {
  assert.equal(formatAge(0), '0 min')
  assert.equal(formatAge(59), '59 min')
  assert.equal(formatAge(95), '1 h 35 min')
  assert.equal(formatAge(2880), '2 d 0 h')
  assert.equal(formatAge(null), 'unknown')
})

test('finds runs that never started, oldest first', () => {
  const runs = [
    run({ id: 1, status: 'queued', created_at: minutesAgo(29) }),
    run({ id: 2, status: 'pending', created_at: minutesAgo(120) }),
    run({ id: 3, status: 'waiting', created_at: minutesAgo(45) }),
    run({ id: 4, status: 'requested', created_at: minutesAgo(30) }),
    run({ id: 5, status: 'in_progress', created_at: minutesAgo(600) }),
    run({ id: 6, status: 'completed', conclusion: 'success', created_at: minutesAgo(600) }),
  ]
  assert.deepEqual(
    findStuckRuns(runs, NOW).map((entry) => entry.id),
    [2, 3, 4]
  )
  assert.equal(findStuckRuns(runs, NOW, 121).length, 0)
  assert.deepEqual(findStuckRuns(undefined, NOW), [])
})

test('ignores runs without a usable creation time', () => {
  const runs = [run({ id: 1, created_at: 'not-a-date' }), { id: 2, status: 'queued' }]
  assert.deepEqual(findStuckRuns(runs, NOW), [])
})

test('picks the latest successful run', () => {
  const runs = [
    run({ id: 1, status: 'completed', conclusion: 'success', created_at: minutesAgo(500) }),
    run({ id: 2, status: 'completed', conclusion: 'failure', created_at: minutesAgo(100) }),
    run({ id: 3, status: 'completed', conclusion: 'success', created_at: minutesAgo(200) }),
    run({ id: 4, status: 'in_progress', created_at: minutesAgo(10) }),
  ]
  assert.equal(lastSuccessfulRun(runs, NOW).id, 3)
  assert.equal(lastSuccessfulRun([], NOW), null)
})

test('classifies the head commit run gap', () => {
  const covered = findHeadRunGap({
    head: HEAD,
    runs: [run({ head_sha: HEAD.sha })],
    now: NOW,
  })
  assert.equal(covered.state, 'covered')
  assert.equal(covered.runCount, 1)

  const missing = findHeadRunGap({ head: HEAD, runs: [], now: NOW })
  assert.equal(missing.state, 'missing')
  assert.equal(missing.ageMinutes, 235)

  const grace = findHeadRunGap({
    head: { ...HEAD, committedAt: minutesAgo(5) },
    runs: [],
    now: NOW,
  })
  assert.equal(grace.state, 'grace')

  const skipped = findHeadRunGap({
    head: { ...HEAD, message: 'chore(data): refresh community metrics [skip ci]' },
    runs: [],
    now: NOW,
  })
  assert.equal(skipped.state, 'skipped')

  assert.equal(findHeadRunGap({ head: null, runs: [], now: NOW }).state, 'unknown')
})

test('a deploy that is queued or in progress still counts as moving', () => {
  const stale = evaluateDeployFreshness({
    deployRuns: [
      run({ id: 1, status: 'completed', conclusion: 'success', created_at: minutesAgo(600) }),
    ],
    now: NOW,
  })
  assert.equal(stale.status, 'fail')

  const inFlight = evaluateDeployFreshness({
    deployRuns: [
      run({ id: 2, status: 'in_progress', created_at: minutesAgo(20) }),
      run({ id: 1, status: 'completed', conclusion: 'success', created_at: minutesAgo(600) }),
    ],
    now: NOW,
  })
  assert.equal(inFlight.status, 'pass')
  assert.equal(inFlight.pendingRun.id, 2)

  const olderPending = evaluateDeployFreshness({
    deployRuns: [
      run({ id: 3, status: 'queued', created_at: minutesAgo(700) }),
      run({ id: 1, status: 'completed', conclusion: 'success', created_at: minutesAgo(600) }),
    ],
    now: NOW,
  })
  assert.equal(olderPending.status, 'fail')

  const stuckPending = evaluateDeployFreshness({
    deployRuns: [
      run({ id: 4, status: 'queued', created_at: minutesAgo(370) }),
      run({ id: 1, status: 'completed', conclusion: 'success', created_at: minutesAgo(600) }),
    ],
    now: NOW,
  })
  assert.equal(stuckPending.status, 'fail')

  assert.equal(evaluateDeployFreshness({ deployRuns: [], now: NOW }).status, 'unknown')
})

test('describes the Pages build mode', () => {
  assert.equal(describePagesSource(null).fallbackActive, false)
  const workflow = describePagesSource({ build_type: 'workflow', source: { branch: 'main' } })
  assert.equal(workflow.fallbackActive, false)
  assert.match(workflow.message, /publish-fallback/)
  const legacy = describePagesSource({ build_type: 'legacy', source: { branch: 'gh-pages' } })
  assert.equal(legacy.fallbackActive, true)
  assert.equal(legacy.branch, 'gh-pages')
})

test('reports the incident of issue #148 as stalled', () => {
  const report = analyzeActionsHealth(incident())
  assert.equal(report.status, 'stalled')
  assert.equal(check(report, 'queued-runs').status, 'fail')
  assert.equal(check(report, 'head-run').status, 'fail')
  assert.equal(check(report, 'deploy-freshness').status, 'fail')
  assert.equal(check(report, 'live-site').status, 'fail')
  assert.equal(check(report, 'pages-source').status, 'pass')
  assert.equal(report.stuckRuns.length, 6)
  assert.equal(report.stuckRuns[0].id, 49300000000)
  assert.equal(report.head.state, 'missing')
  assert.equal(report.lastSuccessfulDeploy.id, 49100000000)
  assert.equal(report.pages.fallbackActive, false)

  const plan = planRecovery(report)
  assert.deepEqual(
    plan.cancel.map((entry) => entry.id),
    [49300000000, 49400000003, 49400000002, 49400000001, 49345911510, 49432563776]
  )
  assert.deepEqual(plan.dispatch, { workflow: 'deploy.yml', ref: 'main' })

  const text = formatHealthReport(report)
  assert.match(text, /Actions health: STALLED/)
  assert.match(text, /stuck runs \(oldest first\)/)
  assert.match(text, /Collect DigitalMate test-7 metrics/)
  assert.match(text, /publish:fallback/)
})

test('reports a healthy repository as ok with nothing to recover', () => {
  const report = analyzeActionsHealth(healthy())
  assert.equal(report.status, 'ok')
  assert.ok(report.checks.every((entry) => entry.status === 'pass'))
  const plan = planRecovery(report)
  assert.deepEqual(plan.cancel, [])
  assert.equal(plan.dispatch, null)
  assert.doesNotMatch(formatHealthReport(report), /next steps/)
})

test('a stale site without stuck runs is degraded, not stalled', () => {
  const input = healthy()
  input.deployRuns = [
    run({ id: 9, status: 'completed', conclusion: 'failure', created_at: minutesAgo(30) }),
    run({ id: 8, status: 'completed', conclusion: 'success', created_at: minutesAgo(600) }),
  ]
  input.site = { url: 'https://example.test/', generatedAt: minutesAgo(600) }
  const report = analyzeActionsHealth(input)
  assert.equal(report.status, 'degraded')
  assert.equal(check(report, 'queued-runs').status, 'pass')
  assert.equal(check(report, 'head-run').status, 'pass')
  assert.equal(check(report, 'deploy-freshness').status, 'fail')
  assert.equal(check(report, 'live-site').status, 'fail')
  assert.deepEqual(planRecovery(report).dispatch, { workflow: 'deploy.yml', ref: 'main' })
})

test('honours threshold overrides', () => {
  const report = analyzeActionsHealth({
    ...incident(),
    thresholds: { queuedMinutes: 5000, headGraceMinutes: 1000, deployStaleHours: 200 },
  })
  assert.equal(report.status, 'ok')
  assert.equal(report.stuckRuns.length, 0)
})

test('an unreadable live site is unknown, not a failure', () => {
  const input = healthy()
  input.site = { url: 'https://example.test/', error: 'HTTP 503' }
  const report = analyzeActionsHealth(input)
  assert.equal(check(report, 'live-site').status, 'unknown')
  assert.equal(report.status, 'ok')

  const missing = analyzeActionsHealth({ ...healthy(), site: null })
  assert.equal(check(missing, 'live-site').status, 'unknown')
  assert.equal(missing.site, null)
})
