import assert from 'node:assert/strict'
import test from 'node:test'

import { parseArgs } from './cli-args.mjs'

const SPEC = {
  '--repo': 'value',
  '--deploy-workflow': 'value',
  '--queued-minutes': 'number',
  '--json': 'flag',
}

test('parses values, numbers and flags', () => {
  assert.deepEqual(
    parseArgs(
      ['--repo', 'acme/dashboard', '--deploy-workflow', 'deploy.yml', '--queued-minutes', '45', '--json'],
      SPEC
    ),
    {
      repo: 'acme/dashboard',
      deployWorkflow: 'deploy.yml',
      queuedMinutes: 45,
      json: true,
    }
  )
})

test('accepts the --name=value form and an empty argument list', () => {
  assert.deepEqual(parseArgs(['--repo=acme/dashboard', '--queued-minutes=0'], SPEC), {
    repo: 'acme/dashboard',
    queuedMinutes: 0,
  })
  assert.deepEqual(parseArgs([], SPEC), {})
})

test('rejects unknown options, missing values and bad numbers', () => {
  assert.throws(() => parseArgs(['--nope'], SPEC), /unknown option: --nope/)
  assert.throws(() => parseArgs(['--repo'], SPEC), /--repo needs a value/)
  assert.throws(() => parseArgs(['--queued-minutes', 'soon'], SPEC), /non-negative number/)
  assert.throws(() => parseArgs(['--queued-minutes', '-1'], SPEC), /non-negative number/)
  assert.throws(() => parseArgs(['--json=yes'], SPEC), /--json does not take a value/)
})
