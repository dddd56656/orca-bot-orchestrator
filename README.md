# Bot Orchestrator (Orca Plugin)

A right-sidebar **Coordinator Stage-DAG**, **Sequential Relay**, and **Parallel Broadcast** orchestrator for [Orca](https://orca.dev) Bots — installable directly on unmodified Orca (`>=1.4.259`) with zero build step.

## Features

- **Coordinator (Stage-DAG)**: Picks a coordinator bot (reads each bot's `SOUL.md` specialty from `orca bot list --json`), plans multi-stage execution where tasks inside a stage run **in parallel** and subsequent stages run **serially** with prior outputs, then optionally synthesizes one cohesive final response.
- **Sequential Relay**: Calls selected bots one by one in order, passing prior outputs forward.
- **Broadcast (Parallel)**: Fans out the objective to all selected bots simultaneously.
- **Live Sidebar Progress & Status Bar**: Displays per-stage parallel/serial badges, collapsible Markdown outputs, failure policy (`continue` vs `stop`), one-click Stop, and desktop notifications.
- **Team Presets & Run History**: Save reusable bot teams and inspect previous runs in private plugin storage (`storage:own`).

## Install

Via Orca CLI:

```sh
orca plugin install dddd56656/orca-bot-orchestrator
```

Or in Orca desktop: **Settings → Plugins → Install from Git URL** → `https://github.com/dddd56656/orca-bot-orchestrator`.

## How It Works

1. The plugin worker queries your active Orca Bots via `orca bot list --json`.
2. When you start a run, the worker attaches a temporary background mailbox session (`terminal.create`, cleaned up via `terminal.close` when the run ends) and dispatches structured questions to each stage's bots using `orca orchestration send --to bot:<name> --type question --chat new`.
3. Replies arrive over `orca orchestration check --wait`, advance the Stage-DAG engine, and stream directly to the sidebar panel.

## Development & Verification

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev watch .
```

## License

MIT
