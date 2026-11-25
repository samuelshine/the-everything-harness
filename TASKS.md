# Tasks

The single list of what is in flight and what is left. It lives in the repo, not in any chat session: whoever picks up the work (a person, Claude Code, or `teh` itself) starts here and updates this file in the same PR as the work.

- **Milestones and order:** [docs/roadmap.md](docs/roadmap.md). This file breaks them into tasks.
- **Decisions:** [docs/adr/](docs/adr/). A task that changes a decision updates its ADR.
- **Format:** `- [ ]` open, `- [x]` done (delete done items once their PR is merged and noted in the roadmap), `- [~]` started and saved on a branch. Add the branch or PR on the line.

*Last updated: 2026-11-25 (session stopped by the maintainer).*

## Resume here

M2–M4 are up as stacked PRs (#34 → `main`, #35 → `feat/measurement`, #36 → `feat/interactive`), but **CI fails on all three** (Windows on all; macOS on #34; Ubuntu on #35/#36). Fixes are committed locally and not pushed. M5 is finished on its branch, with no PR yet. Merge in order; after each merge, merge `main` into the next branch (no rebase or force-push).

| Branch | Worktree | State |
|---|---|---|
| `feat/measurement` | `../teh-ci-m2` | CI fix `8b85576` (explore TUI test waits for the run; POSIX `shell-script` eval check skipped on Windows). Not pushed. |
| `feat/interactive` | `../teh-ci-m3` | CI fix `1a84692` (portable `!` shell and Ctrl+G editor, no `/bin/sh`; stops the process group; `@file` paths use `/`). **Not yet run through `bun run check`.** Not pushed. |
| `feat/extensions` | main checkout | Since #36 was pushed: GitHub install (`teh install`, `teh skill install/import`, plugin update and marketplaces, `teh mcp add`), `teh settings import`, no more reading `~/.claude/` automatically, AGENTS.md rule change (`da07eb7`). 562 tests pass on macOS. Needs the M3 fixes merged in and its own Windows fixes. Not pushed. |
| `feat/in-session-install` | `../teh-slash` | Slash commands inside a session, **unfinished: 17 uncommitted files**. Base `feat/extensions`. |
| `feat/delegation` | `../teh-m5` | M5 complete (ADR-0007; 637 tests on macOS). Not pushed, no PR. |
| `feat/install` | `../teh-install` | Merged into `feat/extensions`; remove the worktree and branch. |

Next, in order:
1. `bun run check` in `../teh-ci-m3`; merge `feat/measurement` → `feat/interactive` → `feat/extensions`.
2. Fix the Windows failures on `feat/extensions` (from #36 CI): MCP `roots/list` file URI (`pathToFileURL`), the MCP sandbox test (no OS sandbox on Windows), `teh mcp login` test using the real keychain (use a fake store). Check the newer install/import tests for `chmod 000`, symlinks and `/` paths on Windows.
3. Push the three branches; watch CI on all three OSes until green.
4. Finish `../teh-slash`: `/import-skill <GitHub link | owner/repo | tool name>` (no argument opens a picker), `/install`, `/plugin`, `/skill`, `/mcp` (add/remove/login), `/hooks`, `/reload` (applies without restarting), and a slash version of every shell subcommand: `/model`, `/models`, `/login` and `/logout chatgpt`, `/permissions`, `/trust`, `/styles` and `/output-style`, `/sessions`, `/checkpoints`, `/undo`, `/restore`; `/help` grouped. Confirmations happen inside the TUI; shell commands keep `--yes` for scripts. Then merge into `feat/extensions` and wire up `/import-settings`.
5. Merge `feat/extensions` into `feat/delegation`; add `/agents`; let `teh skill import` import agents too (M5 added a user agent folder); open the M5 PR (base `feat/extensions`).
6. Research log (a private doc kept by the maintainer): in experiment E11, the `csv-summary` row should read `gemma4:e4b` 0/3, `qwen2.5:14b` **3/3**, and the bullet "csv-summary also failed for both" is wrong. The ADR intro still says "Eight ADRs…". An agent's edit was blocked by the permission check; fix by hand or with approval.

When a PR merges: tick its milestone in [docs/roadmap.md](docs/roadmap.md), add a row to the research log, and delete its section below.

## M2 — Measurement (`feat/measurement`)
- [x] Terminal eval finished (60 trials): `gemma4:e4b` pass^1 70%, pass^3 50%; `qwen2.5:14b` pass^1 47%, pass^3 30%. See `evals/terminal/README.md` and ADR-0023.
- [ ] Research log row.

## M3 — Interactive parity (`feat/interactive`)
- [x] `bun run check` passes (434 tests).
- [ ] Research log row.
- Deferred to later (recorded in ADR-0024):
  - [ ] Clipboard image as a real image block (today it attaches the saved file's path for Read).
  - [ ] Filtering by typing in the `/resume` and `/rewind` pickers.
  - [ ] The terminal test matrix from research doc 10 §7 (tmux, Windows Terminal, JetBrains).

## M4 — Extension depth (`feat/extensions`)
- [x] MCP (ADR-0025), hooks (`http` and `prompt` hooks, `SubagentStop`; ADR-0016), plugins (`teh plugin …`; ADR-0026).
- [ ] Research log row.
- [ ] Count prompt-hook judge tokens in the session's usage and cost (today they are not counted).
- [x] Install from GitHub and imports (on `feat/extensions`, not yet in #36): `teh install owner/repo`, `teh skill install|list|update|remove|import`, `teh plugin update` and `plugin marketplace add|list|update|remove`, `teh mcp add|add-json|remove`, `teh settings import claude-code` (rules and hooks only; never `bypassPermissions`, `env` or `apiKeyHelper`).
- [ ] Plugins, still deferred in ADR-0026: plugin output styles, signature checks, sandboxing plugin hooks and servers, project-level `enabledPlugins`.

Open after M4 (recorded in ADR-0025 and ADR-0017):
- [ ] Show full tool descriptions when a repo's MCP servers are first trusted.
- [ ] MCP sampling and elicitation (need their own design: they let a server drive the model or the user).
- [ ] Client ID metadata documents for MCP OAuth.
- [ ] A live OAuth check against a real public MCP server.
- [ ] The legacy SSE transport (only if someone needs it).

## M5 — Delegation (ADR-0007; `feat/delegation`)
- [x] Agent definitions (`~/.teh/agents`, plugins, `.teh/agents`, `.claude/agents`), `teh agents`, Task `subagent_type`, writing subagents in git worktrees with the patch applied on approval, a model per agent (`inherit`, a role or `provider:model`; Claude model-name aliases removed), the verifier role (`verify` setting), Claude Code and Codex backends that ask before starting (only a named `Task(<agent>)` rule allows one).
- [ ] Codex backend flags and events are unverified: Codex was not installed on the dev machine. Check against a real install and record the version in ADR-0007.
- [ ] Hand-test the TUI approval for applying a subagent's patch.
- [ ] Ignored files (`node_modules`, `.env`) are not copied into a subagent's worktree; decide whether to offer an install step.
- [ ] PR (base `feat/extensions`), research log row.

## Later milestones (see the roadmap)
- [ ] **M6 Memory** (ADR-0006): files first, behind a memory tool.
- [ ] **M7 Release:** telemetry (ADR-0011, ADR-0012); the Windows sandbox (ADR-0013, not yet researched); binaries and install; a changelog.
- [ ] **M8 Research features:** prompt optimiser over traces, learned routing, a long-term memory store.

## Smaller open items found in ADRs
- [ ] Honour a skill's `allowed-tools` as a grant, once it can be limited safely (ADR-0015).
- [ ] `/output-style` in the UI (ADR-0015).
- [ ] Anthropic on Bedrock and Vertex (ADR-0002).
- [ ] Live calls with real Anthropic, OpenAI and ChatGPT accounts (M1 was tested against local models and a clean 401 only).
- [ ] Run hooks inside the OS sandbox (ADR-0016, a candidate).
- [ ] Decide whether the skill router stays off by default, from eval results (ADR-0015).

## Every PR
- [ ] Update this file and, when a milestone moves, the roadmap.
- [ ] Add a row to the project research log and any new sources to the research sources sheet (both kept outside the repo by the maintainer).
