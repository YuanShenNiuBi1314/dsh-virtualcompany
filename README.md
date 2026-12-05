# dsh-virtualcompany

A persistent **virtual company** for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): hand it one brief and it does the competitor research, designs experiments, writes its own expectations, builds a schedule, scaffolds the workspace, and dispatches work to a pool of sub-agents — with a weekly budget, a side panel, meetings, and a memory that survives sessions.

> 中文文档见 [README.zh.md](./README.zh.md)。

## What it does

- **Intake → clarify → experiments → schedule → run.** One command turns a rough idea into accepted work items with pass/fail criteria.
- **A resident staff of 20**, named by department and level (`工程·后端工程师`, `质量·评审员`, …), each with its own role, model and context window.
- **Message bus and meetings.** Teammates exchange notes through a `messages` field attached to the next task payload — no shared files, no context pollution. Meetings get their own isolated contexts and a written record.
- **Cadence rules.** An all-hands meeting is forced every 4 hours or every 10,000 lines of produced output; the owner can call smaller meetings whenever it wants.
- **Weekly budget.** Set a CNY amount per week; the owner plans by deadline → priority → weight → remaining budget, and orders beyond it queue instead of quietly overspending.
- **Side panel.** Overview, org chart, order list with inline actions (priority, pause, retry, due date), live sub-agent progress, and a chat with the owner.
- **Rust core.** Ordering, budget, live aggregation and state I/O run in `virtualcompany-core`; Node keeps only the DSH-facing layer. No binary? It falls back to the JS implementation automatically.

## Install

```bash
# from the marketplace listing (once published)
dsh plugin add dsh-virtualcompany

# or straight from this repository
dsh plugin add https://github.com/YuanShenNiuBi1314/dsh-virtualcompany
```

Optional Rust core:

```bash
cd virtualcompany-core && cargo build --release
```

The plugin looks for the binary via `VC_CORE_BIN`, `virtualcompany/core/`, then `../virtualcompany-core/target/release|debug`; set `VC_CORE=0` to force the JS path.

## Commands

```bash
node bin/vc.mjs status  [--slug <company>]   # orders, budget, review window
node bin/vc.mjs plan                          # this week under the quota
node bin/vc.mjs review                        # is an all-hands meeting due?
node bin/vc.mjs skill --role owner --token NBmanager
node bin/vc.mjs skill --role worker --token worker
node bin/vc.mjs memory add --scope owner --text "…"
node bin/vc.mjs autostart on                  # start DSH + resume the company at boot
```

## Tests

```bash
node tests/all.js              # 39 cases
cd ../virtualcompany-core && cargo test --release   # 8 cases
```

## License

MIT
