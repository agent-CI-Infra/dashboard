# Actions 停摆与站点兜底发布手册

> 对应 issue [#148](https://github.com/agent-CI-Infra/dashboard/issues/148)。
> 现象：GitHub Actions 不再推进——run 一直 `queued`、新 push 不产生 run；Pages 的
> `build_type` 是 `workflow`，没有从分支直接发布的后路，站点数据悄悄停在上一次成功部署。

本仓提供三件事：

| 能力 | 入口 | 作用 |
| --- | --- | --- |
| 健康检查 | `npm run health:actions` | 判断 Actions 是否停摆、站点是否陈旧；可取消卡住的 run 并重新触发部署 |
| 兜底发布 | `npm run publish:fallback` | 不经过 Actions 构建并发布站点，可把 Pages 切到 `gh-pages` 分支 |
| 定时巡检 | `.github/workflows/actions-watchdog.yml` | 每小时检查一次，异常时维护一个跟踪 issue |

## 1. 快速判断

健康检查只调用 GitHub API，可以在任何机器上运行，包括本仓队列卡死的时候：

```bash
GITHUB_TOKEN=<actions:read 的令牌> npm run health:actions
```

| 检查项 | 判定 |
| --- | --- |
| `queued runs` | 超过 30 分钟仍未开始的 run（`queued` / `pending` / `waiting` / `requested`） |
| `head commit run` | `main` 最新提交是否有 run；带 `[skip ci]` 的提交除外 |
| `deploy freshness` | 最近一次成功的 `Deploy to GitHub Pages` 是否在 3 小时内 |
| `live site` | 线上 `boards/boards.json` 的 `generated_at` 是否在 3 小时内 |
| `pages source` | Pages 是 workflow 构建（无后路）还是分支构建（兜底已生效） |

结论为 `OK`（退出码 0）、`DEGRADED`（只是站点陈旧）或 `STALLED`（Actions 本身停摆），后两者退出码为 1；用法或 API 错误时退出码为 2。
加 `--json` 输出机器可读报告；阈值可用 `--queued-minutes`、`--head-grace-minutes`、`--deploy-stale-hours` 调整。

## 2. 兜底发布（Actions 不可用时）

前提：一台能拿到最新 `main` 的机器（Node 22，与 `deploy.yml` 一致），以及一个 fine-grained PAT
（**Contents: write**；切换 Pages 还需要 **Pages: write** 和 **Administration: write**）。

```bash
GITHUB_TOKEN=<令牌> npm run publish:fallback -- --switch-pages
```

它依次执行：

1. `npm ci` → `npm run collect` → `npm run collect:gate` → `npm run build`（`VITE_BASE=./`）→ `node scripts/assemble-boards.mjs`，与 `deploy.yml` 的 build job 一致；
2. 校验 `dist/`：必须有 `index.html`，且不含 `board-config.json`、`.sync/`、`*.py`、`*.env`、`*.pem`；
3. 把 `dist/` 作为一个孤儿提交 force-push 到 `gh-pages` 分支（带 `.nojekyll`）；
4. `--switch-pages`：把 Pages 改为从 `gh-pages` 分支根目录构建，由 GitHub 自己构建，不经过 Actions。

常用变体：

```bash
# 已经在本地装配好 dist（例如只跑了 assemble-boards）
GITHUB_TOKEN=<令牌> npm run publish:fallback -- --no-build --dist dist --switch-pages

# 只校验，不推送、不改 Pages
npm run publish:fallback -- --dry-run

# 只推分支，不切换 Pages（站点不会变化）
GITHUB_TOKEN=<令牌> npm run publish:fallback
```

注意：

- `npm run collect` 会改写工作区的 `public/data/`（不提交），发布后自行决定保留还是丢弃。
- 如果仓库设置了 `MONITOR_REPOS` / `MONITOR_BOTS` 变量（`deploy.yml` 会传入），兜底构建时要在环境里设置同样的值；
  未设置时采集器回退到 `config/internal-contributors.json` 的默认列表。
- 切换 Pages 也可以手工完成：Settings → Pages → Source → **Deploy from a branch** → `gh-pages` / `/`。
- 分支模式生效期间，`Deploy to GitHub Pages` 的成功运行不会更新站点。

## 3. Actions 恢复后

```bash
# 取消卡住的 run，并在需要时触发一次 Deploy to GitHub Pages
GITHUB_TOKEN=<actions:write 的令牌> npm run health:actions -- --recover

# Pages 切回 GitHub Actions 构建
GITHUB_TOKEN=<令牌> npm run publish:fallback -- --restore-pages
```

`--recover` 先取消检查时仍在排队的 run，再按需 dispatch 一次 `deploy.yml`；它不会等待结果，
几分钟后重跑 `npm run health:actions` 确认。被取消的采集类 workflow（`collect-*`）按各自的 cron
自动重跑，不需要手动重跑。

## 4. 验证

- `npm run health:actions` 全部 `PASS`；
- 站点页面显示最新数据（例如 issue 中 DigitalMate test-7 视图出现 `2026-12-14` / `2026-12-15` 两行）；
- 巡检 issue（标题以 `[actions-watchdog]` 开头）在下一次健康巡检后自动关闭。

## 5. 定时巡检

`Actions health watchdog` 每小时第 17 分钟运行一次，只做检查和报告：

- 异常时创建或更新一个跟踪 issue，标题固定为 `[actions-watchdog] Actions 停摆或站点发布异常`；
- 恢复后在该 issue 留评论并关闭；
- 手动运行（`workflow_dispatch`）可以勾选 `recover`，效果同 `health:actions -- --recover`。

局限：队列整体卡死时，巡检 workflow 自己也只会排队，不会报警。这时必须从外部运行
`npm run health:actions`（本机、其他仓库的定时任务等）。

## 6. 根因排查方向（仓库外）

健康检查和兜底发布只能让站点继续更新，停摆本身需要 owner 处理：

- 仓库 / 组织的 Actions 是否因账单或策略被停用；
- runner 分组是否可用，`ubuntu-latest` 是否有配额；
- 并发组是否残留 in-progress 的锁（例如 `pages`、`collect-*`）；
- 队列恢复后，按 issue 的顺序重跑采集与部署。
