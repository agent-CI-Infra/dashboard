import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { assertPublishable, findForbiddenFiles } from './site-artifact.mjs'

function site(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'site-artifact-'))
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, ...relative.split('/'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  return root
}

const PUBLIC_SITE = {
  'index.html': '<!doctype html><title>dashboard</title>\n',
  'assets/app.js': 'console.log("ok")\n',
  'data/ecosystem.json': '{}\n',
  'boards/acme/widget/index.html': '<!doctype html><title>board</title>\n',
  'boards/acme/widget/data/snapshot.json': '{}\n',
  'boards/boards.json': '{}\n',
}

test('accepts a public site build', () => {
  const dist = site(PUBLIC_SITE)
  try {
    assert.deepEqual(findForbiddenFiles(dist), [])
    assert.doesNotThrow(() => assertPublishable(dist))
  } finally {
    fs.rmSync(dist, { recursive: true, force: true })
  }
})

test('lists board configuration, sync state and source or credential files', () => {
  const dist = site({
    ...PUBLIC_SITE,
    'boards/acme/widget/board-config.json': '{}\n',
    'boards/acme/widget/.sync/state.json': '{}\n',
    'boards/acme/widget/publish.py': 'print("x")\n',
    'boards/acme/widget/.env': 'TOKEN=x\n',
    'boards/acme/widget/.env.local': 'TOKEN=x\n',
    'boards/acme/widget/local.env': 'TOKEN=x\n',
    'boards/acme/widget/cert.pem': '-----BEGIN-----\n',
    'boards/acme/widget/board.PY': 'print("x")\n',
  })
  try {
    assert.deepEqual(findForbiddenFiles(dist), [
      'boards/acme/widget/.env',
      'boards/acme/widget/.env.local',
      'boards/acme/widget/.sync',
      'boards/acme/widget/board-config.json',
      'boards/acme/widget/board.PY',
      'boards/acme/widget/cert.pem',
      'boards/acme/widget/local.env',
      'boards/acme/widget/publish.py',
    ])
    assert.throws(() => assertPublishable(dist), /not public site data/)
  } finally {
    fs.rmSync(dist, { recursive: true, force: true })
  }
})

test('rejects a directory without an index.html', () => {
  const dist = site({ 'assets/app.js': 'console.log("ok")\n' })
  try {
    assert.throws(() => assertPublishable(dist), /has no index\.html/)
  } finally {
    fs.rmSync(dist, { recursive: true, force: true })
  }
})

test('a missing directory has nothing to publish', () => {
  const missing = path.join(os.tmpdir(), 'site-artifact-does-not-exist')
  assert.deepEqual(findForbiddenFiles(missing), [])
  assert.throws(() => assertPublishable(missing), /has no index\.html/)
})
