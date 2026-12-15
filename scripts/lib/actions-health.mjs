/**
 * GitHub Actions health rules — pure, no I/O.
 *
 * Issue #148: Actions stopped advancing. Runs stayed `queued` for days, pushes
 * to `main` produced no run at all, and because the Pages site is built by a
 * workflow (`build_type: workflow`) there was no other way to publish, so the
 * site silently went stale.
 *
 * `scripts/actions-health.mjs` fetches the GitHub API and hands the raw
 * payloads to the functions below; keeping the rules pure makes them testable
 * without network access.
 */

/** Run statuses that mean "accepted by Actions but never started". */
export const NOT_STARTED_STATUSES = Object.freeze([
  'queued',
  'pending',
  'waiting',
  'requested',
])

export const DEFAULT_THRESHOLDS = Object.freeze({
  /** A run that has not started after this long is considered stuck. */
  queuedMinutes: 30,
  /** A push gets this long to show up as a workflow run. */
  headGraceMinutes: 15,
  /** The site counts as stale after this long without a successful deploy. */
  deployStaleHours: 3,
})

const MINUTE_MS = 60 * 1000
const SKIP_CI = /\[(?:skip ci|ci skip|no ci)\]/i

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.valueOf()) ? null : value
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? null : date
}

/** Whole minutes from `value` to `now`; never negative, null when unparseable. */
export function ageInMinutes(now, value) {
  const from = toDate(value)
  const to = toDate(now)
  if (!from || !to) return null
  return Math.max(0, Math.floor((to.valueOf() - from.valueOf()) / MINUTE_MS))
}

/** `95` → `1 h 35 min`, `2880` → `2 d 0 h`. */
export function formatAge(minutes) {
  if (minutes === null || minutes === undefined) return 'unknown'
  const total = Math.max(0, Math.floor(minutes))
  if (total < 60) return `${total} min`
  if (total < 24 * 60) return `${Math.floor(total / 60)} h ${total % 60} min`
  return `${Math.floor(total / (24 * 60))} d ${Math.floor((total % (24 * 60)) / 60)} h`
}

export function isNotStarted(run) {
  return NOT_STARTED_STATUSES.includes(run?.status)
}

export function isSkippedCommit(message) {
  return typeof message === 'string' && SKIP_CI.test(message)
}

/** GitHub run payload → the fields the report needs. */
export function normalizeRun(run, now) {
  if (!run || typeof run !== 'object') return null
  const createdAt = toDate(run.created_at)
  return {
    id: typeof run.id === 'number' ? run.id : null,
    name: String(run.name ?? '(unnamed workflow)'),
    event: run.event ?? null,
    status: run.status ?? null,
    conclusion: run.conclusion ?? null,
    createdAt: createdAt ? createdAt.toISOString() : null,
    ageMinutes: createdAt ? ageInMinutes(now, createdAt) : null,
    headSha: run.head_sha ?? null,
    branch: run.head_branch ?? null,
    url: run.html_url ?? null,
  }
}

function byCreatedDesc(a, b) {
  const left = a.createdAt ?? ''
  const right = b.createdAt ?? ''
  if (left === right) return 0
  return left > right ? -1 : 1
}

function byCreatedAsc(a, b) {
  return byCreatedDesc(b, a)
}

/** Runs that never started and have been waiting longer than the threshold. */
export function findStuckRuns(
  runs,
  now,
  queuedMinutes = DEFAULT_THRESHOLDS.queuedMinutes
) {
  return (Array.isArray(runs) ? runs : [])
    .filter((run) => isNotStarted(run))
    .map((run) => normalizeRun(run, now))
    .filter(
      (run) => run && run.ageMinutes !== null && run.ageMinutes >= queuedMinutes
    )
    .sort(byCreatedAsc)
}

/** Latest completed run with a `success` conclusion. */
export function lastSuccessfulRun(runs, now) {
  return (Array.isArray(runs) ? runs : [])
    .filter((run) => run?.status === 'completed' && run?.conclusion === 'success')
    .map((run) => normalizeRun(run, now))
    .filter((run) => run && run.createdAt)
    .sort(byCreatedDesc)[0] ?? null
}

/**
 * Does the head commit of the watched branch have a workflow run?
 *
 * States: `covered` (a run exists), `skipped` (commit carries a skip-ci
 * marker), `grace` (too early to tell), `missing` (no run after the grace
 * period — pushes are not triggering workflows), `unknown` (no head data).
 */
export function findHeadRunGap({
  head,
  runs = [],
  now,
  graceMinutes = DEFAULT_THRESHOLDS.headGraceMinutes,
}) {
  const sha = typeof head?.sha === 'string' ? head.sha : null
  if (!sha) {
    return { state: 'unknown', ageMinutes: null, runCount: 0, latestRun: null }
  }
  const ageMinutes = ageInMinutes(now, head.committedAt)
  const matching = (Array.isArray(runs) ? runs : []).filter(
    (run) => run?.head_sha === sha
  )
  const latestRun =
    matching
      .map((run) => normalizeRun(run, now))
      .filter(Boolean)
      .sort(byCreatedDesc)[0] ?? null

  if (matching.length > 0) {
    return { state: 'covered', ageMinutes, runCount: matching.length, latestRun }
  }
  if (isSkippedCommit(head.message)) {
    return { state: 'skipped', ageMinutes, runCount: 0, latestRun: null }
  }
  if (ageMinutes === null) {
    return { state: 'unknown', ageMinutes: null, runCount: 0, latestRun: null }
  }
  if (ageMinutes < graceMinutes) {
    return { state: 'grace', ageMinutes, runCount: 0, latestRun: null }
  }
  return { state: 'missing', ageMinutes, runCount: 0, latestRun: null }
}

/**
 * Is the publishing pipeline still moving? A deploy that is queued or in
 * progress counts as moving, unless it has been waiting longer than
 * `queuedMinutes` — the same runs `findStuckRuns` reports as stuck.
 */
export function evaluateDeployFreshness({
  deployRuns = [],
  now,
  staleHours = DEFAULT_THRESHOLDS.deployStaleHours,
  queuedMinutes = DEFAULT_THRESHOLDS.queuedMinutes,
}) {
  const runs = Array.isArray(deployRuns) ? deployRuns : []
  const lastSuccess = lastSuccessfulRun(runs, now)
  const pendingRun =
    runs
      .filter(
        (run) =>
          run?.status === 'in_progress' ||
          (isNotStarted(run) &&
            (ageInMinutes(now, run.created_at) ?? Infinity) < queuedMinutes)
      )
      .map((run) => normalizeRun(run, now))
      .filter((run) => run && run.createdAt)
      .sort(byCreatedDesc)[0] ?? null

  const staleMinutes = staleHours * 60
  if (lastSuccess && lastSuccess.ageMinutes < staleMinutes) {
    return {
      status: 'pass',
      message: `last successful deploy ${formatAge(lastSuccess.ageMinutes)} ago`,
      lastSuccess,
      pendingRun,
    }
  }
  const inFlight =
    pendingRun && (!lastSuccess || pendingRun.createdAt > lastSuccess.createdAt)
  if (inFlight) {
    const success = lastSuccess
      ? `last success ${formatAge(lastSuccess.ageMinutes)} ago`
      : 'no success in the recent history'
    return {
      status: 'pass',
      message: `deploy run ${pendingRun.id} is ${pendingRun.status} (${success})`,
      lastSuccess,
      pendingRun,
    }
  }
  if (!lastSuccess) {
    return {
      status: 'unknown',
      message: 'no successful deploy in the recent run history',
      lastSuccess: null,
      pendingRun,
    }
  }
  return {
    status: 'fail',
    message: `last successful deploy ${formatAge(lastSuccess.ageMinutes)} ago (limit ${staleHours} h)`,
    lastSuccess,
    pendingRun,
  }
}

/**
 * What visitors actually get. `site` is the probe result of the live
 * `boards/boards.json`: `{ url, generatedAt }`, `{ url, error }` or null.
 */
export function evaluateLiveSite({
  site,
  now,
  staleHours = DEFAULT_THRESHOLDS.deployStaleHours,
}) {
  if (!site) {
    return { status: 'unknown', message: 'live site not probed', site: null }
  }
  if (site.error) {
    return {
      status: 'unknown',
      message: `live site not readable: ${site.error}`,
      site,
    }
  }
  const ageMinutes = ageInMinutes(now, site.generatedAt)
  if (ageMinutes === null) {
    return {
      status: 'unknown',
      message: 'live site has no generation timestamp',
      site,
    }
  }
  const stale = ageMinutes >= staleHours * 60
  return {
    status: stale ? 'fail' : 'pass',
    message: `live site generated ${formatAge(ageMinutes)} ago`,
    site: { url: site.url ?? null, generatedAt: site.generatedAt, ageMinutes },
  }
}

/** Pages build mode decides whether a branch fallback exists at all. */
export function describePagesSource(pages) {
  if (!pages || typeof pages !== 'object') {
    return {
      buildType: null,
      branch: null,
      url: null,
      fallbackActive: false,
      message: 'GitHub Pages is not enabled for this repository',
    }
  }
  const buildType = pages.build_type ?? null
  const branch = pages.source?.branch ?? null
  const url = pages.html_url ?? null
  if (buildType === 'legacy') {
    return {
      buildType,
      branch,
      url,
      fallbackActive: true,
      message: `branch build from ${branch ?? '(unknown branch)'} — fallback path is active`,
    }
  }
  return {
    buildType,
    branch,
    url,
    fallbackActive: false,
    message:
      'workflow build — no branch fallback; publish with scripts/publish-fallback.mjs during an outage',
  }
}

function headCheck(head, gap, branch, limits) {
  const label = head?.sha ? `${branch}@${head.sha.slice(0, 7)}` : branch
  switch (gap.state) {
    case 'covered':
      return {
        status: 'pass',
        message: `${label} has ${gap.runCount} run(s); latest is ${gap.latestRun?.status ?? 'unknown'}`,
      }
    case 'skipped':
      return { status: 'pass', message: `${label} carries a skip-ci marker` }
    case 'grace':
      return {
        status: 'pass',
        message: `${label} was pushed ${formatAge(gap.ageMinutes)} ago; waiting for its run`,
      }
    case 'missing':
      return {
        status: 'fail',
        message: `${label} has no workflow run ${formatAge(gap.ageMinutes)} after the commit (grace ${limits.headGraceMinutes} min)`,
      }
    default:
      return {
        status: 'unknown',
        message: `cannot read the head commit of ${branch}`,
      }
  }
}

/**
 * Combine the raw payloads into one report.
 *
 * `status` is `stalled` when Actions itself stopped advancing (a critical
 * check failed), `degraded` when only the site is stale, `ok` otherwise.
 */
export function analyzeActionsHealth(input = {}) {
  const {
    repository = null,
    branch = 'main',
    deployWorkflow = 'deploy.yml',
    now = new Date(),
    thresholds = {},
    notStartedRuns = [],
    headRuns = [],
    deployRuns = [],
    head = null,
    pages = null,
    site = null,
  } = input

  const limits = { ...DEFAULT_THRESHOLDS, ...thresholds }
  const checkedAt = (toDate(now) ?? new Date()).toISOString()

  const stuckRuns = findStuckRuns(notStartedRuns, now, limits.queuedMinutes)
  const headGap = findHeadRunGap({
    head,
    runs: headRuns,
    now,
    graceMinutes: limits.headGraceMinutes,
  })
  const deploy = evaluateDeployFreshness({
    deployRuns,
    now,
    staleHours: limits.deployStaleHours,
    queuedMinutes: limits.queuedMinutes,
  })
  const liveSite = evaluateLiveSite({
    site,
    now,
    staleHours: limits.deployStaleHours,
  })
  const pagesSource = describePagesSource(pages)

  const checks = [
    {
      id: 'queued-runs',
      title: 'queued runs',
      severity: 'critical',
      ...(stuckRuns.length > 0
        ? {
            status: 'fail',
            message: `${stuckRuns.length} run(s) have not started for more than ${limits.queuedMinutes} min (oldest ${formatAge(stuckRuns[0].ageMinutes)})`,
          }
        : {
            status: 'pass',
            message: `no run has been waiting longer than ${limits.queuedMinutes} min`,
          }),
    },
    {
      id: 'head-run',
      title: 'head commit run',
      severity: 'critical',
      ...headCheck(head, headGap, branch, limits),
    },
    {
      id: 'deploy-freshness',
      title: 'deploy freshness',
      severity: 'warning',
      status: deploy.status,
      message: deploy.message,
    },
    {
      id: 'live-site',
      title: 'live site',
      severity: 'warning',
      status: liveSite.status,
      message: liveSite.message,
    },
    {
      id: 'pages-source',
      title: 'pages source',
      severity: 'info',
      status: 'pass',
      message: pagesSource.message,
    },
  ]

  const failed = checks.filter((check) => check.status === 'fail')
  const status = failed.some((check) => check.severity === 'critical')
    ? 'stalled'
    : failed.length > 0
      ? 'degraded'
      : 'ok'

  return {
    schema: 'dashboard/actions-health@1',
    checkedAt,
    repository,
    branch,
    deployWorkflow,
    status,
    thresholds: limits,
    checks,
    stuckRuns,
    head: head
      ? {
          sha: head.sha ?? null,
          committedAt: head.committedAt ?? null,
          message: head.message ?? null,
          state: headGap.state,
          ageMinutes: headGap.ageMinutes,
          runCount: headGap.runCount,
        }
      : null,
    lastSuccessfulDeploy: deploy.lastSuccess,
    pendingDeploy: deploy.pendingRun,
    pages: pagesSource,
    site: liveSite.site,
  }
}

const STATUS_LABEL = { pass: 'PASS', fail: 'FAIL', unknown: 'UNKNOWN' }

/** Human-readable report for the CLI, the job summary and the tracking issue. */
export function formatHealthReport(report) {
  const lines = [
    `Actions health: ${String(report.status).toUpperCase()}  ${report.repository ?? ''} (${report.branch})`,
    `checked at ${report.checkedAt}`,
    '',
  ]
  for (const check of report.checks) {
    lines.push(
      `[${STATUS_LABEL[check.status] ?? check.status}] ${check.title}: ${check.message}`
    )
  }

  if (report.stuckRuns.length > 0) {
    lines.push('', 'stuck runs (oldest first):')
    for (const run of report.stuckRuns.slice(0, 10)) {
      lines.push(
        `  ${run.createdAt}  ${run.name}  ${run.status}  ${formatAge(run.ageMinutes)}  ${run.url ?? ''}`.trimEnd()
      )
    }
    if (report.stuckRuns.length > 10) {
      lines.push(`  ... ${report.stuckRuns.length - 10} more`)
    }
  }

  if (report.status !== 'ok') {
    lines.push(
      '',
      'next steps:',
      '  1. publish without Actions:    npm run publish:fallback -- --switch-pages',
      '  2. once Actions is restored:   npm run health:actions -- --recover',
      '  runbook: docs/actions-outage-runbook.md'
    )
  }
  return lines.join('\n')
}

/**
 * What `--recover` would do: cancel the stuck runs, then dispatch one fresh
 * deploy when the site is stale or the head commit never got a run.
 */
export function planRecovery(report) {
  const cancel = (report?.stuckRuns ?? [])
    .filter((run) => run.id !== null)
    .map((run) => ({ id: run.id, name: run.name, url: run.url }))
  const headMissing = report?.head?.state === 'missing'
  const deployStale =
    report?.checks?.find((check) => check.id === 'deploy-freshness')?.status ===
    'fail'
  const dispatch =
    headMissing || deployStale
      ? { workflow: report.deployWorkflow, ref: report.branch }
      : null
  return { cancel, dispatch }
}
