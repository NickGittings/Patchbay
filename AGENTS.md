# Repository Guidelines

Patchbay maps repository components onto a desktop canvas with live terminals and coordinated agents.

## Project structure

Four Cargo workspace members share a React frontend:

- `crates/patchbay-core/src/`: UI-independent models, detection, PTYs, agent context and orchestration, Git, devices, and policy hooks. Keep shared behavior here.
- `crates/patchbay-cli/src/`: CLI over the core engine, including authenticated agent commands.
- `crates/patchbay-sessiond/src/`: persistent terminal service executable; session behavior lives in core.
- `apps/desktop/src-tauri/src/`: desktop integration, native windows, access grants, and Tauri commands. Keep shared engine logic in core.
- `apps/desktop/src/`: React 19, React Flow, xterm.js, zustand; `components/` and `lib/` (helpers, IPC wrappers).
- `apps/desktop/smoke/`: in-app end-to-end scripts and disposable fixtures.
- `devices/`: terminal presets. `extensions/`: bundled extensions; `packages/extension-api/index.d.ts`: extension API.

## Validation

Run Cargo from the repository root and npm from `apps/desktop` (other scripts: `package.json`).

- For code changes: `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo nextest run --workspace` (or `cargo test --workspace`), and `npm run check`.
- Run smoke tests only before merging into `main`: `npm run smoke:all` on the proposed merge result in a temporary worktree, then update `main` once it passes. If no desktop session is available, report the blocker before updating `main`. Subset: `node scripts/smoke-all.mjs views git --bail`.

### Testing constraints

- Rust tests use inline `#[cfg(test)] mod tests`; add behavior-named regression tests near changed core logic and isolate filesystem fixtures in temporary directories. PTY tests run on Unix.
- Frontend tests are Vitest (Node environment) beside modules as `src/**/*.test.ts`. Mock the store and Tauri APIs for logic tests; verify rendered UI through smoke tests and manual desktop checks.
- Smoke tests need a desktop session and use disposable fixture repositories and isolated state, never the personal root map. They and `tauri dev` pick a free Vite port, so they can run alongside each other.
- Smoke hooks (`src-tauri/src/smoke.rs`, `src/lib/smoke.ts`, `window.__patchbaySmoke`) stay debug/dev-only. Smoke windows never have focus: verify focus-driven behavior manually.
- Read [smoke launcher internals](docs/architecture/smoke.md) before changing the harness, fixtures, process handling, or screenshots.

## Style

Use PascalCase React component filenames, camelCase TypeScript functions, and snake_case Rust modules/functions. Format with rustfmt and `npm run format`.

Name strings that code matches on (scopes, sentinels, event names, storage keys) as constants in the module that owns them, and import them rather than repeating the literal. Window events are `patchbay:<kebab>` with a `*_EVENT` constant; localStorage keys are `patchbay.<camelCase>`. Display copy stays inline. Tests may use the literal values, which pins them to the Rust mirror. Each Tauri command has one wrapper.

Workspace lints forbid unsafe Rust. The desktop adapter uses `deny` so macOS-only `writing_tools.rs` and the debug-only smoke hooks in `smoke.rs` can locally allow their Objective-C calls; keep its other lints aligned with the workspace. Clippy's `-D warnings` includes truncation, wrap, and sign-loss casts: use checked conversions or targeted allowances. Public fallible functions carry applicable `# Errors` / `# Panics` docs; pure getters use `#[must_use]`.

PRs explain behavior, link related issues, report validation, and include screenshots for UI changes.

## Architecture and contracts

The frontend zustand store owns the map as React Flow nodes/edges; `toProject()` rebuilds the command payload, and `dirty` tracks unsaved map edits. The backend does not own the editable map. `rescan_project` and `add_folder` return additions for the frontend to append.

Terminal processes and backlogs live in `patchbay-sessiond`, using core's session engine. They outlive windows; quitting, or the app process exiting, stops them unless the workspace setting `stopSessionsOnQuit` is `false`. When changing the protocol, preserve the `Hello`/`Shutdown` retirement wire format and active older sessions.

Per-project backend `ProjectAccess { access, watcher, task_root }` owns trusted roots, external-folder grants, Git watchers, and the active task worktree. Backend dialogs grant access; frontend `sync_roots` can only narrow it. Check canonical paths, exclude locked components from launches/briefings, and replace caller-provided project roots with `AccessSnapshot::trust`. Run filesystem and launch work on blocking workers without holding access locks.

Every provider needs a usage slot on both sides (core `usage::read_provider`, `lib/usage.ts` `USAGE_SOURCES`); see Rust/TS synchronization. Rust and TypeScript interfaces are mirrored by hand: model fields, commands, events, and shared encodings (`sessionId`, `componentLabel` golden tests) change on both sides together with their paired tests. Core serde models generally use camelCase; Tauri command arguments map frontend camelCase to Rust snake_case. Session IDs are opaque: use recorded `Metadata` and frontend `sessionMetadata`, never parse hashes.

Chat mode and the regular views are two routes through the same work. When changing behavior, labels, or workflow in one, check the other and apply the change to both, preferably through shared code; report any difference you leave in place.

### Topic references

Read the relevant topic before editing its area:

- [Data flow](docs/architecture/data-flow.md): file access, project IPC, grants, command restrictions, session service lifecycle.
- [Rust/TS synchronization](docs/architecture/rust-ts-sync.md): mirrored models, commands, events, encodings.
- [Core modules](docs/architecture/core-modules.md): sessions, reviews, agent briefings.
- [Plan handoff](docs/architecture/plan-handoff.md): shared plans, proposals, implement/fix kickoff.
- [Dependency and stack detection](docs/architecture/dependency-and-stack-detection.md): manifest and agent-assisted discovery.
- [Graph actions](docs/architecture/graph-actions.md): action scope, execution, validation.
- [Worktrees](docs/architecture/worktrees.md): tasks, branch lifecycle, merge cleanup, session ownership.
- [Notifications](docs/architecture/notifications.md) when changing alerts, preferences or lead messages.
- [Frontend terminals](docs/architecture/frontend-terminals.md): mounting, replay, input authority, session reconciliation.
- [Views and Auto](docs/architecture/views-and-auto.md): view state, role presets, Auto stages and gates.
- [Scheduler](docs/architecture/scheduler.md): background runs, planner ownership, launch gates.
- [Provider runs](docs/architecture/provider-runs.md): multi-provider scans, coordinated builds, worker assignments, recovery.
- [Component and project windows](docs/architecture/component-windows.md): project transfers, ownership, pop-out routing, project broadcasts, terminal authority.
- [Extensions](docs/architecture/extensions.md): registry, permissions, hosts, contribution APIs.
- [Chat mode](docs/architecture/chat-mode.md): timeline, Markdown, replies, composer, queued prompts, lead coordination, review councils.
- [Story board](docs/architecture/story-board.md): story hierarchy, planning, task linkage, derived status.

## Maintaining agent guidance

`AGENTS.md` is the shared source of repository instructions; keep `CLAUDE.md` as a short pointer to it. Keep this file under 15,000 bytes (`wc -c AGENTS.md`). Update the relevant `docs/architecture/<topic>.md` when behavior changes and add a short, explicitly triggered pointer for new topics. Keep implementation details in topic docs, out of this always-loaded file.
