#!/usr/bin/env node
/**
 * Publish the dashboard without GitHub Actions (issue #148).
 *
 * The Pages site is built by `Deploy to GitHub Pages` (`build_type: workflow`),
 * so when Actions stops advancing there is no way to publish and the site
 * silently goes stale. This script builds the same artifact from a workstation
 * (or any machine that is not the stuck runner) and pushes it to a `gh-pages`
 * branch. With `--switch-pages` it also points GitHub Pages at that branch,
 * which GitHub builds on its own — no Actions involved. `--restore-pages`
 * switches back to the workflow build once Actions works again.
 *
 * The build steps mirror `.github/workflows/deploy.yml`; keep them in sync.
 *
 * Usage:
 *   node scripts/publish-fallback.mjs --switch-pages
 *   node scripts/publish-fallback.mjs --no-build --dist dist --switch-pages
 *   node scripts/publish-fallback.mjs --restore-pages
 *
 * Environment:
 *   GITHUB_TOKEN   push and Pages API: `contents: write`, `pages: write`,
 *                  `administration: write` (only for --switch-pages / --restore-pages)
 *   MONITOR_TOKEN  optional read-only token for private monitored repos (`npm run collect`)
 *
 * Exit codes: 0 published, 1 failure, 2 usage error.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseArgs } from './lib/cli-args.mjs'
import { GitHubClient } from './lib/github.mjs'
import { assertPublishable } from './lib/site-artifact.mjs'

const root = process.cwd()
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/
const BRANCH = /^[A-Za-z0-9_][\w.-]*(?:\/[\w.-]+)*$/

const USAGE = `Usage: node scripts/publish-fallback.mjs [options]

Options:
  --repo <owner/name>   repository to publish to (default: $GITHUB_REPOSITORY)
  --branch <name>       fallback branch to push the site to (default: gh-pages)
  --dist <dir>          built site directory (default: dist)
  --remote <url>        push target instead of the GitHub URL for --repo
  --api-base <url>      GitHub API base (default: $GITHUB_API_URL or https://api.github.com)
  --no-build            publish the existing --dist instead of rebuilding
  --skip-install        do not run \`npm ci\`
  --skip-collect        build without re-collecting community and gate data
  --switch-pages        after publishing, serve the fallback branch from GitHub Pages
  --restore-pages       serve the workflow build again (no build, no push)
  --dry-run             build and verify only; push nothing, change nothing
  --message <text>      commit message
  --help                show this help

Environment: GITHUB_TOKEN (or GH_TOKEN), GITHUB_REPOSITORY, GITHUB_API_URL, MONITOR_TOKEN
Exit codes: 0 published, 1 failure, 2 usage error`

function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })
}

/** npm is a `.cmd` shim on Windows, which only the shell can start. */
function runNpm(args, options = {}) {
  return execFileSync('npm', args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...options,
  })
}

function runNode(args, options = {}) {
  return execFileSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    ...options,
  })
}

/** The same pipeline as the `build` job of `.github/workflows/deploy.yml`. */
function build(options) {
  const env = { ...process.env }
  const gateEnv = { ...env, GITHUB_TOKEN: env.GITHUB_TOKEN ?? env.GH_TOKEN ?? '' }

  if (!options.skipInstall) runNpm(['ci'])
  if (!options.skipCollect) {
    runNpm(['run', 'collect'], {
      env: {
        ...env,
        MONITOR_TOKEN: env.MONITOR_TOKEN ?? env.PRIVATE_SOURCE_TOKEN ?? '',
        MONITOR_MAX_LIST_PAGES: env.MONITOR_MAX_LIST_PAGES ?? '40',
      },
    })
    runNpm(['run', 'collect:gate'], { env: gateEnv })
  }
  runNpm(['run', 'build'], { env: { ...env, VITE_BASE: './' } })
  runNode(['scripts/assemble-boards.mjs'], { env: gateEnv })
}

function gitConfig(key, fallback) {
  try {
    return git(root, ['config', '--get', key]).trim() || fallback
  } catch {
    return fallback
  }
}

function redact(error, token) {
  const text = [error?.stderr, error?.stdout, error?.message]
    .filter(Boolean)
    .join('\n')
    .trim()
  return token ? text.replaceAll(token, '***') : text
}

/**
 * Commit `dist` as one orphan commit and force-push it to the fallback
 * branch. An orphan history keeps the branch at exactly one site snapshot.
 */
function publish(dist, options, token, message) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-fallback-'))
  const work = path.join(temporary, 'site')
  try {
    fs.cpSync(dist, work, { recursive: true })
    // Without this GitHub runs Jekyll over the branch and drops `_`-prefixed
    // asset directories.
    fs.writeFileSync(path.join(work, '.nojekyll'), '')

    const base = ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false']
    git(work, [...base, 'init', '--quiet'])
    git(work, [...base, 'add', '--all'])
    const messageFile = path.join(temporary, 'message.txt')
    fs.writeFileSync(messageFile, `${message}\n`)
    git(work, [
      ...base,
      '-c',
      `user.name=${gitConfig('user.name', 'dashboard-fallback')}`,
      '-c',
      `user.email=${gitConfig('user.email', 'dashboard-fallback@users.noreply.github.com')}`,
      'commit',
      '--quiet',
      '--file',
      messageFile,
    ])
    const commit = git(work, ['rev-parse', 'HEAD']).trim()

    let target
    if (options.remote) {
      target = options.remote
    } else if (token) {
      target = `https://x-access-token:${token}@github.com/${options.repo}.git`
    } else {
      target = gitConfig('remote.origin.url', '')
      if (!target) {
        throw new Error(
          'no push target: set GITHUB_TOKEN or pass --remote <url>'
        )
      }
    }

    try {
      git(
        work,
        [
          '-c',
          'credential.helper=',
          'push',
          '--force',
          '--quiet',
          target,
          `HEAD:refs/heads/${options.branch}`,
        ],
        { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
      )
    } catch (error) {
      throw new Error(`git push failed: ${redact(error, token)}`)
    }
    return { commit, target: token ? target.replaceAll(token, '***') : target }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

/**
 * `legacy` builds the site from a branch; `workflow` hands publishing back to
 * `Deploy to GitHub Pages`.
 */
async function switchPages(client, repository, buildType, branch) {
  const body =
    buildType === 'legacy'
      ? { build_type: 'legacy', source: { branch, path: '/' } }
      : { build_type: 'workflow' }
  await client.request(`/repos/${repository}/pages`, { method: 'PUT', body })
}

async function siteUrl(client, repository) {
  try {
    const pages = await client.getJson(`/repos/${repository}/pages`, {
      allow404: true,
    })
    return pages?.html_url ?? null
  } catch {
    return null
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2), {
    '--repo': 'value',
    '--branch': 'value',
    '--dist': 'value',
    '--remote': 'value',
    '--api-base': 'value',
    '--no-build': 'flag',
    '--skip-install': 'flag',
    '--skip-collect': 'flag',
    '--switch-pages': 'flag',
    '--restore-pages': 'flag',
    '--dry-run': 'flag',
    '--message': 'value',
    '--help': 'flag',
  })
  if (options.help) {
    console.log(USAGE)
    return 0
  }

  const repository = options.repo ?? process.env.GITHUB_REPOSITORY ?? ''
  const branch = options.branch ?? 'gh-pages'
  const dist = path.resolve(root, options.dist ?? 'dist')
  if (!REPOSITORY.test(repository)) {
    console.error('error: --repo owner/name is required (or set GITHUB_REPOSITORY)')
    return 2
  }
  if (!BRANCH.test(branch) || branch.includes('..')) {
    console.error(`error: invalid --branch ${branch}`)
    return 2
  }
  if (options.switchPages && options.restorePages) {
    console.error('error: --switch-pages and --restore-pages are mutually exclusive')
    return 2
  }

  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
  const client = new GitHubClient({
    token,
    apiBase: options.apiBase ?? process.env.GITHUB_API_URL ?? undefined,
    userAgent: 'dashboard-publish-fallback',
    log: (message) => console.error(message),
  })

  if (options.restorePages) {
    if (options.dryRun) {
      console.log('dry run: would restore the GitHub Actions workflow build')
      return 0
    }
    if (!token) {
      console.error('error: --restore-pages needs GITHUB_TOKEN with pages: write and administration: write')
      return 2
    }
    try {
      await switchPages(client, repository, 'workflow')
    } catch (error) {
      console.error(`error: could not restore the workflow build: ${error.message}`)
      console.error('Do it by hand: Settings → Pages → Source → GitHub Actions.')
      return 1
    }
    console.log('GitHub Pages builds from GitHub Actions again.')
    console.log('The site updates with the next successful Deploy to GitHub Pages run.')
    return 0
  }

  if (!options.noBuild) build(options)
  assertPublishable(dist)
  if (options.dryRun) {
    console.log(`dry run: ${dist} is publishable; nothing was pushed`)
    return 0
  }

  const sha = (() => {
    try {
      return git(root, ['rev-parse', '--short', 'HEAD']).trim()
    } catch {
      return 'unknown'
    }
  })()
  const result = publish(
    dist,
    { ...options, repo: repository, branch },
    token,
    options.message ?? `chore(pages): fallback publish from ${sha}`
  )
  console.log(`published ${path.relative(root, dist) || dist} to ${repository}@${branch}`)
  console.log(`  commit ${result.commit.slice(0, 7)} → ${result.target}`)

  if (!options.switchPages) {
    console.log('GitHub Pages still builds from GitHub Actions, so this branch is not served yet.')
    console.log('To serve it during the outage, run with --switch-pages (or Settings → Pages → Deploy from a branch).')
    return 0
  }
  if (!token) {
    console.error('error: --switch-pages needs GITHUB_TOKEN with pages: write and administration: write')
    return 1
  }
  try {
    await switchPages(client, repository, 'legacy', branch)
  } catch (error) {
    console.error(`error: could not switch GitHub Pages: ${error.message}`)
    console.error(
      `The site is on ${repository}@${branch}; serve it by hand: Settings → Pages → Source → Deploy from a branch → ${branch} / root.`
    )
    return 1
  }
  const url = await siteUrl(client, repository)
  console.log(`GitHub Pages now builds from the ${branch} branch; no GitHub Actions involved.`)
  if (url) console.log(`The site updates within a minute or two: ${url}`)
  console.log('Once Actions works again: npm run health:actions -- --recover, then npm run publish:fallback -- --restore-pages')
  return 0
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(`error: ${error?.message ?? error}`)
  process.exitCode = 1
}
