;(() => {
  'use strict'

  // Inside a board the data is one level up; a standalone copy keeps data/ next to the page.
  const DATA_URLS = ['../data/bench.json', 'data/bench.json']
  const REPO = 'https://github.com/openJiuwen-ai/DigitalMate'

  const $ = (s) => document.querySelector(s)
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  const pct = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? '—' : `${Math.round(Number(v) * 100)}%`)
  const fmt = (v) => {
    if (!v) return '—'
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('zh-CN', { hour12: false })
  }
  const shortSha = (v) => (v ? String(v).slice(0, 7) : '—')

  const STATUS_LABEL = { PASS: '通过', FLAKY: '不稳定', FAIL: '失败', ERROR: '未产出' }
  const STATUS_CLASS = { PASS: 'pass', FLAKY: 'flaky', FAIL: 'fail', ERROR: 'error' }
  const statusChip = (status) => {
    const s = String(status || 'UNKNOWN').toUpperCase()
    const cls = STATUS_CLASS[s] || 'unknown'
    return `<span class="status ${cls}" title="${esc(s)}">${esc(STATUS_LABEL[s] || s)}</span>`
  }

  async function load() {
    for (const url of DATA_URLS) {
      try {
        const res = await fetch(url, { cache: 'no-store' })
        if (res.ok) return res.json()
      } catch {
        // Try the next layout.
      }
    }
    throw new Error('没有找到 data/bench.json。Nightly 跑完后由 Collect DigitalMate bench 工作流生成。')
  }

  // The collector writes { runs: [...] }; accept a single summary or a bare
  // array as well so a hand-written file still renders.
  const normalize = (raw) => {
    if (Array.isArray(raw)) return { updatedAt: null, runs: raw }
    if (raw && Array.isArray(raw.runs)) return raw
    if (raw && raw.kind === 'bench') return { updatedAt: raw.generatedAt, runs: [raw] }
    return { updatedAt: null, runs: [] }
  }

  const benchOf = (run) => (run && run.kind === 'bench' ? run : run && run.bench) || (run && run.task ? run : null)
  const runTime = (run) => run.generatedAt || run.updatedAt || ''
  const runId = (run) => run.runId || ''
  const runNumber = (run) => {
    if (run.runNumber) return String(run.runNumber)
    const match = String(runId(run)).match(/(?:nightly|bench)-(\d+)/)
    return match ? match[1] : ''
  }
  const runLink = (run) => {
    const number = runNumber(run)
    const url = run.runUrl || (number ? `${REPO}/actions/runs/${number}` : '')
    return url ? `<a href="${esc(url)}" target="_blank" rel="noopener">#${esc(number || 'run')}</a>` : '—'
  }

  const tasksOf = (bench) => (Array.isArray(bench && bench.tasks) ? bench.tasks : [])
  const passedOf = (bench) => tasksOf(bench).reduce((sum, task) => sum + (Number(task.passes) || 0), 0)
  const trialsOf = (bench) => {
    if (Number.isFinite(Number(bench.trials))) return Number(bench.trials)
    return tasksOf(bench).reduce((sum, task) => sum + (Number(task.trials) || 0), 0)
  }
  const taskCount = (bench) => {
    if (Number.isFinite(Number(bench.taskCount))) return Number(bench.taskCount)
    return tasksOf(bench).length || (bench.task ? 1 : 0)
  }
  const fmtMs = (value) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
    const ms = Number(value)
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
  }
  const latency = (bench) => {
    const value = bench && bench.latencyMs
    if (!value || typeof value !== 'object') return '—'
    return `${fmtMs(value.p50)} / ${fmtMs(value.p95)}`
  }
  const detailOf = (bench) => {
    if (bench && bench.detail) return String(bench.detail)
    const trials = trialsOf(bench)
    if (!trials) return '—'
    return `${passedOf(bench)}/${trials} 通过`
  }
  const benchmarkName = (bench) => {
    const profile = String(bench.profile || '').trim()
    const task = String(bench.task || '').trim()
    if (profile && task) return `${profile} · ${task}`
    return profile || task || '—'
  }

  const normalizeTask = (task) => {
    const passes = Number(task.passes) || 0
    const trials = Number(task.trials) || 1
    return {
      id: task.id || task.taskId || '',
      title: task.title || '',
      status: task.status || (task.flaky ? 'FLAKY' : passes >= trials ? 'PASS' : passes > 0 ? 'FLAKY' : 'FAIL'),
      trials,
      passes,
      passAt1: Number.isFinite(Number(task.passAt1)) ? Number(task.passAt1) : Number.isFinite(Number(task.passRate)) ? Number(task.passRate) : null,
    }
  }
  const benchmarksOf = (bench) => {
    if (Array.isArray(bench && bench.benchmarks) && bench.benchmarks.length) {
      return bench.benchmarks.map((item) => ({ ...item, tasks: (item.tasks || []).map(normalizeTask) }))
    }
    return [
      {
        name: benchmarkName(bench),
        status: bench.status,
        tasks: (bench.tasks || []).map(normalizeTask),
        trials: trialsOf(bench),
        passAt1: bench.passAt1,
        passAtK: bench.passAtK,
        passHatK: bench.passHatK,
        detail: detailOf(bench),
        latencyMs: bench.latencyMs,
      },
    ]
  }
  const latestWithData = (runs) => runs.find((run) => {
    const bench = benchOf(run)
    return bench && benchmarksOf(bench).length > 0
  }) || runs[0]
  const totalOf = (benchmarks, key) => benchmarks.reduce((sum, item) => sum + (Number(item[key]) || 0), 0)
  const totalTasks = (benchmarks) => benchmarks.reduce((sum, item) => sum + (Array.isArray(item.tasks) ? item.tasks.length : 0), 0)

  function renderLatest(runs) {
    const latest = latestWithData(runs)
    if (!latest) {
      $('#latest').innerHTML = '<div class="empty">还没有 Bench 运行记录。</div>'
      return
    }
    const bench = benchOf(latest)
    if (!bench) {
      $('#latest').innerHTML = '<div class="empty">最近一次 Nightly 没有产出 bench summary。</div>'
      return
    }
    const benchmarks = benchmarksOf(bench)
    const many = benchmarks.length > 1
    $('#latest').innerHTML = [
      card('Bench 结果', statusChip(bench.status), [
        ['Benchmark', many ? `${benchmarks.length} benchmarks` : benchmarks[0].name],
        ['pass@1', many ? '—' : `${pct(benchmarks[0].passAt1)} · ${passedOf(bench)}/${trialsOf(bench)}`],
        ['pass@k', many ? '—' : pct(benchmarks[0].passAtK)],
      ]),
      card('规模', `<span class="mono">${totalTasks(benchmarks)} task</span>`, [
        ['Tasks', String(totalTasks(benchmarks))],
        ['Trials', String(totalOf(benchmarks, 'trials'))],
        ['p50 / p95', many ? '—' : latency(bench)],
      ]),
      card('运行', `<span class="mono">${esc(shortSha(latest.commit || bench.commit))}</span>`, [
        ['时间', fmt(runTime(latest))],
        ['后端', hostOf(latest.backend || bench.backend)],
        ['运行号', runLink(latest)],
      ]),
    ].join('')
  }

  function card(title, chip, rows) {
    return `<article class="card">
      <div class="card-head"><h3>${esc(title)}</h3>${chip}</div>
      <dl>${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>
    </article>`
  }

  function hostOf(url) {
    if (!url) return '—'
    try {
      return new URL(String(url)).host
    } catch {
      return String(url)
    }
  }

  const SUMMARY_HEAD = ['benchmark', 'result', 'tasks', 'trials', 'pass@1', 'pass@k', 'pass^k', 'score / detail', 'p50 / p95', '运行']

  function summaryRows(run) {
    const bench = benchOf(run)
    if (!bench) {
      return [`<tr><td class="muted">—</td><td>${statusChip('ERROR')}</td>${'<td class="muted">—</td>'.repeat(7)}<td>${runLink(run)}</td></tr>`]
    }
    return benchmarksOf(bench).flatMap((item) => {
      const tasks = item.tasks || []
      const toggle = tasks.length
        ? '<button type="button" class="bench-toggle" aria-expanded="false" title="展开 task 列表">▸</button>'
        : '<span class="toggle-spacer" aria-hidden="true"></span>'
      const row = `<tr class="bench-row">
      <td>${toggle}${esc(item.name)}</td>
      <td>${statusChip(item.status)}</td>
      <td class="num">${tasks.length}</td>
      <td class="num">${item.trials || 0}</td>
      <td class="num">${pct(item.passAt1)}</td>
      <td class="num">${pct(item.passAtK)}</td>
      <td class="num">${pct(item.passHatK)}</td>
      <td>${esc(item.detail || '—')}</td>
      <td class="nowrap">${latency(item)}</td>
      <td>${runLink(run)}</td>
    </tr>`
      if (!tasks.length) return [row]
      const taskRows = tasks.map((task) => `<tr>
        <td class="mono">${esc(task.id)}</td>
        <td>${statusChip(task.status)}</td>
        <td class="num">${pct(task.passAt1)}</td>
        <td class="num">${task.passes}/${task.trials}</td>
        <td class="task-title">${esc(task.title)}</td>
      </tr>`).join('')
      return [row, `<tr class="task-row" hidden><td colspan="10"><table class="task-table"><thead><tr><th>task</th><th>result</th><th>pass@1</th><th>passes/trials</th><th>title</th></tr></thead><tbody>${taskRows}</tbody></table></td></tr>`]
    })
  }

  function renderTables(runs) {
    const summary = $('#summary')
    if (!runs.length) {
      summary.innerHTML = '<tbody><tr><td class="empty">暂无记录</td></tr></tbody>'
    } else {
      summary.innerHTML = `<thead><tr>${SUMMARY_HEAD.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${summaryRows(latestWithData(runs)).join('')}</tbody>`
    }

    const history = $('#history')
    if (!runs.length) {
      history.innerHTML = '<tbody><tr><td class="empty">暂无记录</td></tr></tbody>'
      return
    }
    const rows = runs
      .map((run) => {
        const bench = benchOf(run)
        const benchmarks = bench ? benchmarksOf(bench) : []
        const label = benchmarks.length > 1 ? `all (${benchmarks.length})` : benchmarks[0] ? benchmarks[0].name : ''
        return `<tr>
          <td class="nowrap">${esc(fmt(runTime(run)))}</td>
          <td>${bench ? esc(label) : '<span class="muted">—</span>'}</td>
          <td>${bench ? statusChip(bench.status) : statusChip('ERROR')}</td>
          <td class="num">${bench ? pct(bench.passAt1) : '—'}</td>
          <td class="mono">${esc(shortSha(run.commit || (bench && bench.commit)))}</td>
          <td>${runLink(run)}</td>
        </tr>`
      })
      .join('')
    history.innerHTML = `<thead><tr>
      <th>时间</th><th>benchmark</th><th>result</th><th>pass@1</th><th>commit</th><th>运行</th>
    </tr></thead><tbody>${rows}</tbody>`
    document.querySelectorAll('.bench-toggle').forEach((button) => {
      button.addEventListener('click', () => {
        const taskRow = button.closest('tr').nextElementSibling
        if (!taskRow || !taskRow.classList.contains('task-row')) return
        const open = taskRow.hidden
        taskRow.hidden = !open
        button.setAttribute('aria-expanded', String(open))
        button.textContent = open ? '▾' : '▸'
      })
    })
  }

  // ------------------------------------------------------------ trend chart
  // One line per benchmark, shared y-axis. Keep the labels stable even when a
  // run only contains one profile (older nightly runs are Pi-Bench only).
  // GAIA full-run summary, written by the board's bench collector at
  // <board>/data/bench/gaia-165/gaia-165.json. Optional: a board without that
  // file simply does not show the section.
  const GAIA_URLS = ['../data/bench/gaia-165/gaia-165.json', 'data/bench/gaia-165/gaia-165.json']
  const GAIA_RUNS_URLS = ['../data/bench/gaia-165/runs.json', 'data/bench/gaia-165/runs.json']
  const GAIA_BUCKETS = [
    ['PASS', '通过', 'pass', '进分子'],
    ['FAIL', '未通过', 'fail', '进分母，算不通过'],
    ['NOT_RUN', '未运行', 'blocked', '不进分母，单列'],
    ['ERROR', '基建错误', 'error', '不进分母，单列'],
  ]
  const pct1 = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : `${(Number(v) * 100).toFixed(1)}%`)
  const GAIA_BUCKET_LABEL = { PASS: ['通过', 'pass'], FAIL: ['未通过', 'fail'], NOT_RUN: ['未运行', 'blocked'], ERROR: ['基建错误', 'error'] }

  async function loadGaia() {
    for (const url of GAIA_URLS) {
      try {
        const res = await fetch(url, { cache: 'no-store' })
        if (res.ok) return res.json()
      } catch {
        // Optional file: leave the section hidden.
      }
    }
    return null
  }

  // A board may publish several GAIA runs side by side (baseline, Hive, a
  // Nullius run, one per nightly). runs.json names them; the newest first.
  async function loadGaiaRuns() {
    for (const url of GAIA_RUNS_URLS) {
      try {
        const res = await fetch(url, { cache: 'no-store' })
        if (!res.ok) continue
        const got = await res.json()
        const runs = Array.isArray(got) ? got : got.runs
        if (Array.isArray(runs) && runs.length) {
          return { base: url.slice(0, url.lastIndexOf('/') + 1), runs }
        }
      } catch {
        // fall through to the single gaia-165.json path
      }
    }
    return null
  }

  // A release run may carry a three-line report: this run's numbers, the task-level move
  // against the previous run, and whether that move is inside the pass@3 spread. Runs
  // without a report (older entries, smoke runs, other boards) keep the block hidden.
  function renderReport(run) {
    const el = $('#gaia-report')
    if (!el) return
    const report = run && run.report
    const lines = Array.isArray(report) ? report : (report && Array.isArray(report.lines) ? report.lines : [])
    if (!lines.length) {
      el.hidden = true
      el.innerHTML = ''
      el.removeAttribute('data-tone')
      return
    }
    el.innerHTML = lines.map((line, i) => {
      const text = typeof line === 'string' ? line : (line && line.text) || ''
      return `<div class="gaia-report-line"><span class="gaia-report-n">${i + 1}</span><span>${esc(text)}</span></div>`
    }).join('')
    const tone = (report && report.tone) || ''
    if (tone) el.dataset.tone = tone
    else el.removeAttribute('data-tone')
    el.hidden = false
  }

  async function initGaia() {
    const pick = await loadGaiaRuns()
    if (!pick) {
      renderGaia(await loadGaia())
      return
    }
    const sel = $('#gaia-run')
    const detail = $('#gaia-detail')
    sel.innerHTML = pick.runs.map((r, i) => `<option value="${i}">${esc(r.label || r.id)}</option>`).join('')
    const apply = async (i) => {
      const run = pick.runs[i]
      if (!run) return
      try {
        const res = await fetch(pick.base + run.file, { cache: 'no-store' })
        if (!res.ok) throw new Error(run.file + ' ' + res.status)
        const det = $('#gaia-details')
        if (det && det.open) det.open = false      // a stale table must not survive a switch
        const table = $('#gaia-tasks')
        if (table) table.innerHTML = ''
        renderGaia(await res.json())
        const meta = $('#gaia-meta')
        if (meta) meta.textContent = [run.window, run.note].filter(Boolean).join(' · ')
        renderReport(run)
        if (detail) detail.href = '../data/bench/gaia-165/index.html#run-' + encodeURIComponent(run.id)
        // A run may publish a public evidence bundle (GitHub release asset); link it when present.
        const dl = $('#gaia-download')
        if (dl) {
          const ev = run.evidence || {}
          if (ev.bundle_url) {
            dl.href = ev.bundle_url
            dl.textContent = '下载本轮数据 ↓'

            dl.hidden = false
            dl.title = ev.bundle_sha256 ? `sha256 ${ev.bundle_sha256}` : ''
          } else {
            dl.hidden = true
            dl.removeAttribute('href')
            dl.title = ''
          }
        }
      } catch (e) {
        const kpis = $('#gaia-kpis')
        if (kpis) kpis.innerHTML = card('加载失败', esc(String(e && e.message ? e.message : e)), [])
      }
    }
    sel.addEventListener('change', () => apply(Number(sel.value)))
    await apply(0)
  }

  // GAIA labels every task L1/L2/L3; a few old runs predate that field, so
  // return only the levels that actually appear.
  const levelStats = (tasks) => {
    const levels = new Map()
    for (const task of tasks) {
      const level = Number(task.level)
      if (!level) continue
      if (!levels.has(level)) levels.set(level, { level, n: 0, passed: 0 })
      const row = levels.get(level)
      const bucket = String(task.bucket || task.status || '').toUpperCase().split('(')[0]
      row.n += 1
      if (bucket === 'PASS') row.passed += 1
    }
    return [...levels.values()].sort((a, b) => a.level - b.level)
  }

  function renderGaia(g) {
    if (!g || !Array.isArray(g.tasks) || !g.tasks.length) return
    const raw = g.raw || {}
    const prod = g.product || {}
    const buckets = g.buckets || {}
    const n = Number(raw.n) || g.tasks.length
    const notRun = Number(buckets.NOT_RUN) || 0
    const errors = Number(buckets.ERROR) || 0
    const judged = Number(prod.den) || n - notRun - errors
    const lat = g.latency_ms || {}
    const levels = levelStats(g.tasks)
    const listOf = (obj) => Object.entries(obj || {}).map(([k, v]) => `${k} ${v}`).join(' · ')

    $('#gaia-meta').textContent = [g.window, '单 trial', g.backend ? '集群内专用后端' : ''].filter(Boolean).join(' · ')
    $('#gaia-kpis').innerHTML = [
      card('raw pass@1', `<span class="mono">${raw.pass ?? '—'}/${n}</span>`, [
        ['含义', 'PASS ÷ 全部任务；没跑成、基建错误的也算不通过'],
        ['值', `<b>${pct1(raw.rate)}</b>`],
      ]),
      card('product pass@1', `<span class="mono">${prod.pass ?? '—'}/${judged}</span>`, [
        ['含义', 'PASS ÷ 可判分任务（剔除 NOT_RUN 与 ERROR）'],
        ['值', `<b>${pct1(prod.rate)}</b>`],
      ]),
      ...(levels.length ? [card('难度分层', '<span class="mono">raw 通过 / 题数</span>', levels.map((item) => [
        `L${item.level}`,
        `<b>${item.passed}/${item.n}</b> <span class="muted">${pct1(item.passed / item.n)}</span>`,
      ]))] : []),
      card('可判分率', `<span class="mono">${judged}/${n}</span>`, [
        ['含义', '可判分 ÷ 全部；低于 80% 时 product 只能算有限覆盖'],
        ['值', `<b>${pct1(judged / n)}</b>`],
      ]),
      card('不可判率', `<span class="mono">${notRun + errors}/${n}</span>`, [
        ['含义', '(NOT_RUN + ERROR) ÷ 全部；本项目红线 20%'],
        ['值', `<b>${pct1((notRun + errors) / n)}</b>`],
      ]),
      card('p50 / p95', `<span class="mono">${lat.n ? `n=${lat.n}` : '全部任务'}</span>`, [
        ['含义', '单任务墙钟时长；不含上传即被拒的任务'],
        ['值', `<b>${fmtMs(lat.p50)} / ${fmtMs(lat.p95)}</b>`],
      ]),
    ].join('')

    const groups = g.groups || {}
    const bar = (item) => {
      const rate = Number(item.product) || 0
      return `<div class="gaia-bar"><span class="label">${esc(item.key)} <i>${item.n} 条</i></span>` +
        `<span class="track"><span class="fill" style="width:${Math.max(1.5, rate * 100).toFixed(1)}%"></span></span>` +
        `<span class="value">${pct1(rate)}</span></div>`
    }
    const block = (title, items) => items && items.length
      ? `<h4>${esc(title)}</h4>${items.map(bar).join('')}`
      : ''
    $('#gaia-chart').innerHTML = block('能力类型（product 完成率）', groups.type) +
      block('步骤数（product 完成率）', groups.steps) +
      block('是否带附件（product 完成率）', groups.file)

    $('#gaia-buckets').innerHTML = `<thead><tr><th>分桶</th><th class="num">条数</th><th class="num">占全部</th><th>product 分母</th><th>说明</th></tr></thead><tbody>${
      GAIA_BUCKETS.map(([key, label, cls, role]) => {
        const count = Number(buckets[key]) || 0
        const why = key === 'NOT_RUN' ? listOf(g.not_run) || '—'
          : key === 'FAIL' ? listOf(g.fail) || '—'
            : key === 'PASS' ? '答对' : '连接断开 / 模型服务异常'
        return `<tr><td><span class="status ${cls}">${esc(label)}</span></td><td class="num">${count}</td><td class="num">${pct1(count / n)}</td><td>${esc(role)}</td><td class="mono">${esc(why)}</td></tr>`
      }).join('')
    }</tbody>`

    $('#gaia-note').textContent = `分类口径：GAIA 只公开 Level、是否需附件和每题标注的步数/工具数，没有“推理 vs 搜索”标签；这里以“工具数 = 0”作纯推理的代理，其余算工具/检索，属代理分类。柱长用 product pass@1（PASS ÷ 可判分）。原口径：官方 scorer 移植 + 适配 prompt（末行要求 Final answer:）+ 只认显式答案行；validation 自评，不是官方榜单分。引用须同时带镜像 digest、后端与单 trial。后端：${g.backend || '—'}`

    const details = $('#gaia-details')
    let filled = false
    const fillTasks = () => {
      if (filled) return
      filled = true
      const withTok = g.tasks.some((t) => t.tokensIn !== undefined || t.tokensOut !== undefined)
      const tok = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString())
      const rows = g.tasks.map((t) => {
        const bucket = String(t.bucket || '').split('(')[0].toUpperCase()
        const [label, cls] = GAIA_BUCKET_LABEL[bucket] || ['—', 'unknown']
        const ms = Number(t.durationMs) > 0 ? fmtMs(t.durationMs) : '—'
        const steps = t.steps === null || t.steps === undefined ? '—' : esc(t.steps)
        const kind = t.type ? esc(t.type) : '—'
        const tokCells = withTok ? `<td class="num">${tok(t.tokensIn)}</td><td class="num">${tok(t.tokensOut)}</td>` : ''
        return `<tr><td class="mono">${esc(t.id)}</td><td class="num">${t.level ? `L${esc(t.level)}` : '—'}</td><td>${kind}</td><td class="num">${steps}</td><td>${t.hasFile ? '是' : '否'}</td>${tokCells}<td><span class="status ${cls}">${label}</span></td><td class="mono">${esc(t.reason || '—')}</td><td class="num">${ms}</td></tr>`
      }).join('')
      const tokHead = withTok ? '<th class="num">输入 tkn</th><th class="num">输出 tkn</th>' : ''
      $('#gaia-tasks').innerHTML = `<thead><tr><th>task</th><th class="num">难度</th><th>类型</th><th class="num">步数</th><th>附件</th>${tokHead}<th>结果</th><th>原因</th><th class="num">时长</th></tr></thead><tbody>${rows}</tbody>`
    }
    details.addEventListener('toggle', () => {
      if (details.open) fillTasks()
    })
    $('#gaia-block').hidden = false
  }

  const SERIES = [
    { key: 'gaia', label: 'GAIA', match: /GAIA/i, color: '#4e79a7' },
    { key: 'past', label: 'PAST-Bench', match: /PAST/i, color: '#f28e2b' },
    { key: 'pi', label: 'Pi-Bench', match: /Pi-Bench/i, color: '#59a14f' },
    { key: 'vita', label: 'VitaBench', match: /VitaBench/i, color: '#e15759' },
    { key: 'vibelife', label: 'VibeLife office', match: /VibeLife/i, color: '#b07aa1' },
  ]
  const seriesFor = (name) => SERIES.find((item) => item.match.test(name)) || { key: name, label: name, color: '#8b949e' }
  const scoreOf = (item) => {
    const passAt1 = item.passAt1
    if (passAt1 !== null && passAt1 !== undefined && passAt1 !== '' && Number.isFinite(Number(passAt1))) {
      return Number(passAt1)
    }
    const match = String(item.detail || '').match(/^([0-9.]+)/)
    return match ? Number(match[1]) : null
  }
  const metricValue = (item, metric) => {
    if (!item) return null
    if (metric === 'latency') {
      const ms = Number(item.latencyMs && item.latencyMs.p50)
      return Number.isFinite(ms) ? ms / 1000 : null
    }
    const value = scoreOf(item)
    return Number.isFinite(value) ? value * 100 : null
  }
  const xLabel = (run) => {
    const d = new Date(runTime(run))
    if (Number.isNaN(d.getTime())) return '—'
    return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
  }

  let lastRuns = []
  let chartMetric = 'pass'

  function renderChart(runs) {
    const target = $('#chart')
    const note = $('#chart-note')
    if (!target) return
    const ordered = runs.slice().sort((a, b) => new Date(runTime(a)) - new Date(runTime(b)))
    const points = ordered.map((run) => {
      const bench = benchOf(run)
      return { run, items: bench ? benchmarksOf(bench) : [] }
    })
    const series = SERIES.map((spec) => ({
      ...spec,
      values: points
        .map((point, index) => {
          const item = point.items.find((candidate) => seriesFor(candidate.name).key === spec.key)
          const value = metricValue(item, chartMetric)
          return value === null ? null : { index, value, item, run: point.run }
        })
        .filter(Boolean),
    })).filter((item) => item.values.length)
    if (!series.length) {
      target.innerHTML = '<div class="chart-empty">还没有可画趋势的 benchmark 数据。</div>'
      note.textContent = ''
      return
    }
    const width = 1000
    const height = 280
    const left = 48
    const right = 16
    const top = 16
    const bottom = 36
    const plotW = width - left - right
    const plotH = height - top - bottom
    const maxValue = Math.max(...series.flatMap((item) => item.values.map((point) => point.value)), chartMetric === 'pass' ? 100 : 1)
    const yMax = chartMetric === 'pass' ? 100 : Math.max(1, Math.ceil(maxValue * 1.2))
    const xAt = (index) => (points.length === 1 ? left + plotW / 2 : left + (index * plotW) / (points.length - 1))
    const yAt = (value) => top + plotH - (Math.max(0, value) / yMax) * plotH
    const ticks = [0, 1, 2, 3, 4].map((index) => {
      const value = (yMax * index) / 4
      return { value, y: yAt(value) }
    })
    const labelEvery = Math.max(1, Math.ceil(points.length / 8))
    const grid = ticks
      .map(
        (tick) =>
          `<line class="gridline" x1="${left}" y1="${tick.y.toFixed(1)}" x2="${width - right}" y2="${tick.y.toFixed(1)}"></line>
           <text class="tick" x="${left - 8}" y="${(tick.y + 3).toFixed(1)}" text-anchor="end">${chartMetric === 'pass' ? `${Math.round(tick.value)}%` : `${tick.value.toFixed(1)}s`}</text>`,
      )
      .join('')
    const xAxis = points
      .map((point, index) =>
        index % labelEvery === 0 || index === points.length - 1
          ? `<text class="tick" x="${xAt(index).toFixed(1)}" y="${height - 14}" text-anchor="middle">${esc(xLabel(point.run))}</text>`
          : '',
      )
      .join('')
    const lines = series
      .map((item) => {
        const coords = item.values.map((point) => `${xAt(point.index).toFixed(1)},${yAt(point.value).toFixed(1)}`).join(' ')
        const path =
          item.values.length > 1
            ? `<polyline class="series-line" points="${coords}" stroke="${item.color}"></polyline>`
            : ''
        const dots = item.values
          .map(
            (point) =>
              `<circle class="series-dot" cx="${xAt(point.index).toFixed(1)}" cy="${yAt(point.value).toFixed(1)}" r="3.5" fill="${item.color}">
                <title>${esc(item.label)} · ${esc(xLabel(point.run))} · ${chartMetric === 'pass' ? `${point.value.toFixed(1)}%` : `${point.value.toFixed(2)}s`}</title>
              </circle>`,
          )
          .join('')
        return path + dots
      })
      .join('')
    const legend = series
      .map((item) => `<span><i style="background:${item.color}"></i>${esc(item.label)}</span>`)
      .join('')
    target.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Bench 趋势图">
      ${grid}
      <line class="axis" x1="${left}" y1="${top + plotH}" x2="${width - right}" y2="${top + plotH}"></line>
      ${xAxis}
      ${lines}
    </svg><div class="chart-legend">${legend}</div>`
    note.textContent =
      chartMetric === 'pass'
        ? '每个点是一轮运行；通过率取 pass@1，VibeLife 取加权得分。至少两轮后才会出现连线。'
        : '每个点是一轮运行；p50 为查询发出到消息接收，单位秒。至少两轮后才会出现连线。'
  }

  document.querySelectorAll('[data-metric]').forEach((button) => {
    button.addEventListener('click', () => {
      chartMetric = button.dataset.metric
      document.querySelectorAll('[data-metric]').forEach((item) => item.classList.toggle('active', item === button))
      renderChart(lastRuns)
    })
  })

  // A line chart over the runs runs.json lists: raw, product, and the two capability types.
  async function renderGaiaTrend() {
    const target = $('#gaia-trend')
    if (!target) return
    const pick = await loadGaiaRuns()
    if (!pick || !pick.runs.length) {
      target.innerHTML = '<div class="muted small">还没有可画的 GAIA 运行。</div>'
      return
    }
    const runs = pick.runs.slice().sort((a, b) => String(a.label || '').localeCompare(String(b.label || '')))
    const SERIES = [
      { key: 'raw', label: 'raw 通过率', color: '#1f6feb', pick: (r) => r.rate },
      { key: 'product', label: 'product 通过率', color: '#2da44e', pick: (r) => r.product },
      { key: 'tools', label: '工具/检索', color: '#bf8700', pick: (r) => (r.byType || {})['工具/检索'] },
      { key: 'reason', label: '纯推理', color: '#8250df', pick: (r) => (r.byType || {})['纯推理'] },
    ]
    const W = 780, H = 312, padL = 46, padR = 18, padT = 16, padB = 66
    const plotW = W - padL - padR, plotH = H - padT - padB
    const xAt = (i) => padL + (runs.length === 1 ? plotW / 2 : (plotW * i) / (runs.length - 1))
    const yAt = (v) => padT + plotH * (1 - v)
    const pct = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 1000) / 10}%`)
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) =>
      `<line x1="${padL}" y1="${yAt(t)}" x2="${W - padR}" y2="${yAt(t)}" stroke="currentColor" stroke-opacity="0.12"></line>` +
      `<text x="${padL - 8}" y="${yAt(t) + 3.5}" text-anchor="end" font-size="10">${Math.round(t * 100)}%</text>`).join('')
    const lines = SERIES.map((spec) => {
      const pts = runs.map((r, i) => ({ x: xAt(i), y: yAt(spec.pick(r)), v: spec.pick(r) }))
        .filter((pt) => pt.v !== null && pt.v !== undefined)
      if (!pts.length) return ''
      const d = pts.map((pt, i) => `${i ? 'L' : 'M'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')
      const marks = pts.map((pt) =>
        `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.5" fill="${spec.color}"></circle>` +
        `<title>${esc(spec.label)} · ${pct(pt.v)}</title>`).join('')
      return `<path d="${d}" fill="none" stroke="${spec.color}" stroke-width="2"></path>${marks}`
    }).join('')
    const xLabels = runs.map((r, i) => {
      const when = String(r.date || r.label || '').slice(5, 10)
      const commit = String(r.commit || '').slice(0, 12)
      return `<text x="${xAt(i)}" y="${H - padB + 17}" text-anchor="middle" font-size="10">${esc(when)}</text>` +
             (commit ? `<text x="${xAt(i)}" y="${H - padB + 30}" text-anchor="middle" font-size="9" opacity="0.65">${esc(commit)}</text>` : '')
    }).join('')
    const legend = SERIES.map((spec) =>
      `<span style="display:inline-flex;align-items:center;gap:5px;margin-right:14px;font-size:12px">` +
      `<i style="width:14px;height:3px;background:${spec.color};display:inline-block;border-radius:2px"></i>${esc(spec.label)}</span>`).join('')
    target.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="GAIA 全量趋势">` +
      `${ticks}${lines}${xLabels}</svg><div class="chart-legend" style="margin-top:6px">${legend}</div>`
    const note = $('#gaia-trend-note')
    if (note) note.textContent = `共 ${runs.length} 次运行（旧 → 新）。raw = PASS/全部；product = PASS/可判分（剔除未跑完）；工具/检索与纯推理取各轮的分组通过率。`
  }

  // ------------------------------------------------------------ task matrix
  // One row per GAIA task, one column per run in runs.json (old → new), so a
  // regression or a fix is visible without opening each run separately.
  const MATRIX_STATUS = {
    PASS: { cls: 'pass', short: 'P', label: '通过' },
    FAIL: { cls: 'fail', short: 'F', label: '未通过' },
    NOT_RUN: { cls: 'blocked', short: 'N', label: '未运行' },
    ERROR: { cls: 'error', short: 'E', label: '基建错误' },
    UNKNOWN: { cls: 'unknown', short: '?', label: '未知' },
  }
  const bucketOf = (task) => {
    const key = String((task && (task.bucket || task.status)) || '').toUpperCase().split('(')[0]
    return MATRIX_STATUS[key] ? key : 'UNKNOWN'
  }
  const dayLabel = (run) => String(run.date || run.label || '').slice(5, 10) || '—'

  let matrixData = null
  let matrixFilter = 'all'
  let matrixQuery = ''

  async function initMatrix() {
    const target = $('#matrix')
    if (!target) return
    const pick = await loadGaiaRuns()
    if (!pick || !pick.runs.length) {
      target.innerHTML = '<div class="empty">还没有可对比的 GAIA 运行。</div>'
      return
    }
    const columns = pick.runs.slice().sort((a, b) =>
      String(a.date || a.label || '').localeCompare(String(b.date || b.label || '')) ||
      String(a.window || '').localeCompare(String(b.window || '')))
    const details = await Promise.all(columns.map(async (run) => {
      try {
        const res = await fetch(pick.base + run.file, { cache: 'no-store' })
        return res.ok ? await res.json() : null
      } catch {
        return null
      }
    }))
    const rows = new Map()
    columns.forEach((col, index) => {
      const g = details[index]
      col.detail = g
      if (!g || !Array.isArray(g.tasks)) return
      for (const task of g.tasks) {
        if (!task.id) continue
        let row = rows.get(task.id)
        if (!row) {
          row = { id: task.id, cells: new Map(), seen: 0, passRuns: 0, level: null, type: '' }
          rows.set(task.id, row)
        }
        row.cells.set(col.id, task)
        row.seen += 1
        if (bucketOf(task) === 'PASS') row.passRuns += 1
        if (task.level) row.level = task.level
        if (task.type) row.type = task.type
      }
    })
    matrixData = { columns, rows: [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1)) }
    document.querySelectorAll('[data-filter]').forEach((button) => {
      button.addEventListener('click', () => {
        matrixFilter = button.dataset.filter
        document.querySelectorAll('[data-filter]').forEach((item) => item.classList.toggle('active', item === button))
        renderMatrix()
      })
    })
    $('#matrix-search').addEventListener('input', (event) => {
      matrixQuery = event.target.value || ''
      renderMatrix()
    })
    renderMatrix()
  }

  function renderMatrix() {
    const target = $('#matrix')
    if (!target || !matrixData) return
    const { columns, rows } = matrixData
    const latest = columns[columns.length - 1]
    const previous = columns.length > 1 ? columns[columns.length - 2] : null
    const cellOf = (row, col) => (col ? row.cells.get(col.id) : null)

    let fixed = 0
    let regressed = 0
    let stillFailing = 0
    let added = 0
    let missing = 0
    for (const row of rows) {
      const now = cellOf(row, latest)
      const before = cellOf(row, previous)
      if (now && !before) added += 1
      if (!now && before) missing += 1
      if (!now || !before) continue
      const a = bucketOf(before)
      const b = bucketOf(now)
      if (a !== 'PASS' && b === 'PASS') fixed += 1
      else if (a === 'PASS' && b !== 'PASS') regressed += 1
      else if (b !== 'PASS') stillFailing += 1
    }
    $('#matrix-summary').textContent = previous
      ? `最新两轮对比（${dayLabel(previous)} → ${dayLabel(latest)}）：修复 ${fixed} · 回归 ${regressed} · 持续未通过 ${stillFailing} · 新增题 ${added} · 本轮缺席 ${missing}`
      : '只有一轮数据，至少两轮后才能对比变化。'

    const query = matrixQuery.trim().toLowerCase()
    const visible = rows.filter((row) => {
      if (query && !row.id.toLowerCase().includes(query)) return false
      if (matrixFilter === 'all') return true
      const now = cellOf(row, latest)
      const before = cellOf(row, previous)
      if (matrixFilter === 'failing') return now && bucketOf(now) !== 'PASS'
      if (!now || !before) return false
      const a = bucketOf(before)
      const b = bucketOf(now)
      if (matrixFilter === 'changed') return a !== b
      if (matrixFilter === 'regressed') return a === 'PASS' && b !== 'PASS'
      return true
    })

    const head = columns.map((col) => {
      const tip = `${col.label || col.id}${col.window ? `\n${col.window}` : ''}${col.note ? `\n${col.note}` : ''}`
      const commit = String(col.commit || '').slice(0, 7)
      return `<th class="run-col" title="${esc(tip)}"><a class="run-date" href="../data/bench/gaia-165/index.html#run-${esc(encodeURIComponent(col.id))}" target="_blank" rel="noopener">${esc(dayLabel(col))}</a><span class="run-score">${pct1(col.rate)}</span><span class="run-commit mono">${esc(commit)}</span></th>`
    }).join('')
    const body = visible.map((row) => {
      const cells = columns.map((col, index) => {
        const task = cellOf(row, col)
        if (!task) return '<td class="cell"><span class="cell-none" title="本轮未包含此题">·</span></td>'
        const bucket = bucketOf(task)
        const spec = MATRIX_STATUS[bucket]
        const tip = [
          col.label || col.id,
          `${spec.label}（${task.bucket || task.status}）`,
          task.reason ? `原因 ${task.reason}` : '',
          Number(task.durationMs) > 0 ? `时长 ${fmtMs(task.durationMs)}` : '',
          task.tokensIn !== undefined ? `tokens ${Number(task.tokensIn).toLocaleString()} in / ${Number(task.tokensOut || 0).toLocaleString()} out` : '',
        ].filter(Boolean).join('\n')
        const isLatest = index === columns.length - 1 ? ' latest' : ''
        return `<td class="cell${isLatest}"><span class="cell-mark ${spec.cls}" title="${esc(tip)}">${spec.short}</span></td>`
      }).join('')
      return `<tr>
        <td class="task-col"><div class="task-line"><span class="mono task-id">${esc(row.id)}</span>${row.level ? `<span class="lvl">L${esc(row.level)}</span>` : ''}${row.type ? `<span class="task-type">${esc(row.type)}</span>` : ''}</div></td>
        ${cells}
        <td class="rate-col"><span class="mono">${row.passRuns}/${row.seen}</span><span class="rate-bar"><span style="width:${(row.seen ? (row.passRuns / row.seen) * 100 : 0).toFixed(0)}%"></span></span></td>
      </tr>`
    }).join('')
    target.innerHTML = `<div class="scroll"><table class="matrix">
      <thead><tr><th class="task-col">题目（${visible.length}/${rows.length}）</th>${head}<th class="rate-col">通过轮次</th></tr></thead>
      <tbody>${body || '<tr><td class="empty" colspan="99">没有符合筛选条件的题目。</td></tr>'}</tbody>
    </table></div>`
    $('#matrix-note').textContent = `共 ${columns.length} 轮（旧 → 新），列头为该轮日期、raw pass@1 与 commit，点击日期看该轮逐题明细。P 通过 · F 未通过 · N 未运行（不进 product 分母） · E 基建错误 · · 本轮未包含；悬停单元格查看失败原因、时长与 token。`
  }

  async function main() {
    try {
      const pick = await loadGaiaRuns()
      if (pick) {
        const line = $('#source-line')
        if (line) line.textContent = `${pick.runs.length} 次 GAIA 全量运行 · 数据来自 runs.json`
      }
      await initGaia()
      await renderGaiaTrend()
      await initMatrix()
    } catch (err) {
      const box = $('#error')
      if (box) { box.hidden = false; box.textContent = err.message || String(err) }
    }
  }

  main()
})()
