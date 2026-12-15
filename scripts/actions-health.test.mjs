import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'actions-health.mjs'
)

const minutesAgo = (minutes) =>
  new Date(Date.now() - minutes * 60 * 1000).toISOString()

const HEAD_SHA = '6982f13ff347d3050012af05975ff79b708859c2'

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

/** Issue #148: six queued runs, no run for HEAD, last deploy days ago. */
function incidentState() {
  return {
    head: {
      sha: HEAD_SHA,
      commit: {
        message: 'Merge pull request #147 from acme/fix-test7',
        committer: { date: minutesAgo(235) },
      },
    },
    runs: [
      run({ id: 49345911510, name: 'Collect DigitalMate test-7 metrics', created_at: minutesAgo(822) }),
      run({ id: 49432563776, created_at: minutesAgo(371) }),
      run({ id: 49400000001, created_at: minutesAgo(899) }),
      run({ id: 49400000002, created_at: minutesAgo(1077) }),
      run({ id: 49400000003, created_at: minutesAgo(1258) }),
      run({ id: 49300000000, name: 'Collect DigitalMate cloud request metrics', created_at: minutesAgo(2562) }),
    ],
    deployRuns: [
      run({ id: 49432563776, created_at: minutesAgo(371) }),
      run({ id: 49100000000, status: 'completed', conclusion: 'success', created_at: minutesAgo(4438) }),
    ],
    pages: { build_type: 'workflow', source: { branch: 'main', path: '/' } },
    siteGeneratedAt: minutesAgo(4438),
  }
}

function healthyState() {
  return {
    head: {
      sha: HEAD_SHA,
      commit: {
        message: 'feat: ship something',
        committer: { date: minutesAgo(4) },
      },
    },
    runs: [
      run({ id: 10, created_at: minutesAgo(2) }),
      run({ id: 11, status: 'in_progress', created_at: minutesAgo(4), head_sha: HEAD_SHA }),
    ],
    deployRuns: [
      run({ id: 11, status: 'in_progress', created_at: minutesAgo(4), head_sha: HEAD_SHA }),
      run({ id: 9, status: 'completed', conclusion: 'success', created_at: minutesAgo(64) }),
    ],
    pages: { build_type: 'workflow', source: { branch: 'main', path: '/' } },
    siteGeneratedAt: minutesAgo(63),
  }
}

/** Minimal GitHub API + Pages site that serves `state`. */
function startServer(state) {
  const requests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: raw ? JSON.parse(raw) : null,
        authorization: req.headers.authorization ?? null,
      })
      const json = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(data))
      }

      if (req.method === 'GET' && url.pathname === '/repos/acme/dashboard/commits/main') {
        return json(200, state.head)
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/dashboard/actions/runs') {
        let runs = state.runs
        const { status, head_sha: headSha } = url.searchParams
        if (status) runs = runs.filter((entry) => entry.status === status)
        if (headSha) runs = runs.filter((entry) => entry.head_sha === headSha)
        return json(200, { total_count: runs.length, workflow_runs: runs })
      }
      if (
        req.method === 'GET' &&
        url.pathname === '/repos/acme/dashboard/actions/workflows/deploy.yml/runs'
      ) {
        return json(200, { workflow_runs: state.deployRuns })
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/dashboard/pages') {
        return json(200, state.pages)
      }
      if (req.method === 'GET' && url.pathname === '/boards/boards.json') {
        return json(200, { generated_at: state.siteGeneratedAt })
      }
      if (
        req.method === 'POST' &&
        /^\/repos\/acme\/dashboard\/actions\/runs\/\d+\/cancel$/.test(url.pathname)
      ) {
        res.writeHead(202)
        return res.end()
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/repos/acme/dashboard/actions/workflows/deploy.yml/dispatches'
      ) {
        res.writeHead(204)
        return res.end()
      }
      return json(404, { message: 'Not Found' })
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`
      state.pages.html_url = `${base}/`
      resolve({
        base,
        requests,
        close: () => {
          server.closeAllConnections()
          return new Promise((done) => server.close(done))
        },
      })
    })
  })
}

async function withServer(state, fn) {
  const server = await startServer(state)
  try {
    return await fn(server)
  } finally {
    await server.close()
  }
}

/** The fake API lives in this process, so the CLI must run asynchronously. */
function cli(base, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [script, '--repo', 'acme/dashboard', ...args],
      {
        env: {
          ...process.env,
          GITHUB_API_URL: base,
          GITHUB_TOKEN: 'test-token',
          ...env,
        },
      }
    )
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

const TEST_OPTIONS = { timeout: 60_000 }

test('reports the incident as stalled and exits 1', TEST_OPTIONS, async () => {
  await withServer(incidentState(), async ({ base }) => {
    const result = await cli(base, ['--json'])
    assert.equal(result.status, 1, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.schema, 'dashboard/actions-health@1')
    assert.equal(report.status, 'stalled')
    assert.equal(report.stuckRuns.length, 6)
    assert.equal(report.stuckRuns[0].id, 49300000000)
    assert.equal(report.head.state, 'missing')
    assert.equal(report.lastSuccessfulDeploy.id, 49100000000)
    assert.equal(report.pages.fallbackActive, false)
    const statuses = Object.fromEntries(report.checks.map((entry) => [entry.id, entry.status]))
    assert.deepEqual(statuses, {
      'queued-runs': 'fail',
      'head-run': 'fail',
      'deploy-freshness': 'fail',
      'live-site': 'fail',
      'pages-source': 'pass',
    })
  })
})

test('prints a readable report', TEST_OPTIONS, async () => {
  await withServer(incidentState(), async ({ base }) => {
    const result = await cli(base, [])
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, /Actions health: STALLED {2}acme\/dashboard \(main\)/)
    assert.match(result.stdout, /\[FAIL\] queued runs: 6 run\(s\)/)
    assert.match(result.stdout, /stuck runs \(oldest first\)/)
    assert.match(result.stdout, /npm run publish:fallback -- --switch-pages/)
  })
})

test('reports a healthy repository and exits 0', TEST_OPTIONS, async () => {
  await withServer(healthyState(), async ({ base }) => {
    const result = await cli(base, ['--json'])
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.status, 'ok')
    assert.equal(report.stuckRuns.length, 0)
    assert.equal(report.head.state, 'covered')
  })
})

test('--recover cancels the stuck runs and dispatches one deploy', TEST_OPTIONS, async () => {
  await withServer(incidentState(), async ({ base, requests }) => {
    const result = await cli(base, ['--json', '--recover'])
    assert.equal(result.status, 1, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.deepEqual(
      report.recovery.cancelled.map((entry) => entry.id).sort((a, b) => a - b),
      [49300000000, 49345911510, 49400000001, 49400000002, 49400000003, 49432563776]
    )
    assert.deepEqual(report.recovery.dispatched, { workflow: 'deploy.yml', ref: 'main' })
    assert.equal(report.recovery.dispatchError, null)

    const cancels = requests.filter((entry) => entry.path.endsWith('/cancel'))
    assert.equal(cancels.length, 6)
    assert.ok(cancels.every((entry) => entry.method === 'POST'))
    assert.ok(cancels.every((entry) => entry.authorization === 'Bearer test-token'))

    const dispatches = requests.filter((entry) => entry.path.endsWith('/dispatches'))
    assert.equal(dispatches.length, 1)
    assert.deepEqual(dispatches[0].body, { ref: 'main' })
    // Cancellations come first so the fresh run does not join the stuck queue.
    assert.ok(
      requests.findIndex((entry) => entry.path.endsWith('/cancel')) <
        requests.findIndex((entry) => entry.path.endsWith('/dispatches'))
    )
  })
})

test('--recover does nothing when the repository is healthy', TEST_OPTIONS, async () => {
  await withServer(healthyState(), async ({ base, requests }) => {
    const result = await cli(base, ['--json', '--recover'])
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.deepEqual(report.recovery.cancelled, [])
    assert.equal(report.recovery.dispatched, null)
    assert.equal(requests.filter((entry) => entry.method === 'POST').length, 0)
  })
})

test('--recover refuses to run without a token', TEST_OPTIONS, async () => {
  await withServer(incidentState(), async ({ base, requests }) => {
    const result = await cli(base, ['--recover'], { GITHUB_TOKEN: '' })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /--recover needs GITHUB_TOKEN/)
    assert.equal(requests.length, 0)
  })
})

test('rejects a malformed repository and unknown options', TEST_OPTIONS, async () => {
  await withServer(healthyState(), async ({ base }) => {
    const badRepo = await cli(base, ['--repo', 'not-a-repo'])
    assert.equal(badRepo.status, 2)
    assert.match(badRepo.stderr, /--repo owner\/name is required/)

    const badOption = await cli(base, ['--nope'])
    assert.equal(badOption.status, 2)
    assert.match(badOption.stderr, /unknown option: --nope/)
  })
})

test('thresholds can be overridden from the command line', TEST_OPTIONS, async () => {
  await withServer(incidentState(), async ({ base }) => {
    const result = await cli(base, [
      '--json',
      '--queued-minutes',
      '5000',
      '--head-grace-minutes',
      '1000',
      '--deploy-stale-hours',
      '200',
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).status, 'ok')
  })
})
