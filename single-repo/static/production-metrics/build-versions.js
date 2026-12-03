/* Readable release names are display metadata; raw build IDs remain cohort keys. */
(() => {
  'use strict';
  const catalog = new Map();
  const pending = new Map();
  const hash = /^[0-9a-f]{7,64}$/i;
  const release = /^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

  function register(entries) {
    for (const [id, raw] of Object.entries(entries || {})) {
      const record = typeof raw === 'string' ? { version: raw } : raw;
      if (!hash.test(id) || !record || typeof record.version !== 'string' || !release.test(record.version)) continue;
      const variant = typeof record.variant === 'string' ? record.variant.trim().slice(0, 40) : '';
      catalog.set(id.toLowerCase(), { version: record.version.replace(/^v?/, 'v'), variant });
    }
  }

  // These test images were merged into release_v0.1.13.
  // Verified against DigitalMate PRs #3676, #3733 and #3764. The test
  // build suffixes distinguish images; they are not additional release tags.
  register({
    '22a2f764d101': { version: 'v0.1.13', variant: '测试构建1' },
    'ca37396040f2': { version: 'v0.1.13', variant: '测试构建2' },
    '19a5ad43543e': { version: 'v0.1.13', variant: '测试构建3' },
  });

  function registerReleases(snapshot) {
    for (const rows of [snapshot?.sections?.ops?.data?.releases?.items, snapshot?.releases]) {
      for (const row of Array.isArray(rows) ? rows : []) {
        const tag = row?.tag || row?.tag_name;
        const commit = row?.commit_sha || row?.target_commitish;
        // Match an actual commit only. A branch name or publication date is
        // insufficient to identify the deployed build of a measurement.
        if (!row?.draft && !row?.prerelease && release.test(tag || '') && hash.test(commit || '')) {
          register({ [commit]: { version: tag } });
        }
      }
    }
  }

  function label(value) {
    const id = String(value || 'unknown');
    if (id === 'unknown') return '版本未关联';
    if (id === 'mixed') return '跨版本';
    if (release.test(id)) return id.replace(/^v?/, 'v');
    const matches = [...catalog.entries()].filter(([key]) => id.toLowerCase().startsWith(key) || key.startsWith(id.toLowerCase()));
    const compatible = matches.every(([a]) => matches.every(([b]) => a.startsWith(b) || b.startsWith(a)));
    if (matches.length && compatible && hash.test(id)) {
      const { version, variant } = matches.sort(([a], [b]) => b.length - a.length)[0][1];
      return version + (variant ? `（${variant}）` : '');
    }
    if (hash.test(id)) {
      const key = id.toLowerCase();
      if (!pending.has(key)) pending.set(key, pending.size + 1);
      return `版本待确认（构建${pending.get(key)}）`;
    }
    return id;
  }

  function detail(value) {
    const id = String(value || 'unknown');
    return id === 'unknown' ? '样本未关联构建版本' : `${label(id)}\n构建标识：${id}`;
  }

  function color(value) {
    const id = String(value || 'unknown');
    if (id === 'unknown') return 'var(--unknown)';
    const colors = ['#0072b2', '#d55e00', '#009e73', '#cc79a7', '#e69f00', '#56b4e9', '#5e4fa2', '#bc5090'];
    let hash = 2166136261;
    for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    return colors[hash % colors.length];
  }

  globalThis.DigitalMateBuildVersions = Object.freeze({ label, detail, color, register, registerReleases });
})();
