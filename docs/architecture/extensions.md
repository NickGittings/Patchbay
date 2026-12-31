### Extensions

- Approvals: `extensions.json` `grants` record what the person approved (`Grant`: permissions,
  network, activation events, `fileWrites`, a hash of `run`/`terminalCommands`, and a SHA-256 of
  every non-dotfile/non-OS-clutter file; `resolve_asset` also refuses dotfiles/OS clutter on both
  the requested and canonical relative path).
  `load_with` enables an extension only when its grant covers the manifest on disk
  (`grant_change`); otherwise `Extension::approval` says why and it claims no ids. Missing or
  corrupt `extensions.json` fails closed (nothing approved), and `edit_settings` initializes new
  settings files with empty `grants` so saving hosts/disabled state never triggers migration; only
  an existing, readable pre-approval settings file without `grants` migrates active extensions
  once. `PATCHBAY_EXTENSIONS_DIR` loads with `Trust::All`. `approve_extension` is called only by
  `ExtensionApproval.tsx` (which also lists contributed devices and detector terminals) with the
  `approvalDigest` shown in the dialog, and `Registry::approve` re-validates and re-hashes from
  disk, refusing on mismatch; install returns the new id so the panel opens that screen. Nothing
  activates before approval because hosts only start for enabled extensions.
- Commands: `terminals.run({ id, args })` → `extension_terminal_run` with `commandId`, filled by
  `extensions::declared_command` (patterns plus `safe_arg`, no shell quoting) and recorded in
  `session::Metadata::declared` so restarts refill it. A string needs `terminals:any`, checked in
  the backend. `terminals.start` → `extension_terminal_start`, which refuses agent terminals;
  manifests can't declare agent `run` blocks or agent `detectors[].terminals`.
- Untrusted text: `ContextSection::source` marks a section Patchbay didn't write.
  `append_sections` writes `UNTRUSTED_NOTE` once, then each sourced body through
  `context::untrusted` (case-insensitive tag escaping). `Registry::sections` sets `source` and
  builds every title (`From extension <name>: …`); an `extraContext` section must name an active
  extension with `project:read` in `source` or it is dropped, so Patchbay's own sections
  ("Worktree setup", `plan_start`'s `transferredPlan`) never travel through `extraContext`.
  `stories::section` wraps all tracker-authored fields (ancestor path, title, URL, description,
  acceptance) of imported items, `agent stories` adds `importedFrom`, and
  `AutoBrief::imported_from` (from `AutoRun.importedFrom`, set in `AutoDialog` and
  `leadAuto.prepare` via `importedSource`, covering imported descendants too, and preserved by
  `replacementAutoDraft`) wraps the goal; `lib/untrusted.ts` `agentGoal` (mirrored by
  `AutoBrief::agent_goal` for `plan_start`'s `orchestration::planner_section` scan match) does the
  same for provider runs. Recovery prompts never paste the goal. `AutoDialog` (shared by both
  regular views and Chat UI) allows autonomous runs on imported stories only after an explicit
  human confirmation checkbox; the Chat lead has no human confirmation step, so `orchestration/chat`
  refuses `autonomous: true` for imported stories or descendants (`stories::imported_source`) and
  `leadAuto.prepare` never makes one autonomous. Imported tracker stories also never merge
  automatically: `leadAuto.prepare`, `autoDrafts.replacementAutoDraft`, `autoRestore.restoredAuto`,
  `auto.startAuto`, `auto.resumeAuto`, `auto.ts` `automaticMerge` gates, and `AutoDialog` keep
  `merge.mode` at `ask` regardless of `chatAutoMerge`.
- Reviewed writes: `files.write` (UTF-8 byte length capped at 2 MiB in both host and core) →
  `extension_file_preview` (permission and `check_write_in` on a blocking worker, resolving
  symlinks inside the project root and checking both requested and canonical paths against
  linear-time `fileWrites` globs, then the current `TextFile`) → queued `ExtensionReviewHost`
  (`reviewPrompt.ts` FIFO queue, closed on API timeout or host shutdown unless an Accept write is
  in flight, and closed immediately if a cancelled Accept fails; collapsed hunks from
  `lib/textDiff.ts`) → on accept `extension_file_write`, which re-checks and uses
  `files::save_text` with the previewed fingerprint or `files::create_text` for a new file.
  `project.proposeChanges` → `extension_map_preview` (`extensions::apply_map_changes`, which
  describes and validates `MapChange`s, refusing agent terminals) → on accept verifies the map
  signature didn't change since preview, calls `extension_map_apply` (trusts the map like
  `save_project`) → `acceptExtensionMap`, so the map's autosave persists it. Only the review host
  calls the write/apply commands.
- Auto hooks: `extensions/autoEvents.ts` is a bus between `lib/auto.ts` and the host, so
  neither imports the other. `auto.ts` `startAuto()` and `patch()` emit an `AutoChange` whenever
  a run starts or its stage or status moves, including `storyId` on start (via `AutoSettings.storyId`)
  and across resumes before `relinkAutoStories` finishes; the host awaits any in-flight host
  activation (`existing.ready`), sends it to `auto:read` hosts of that project and task (activating
  `onAutoRun` ones) as an awaited event call inside `holding(...)` so background worktree listeners
  can finish async work before `retireStale()` runs (and `retireStale` never stops a host with
  in-flight API calls, and lets a stopping one finish `storage` work until its `deactivate`
  settles, for up to 5 seconds; other calls get an error, and a host still loading stops at once). `startAuto` records the enabled extensions' `reviewChecks` on the run;
  `validates(run)` then routes through the validate stage (including `needsValidation` and
  stale-source recovery), keeping `controller.validating` active while running project actions
  (when the effort, previous project action failures or `revalidate` call for them) and
  `runReviewChecks` (host `runChecks`, 60-second deadline). Each recorded ID gets one result in
  order, including after resume. Checks wait for registry loading and host teardown. If a reload
  interrupts validation, only checks without a completed pass or failure retry. Failed refreshes leave
  the previous registry available for those retries. A quarantined
  extension stays stopped and the pause tells the user to reload extensions before retrying.
  Missing checks, exceptions and malformed responses count as
  `notRun` unless a valid blocking finding establishes failure. Only the panel displays error
  details. Automatic merge runs pause for retry or a revision-specific override when validation
  is incomplete with no failures. Blocking findings, wrapped by
  `lib/untrusted.ts`, join `validationFindings`, which already block `reviewDecision` and reach the
  fix agent's brief.
- Write-back: `notifyStories` sends `{ stories, changes }` (`storyChanges`, saved status only,
  none across a project switch); `bootstrap.js` unwraps it to `fn(stories, changes)`. `net::fetch`
  allows PATCH with a body and follows only 307/308 for it. GitHub Issues and Linear sync behind
  a per-project toggle in their storage.
- Themes: `Contributes::themes` (`ThemeContribution`) is declarative; `validate` allows only
  `THEME_COLORS` names (a test checks each is defined in `index.css` `:root`) with hex values,
  so a theme cannot inject other CSS. Theme ids are scoped to their extension (no registry
  claim). `lib/themes.ts` owns applying themes: `data-theme` picks the built-in Dark (`:root`)
  or Light (`:root[data-theme='light']`) palette, and an extension theme's colors are inline
  properties on the root element. The choice (`patchbay.theme`) and what the main window
  resolved it to (`patchbay.themeColors`, `{ choice, kind?, colors? }`, written after the choice)
  live in localStorage. Other windows follow only the `themeColors` `storage` event, so they never
  pair a new choice with old colors, and need no extension registry. `setExtensions` re-resolves
  and republishes, falling back to System while the extension is unavailable. `index.html`'s
  inline script paints the saved theme before the stylesheet's dark default, from the same keys
  (a test pins them). Terminals follow through `terminals.ts`'s root observer
  (`followTerminalTheme` for ones outside the registry, such as provider login). Extension views
  get `viewThemeCss()` (the `VIEW_THEME_VARIABLES` palette) in a `<style>` in their document,
  updated by a `patchbayTheme` message on `THEME_CHANGE_EVENT` rather than a reload.
- `crates/patchbay-core/src/extensions.rs` validates local manifests (`engines.patchbay`), isolates
  errors, persists disabled ids (disabled extensions claim no contribution ids; enabling one whose
  ids an active extension holds is refused), installs folders, serves extension assets
  (`asset_request`/`read_asset`, capped at `ASSET_LIMIT` while reading), checks permissions
  (`Registry::allowed`), stores per-extension JSON, builds ad-hoc terminals (`command_terminal`,
  `run_terminal`, launched with `context::extra_session_spec`), and assembles all extension context
  (`Registry::sections`: file sections read through `files::resolve`, then provider sections, within
  one `CONTEXT_BUDGET`, since `claude` gets the briefing as an argument). Keep this logic in core.
  The adapter's `Extensions` loads the `Registry` on first use, always on a blocking worker.
- `extensions.rs` contribution/registry types and `context.rs::ContextSection` ↔ `src/types.ts`;
  maintain these Rust/TS mirrors by hand. `packages/extension-api/index.d.ts` is the author API.
- `devices::load_devices(&Registry)` orders builtin < extension < user. `detect_with`,
  `detect_folder_with`, and `rescan_with` take extension detectors; original wrappers remain.
  All context/session builders now take `&[ContextSection]`.
- Backend commands ↔ `lib/ipc.ts`: `list_extensions`, `set_extension_enabled`, `reload_extensions`,
  `install_extension`, `approve_extension`, `reveal_extensions_dir`, `command_run`,
  `extension_terminal_run`, `extension_terminal_start`,
  `extension_storage_get`, `extension_storage_set`, `extension_file_read`,
  `extension_file_preview`, `extension_file_write`, `extension_map_preview`, `extension_map_apply`. Terminal/context
  commands accept optional `extraContext` for code providers, added to core-owned file sections.
  The frontend collects it only for agent terminals and briefings (`extensions/context.ts`);
  pop-outs ask the owning workspace window over `patchbay://context-request`/`-reply`, so every window gives
  an agent the same briefing. Extension commands, file I/O and the `patchbay-ext` protocol run
  off the main thread.
- `src/extensions/host.ts` owns hidden opaque-origin extension frames in each workspace window.
  Source-bound JSON-RPC checks manifest permissions and limits sizes/concurrency/rate. A timed-out
  call only fails; a host is stopped after `MAX_TIMEOUTS` consecutive timeouts or a protocol
  violation. Calls made during an extension's own activation never wait on it. `terminals.run`
  names its session after the command, so repeats reuse it (at most `MAX_RUN_TERMINALS` per
  extension), and never takes focus (it tiles in Build). Hosts hear map edits debounced and without
  position-only changes. `bootstrap.js` is compiled into the backend's `patchbay-ext` protocol HTML; don't inject
  Tauri into it. The protocol only serves enabled extensions to the main webview and resolves
  assets canonically inside their folders. The IPC boundary is Tauri's invoke key, injected into
  top frames only (frames can reach `window.webkit.messageHandlers.ipc`; the smoke probe forges
  it); the null-Origin rejection is defense in depth. Keep capability remote origins absent. Visible views use separate sandboxed, CSP-restricted frames.
- Integrations: core `stories::upsert_external` imports `ExternalItem`s matched on
  `Story.source` (`extension`, `external_id`), parent-first, all or nothing, replacing only
  tracker text and any supplied tracker parent. Core `net` holds `HostPattern` (manifest `network` plus the user's
  `approved_hosts` in `extensions.json`, through `Registry::network_hosts`) and `fetch`
  (`ureq`, platform roots, manual redirects re-checked against the allowlist, credentials only
  for the original origin, no cookies). Core `secrets` keeps values in the keychain under
  `app.patchbay.extensions`, scoped to the canonical set of hosts the credential prompt showed.
  The adapter checks the displayed set against the current registry when saving. A credential
  saved for a different set or before host scoping needs to be entered again. Only `net::fetch`
  receives the secret value. Adapter commands
  `extension_stories_list`/`_upsert`, `extension_file_pick`, `extension_http_fetch`,
  `extension_secret_set`/`_has`/`_delete`, `set_extension_hosts` and `story_source_open`
  ↔ `lib/ipc.ts`. `extension_secret_set` is called only by `SecretPromptHost`, never with an
  extension-supplied value. Host `apiTimeout` (mirrored in `bootstrap.js`) gives interactive
  calls ten minutes and network calls 40 seconds. Commands from extensions with `stories:write`
  have 15 minutes. `stories.upsert` sends one request with up to 2,000 items and a 64 MiB
  message limit, and the board commits it in one transaction. Rail views are utility panels
  `ext:<viewId>` (`lib/rail.ts` `extensionPanel`); `WorkspaceRail` closes one whose view
  disappears. `stories/toolbar` and `stories/item` render in `StoryBoard`/`StoryEditor`,
  shared by Chat and the regular views. Only extensions with `stories:read` get
  `stories/item` placements and the item argument.
- `when.ts` parses declarative clauses without eval. `whenContext.ts` fetches filename sets through
  `list_dir`. Runtime extension terminals, badges, and rendered view HTML live only in UI state.
  Ad-hoc commands never mutate `patchbay.json`. Reload/disable/project switch disposes code hosts.
- `npm run smoke:extensions` uses `PATCHBAY_EXTENSIONS_DIR=examples/extensions` and the Docker
  fixture, checks contributions, palette launches, context, badges, views, iframe IPC denial
  (fetch and forged postMessage) and `terminals.run` reuse.
  Existing pop-out and view smoke checks must continue passing. Smoke handles stay debug-only.

Extension settings stage enablement and additional server origins until Save. Adding or removing a server edits the draft. Installation, approval and reload are immediate actions. Cancel discards pending settings while preserving completed actions.

Badge providers refresh after map edits and registration with a 150 ms delay. Session state
and Git changes wait at least two seconds after the last completion. Activity and progress alone
do not trigger refreshes. One refresh runs at a time and changes queue one follow-up without
postponing pending work. Project or worktree switches and extension reloads invalidate outstanding
results. Unchanged badges retain their references.
