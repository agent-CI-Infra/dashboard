/**
 * Guards for the built site directory before it is published.
 *
 * The Pages artifact is public. A board branch may contribute only
 * `site/data/` plus the static board assets; `board-config.json`, `.sync/`
 * and any source or credential file must never reach the artifact. The
 * `Deploy to GitHub Pages` workflow checks the same rules inline;
 * `scripts/publish-fallback.mjs` uses these helpers before it pushes `dist/`
 * to a branch that GitHub Pages serves directly.
 */

import fs from 'node:fs'
import path from 'node:path'

const FORBIDDEN_NAMES = new Set(['board-config.json'])
const FORBIDDEN_EXTENSIONS = ['.py', '.env', '.pem']
const FORBIDDEN_DIRECTORIES = new Set(['.sync'])

function isForbiddenFile(name) {
  if (FORBIDDEN_NAMES.has(name)) return true
  if (name === '.env' || name.startsWith('.env.')) return true
  return FORBIDDEN_EXTENSIONS.includes(path.extname(name).toLowerCase())
}

/** Relative paths under `dist` that must not be published. */
export function findForbiddenFiles(dist) {
  const found = []
  const walk = (directory, prefix) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (FORBIDDEN_DIRECTORIES.has(entry.name)) {
        found.push(relative)
        continue
      }
      if (entry.isDirectory()) {
        walk(path.join(directory, entry.name), relative)
        continue
      }
      if (
        isForbiddenFile(entry.name)
      ) {
        found.push(relative)
      }
    }
  }
  if (fs.existsSync(dist)) walk(dist, '')
  return found.sort()
}

/** Throw unless `dist` looks like a complete, public-only site build. */
export function assertPublishable(dist) {
  if (!fs.existsSync(path.join(dist, 'index.html'))) {
    throw new Error(
      `${dist} has no index.html; run the build first or pass --dist <dir>`
    )
  }
  const forbidden = findForbiddenFiles(dist)
  if (forbidden.length > 0) {
    const shown = forbidden.slice(0, 5).join(', ')
    const more = forbidden.length > 5 ? ` and ${forbidden.length - 5} more` : ''
    throw new Error(
      `site output contains files that are not public site data: ${shown}${more}`
    )
  }
}
