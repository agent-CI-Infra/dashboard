#!/usr/bin/env node
/**
 * Merge one DigitalMate `ui-e2e-full-nightly.yml` run (`ui-e2e-summary.json` +
 * optional `startup-summary.json` + GitHub Actions run metadata) into the
 * board's `site/data/ui-e2e-full/history.json`.
 *
 * Output schema: `digitalmate/ui-e2e-full-history@1` (newest first, up to 90
 * runs retained, deduplicated by GitHub run id + attempt).
 *
 * Privacy / safety contract:
 *   - Never publishes tokens, credentials, or raw execution logs.
 *   - Only keeps structured counts, scores, durations, checkpoint summaries,
 *     redacted verdict/blocked snippets, and validated Control Plane report paths.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SCHEMA = 'digitalmate/ui-e2e-full-history@1'
export const REPOSITORY = 'openJiuwen-ai/DigitalMate'
export const DEFAULT_CONTROL_PLANE_URL = 'https://dm-eval.llmbots.co'
export const MAX_RUNS = 90
const TIME_ZONE = 'Asia/Shanghai'

const SECRET_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/gi
const SAFE_ID_RE = /^(?!.*\.\.)[A-Za-z0-9._-]+$/
const SAFE_UID_RE = /^(?!.*\.\.)[A-Za-z0-9._-]+__[A-Za-z0-9._-]+$/
const SAFE_CENTRAL_REPORT_PATH_RE = /^(?!.*\.\.)\/runs\/[A-Za-z0-9._-]+__[A-Za-z0-9._-]+\/web\/index\.html$/
const SAFE_LEGACY_REPORT_PATH_RE = /^(?!.*\.\.)\/i\/[A-Za-z0-9._-]+\/runs\/[A-Za-z0-9._-]+\/web\/index\.html$/
const SAFE_CENTRAL_LOGS_ZIP_PATH_RE = /^(?!.*\.\.)\/api\/runs\/[A-Za-z0-9._-]+__[A-Za-z0-9._-]+\/download\/logs\.zip$/
const SAFE_LEGACY_LOGS_ZIP_PATH_RE = /^(?!.*\.\.)\/i\/[A-Za-z0-9._-]+\/api\/runs\/[A-Za-z0-9._-]+\/download\/logs\.zip$/

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue
    const key = argv[i].slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next
      i += 1
    } else {
      out[key] = true
    }
  }
  return out
}

function readJson(file) {
  if (!file || !existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function round(value, digits = 1) {
  if (value == null || !Number.isFinite(Number(value))) return null
  const factor = 10 ** digits
  return Math.round(Number(value) * factor) / factor
}

function finiteNum(value) {
  if (value == null || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function median(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (!nums.length) return null
  const mid = Math.floor(nums.length / 2)
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2
}

export function redact(text, maxLen = 200) {
  const cleaned = String(text ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(SECRET_RE, '[REDACTED]')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`
}

export function beijingDay(iso) {
  const ms = Date.parse(iso || '')
  if (!Number.isFinite(ms)) return null
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms))
  const part = (type) => parts.find((p) => p.type === type)?.value
  return `${part('year')}-${part('month')}-${part('day')}`
}

export function safeUid(rawUid, instanceId, execRunId) {
  const candidate = String(rawUid || '').trim()
  if (SAFE_UID_RE.test(candidate)) return candidate
  const inst = String(instanceId || '').trim()
  const run = String(execRunId || '').trim()
  if (SAFE_ID_RE.test(inst) && SAFE_ID_RE.test(run)) {
    const derived = `${inst}__${run}`
    if (SAFE_UID_RE.test(derived)) return derived
  }
  return ''
}

export function safeReportPath(rawPath, instanceId, execRunId, centralPath = '') {
  const central = String(centralPath || '').trim()
  if (SAFE_CENTRAL_REPORT_PATH_RE.test(central)) return central
  const candidate = String(rawPath || '').trim()
  if (SAFE_CENTRAL_REPORT_PATH_RE.test(candidate)) return candidate
  const uid = safeUid('', instanceId, execRunId)
  if (SAFE_LEGACY_REPORT_PATH_RE.test(candidate)) {
    // Prefer centralized Control Plane archive path when instanceId + execRunId are valid;
    // keep validated legacy proxy path otherwise.
    return uid ? `/runs/${uid}/web/index.html` : candidate
  }
  if (uid) return `/runs/${uid}/web/index.html`
  return ''
}

export function safeLogsZipPath(centralPath, legacyPath, instanceId, execRunId) {
  const central = String(centralPath || '').trim()
  if (SAFE_CENTRAL_LOGS_ZIP_PATH_RE.test(central)) return central
  const uid = safeUid('', instanceId, execRunId)
  if (uid) return `/api/runs/${uid}/download/logs.zip`
  const legacy = String(legacyPath || '').trim()
  if (SAFE_LEGACY_LOGS_ZIP_PATH_RE.test(legacy)) return legacy
  return ''
}

function safePoolJobId(raw) {
  const id = String(raw || '').trim()
  return SAFE_ID_RE.test(id) ? id : ''
}

function safeControlPlaneUrl(raw) {
  const text = String(raw || DEFAULT_CONTROL_PLANE_URL).trim().replace(/\/+$/, '')
  return /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(text) ? text : DEFAULT_CONTROL_PLANE_URL
}

function extractStartup(startup) {
  if (!startup || typeof startup !== 'object') return null
  const instances = startup.instances && typeof startup.instances === 'object' ? Object.values(startup.instances) : []
  const ready = instances.filter((v) => v && v.status === 'ready').length
  const elapsedMs = finiteNum(startup.elapsed_ms)
  const startedMs = finiteNum(startup.started_ms)
  const endedMs = finiteNum(startup.ended_ms)
  const elapsedS = elapsedMs != null
    ? Math.max(0, Math.round(elapsedMs / 1000))
    : startedMs != null && endedMs != null && endedMs >= startedMs
      ? Math.round((endedMs - startedMs) / 1000)
      : null
  return {
    id: String(startup.id || ''),
    status: String(startup.status || 'unknown'),
    branch: String(startup.branch || ''),
    scenarioBranch: String(startup.scenario_branch || ''),
    ready,
    total: instances.length,
    elapsedS,
  }
}

function extractSuiteFromTitle(title) {
  const m = String(title || '').match(/\b([A-Za-z0-9._-]+\.json)\b/)
  return m ? m[1] : 'ui_e2e_full.json'
}

function normalizeScenarioSource(job, summary, results) {
  const fromResult = results.find((r) => r?.scenario_source && r.scenario_source.source === 'git')?.scenario_source
  const raw = fromResult || job?.scenario_source || summary?.scenario_source || null
  if (!raw || typeof raw !== 'object') return null
  return {
    source: String(raw.source || 'local'),
    branch: String(raw.branch || ''),
    commit: String(raw.commit || '').slice(0, 12),
    path: String(raw.path || 'tests/e2e/lab'),
  }
}

export function buildEntry({ job, startup = null, run, controlPlaneUrl = DEFAULT_CONTROL_PLANE_URL }) {
  const summary = job?.summary && typeof job.summary === 'object' ? job.summary : {}
  const shards = Array.isArray(job?.shards) ? job.shards : []
  const results = Array.isArray(summary.results) ? summary.results : []

  const createdAt = run?.created_at || (finiteNum(job?.created_ms) ? new Date(Number(job.created_ms)).toISOString() : new Date().toISOString())
  const day = beijingDay(createdAt)

  const startedMs = finiteNum(job?.started_ms) ?? finiteNum(job?.created_ms)
  const endedMs = finiteNum(job?.ended_ms)
  const wallDurationS = startedMs != null && endedMs != null && endedMs >= startedMs
    ? Math.round((endedMs - startedMs) / 1000)
    : null

  const deploySet = new Set()
  const dimBuckets = new Map()
  const e2eMedians = []
  const fbMedians = []

  let scriptTotal = 0
  let scriptPassed = 0
  let agentTotal = 0
  let agentPassed = 0
  let totalAbnormalFromCases = 0
  let scoreSum = 0
  let scoredCount = 0

  const cases = results.map((item, idx) => {
    const sc = item?.scenario && typeof item.scenario === 'object' ? item.scenario : {}
    const id = String(sc.id || item?.scenario_id || `scenario-${idx + 1}`)
    const name = String(sc.name || id)
    const category = String(sc.category || '')
    const tags = Array.isArray(sc.tags) ? sc.tags.map((t) => String(t)).filter(Boolean).slice(0, 6) : []

    if (item?.deployment && typeof item.deployment === 'object') {
      const b = String(item.deployment.branch || '').trim()
      const c = String(item.deployment.commit || '').trim().slice(0, 10)
      if (b || c) deploySet.add(`${b || '?'}@${c || '?'}`)
    }

    const instanceId = String(item?.instance_id || '')
    const execRunId = String(item?.run_id || '')
    const stepOk = item?.ok === true
    const stepsPassed = Number(item?.passed ?? 0) || 0
    const stepsTotal = Number(item?.total_steps ?? 0) || 0
    const durationS = round(finiteNum(item?.duration_s), 1)

    const cpObj = item?.checkpoints && typeof item.checkpoints === 'object' ? item.checkpoints : {}
    const cpSum = cpObj.summary && typeof cpObj.summary === 'object' ? cpObj.summary : {}
    const cpResults = Array.isArray(cpObj.results) ? cpObj.results : []

    const cpTotal = Number(cpSum.total ?? cpResults.length) || 0
    const cpPassed = Number(cpSum.passed ?? cpResults.filter((c) => c?.ok === true || c?.status === 'pass' || c?.status === 'passed').length) || 0
    const cpFailed = Number(cpSum.failed ?? cpResults.filter((c) => c?.ok === false || ['fail', 'failed', 'error'].includes(String(c?.status || '').toLowerCase())).length) || 0

    if (finiteNum(cpSum.script_total) != null || finiteNum(cpSum.agent_total) != null) {
      scriptTotal += Number(cpSum.script_total || 0)
      scriptPassed += Number(cpSum.script_passed || 0)
      agentTotal += Number(cpSum.agent_total || 0)
      agentPassed += Number(cpSum.agent_passed || 0)
    } else if (cpResults.length) {
      for (const cp of cpResults) {
        const type = String(cp?.type || '').toLowerCase()
        const ok = cp?.ok === true || ['pass', 'passed'].includes(String(cp?.status || '').toLowerCase())
        if (type === 'agent' || type === 'ai' || type === 'llm') {
          agentTotal += 1
          if (ok) agentPassed += 1
        } else {
          scriptTotal += 1
          if (ok) scriptPassed += 1
        }
      }
    }

    const rawOutcome = String(item?.outcome || '').trim().toLowerCase()
    const outcome = ['pass', 'fail', 'blocked'].includes(rawOutcome)
      ? rawOutcome
      : (stepOk && cpFailed === 0 ? 'pass' : 'fail')
    const statusBadge = outcome === 'pass'
      ? 'PASS'
      : outcome === 'blocked'
        ? 'BLOCKED'
        : (stepOk ? 'STEP_OK/CP_FAIL' : 'FAIL')

    const ev = item?.evaluation && typeof item.evaluation === 'object' ? item.evaluation : {}
    const aiScore = round(finiteNum(ev.score), 2)
    if (aiScore != null) {
      scoreSum += aiScore
      scoredCount += 1
    }
    const caseAbnormal = Number(ev.ai_abnormal_turns ?? 0) || 0
    totalAbnormalFromCases += caseAbnormal

    if (ev.dimensions && typeof ev.dimensions === 'object') {
      for (const [dim, rawVal] of Object.entries(ev.dimensions)) {
        const val = finiteNum(typeof rawVal === 'object' && rawVal !== null ? rawVal.score : rawVal)
        if (val != null) {
          const bucket = dimBuckets.get(dim) || { sum: 0, count: 0 }
          bucket.sum += val
          bucket.count += 1
          dimBuckets.set(dim, bucket)
        }
      }
    }

    const metrics = item?.metrics && typeof item.metrics === 'object' ? item.metrics : {}
    const e2eMedianMs = round(finiteNum(metrics.e2e_median_ms), 0)
    const firstFeedbackMedianMs = round(finiteNum(metrics.first_feedback_median_ms), 0)
    if (e2eMedianMs != null) e2eMedians.push(e2eMedianMs)
    if (firstFeedbackMedianMs != null) fbMedians.push(firstFeedbackMedianMs)

    const failedCheckpoints = cpResults
      .filter((cp) => cp?.ok === false || ['fail', 'failed', 'error'].includes(String(cp?.status || '').toLowerCase()))
      .map((cp) => redact(cp?.title || cp?.checkpoint_id || 'checkpoint', 90))
      .filter(Boolean)
      .slice(0, 5)

    const blockedReason = outcome === 'blocked' ? redact(item?.blocked_reason || '', 180) : ''
    const verdict = outcome === 'pass' ? '' : redact(ev.verdict || '', 180)
    const uid = safeUid(item?.uid, instanceId, execRunId)
    const reportPath = safeReportPath(item?.artifacts?.proxy_web_url, instanceId, execRunId, item?.artifacts?.central_web_url)
    const logsZipPath = safeLogsZipPath(item?.artifacts?.central_logs_zip_url, item?.artifacts?.proxy_logs_zip_url, instanceId, execRunId)

    return {
      id,
      name,
      category,
      tags,
      instanceId,
      execRunId,
      uid,
      outcome,
      statusBadge,
      stepsPassed,
      stepsTotal,
      cpPassed,
      cpTotal,
      cpFailed,
      durationS,
      aiScore,
      e2eMedianMs,
      firstFeedbackMedianMs,
      blockedReason,
      failedCheckpoints,
      verdict,
      reportPath,
      logsZipPath,
    }
  })

  const expectedFromShards = shards.reduce((sum, s) => sum + (Array.isArray(s?.scenarios) ? s.scenarios.length : 0), 0)
  const expected = expectedFromShards || cases.length
  const executed = Number(summary.total_runs ?? cases.length) || cases.length
  const passCount = summary.strict_passed_runs != null
    ? Number(summary.strict_passed_runs)
    : cases.filter((c) => c.outcome === 'pass').length
  const blockedCount = summary.blocked_runs != null
    ? Number(summary.blocked_runs)
    : cases.filter((c) => c.outcome === 'blocked').length
  const failCount = summary.failed_runs != null
    ? Number(summary.failed_runs)
    : cases.filter((c) => c.outcome === 'fail').length
  const stepOkCount = summary.passed_runs != null
    ? Number(summary.passed_runs)
    : cases.filter((c) => c.outcome === 'pass' || c.statusBadge === 'STEP_OK/CP_FAIL').length

  const cpTotalAll = summary.checkpoints_total != null
    ? Number(summary.checkpoints_total)
    : cases.reduce((sum, c) => sum + c.cpTotal, 0)
  const cpPassedAll = summary.checkpoints_passed != null
    ? Number(summary.checkpoints_passed)
    : cases.reduce((sum, c) => sum + c.cpPassed, 0)
  const cpFailedAll = summary.checkpoints_failed != null
    ? Number(summary.checkpoints_failed)
    : cases.reduce((sum, c) => sum + c.cpFailed, 0)

  const summaryAiAvg = finiteNum(summary.ai_avg_score)
  const aiAvgScore = summaryAiAvg != null
    ? round(summaryAiAvg, 2)
    : (scoredCount ? round(scoreSum / scoredCount, 2) : null)

  const dimensions = {}
  for (const [dim, bucket] of [...dimBuckets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (bucket.count > 0) dimensions[dim] = round(bucket.sum / bucket.count, 2)
  }

  const rawInst = summary.instance_stats && typeof summary.instance_stats === 'object' ? summary.instance_stats : null
  const instances = {}
  if (rawInst && Object.keys(rawInst).length) {
    for (const iid of Object.keys(rawInst).sort()) {
      const st = rawInst[iid] || {}
      instances[iid] = {
        tasks: Number(st.tasks || 0),
        runs: Number(st.runs || 0),
        pass: Number(st.strict_passed ?? st.passed ?? 0),
        fail: Number(st.failed || 0),
        blocked: Number(st.blocked || 0),
        durationS: round(finiteNum(st.duration_s), 1),
      }
    }
  } else {
    for (const c of cases) {
      if (!c.instanceId) continue
      const bucket = (instances[c.instanceId] ||= { tasks: 0, runs: 0, pass: 0, fail: 0, blocked: 0, durationS: 0 })
      bucket.tasks += 1
      bucket.runs += 1
      if (c.outcome === 'pass') bucket.pass += 1
      else if (c.outcome === 'blocked') bucket.blocked += 1
      else bucket.fail += 1
      if (c.durationS != null) bucket.durationS = round((bucket.durationS || 0) + c.durationS, 1)
    }
  }

  const issues = []
  const jobStatus = String(job?.status || 'unknown')
  if (['error', 'cancelled'].includes(jobStatus)) {
    issues.push(`Pool job status: ${jobStatus}`)
  }
  const shardErrors = shards.filter((s) => s?.error || ['error', 'cancelled'].includes(String(s?.status || '')))
  for (const sh of shardErrors.slice(0, 5)) {
    issues.push(redact(`Shard ${sh.instance_id || sh.id || '?'}: ${sh.error || sh.status}`, 160))
  }
  if (expected > 0 && executed < expected) {
    issues.push(`执行不完整：仅完成 ${executed}/${expected} 个场景`)
  }

  return {
    runId: run?.id ?? job?.id ?? 'unknown',
    runNumber: run?.run_number ?? null,
    attempt: run?.run_attempt ?? run?.attempt ?? 1,
    event: String(run?.event || 'unknown'),
    branch: String(run?.head_branch || ''),
    headSha: String(run?.head_sha || '').slice(0, 12),
    conclusion: String(run?.conclusion || 'unknown'),
    createdAt,
    day,
    url: String(run?.html_url || ''),
    poolJobId: safePoolJobId(job?.id),
    controlPlaneUrl: safeControlPlaneUrl(controlPlaneUrl),
    suite: extractSuiteFromTitle(job?.title),
    scheduling: String(job?.kind || 'dynamic_suite'),
    maxParallel: finiteNum(job?.max_parallel),
    deployBuilds: [...deploySet].sort(),
    scenarioSource: normalizeScenarioSource(job, summary, results),
    startup: extractStartup(startup),
    jobStatus,
    wallDurationS,
    counts: {
      expected,
      executed,
      pass: passCount,
      fail: failCount,
      blocked: blockedCount,
      stepOk: stepOkCount,
      passRate: executed > 0 ? round((passCount / executed) * 100, 1) : null,
    },
    checkpoints: {
      total: cpTotalAll,
      passed: cpPassedAll,
      failed: cpFailedAll,
      passRate: cpTotalAll > 0 ? round((cpPassedAll / cpTotalAll) * 100, 1) : null,
      scriptTotal,
      scriptPassed,
      agentTotal,
      agentPassed,
    },
    ai: {
      avgScore: aiAvgScore,
      scoredCount,
      abnormalTurns: summary.ai_abnormal_turns != null ? Number(summary.ai_abnormal_turns) : totalAbnormalFromCases,
      dimensions,
    },
    latency: {
      e2eMedianMs: round(median(e2eMedians), 0),
      firstFeedbackMedianMs: round(median(fbMedians), 0),
    },
    instances,
    issues,
    cases,
  }
}

export function buildErrorEntry({ run, startup = null, message, controlPlaneUrl = DEFAULT_CONTROL_PLANE_URL }) {
  const createdAt = run?.created_at || new Date().toISOString()
  return {
    runId: run?.id ?? 'unknown',
    runNumber: run?.run_number ?? null,
    attempt: run?.run_attempt ?? run?.attempt ?? 1,
    event: String(run?.event || 'unknown'),
    branch: String(run?.head_branch || ''),
    headSha: String(run?.head_sha || '').slice(0, 12),
    conclusion: String(run?.conclusion || 'failure'),
    createdAt,
    day: beijingDay(createdAt),
    url: String(run?.html_url || ''),
    poolJobId: '',
    controlPlaneUrl: safeControlPlaneUrl(controlPlaneUrl),
    suite: 'ui_e2e_full.json',
    scheduling: 'dynamic_suite',
    maxParallel: null,
    deployBuilds: [],
    scenarioSource: null,
    startup: extractStartup(startup),
    jobStatus: 'error',
    wallDurationS: null,
    counts: { expected: 0, executed: 0, pass: 0, fail: 0, blocked: 0, stepOk: 0, passRate: null },
    checkpoints: { total: 0, passed: 0, failed: 0, passRate: null, scriptTotal: 0, scriptPassed: 0, agentTotal: 0, agentPassed: 0 },
    ai: { avgScore: null, scoredCount: 0, abnormalTurns: 0, dimensions: {} },
    latency: { e2eMedianMs: null, firstFeedbackMedianMs: null },
    instances: {},
    issues: [redact(message || 'ui-e2e-full-summary artifact unavailable', 200)],
    cases: [],
  }
}

export function buildCatalog(runs) {
  const seen = new Map()
  for (const r of runs) {
    for (const c of r?.cases || []) {
      if (!c?.id) continue
      if (!seen.has(c.id)) {
        seen.set(c.id, {
          id: c.id,
          name: c.name || c.id,
          category: c.category || '',
          tags: Array.isArray(c.tags) ? c.tags : [],
        })
      }
    }
  }
  return [...seen.values()]
}

function previousRuns(previous) {
  let raw = null
  if (typeof previous === 'string') {
    raw = previous.trimStart().startsWith('{') ? JSON.parse(previous) : readJson(previous)
  } else if (previous && typeof previous === 'object') {
    raw = previous
  }
  if (!raw || !Array.isArray(raw.runs)) return []
  return raw.runs.filter((item) => item && typeof item === 'object')
}

export function merge({ entry, previous }) {
  const existing = previousRuns(previous)
  const filtered = existing.filter(
    (item) => String(item.runId) !== String(entry.runId) || String(item.attempt ?? 1) !== String(entry.attempt ?? 1),
  )
  const runs = [entry, ...filtered]
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || Number(b.runId || 0) - Number(a.runId || 0))
    .slice(0, MAX_RUNS)

  return {
    schema: SCHEMA,
    repository: REPOSITORY,
    updatedAt: new Date().toISOString(),
    catalog: buildCatalog(runs),
    runs,
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.run || !args.out) {
    console.error(
      'Usage: merge-ui-e2e-full.mjs --run <gha-run.json> --out <history.json> [--summary <ui-e2e-summary.json>] [--startup <startup-summary.json>] [--previous <history.json>] [--error-message <msg>]',
    )
    process.exit(args.help ? 0 : 2)
  }
  const run = readJson(args.run)
  if (!run) throw new Error(`Unable to read run metadata JSON: ${args.run}`)
  const startup = args.startup ? readJson(args.startup) : null
  const job = args.summary ? readJson(args.summary) : null
  const controlPlaneUrl = args['control-plane-url'] || DEFAULT_CONTROL_PLANE_URL

  const entry = job
    ? buildEntry({ job, startup, run, controlPlaneUrl })
    : buildErrorEntry({
        run,
        startup,
        controlPlaneUrl,
        message: args['error-message'] || 'ui-e2e-full-summary artifact missing or unreadable (workflow failed before test report generation)',
      })

  const merged = merge({ entry, previous: args.previous })
  mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
  writeFileSync(args.out, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  console.log(
    JSON.stringify({
      out: args.out,
      runs: merged.runs.length,
      catalog: merged.catalog.length,
      latest: entry.runId,
      executed: entry.counts.executed,
      pass: entry.counts.pass,
      fail: entry.counts.fail,
      blocked: entry.counts.blocked,
    }),
  )
}

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  main()
}
