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
      return bench.benchmarks.map((item) => ({ ...item, tasks: Array.isArray(item.tasks) ? item.tasks.map(normalizeTask) : item.tasks }))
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

  function configRows(rows) {
    return rows.filter(([, value]) => value != null && value !== '')
      .map(([key, value]) => '<tr><th scope="row">' + esc(key) + '</th><td>' + esc(value) + '</td></tr>').join('')
  }

  function renderConfig(name, row) {
    const meta = row.run || row.meta || {}
    const rows = [['数据集', name], ['分支', row.branch], ['运行时间', meta.window || row.date]]
    for (const part of (meta.note || '').split('·').map(s => s.trim()).filter(Boolean)) {
      if (/^(自动夜间|手动重跑)$/.test(part)) rows.push(['运行方式', part])
      else if (/^\d+\s*(并发|副本并行)$/.test(part)) rows.push(['并发', part])
      else if (/^单题\s+\d/.test(part)) rows.push(['单题时限', part.replace(/^单题\s*/, '')])
      else if (/^deepseek-/i.test(part)) rows.push(['模型', part])
      else if (part.includes('PAGE_READ_PROXY')) rows.push(['页面读取', part])
      else if (part.startsWith('Keenable=')) rows.push(['Keenable', part.slice('Keenable='.length)])
      else rows.push(['运行说明', part])
    }
    if (row.item) rows.push(['Trials', row.item.trials], ['阶段', row.item.stage])
    $('#run-config').innerHTML = configRows(rows)
  }

  function showLink(id, url, text) {
    const link = $(id)
    link.hidden = !/^https?:\/\//i.test(url || '')
    if (link.hidden) link.removeAttribute('href')
    else link.href = url
    link.textContent = text
  }

  function showRuns(name, records, base, current) {
    const select = $('#bench-run')
    select.replaceChildren(...records.map((row, i) =>
      new Option(row.run?.label || [row.date, row.meta?.runId].filter(Boolean).join(' · '), String(i))))
    const updateScore = scoreView(records, base, current)
    const updatePerformance = performanceView(records, base, current)
    const updateTasks = taskResults(records, base, current)
    function display() {
      const row = records[Number(select.value)]
      const run = row.run || row.meta || {}
      updateScore(row)
      updatePerformance(row)
      updateTasks(row)
      renderConfig(name, row)
      renderReport(run)
      $('#analysis').hidden = $('#gaia-report').hidden
      const detailUrl = row.run && base ? new URL(base + 'index.html#run-' + encodeURIComponent(run.id), document.baseURI).href : row.url
      showLink('#run-source', detailUrl, row.run ? '逐题明细（含每例 token）→' : '原始运行记录 →')
      showLink('#run-download', run.evidence?.bundle_url, '下载本轮数据 ↓')
      $('#run-download').title = run.evidence?.bundle_sha256 || ''
    }
    select.onchange = display
    display()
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
  const scoreGroups = [
    ['raw pass@1', ['raw']], ['product pass@1', ['product']],
    ['难度分层', ['L1', 'L2', 'L3']], ['Error 率', ['error']],
    ['能力类型', ['工具/检索', '纯推理']],
  ]

  function scores(row, data) {
    const run = row.run || {}
    const values = { raw: data?.raw?.rate ?? run.rate ?? row.item?.passAt1 ?? row.item?.['pass@1'],
      product: data?.product?.rate ?? run.product, ...run.byType }
    if (data?.buckets && data.raw?.n > 0) {
      values.error = ((data.buckets.ERROR || 0) + (data.buckets.NOT_RUN || 0)) / data.raw.n
    }
    for (const level of levelStats(data?.tasks || [])) values['L' + level.level] = level.passed / level.n
    for (const group of data?.groups?.type || []) values[group.key] = group.product
    return values
  }

  // Published distributions only. Units in the source are ms, counts, tokens and a 0–1 ratio.
  const performanceMetrics = [
    ['墙钟时长', 's', 'wallMs'], ['Model-call 次数', '次', 'modelCalls'],
    ['LLM 耗时', 's', 'llmMs'], ['Input tokens', 'tokens', 'inputTokens'],
    ['Output tokens', 'tokens', 'outputTokens'], ['Tool-call 次数', '次', 'toolCalls'],
    ['Tool 耗时', 's', 'toolMs'], ['其他阶段耗时', 's', 'otherMs'], ['Cache 命中率', '%', 'cacheHitRate'],
  ]
  const statLabels = ['P50', 'P95', '均值']

  function performanceView(records, base, current) {
    const history = records.slice(0, 12).reverse()
    let selected = 0, row = records[0]
    const details = new Map()
    function values(record, [name, unit, key]) {
      const data = details.get(record) || record.run?.data || record.item || {}
      const published = data.performance?.[key] || record.run?.performance?.[key] || {}
      const latency = key === 'wallMs' ? data.latency_ms || data.latencyMs : null
      return Object.fromEntries(['p50', 'p95', 'mean'].map((stat, i) => {
        const value = published[stat] ?? latency?.[stat]
        return [statLabels[i], Number.isFinite(value) ? value / (unit === 's' ? 1000 : 1) : null]
      }))
    }
    async function load(record) {
      if (record.run?.file && !details.has(record)) {
        try { details.set(record, await readGaia(base + record.run.file)) }
        catch { /* Leave unpublished or unavailable statistics empty. */ }
      }
    }
    const container = $('#performance-cards')
    const buttons = performanceMetrics.map(([name], index) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute('aria-label', name)
      button.onclick = () => { selected = index; draw() }
      return button
    })
    container.replaceChildren(...buttons)
    function draw() {
      if (!current()) return
      performanceMetrics.forEach((metric, i) => {
        const [name, unit] = metric
        const stats = values(row, metric)
        buttons[i].setAttribute('aria-pressed', String(i === selected))
        buttons[i].innerHTML = '<strong>' + esc(name) + '</strong>' +
          statLabels.map(stat => '<span class="perf-stat"><span>' + stat + '</span><b>' +
            formatTrendValue(stats[stat], unit) + '</b></span>').join('')
      })
      const metric = performanceMetrics[selected]
      const points = history.map(row => ({ row, values: values(row, metric) }))
      drawTrend('performance', points, [metric[0], statLabels], metric[1])
    }
    Promise.all(history.map(load)).then(draw)
    return record => { row = record; draw(); load(record).then(draw) }
  }

  function formatTrendValue(value, unit) {
    if (!Number.isFinite(value)) return '—'
    if (unit === '%') return pct1(value)
    return value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' ' + unit
  }

  function drawTrend(panel, history, group, measure) {
    const percent = measure === '%'
    const scale = percent ? 100 : 1
    const limit = percent ? 100 : Infinity
    const [name, keys] = group
    $('#' + panel + '-trend-title').textContent = name + (percent ? '' : '（' + measure + '）') + ' · 最近 ' + history.length + ' 次运行'
    const target = $('#' + panel + '-trend')
    const colors = ['#3182ce', '#2a9d72', '#a16ac2']
    const x = i => history.length === 1 ? 430 : 48 + i * 762 / (history.length - 1)
    const plotted = history.flatMap(({values}) =>
      keys.map(key => values[key]).filter(Number.isFinite).map(value => value * scale))
    if (!plotted.length) {
      target.innerHTML = '<p class="muted">这些运行未记录该指标</p>'
      return
    }
    const low = Math.min(...plotted), high = Math.max(...plotted)
    const padding = high === low ? 1 : Math.max((high - low) * 0.1, 0.01)
    const bottom = Math.max(0, low - padding), top = Math.min(limit, high + padding)
    const roughStep = (top - bottom) / 5
    const unit = 10 ** Math.floor(Math.log10(roughStep))
    const step = unit * [1, 2, 2.5, 5, 10].find(n => n >= roughStep / unit)
    const first = Math.floor(bottom / step), last = Math.ceil(top / step)
    const axisMin = first * step, axisMax = Math.min(limit, last * step)
    const y = value => 160 - (scale * value - axisMin) * 144 / (axisMax - axisMin)
    const content = []
    for (let i = first; i <= last; i++) {
      const tick = Math.min(i * step, axisMax)
      const pos = y(tick / scale)
      content.push(`<line x1="48" x2="810" y1="${pos}" y2="${pos}" stroke="var(--line-soft)"/><text x="40" y="${pos+4}" text-anchor="end">${percent ? Number(tick.toFixed(5)) + "%" : Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 }).format(tick)}</text>`)
    }
    keys.forEach((key, series) => {
      let path = '', connected = false
      const marks = []
      history.forEach(({row, values}, i) => {
        const value = values[key]
        if (!Number.isFinite(value)) { connected = false; return }
        path += (connected ? ' L' : ' M') + x(i) + ' ' + y(value)
        connected = true
        marks.push(`<circle cx="${x(i)}" cy="${y(value)}" r="4" fill="${colors[series]}"><title>${esc(row.date)} · ${esc(key)} · ${formatTrendValue(value, measure)}</title></circle>`)
      })
      content.push(`<path fill="none" stroke="${colors[series]}" stroke-width="2.5" d="${path}"/>` + marks.join(''))
    })
    history.forEach(({row}, i) => {
      const [date,time] = row.date.replace('T',' ').split(' ')
      content.push(`<text x="${x(i)}" y="180" text-anchor="middle">${esc(date.slice(5,10))}</text><text x="${x(i)}" y="194" text-anchor="middle">${esc(time?.slice(0,5))}</text>`)
    })
    const legend = keys.length > 1 ? keys.map((key,i) => `<span style="border-color:${colors[i]}">${esc(key)}</span>`).join('') : ''
    target.innerHTML = `<svg viewBox="0 0 845 202" role="img" aria-label="${esc(name)}趋势">${content.join('')}</svg><div class="score-legend">${legend}</div>`
  }

  function scoreView(records, base, current) {
    let selected = 0, row = records[0]
    const values = new Map()
    const history = records.slice(0, 12).reverse()
    const resolved = record => values.get(record) || scores(record)
    async function load(record) {
      if (!record.run || values.has(record)) return
      try {
        const data = record.run.data || await readGaia(base + record.run.file)
        values.set(record, scores(record, data))
      } catch { /* The index still supplies raw and product scores. */ }
    }
    function draw() {
      if (!current()) return
      const buttons = $('#score-cards').children
      const snapshot = resolved(row)
      scoreGroups.forEach(([name, keys], i) => {
        const button = buttons[i]
        button.setAttribute('aria-pressed', String(i === selected))
        const value = keys.map(k => (keys.length > 1 ? esc(k) + ' ' : '') + pct1(snapshot[k])).join('<br>')
        const detail = i === 0 ? row.run?.raw : i === 3 ? '(ERROR + NOT_RUN) / 全部' : ''
        button.innerHTML = `<span>${esc(name)}</span><strong>${value}</strong><small>${esc(detail)}</small>`
      })
      drawTrend('score', history.map(row => ({row, values: resolved(row)})), scoreGroups[selected], '%')
    }
    $('#score-cards').replaceChildren(...scoreGroups.map((group, i) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.onclick = () => { selected = i; draw() }
      return button
    }))
    Promise.all(history.map(load)).then(draw)
    return record => { row = record; draw(); load(row).then(draw) }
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

  function taskResults(records, base, current) {
    const source = new Map()
    const newest = records[0].date.slice(0, 10)
    const days = Array.from({ length: 12 }, (_, i) => {
      const date = new Date(newest + 'T00:00:00Z')
      date.setUTCDate(date.getUTCDate() - 11 + i)
      return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : ''
    })
    const perDay = days.map(day => records.filter(r => r.date.startsWith(day)).reverse())
    const latest = records[0], previous = records[1]
    const pageSize = 10
    let page = 0
    let selected, generation = 0, filter = 'all'
    const pager = $('#task-pages')
    const prev = $('#page-prev'), next = $('#page-next')
    prev.onclick = () => { page--; render() }
    next.onclick = () => { page++; render() }
    const buttons = document.querySelectorAll('#task-controls [data-filter]')
    const search = $('#matrix-search')
    search.value = ''
    buttons.forEach(button => {
      button.classList.toggle('active', button.dataset.filter === filter)
      button.setAttribute('aria-pressed', String(button.dataset.filter === filter))
      button.onclick = () => {
        page = 0
        filter = button.dataset.filter
        buttons.forEach(b => {
          b.classList.toggle('active', b === button)
          b.setAttribute('aria-pressed', String(b === button))
        })
        render()
      }
    })
    search.oninput = () => { page = 0; render() }
    function load(record) {
      if (!source.has(record)) {
        const pending = record.run
          ? (record.run.data ? Promise.resolve(record.run.data) : readGaia(base + record.run.file)).then(g => g.tasks)
          : Promise.resolve(Array.isArray(record.item?.tasks) ? record.item.tasks : record.item?.checks)
        source.set(record, pending.then(tasks => new Map((tasks || []).map(t => {
          const id = t.id || t.taskId || t.check
          const bucket = t.bucket || t.status || (typeof t.pass === 'boolean' ? (t.pass ? 'PASS' : 'FAIL') : '')
          return [id, { ...t, id, bucket }]
        }).filter(([id]) => id))).catch(() => null))
      }
      return source.get(record)
    }
    let tables = new Map()
    const taskAt = (record, id) => tables.get(record)?.get(id)
    function dailyCell(day, runs, id) {
      if (!runs.length) return '<span class="day-missing" title="当天无运行">—</span>'
      return runs.map(run => {
        const task = taskAt(run, id)
        const spec = MATRIX_STATUS[bucketOf(task)]
        const label = task ? spec.label : tables.get(run) ? '该轮未包含此题' : '运行明细不可用'
        return `<span class="status ${task ? spec.cls : 'unknown'}" title="${esc([run.date, label, task?.reason].filter(Boolean).join(' · '))}" aria-label="${esc(day + ' ' + label)}">${task ? spec.short : '·'}</span>`
      }).join('')
    }
    function render() {
      if (!current() || !selected || !tables.has(selected)) return
      const ids = new Set([...tables.values()].flatMap(table => table ? [...table.keys()] : []))
      const query = search.value.trim().toLowerCase()
      const visible = [...ids].sort().filter(id => {
        const now = taskAt(latest,id), before = taskAt(previous,id)
        const name = taskAt(selected,id)?.title || now?.title || ''
        if (query && !(id + ' ' + name).toLowerCase().includes(query)) return false
        if (filter === 'all') return true
        if (filter === 'failing') return now && bucketOf(now) !== 'PASS'
        if (!now || !before || bucketOf(before) !== 'PASS') return false
        return filter === 'regressed' ? bucketOf(now) !== 'PASS' : ['FAIL','ERROR'].includes(bucketOf(now))
      })
      $('#items-status').textContent = `显示 ${visible.length} / ${ids.size} 题 · 明细取所选运行，筛选比较最新两轮。同日多轮按时间从早到晚排列。`
      const pages = Math.ceil(visible.length / pageSize)
      page = Math.max(0, Math.min(page, pages - 1))
      pager.hidden = !pages
      prev.disabled = page === 0
      next.disabled = page + 1 >= pages
      $('#page-number').textContent = pages ? `第 ${page + 1} / ${pages} 页` : ''
      const body = visible.slice(page * pageSize, (page + 1) * pageSize).map(id => {
        const task = taskAt(selected,id)
        const spec = MATRIX_STATUS[bucketOf(task)]
        const name = task?.title || taskAt(latest,id)?.title || id
        const fields = [
          ['难度', task?.level ? 'L' + task.level : null], ['类型', task?.type], ['步数', task?.steps],
          ['附件', typeof task?.hasFile === 'boolean' ? (task.hasFile ? '是' : '否') : null],
          ['输入 tkn', task?.tokensIn?.toLocaleString()], ['输出 tkn', task?.tokensOut?.toLocaleString()],
          ['原因', task?.reason], ['时长', fmtMs(task?.durationMs)],
        ]
        const facts = fields.map(([label,value]) => '<div><dt>' + label + '</dt><dd>' + esc(value ?? '—') + '</dd></div>').join('')
        const strip = perDay.map((runs,i) => `<div><time>${esc(days[i].slice(5))}</time><span>${dailyCell(days[i],runs,id)}</span></div>`).join('')
        const status = task ? (bucketOf(task) === 'UNKNOWN' ? task.bucket || spec.label : spec.label) : '—'
        return `<article class="task-result"><header><div><h3>${esc(name)}</h3>${name !== id ? '<small>' + esc(id) + '</small>' : ''}</div>
          <span class="status ${spec.cls}" aria-label="结果：${esc(status)}">${esc(status)}</span></header>
          <dl class="task-facts">${facts}</dl><div class="day-strip"><b>近 12 天</b>${strip}</div></article>`
      }).join('')
      $('#matrix').innerHTML = visible.length ? body : '<p class="empty">' +
        (ids.size ? '没有符合条件的题目' : tables.get(selected) === null ? '所选运行明细不可用' : '本轮未提供逐条结果') + '</p>'
    }
    return async record => {
      page = 0
      pager.hidden = true
      selected = record
      const request = ++generation
      const relevant = [...new Set([record,latest,previous,...perDay.flat()].filter(Boolean))]
      $('#items-status').textContent = '正在加载逐题记录…'
      $('#matrix').replaceChildren()
      const entries = await Promise.all(relevant.map(async r => [r, await load(r)]))
      if (!current() || generation !== request) return
      tables = new Map(entries)
      render()
    }
  }

  const detailCache = new Map()
  function readGaia(url) {
    if (!detailCache.has(url)) {
      const pending = fetch(url).then(res => {
        if (!res.ok) throw new Error('无法加载运行详情：' + url)
        return res.json()
      }).catch(err => { detailCache.delete(url); throw err })
      detailCache.set(url, pending)
    }
    return detailCache.get(url)
  }

  const unknown = '未标注分支'
  function branchOf(run) {
    const ref = run.branch || run.head_branch || run.target?.ref
    if (ref) return ref.replace(/^refs\/heads\//, '')
    // The archived GAIA index predates the branch field.
    return run.label?.match(/\brelease_v[\w.-]+|\bmain\b/)?.[0] || unknown
  }

  async function loadBaseline() {
    for (const url of ['../data/bench/baseline.json', 'data/bench/baseline.json']) {
      try {
        const res = await fetch(url)
        if (res.ok) return await res.json()
      } catch { /* Optional archive. */ }
    }
    return null
  }

  async function main() {
    const [index, summary, baseline] = await Promise.all([
      loadGaiaRuns(), load().then(normalize).catch(() => ({ runs: [] })), loadBaseline(),
    ])
    let gaia = index
    if (!gaia) {
      const data = await loadGaia()
      if (data) gaia = { base: '../data/bench/gaia-165/', runs: [{
        ...data, id: data.runId, label: data.window, rate: data.raw?.rate,
        raw: data.raw ? data.raw.pass + '/' + data.raw.n : '', data,
      }] }
    }
    const branches = new Map()
    function add(branch, name, record) {
      if (!branches.has(branch)) branches.set(branch, new Map())
      const benches = branches.get(branch)
      if (!benches.has(name)) benches.set(name, [])
      benches.get(name).push({ ...record, branch })
    }
    const full = 'GAIA 全量（165）'
    for (const run of gaia?.runs || []) {
      add(branchOf(run), full, { run, date: run.window || run.date || '', score: run.rate,
        metric: 'raw pass@1', count: run.raw })
    }
    for (const run of summary.runs) {
      const bench = benchOf(run)
      if (!bench) continue
      for (const item of benchmarksOf(bench)) {
        const isFull = /GAIA/i.test(item.name) && /165|全量/.test(item.name)
        // The nightly summary can duplicate the full GAIA index.
        const dateFromId = run.runId?.match(/(\d{4})(\d{2})(\d{2})/)?.slice(1).join('-')
        if (isFull && gaia?.runs.some(r => r.commit && String(run.commit || '').startsWith(r.commit) &&
          (r.date === run.generatedAt?.slice(0, 10) || r.date === dateFromId || r.id === 'baseline'))) continue
        add(branchOf(run), isFull ? full : item.name, { date: runTime(run), score: item.passAt1,
          metric: 'pass@1', item, meta: run, url: run.runUrl })
      }
    }
    for (const item of Object.values(baseline?.benchmarks || {})) {
      const source = item.source_run || baseline.run?.id
      // Both historic Actions runs published in the Nov 3 baseline used main.
      const branch = baseline.branch || ([41579349187, 41591625795].includes(Number(source)) ? 'main' : unknown)
      const name = item.name === 'GAIA' ? 'GAIA 组件评测' : item.name
      add(branch, name, { date: baseline.captured_at, score: item['pass@1'] ?? item.score,
        metric: item.score != null ? '阶段得分' : item['pass@1'] != null ? 'pass@1' : '仅记录检查项',
        item, url: source ? REPO + '/actions/runs/' + source : '' })
    }
    const select = $('#branch')
    const cards = $('#bench-cards')
    if (!branches.size) { cards.textContent = '暂无 Bench 运行记录'; return }
    const all = new Map()
    for (const benches of branches.values()) {
      for (const [name, rows] of benches) all.set(name, [...(all.get(name) || []), ...rows])
    }
    branches.set('全部分支', all)
    const names = [...branches.keys()]
    select.replaceChildren(...names.map(name => new Option(name, name)))
    select.disabled = false
    let revision = 0
    function showBranch() {
      ++revision
      $('#bench-detail').hidden = true
      cards.replaceChildren()
      for (const [name, records] of branches.get(select.value)) {
        records.sort((a, b) => b.date.slice(0, 16).replace('T', ' ').localeCompare(a.date.slice(0, 16).replace('T', ' ')))
        const last = records[0]
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'bench-card'
        button.setAttribute('aria-expanded', 'false')
        button.setAttribute('aria-controls', 'bench-detail')
        button.innerHTML = '<span class="bench-name">' + esc(name) + '</span><span class="bench-score">' +
          esc(pct1(last.score)) + '</span><span class="metric">' + esc([last.metric, last.count].filter(Boolean).join(' · ')) +
          '</span><span class="bench-foot"><time>' + esc(last.date.slice(0, 10)) + '</time><span>查看详情 →</span></span>'
        cards.append(button)
        button.onclick = () => {
          const version = ++revision
          const wasOpen = button.getAttribute('aria-expanded') === 'true'
          for (const other of cards.children) other.setAttribute('aria-expanded', 'false')
          $('#bench-detail').hidden = wasOpen
          if (wasOpen) return
          button.setAttribute('aria-expanded', 'true')
          $('#detail-title').textContent = name
          const current = () => revision === version
          showRuns(name, records, gaia?.base, current)

        }
      }
      cards.firstElementChild?.click()
    }
    select.onchange = showBranch
    showBranch()
  }

  main().catch(error => {
    $('#bench-cards').textContent = ''
    $('#error').hidden = false
    $('#error').textContent = '加载 Bench 数据失败：' + error.message
  })
})()
