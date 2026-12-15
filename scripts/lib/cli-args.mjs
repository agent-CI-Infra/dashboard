/**
 * Tiny dependency-free option parser for the maintenance scripts.
 *
 * `spec` maps an option to `'flag'`, `'value'` or `'number'`:
 *
 *   parseArgs(['--repo', 'a/b', '--json'], { '--repo': 'value', '--json': 'flag' })
 *   // → { repo: 'a/b', json: true }
 *
 * Options may be written `--name value` or `--name=value`; dashes in the
 * name become camelCase in the result (`--deploy-workflow` → `deployWorkflow`).
 * Unknown options and missing values throw so the caller can exit with a
 * usage error.
 */
export function parseArgs(argv, spec) {
  const values = {}
  for (let index = 0; index < argv.length; index += 1) {
    let name = argv[index]
    let inline = null
    const equals = name.indexOf('=')
    if (name.startsWith('--') && equals > 0) {
      inline = name.slice(equals + 1)
      name = name.slice(0, equals)
    }

    const kind = spec[name]
    if (!kind) throw new Error(`unknown option: ${name}`)
    const key = name.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())

    if (kind === 'flag') {
      if (inline !== null) throw new Error(`${name} does not take a value`)
      values[key] = true
      continue
    }

    let raw = inline
    if (raw === null) {
      index += 1
      if (index >= argv.length) throw new Error(`${name} needs a value`)
      raw = argv[index]
    }

    if (kind === 'number') {
      const parsed = Number(raw)
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`${name} needs a non-negative number, got ${raw}`)
      }
      values[key] = parsed
      continue
    }
    values[key] = raw
  }
  return values
}
