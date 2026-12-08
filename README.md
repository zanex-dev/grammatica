# Grammatica

*Antigravity × Codex Engineering Grammar & Workflow Playbook*

**English** · [简体中文](README_ZH.md) · [License (MIT)](LICENSE) · [![CI](https://github.com/zanex-dev/grammatica/actions/workflows/ci.yml/badge.svg)](https://github.com/zanex-dev/grammatica/actions/workflows/ci.yml)

A **loosely coupled, pick-and-choose** engineering workflow playbook and sanitized reference toolkit for **Antigravity × Codex** collaboration.

This is the actual daily tooling and collaboration workflow used by [`zanex-dev`](https://github.com/zanex-dev) to build the zero-dependency microkernel suite on this profile—now sanitized and shared openly for anyone to inspect, verify, and adopt selectively.

This repository is **not** a monolithic dotfiles installer that takes over your machine. Every guide explains the real-world trade-offs first, and every plugin or script is standalone, reversible, and off by default—so you only grab the pieces that solve your actual bottlenecks.

### What Problems It Solves (30-Second Overview)

- **Clean AI Team Split**: Lets a lead model handle direction and final review while offloading heavy code edits and digging to Codex—without getting trapped in endless back-and-forth review loops.
- **No More Bloated Chat Windows**: Inspect unfamiliar codebases, huge diffs, and long logs via outlines and isolated summaries instead of dumping raw files into your main conversation.
- **Smooth Window Handoffs & Recall**: Rotate sessions cleanly before hitting context limits, keep prompt caches warm across short breaks, and pull back old decisions from past chats without setting up a vector DB.
- **Safety Without Noise**: Catch risky shell commands, keep MCP tools lean, and get notified when long background tasks finish—all strictly opt-in and fail-open.

👉 Want to browse what to pick or verify locally? Jump to [Pick-and-Choose Component Map](#pick-and-choose-component-map) or [Quick Self-Check](#quick-self-check).

> 💡 **Reading Tip**: Everything above the divider explains in plain English what problems this workflow kit solves. Below the divider are the module catalog, setup steps, and engineering guidelines. If any workflow concept feels unfamiliar, just ask your AI assistant to explain it using this repository; AI coding agents and maintainers can jump directly into the catalog below and the `docs/` reference files.

---

Clone: `git clone https://github.com/zanex-dev/grammatica.git` · License: [MIT](./LICENSE).

> **Language Note**: The deep-dive methodology essays under [`docs/`](./docs/) are currently written in Simplified Chinese (contributions or local reading via your coding agent work smoothly); all plugin source code, JSON config templates, CLI tools, and test suites are standard cross-platform English/code artifacts.

## Design Philosophy

1. **Pick the pain point, never buy coupling**: Every plugin and reference script can be copied and used independently, with zero hidden daemons or private extensions.
2. **Built strictly on public contracts**: Hooks follow the official Antigravity `PreInvocation` / `PreToolUse` / `PostToolUse` / `SessionStart` / `Stop` contract; cross-window orchestration references only the official `ConversationService` (`$ANTIGRAVITY_LS_ADDRESS` / `$ANTIGRAVITY_CSRF_TOKEN`).
3. **Zero side effects by default**: Reference Hooks ship disabled (explicit env var or config opt-in), parse/IO failures always `fail-open`, and the on-demand plugin router is strictly read-only diagnostic advice — never silently mutating global settings.
4. **Set boundaries first, then delegate freely**: Reserve the flagship main session for intent alignment, architectural taste, and final review; offload heavy code archaeology, multi-file edits, and large log/diff digestion to isolated workers.

---

## Pick-and-Choose Component Map

### 1. Methodology Playbooks ([`docs/`](./docs/) · Simplified Chinese)

| Guide | Problem Solved | Key Patterns |
| --- | --- | --- |
| [`01-dual-agent-routing.md`](./docs/01-dual-agent-routing.md) | Splitting work between the lead model and code-execution model without endless review loops | A/B/C 3-tier routing, Codex strengths & blind-spot profile, single-strike full audit rule, `0 P0 / 0 P1` hard stop line, lead-window final sign-off |
| [`02-context-gc-and-outline.md`](./docs/02-context-gc-and-outline.md) | Inspecting unfamiliar repos, large diffs, and logs deeply without bloating the main window | `AGENTS.md` → AST/lexical outline → targeted line-slice 3-tier exploration, isolated `research` digestion (≤1.5K tokens), timeout watchdogs & SQLite/log sampling |
| [`03-eoq-and-handoff.md`](./docs/03-eoq-and-handoff.md) | Rotating windows before the 200K cliff while preserving prompt cache economics and handoff quality | Cold-cache vs. context-tier cliffs, 4-stage EOQ Hook state machine, Mode A/B atomic task cards, ≤6,000-char single-generation handoff & official cross-window relay |
| [`04-mcp-lean-and-guards.md`](./docs/04-mcp-lean-and-guards.md) | Preventing MCP bloat, guarding destructive commands, and bridging Windows hidden-desktop prompts | Lean always-on MCP vs. on-demand reload, `fail-open` command guard, read-only router, `agyrun://` safe desktop bridge |
| [`05-recall-and-kv-keepalive.md`](./docs/05-recall-and-kv-keepalive.md) | Recalling past session decisions without a vector DB and keeping Prompt KV caches warm across short pauses | Target-term line indexing + ≤40-line slices (`session-recall`), bounded pre-cooldown `schedule` keepalive (`kv-keepalive`) |
| [`06-stop-hook-task-watcher.md`](./docs/06-stop-hook-task-watcher.md) | Cross-window notification when long-running tasks finish or stop early | Official `Stop` Hook, allowlisted task-card/log slicing, local SQLite outbox, optional async notification callbacks |

### 2. Ready-to-Use Plugins & Tools ([`plugins/`](./plugins/) · Zero Private Dependencies)

| Directory | Description |
| --- | --- |
| [`plugins/engineering-outline/`](./plugins/engineering-outline/) | Zero-dependency multi-language AST/lexical outliner (`code_outline.py`), microkernel architecture skill, CLI data-feed skill, and general engineering `AGENTS.md` template |
| [`plugins/codex-mcp-bridge/`](./plugins/codex-mcp-bridge/) | Zero-dependency Node.js stdio MCP bridge (non-blocking `async` + zero-polling `status_codex(wait=true)`, cross-instance cancellation, headless permission decoupling) plus read-only Git fingerprint auditor `readonly_audit.py` |
| [`plugins/workspace-finder/`](./plugins/workspace-finder/) | Antigravity Aux Pane plugin for workspace file preview, Explorer reveal, and native file clipboard copy |

### 3. Sanitized Reference Extras ([`extras/`](./extras/) · Default `opt-in` + `fail-open`)

| Directory | Description |
| --- | --- |
| [`extras/hooks/`](./extras/hooks/) | `eoq_context_guard.py` (context-watermark & cold-window guard), `pre_tool_use_guard.py` (destructive-command guard), `hooks.example.json`, and config templates |
| [`extras/stop-task-watcher/`](./extras/stop-task-watcher/) | Default-off `Stop` task-watcher reference: read-only text slicing, sanitized SQLite outbox, and optional notification callback |
| [`extras/router/`](./extras/router/) | `workspace_plugin_router_readonly.py` (side-effect-free plugin/MCP diagnostic recommender) and lean `mcp_config` templates |
| [`extras/codex-collab-prompts/`](./extras/codex-collab-prompts/) | **Sanitized AGY × Codex collaboration kit**: copy-paste global rule template (`GEMINI.codex-collab.example.md`), MCP coordination guide, 4 dispatch/red-team prompt templates, and desktop vs. headless `config.toml` decoupling example |
| [`extras/codex-brief-runner/`](./extras/codex-brief-runner/) | Headless `BRIEF.md` runner & telemetry watcher enforcing physical fences (allowed paths, SHA-256 locked files, added-line caps, AST swallowed-error checks, `--resume` hard cap) |
| [`extras/eoq-relay-skills/`](./extras/eoq-relay-skills/) | Mode A/B card decomposition (`task-decomposer`) and single-generation self-contained handoff (`stage-handoff`) skill templates |
| [`extras/session-recall/`](./extras/session-recall/) | Zero-dependency cross-session keyword search and bounded line-slice recall skill |
| [`extras/kv-keepalive/`](./extras/kv-keepalive/) | Short-window Prompt KV cache keepalive skill template powered by the native `schedule` tool |
| [`extras/agyrun-windows/`](./extras/agyrun-windows/) | Windows `HKCU` custom protocol `agyrun://` desktop launcher bridge (strict regex allowlist + `?silent` log-capture readback) |

---

## Quick Self-Check

This repository ships with pure-stdlib unit tests and clean-room hygiene checks you can run immediately after cloning:

```bash
python -B -m unittest discover -s tests -v
node --check plugins/codex-mcp-bridge/bin/cli.js
node --check plugins/codex-mcp-bridge/src/index.js
node --check plugins/codex-mcp-bridge/src/server.js
node --check plugins/codex-mcp-bridge/src/codex-runner.js
```

> **Adoption Principle**: Never wire everything in `extras/` into your global config at once. Start with [`docs/01`](./docs/01-dual-agent-routing.md) and [`docs/02`](./docs/02-context-gc-and-outline.md), pick 1–2 components matching your real pain points, and layer more only after they run smoothly.
