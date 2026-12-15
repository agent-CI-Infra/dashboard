import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'publish-fallback.mjs'
)

const TEST_OPTIONS = { timeout: 60_000 }

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

/** A workspace with a prebuilt `dist/` and a bare remote to push to. */
function workspace({ forbidden = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-fallback-'))
  const remote = path.join(root, 'remote.git')
  const directory = path.join(root, 'workspace')
  const dist = path.join(directory, 'dist')

  git(root, ['init', '--bare', '--quiet', remote])
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true })
  fs.mkdirSync(path.join(dist, 'boards', 'acme', 'widget', 'data'), { recursive: true })
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>dashboard</title>\n')
  fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log("ok")\n')
  fs.writeFileSync(
    path.join(dist, 'boards', 'acme', 'widget', 'data', 'snapshot.json'),
    '{"generated_at":"2026-12-15T07:00:00Z"}\n'
  )
  if (forbidden) {
    fs.writeFileSync(
      path.join(dist, 'boards', 'acme', 'widget', 'board-config.json'),
      '{}\n'
    )
  }
  return { root, remote, directory }
}

function cli(directory, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: directory,
      env: { ...process.env, GITHUB_TOKEN: '', ...env },
    })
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

function branches(remote) {
  return git(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])
    .trim()
    .split('\n')
    .filter(Boolean)
}

/** Minimal Pages API: `GET` reports the site, `PUT` switches its source. */
function startPagesApi() {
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
        body: raw ? JSON.parse(raw) : null,
        authorization: req.headers.authorization ?? null,
        contentType: req.headers['content-type'] ?? null,
      })
      if (url.pathname === '/repos/acme/dashboard/pages' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(
          JSON.stringify({
            build_type: 'workflow',
            html_url: 'https://acme.github.io/dashboard/',
          })
        )
      }
      if (url.pathname === '/repos/acme/dashboard/pages' && req.method === 'PUT') {
        res.writeHead(204)
        return res.end()
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'Not Found' }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => {
          server.closeAllConnections()
          return new Promise((done) => server.close(done))
        },
      })
    })
  })
}

async function withPagesApi(fn) {
  const api = await startPagesApi()
  try {
    return await fn(api)
  } finally {
    await api.close()
  }
}

test('pushes the built site to the fallback branch as one orphan commit', TEST_OPTIONS, async () => {
  const { root, remote, directory } = workspace()
  try {
    const result = await cli(directory, [
      '--repo',
      'acme/dashboard',
      '--remote',
      remote,
      '--no-build',
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /published dist to acme\/dashboard@gh-pages/)

    assert.deepEqual(branches(remote), ['gh-pages'])
    const files = git(remote, ['ls-tree', '-r', '--name-only', 'gh-pages'])
      .trim()
      .split('\n')
      .sort()
    assert.deepEqual(files, [
      '.nojekyll',
      'assets/app.js',
      'boards/acme/widget/data/snapshot.json',
      'index.html',
    ])
    assert.equal(
      git(remote, ['show', 'gh-pages:index.html']),
      '<!doctype html><title>dashboard</title>\n'
    )
    assert.equal(
      git(remote, ['rev-list', '--parents', '-n', '1', 'gh-pages']).trim().split(' ').length,
      1
    )
    assert.match(
      git(remote, ['log', '-1', '--format=%s', 'gh-pages']).trim(),
      /^chore\(pages\): fallback publish/
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('republishing replaces the previous snapshot', TEST_OPTIONS, async () => {
  const { root, remote, directory } = workspace()
  try {
    const args = ['--repo', 'acme/dashboard', '--remote', remote, '--no-build']
    assert.equal((await cli(directory, args)).status, 0)
    fs.writeFileSync(path.join(directory, 'dist', 'index.html'), '<!doctype html><title>v2</title>\n')
    assert.equal((await cli(directory, [...args, '--message', 'chore: v2'])).status, 0)

    assert.equal(git(remote, ['rev-list', '--count', 'gh-pages']).trim(), '1')
    assert.equal(git(remote, ['show', 'gh-pages:index.html']), '<!doctype html><title>v2</title>\n')
    assert.equal(git(remote, ['log', '-1', '--format=%s', 'gh-pages']).trim(), 'chore: v2')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('refuses to publish board configuration or source files', TEST_OPTIONS, async () => {
  const { root, remote, directory } = workspace({ forbidden: true })
  try {
    const result = await cli(directory, [
      '--repo',
      'acme/dashboard',
      '--remote',
      remote,
      '--no-build',
    ])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /not public site data: boards\/acme\/widget\/board-config\.json/)
    assert.deepEqual(branches(remote), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('refuses to publish a directory that is not a site build', TEST_OPTIONS, async () => {
  const { root, remote, directory } = workspace()
  try {
    fs.rmSync(path.join(directory, 'dist', 'index.html'))
    const result = await cli(directory, [
      '--repo',
      'acme/dashboard',
      '--remote',
      remote,
      '--no-build',
    ])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /has no index\.html/)
    assert.deepEqual(branches(remote), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('--dry-run verifies without pushing', TEST_OPTIONS, async () => {
  const { root, remote, directory } = workspace()
  try {
    const result = await cli(directory, [
      '--repo',
      'acme/dashboard',
      '--remote',
      remote,
      '--no-build',
      '--dry-run',
      '--switch-pages',
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /dry run/)
    assert.deepEqual(branches(remote), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('--switch-pages serves the fallback branch from GitHub Pages', TEST_OPTIONS, async () => {
  const { root, remote, directory } = workspace()
  try {
    await withPagesApi(async ({ base, requests }) => {
      const result = await cli(
        directory,
        [
          '--repo',
          'acme/dashboard',
          '--remote',
          remote,
          '--api-base',
          base,
          '--no-build',
          '--switch-pages',
        ],
        { GITHUB_TOKEN: 'test-token' }
      )
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /GitHub Pages now builds from the gh-pages branch/)
      assert.match(result.stdout, /https:\/\/acme\.github\.io\/dashboard\//)
      assert.deepEqual(branches(remote), ['gh-pages'])

      const update = requests.find((entry) => entry.method === 'PUT')
      assert.equal(update.path, '/repos/acme/dashboard/pages')
      assert.deepEqual(update.body, {
        build_type: 'legacy',
        source: { branch: 'gh-pages', path: '/' },
      })
      assert.equal(update.authorization, 'Bearer test-token')
      assert.equal(update.contentType, 'application/json')
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('--switch-pages without a token keeps the branch unpublished', TEST_OPTIONS, async () => {
  const { root, remote, directory } = workspace()
  try {
    const result = await cli(directory, [
      '--repo',
      'acme/dashboard',
      '--remote',
      remote,
      '--no-build',
      '--switch-pages',
    ])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /--switch-pages needs GITHUB_TOKEN/)
    assert.deepEqual(branches(remote), ['gh-pages'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('--restore-pages hands publishing back to the workflow without pushing', TEST_OPTIONS, async () => {
  const { root, remote, directory } = workspace()
  try {
    await withPagesApi(async ({ base, requests }) => {
      const result = await cli(
        directory,
        ['--repo', 'acme/dashboard', '--api-base', base, '--restore-pages'],
        { GITHUB_TOKEN: 'test-token' }
      )
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /GitHub Pages builds from GitHub Actions again/)
      assert.deepEqual(branches(remote), [])
      assert.deepEqual(
        requests.map((entry) => [entry.method, entry.path]),
        [['PUT', '/repos/acme/dashboard/pages']]
      )
      assert.deepEqual(requests[0].body, { build_type: 'workflow' })
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('rejects a missing repository and an invalid branch', TEST_OPTIONS, async () => {
  const { root, directory } = workspace()
  try {
    const noRepo = await cli(directory, ['--no-build'], { GITHUB_REPOSITORY: '' })
    assert.equal(noRepo.status, 2)
    assert.match(noRepo.stderr, /--repo owner\/name is required/)

    const badBranch = await cli(directory, [
      '--repo',
      'acme/dashboard',
      '--branch',
      '../main',
      '--no-build',
    ])
    assert.equal(badBranch.status, 2)
    assert.match(badBranch.stderr, /invalid --branch/)

    const both = await cli(directory, [
      '--repo',
      'acme/dashboard',
      '--switch-pages',
      '--restore-pages',
    ])
    assert.equal(both.status, 2)
    assert.match(both.stderr, /mutually exclusive/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
