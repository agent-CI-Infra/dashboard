#!/usr/bin/env node
/**
 * GitHub Actions health check and recovery (issue #148).
 *
 * Detects the failure mode where Actions stops advancing: runs stay `queued`,
 * pushes stop producing runs, and the workflow-built Pages site goes stale
 * without anyone noticing. `--recover` clears the stuck runs and dispatches a
 * fresh deploy once Actions is available again.
 *
 * This script only talks to the GitHub API, so it works from a workstation
 * (or any other repository's runner) while this repository's queue is stuck.
 *
 * Usage:
 *   node scripts/actions-health.mjs                 # human-readable report
 *   node scripts/actions-health.mjs --json          # machine-readable report
 *   node scripts/actions-health.mjs --recover       # cancel stuck runs + dispatch a deploy
 *
 * Environment:
 *   GITHUB_TOKEN / GH_TOKEN  `actions: read`; `--recover` needs `actions: write`
 *   GITHUB_REPOSITORY        default owner/name
 *   GITHUB_API_URL           API base for GitHub Enterprise (default https://api.github.com)
 *
 * Exit codes: 0 healthy, 1 degraded or stalled, 2 usage or API error.
 */

import {
  NOT_STARTED_STATUSES,
  analyzeActionsHealth,
  formatHealthReport,
  planRecovery,
} from './lib/actions-health.mjs'
import { parseArgs } from './lib/cli-args.mjs'
import { GitHubClient } from './lib/github.mjs'

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/
const WORKFLOW_FILE = /^[\w.-]+$/

const USAGE = `Usage: node scripts/actions-health.mjs [options]

Options:
  --repo <owner/name>        repository to check (default: $GITHUB_REPOSITORY)
  --branch <name>            branch whose pushes must produce runs (default: main)
  --deploy-workflow <file>   workflow that publishes the site (default: deploy.yml)
  --queued-minutes <n>       a run waiting longer than this is stuck (default: 30)
  --head-grace-minutes <n>   time a push gets to show up as a run (default: 15)
  --deploy-stale-hours <n>   site is stale after this long without a deploy (default: 3)
  --json                     print the report as JSON
  --recover                  cancel stuck runs, then dispatch one fresh deploy
  --help                     show this help

Environment: GITHUB_TOKEN (or GH_TOKEN), GITHUB_REPOSITORY, GITHUB_API_URL
Exit codes: 0 healthy, 1 degraded or stalled, 2 usage or API error`

async function listRuns(client, path) {
  const data = await client.getJson(path)
  return Array.isArray(data?.workflow_runs) ? data.workflow_runs : []
}

/** Every run GitHub accepted but never started, whatever the status label. */
async function fetchNotStartedRuns(client, base) {
  const batches = await Promise.all(
    NOT_STARTED_STATUSES.map((status) =>
      listRuns(client, `${base}/actions/runs?status=${status}&per_page=100`)
    )
  )
  const seen = new Set()
  const runs = []
  for (const run of batches.flat()) {
    const key = run?.id ?? run
    if (seen.has(key)) continue
    seen.add(key)
    runs.push(run)
  }
  return runs
}

async function fetchHead(client, base, branch) {
  const data = await client.getJson(`${base}/commits/${encodeURIComponent(branch)}`)
  if (!data?.sha) return null
  const commit = data.commit ?? {}
  return {
    sha: data.sha,
    committedAt: commit.committer?.date ?? commit.author?.date ?? null,
    message:
      typeof commit.message === 'string' ? commit.message.split('\n')[0] : null,
  }
}

async function fetchDeployRuns(client, base, workflow) {
  const data = await client.getJson(
    `${base}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=30`,
    { allow404: true }
  )
  if (data === null) {
    console.error(`warning: workflow ${workflow} not found on the default branch`)
    return []
  }
  return Array.isArray(data?.workflow_runs) ? data.workflow_runs : []
}

/**
 * Read the live `boards/boards.json`; its `generated_at` is the time of the
 * deployment visitors currently see. Best effort — never throws.
 */
async function probeLiveSite(pages) {
  const base = typeof pages?.html_url === 'string' ? pages.html_url : null
  if (!base) return null
  const url = `${base.replace(/\/+$/, '')}/boards/boards.json?ts=${Date.now()}`
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return { url: base, error: `HTTP ${res.status}` }
    const data = await res.json()
    return {
      url: base,
      generatedAt:
        typeof data?.generated_at === 'string' ? data.generated_at : null,
    }
  } catch (error) {
    return { url: base, error: error?.message ?? String(error) }
  }
}

async function recover(client, base, report) {
  const plan = planRecovery(report)
  const cancelled = []
  const cancelFailed = []
  for (const run of plan.cancel) {
    try {
      await client.request(`${base}/actions/runs/${run.id}/cancel`, {
        method: 'POST',
      })
      cancelled.push(run)
    } catch (error) {
      cancelFailed.push({ ...run, error: error.message })
    }
  }

  let dispatched = null
  let dispatchError = null
  if (plan.dispatch) {
    try {
      await client.request(
        `${base}/actions/workflows/${encodeURIComponent(plan.dispatch.workflow)}/dispatches`,
        { method: 'POST', body: { ref: plan.dispatch.ref } }
      )
      dispatched = plan.dispatch
    } catch (error) {
      dispatchError = error.message
    }
  }
  return { cancelled, cancelFailed, dispatched, dispatchError }
}

function formatRecovery(recovery) {
  const lines = ['', 'recovery:']
  if (recovery.cancelled.length === 0 && recovery.cancelFailed.length === 0) {
    lines.push('  no stuck run to cancel')
  }
  if (recovery.cancelled.length > 0) {
    lines.push(`  cancelled ${recovery.cancelled.length} stuck run(s)`)
  }
  for (const run of recovery.cancelFailed) {
    lines.push(`  could not cancel ${run.id} (${run.name}): ${run.error}`)
  }
  if (recovery.dispatched) {
    lines.push(
      `  dispatched ${recovery.dispatched.workflow} on ${recovery.dispatched.ref}`
    )
  } else if (recovery.dispatchError) {
    lines.push(`  could not dispatch a deploy: ${recovery.dispatchError}`)
  } else {
    lines.push('  no deploy dispatch needed')
  }
  lines.push('  re-run the check in a few minutes to confirm')
  return lines.join('\n')
}

async function main() {
  const options = parseArgs(process.argv.slice(2), {
    '--repo': 'value',
    '--branch': 'value',
    '--deploy-workflow': 'value',
    '--queued-minutes': 'number',
    '--head-grace-minutes': 'number',
    '--deploy-stale-hours': 'number',
    '--json': 'flag',
    '--recover': 'flag',
    '--help': 'flag',
  })
  if (options.help) {
    console.log(USAGE)
    return 0
  }

  const repository = options.repo ?? process.env.GITHUB_REPOSITORY ?? ''
  const branch = options.branch ?? 'main'
  const deployWorkflow = options.deployWorkflow ?? 'deploy.yml'
  if (!REPOSITORY.test(repository)) {
    console.error('error: --repo owner/name is required (or set GITHUB_REPOSITORY)')
    return 2
  }
  if (!WORKFLOW_FILE.test(deployWorkflow)) {
    console.error(`error: --deploy-workflow must be a workflow file name, got ${deployWorkflow}`)
    return 2
  }

  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
  if (!token) {
    console.error(
      'warning: no GITHUB_TOKEN; unauthenticated API calls are rate limited and --recover cannot work'
    )
  }
  if (options.recover && !token) {
    console.error('error: --recover needs GITHUB_TOKEN with actions: write')
    return 2
  }

  const client = new GitHubClient({
    token,
    apiBase: process.env.GITHUB_API_URL || undefined,
    userAgent: 'dashboard-actions-health',
    log: (message) => console.error(message),
  })

  const base = `/repos/${repository}`
  const now = new Date()
  const head = await fetchHead(client, base, branch)
  const [notStartedRuns, headRuns, deployRuns, pages] = await Promise.all([
    fetchNotStartedRuns(client, base),
    head
      ? listRuns(client, `${base}/actions/runs?head_sha=${head.sha}&per_page=20`)
      : Promise.resolve([]),
    fetchDeployRuns(client, base, deployWorkflow),
    client.getJson(`${base}/pages`, { allow404: true }),
  ])
  const site = await probeLiveSite(pages)

  const thresholds = {}
  if (options.queuedMinutes !== undefined) thresholds.queuedMinutes = options.queuedMinutes
  if (options.headGraceMinutes !== undefined) thresholds.headGraceMinutes = options.headGraceMinutes
  if (options.deployStaleHours !== undefined) thresholds.deployStaleHours = options.deployStaleHours

  const report = analyzeActionsHealth({
    repository,
    branch,
    deployWorkflow,
    now,
    thresholds,
    notStartedRuns,
    headRuns,
    deployRuns,
    head,
    pages,
    site,
  })

  const recovery = options.recover ? await recover(client, base, report) : null

  if (options.json) {
    console.log(JSON.stringify(recovery ? { ...report, recovery } : report, null, 2))
  } else {
    console.log(formatHealthReport(report))
    if (recovery) console.log(formatRecovery(recovery))
  }
  return report.status === 'ok' ? 0 : 1
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(`error: ${error?.message ?? error}`)
  process.exitCode = 2
}
