### Component windows

Each Windows/Linux workspace window uses a custom title bar: Project and Settings menus,
centered search, and minimize, maximize/restore, and close buttons. Workspace windows are undecorated. Component pop-outs retain native decorations. macOS keeps
native menus and its overlay title bar with traffic lights.

On Windows, `window_controls.rs` explicitly enables resizing, minimizing,
maximizing, and closing. After creation and geometry restoration, it checks the
effective flags and repairs mismatches, expecting decorations only on pop-outs.
These getters reflect cached flags; working controls still need a desktop check.

To validate on Windows and Linux:

- Check Project and Settings with no project, an open project, an unsaved map,
  and recovery required. Verify action order, titles, disabled states, and Save.
- Open both menus by keyboard, move with arrows, execute a command, and dismiss
  with Escape. Confirm focus returns and keyboard events do not reach terminals.
- At the minimum 900px window width, confirm menus, search, and window controls
  remain separate and search works.
- Minimize and restore from the taskbar; maximize and restore with the button;
  double-click and drag empty title-bar space; resize from each edge. Interactive
  elements must not drag or maximize the window.
- Quit and relaunch with restored and maximized geometry, then repeat controls.
- Open a component pop-out and confirm native chrome and controls still work.
  Close it and reopen it; close main with a pop-out open and confirm both close.
- On macOS, confirm native menus and traffic lights remain present in main and
  component windows. Windows maximize-hover Snap Layouts are outside this change.

Each component can open in a native window labelled `component-<hex-encoded id>` that loads `index.html?component=<id>`, built by the backend's `window_open` (so macOS gets a Writing Tools-free webview configuration, as the main window does); `main.tsx` routes that to `ComponentWindow` (Files/Changes tabs + every terminal tiled). Every webview is a separate JS context with its own store and xterm registry. The workspace window holding the project supplies its state. a pop-out emits `patchbay://popout-ready`, and `lib/windows.ts` answers with `patchbay://project` and `patchbay://git`, re-broadcasting (debounced) on edits; pop-outs apply it with `syncProject`, which keeps session state. Closing a project closes its pop-outs. Quitting preserves their layout. Terminal events go to the main window on `patchbay://terminal` and to the project window and matching pop-out on `patchbay://terminal/<its label>` (`service::Bridge::route`; `component_window_label` must match `componentLabel` in `windows.ts`, and `showsSession` filters which records a window hydrates). A session can be shown in several windows at once; `windows.ts` tracks the last-focused window across webviews, and a pane claims the session's authority (`terminal_attach` with `claim`, which types and sizes the PTY) when its window becomes visible or active, never on plain resizes (xterm `onData` only writes from visible, attached panes, and replayed output never replies). New component labels must match `component-*` in `capabilities/default.json`.

The pop-out file editor has its own boundary. Root recovery retains native decorations on Windows and Linux and the drag region on macOS. Reloading a pop-out leaves main-window drivers and workspace persistence alone. The pop-out listens for quit requests for the lifetime of the window. It consults the currently mounted editor guard and allows closing when recovery has unmounted the editor.

### Project windows

Main holds all projects without a `project-<id>` entry in `Workspace.windows`. Each such entry gives one dedicated webview exclusive responsibility for its map, Chat and Auto drivers. Main still lists every terminal. Component windows broadcast readiness and context requests so the current owner answers.

The project switcher opens a tab in a new window or focuses the existing one. A dedicated window selecting a different project focuses main if that tab is active, otherwise it asks main to move the tab. Folder selection runs in main.

Moving resolves editor drafts, stops scheduling and waits up to 15 seconds for Auto controllers, launches and provider polling. It flushes the map and workspace before creating the window. The original tab stays quiescent until creation succeeds, retaining its state on failure. Access grants, watchers, task roots and sessions stay alive. A queued Chat prompt becomes draft text. Returning a project restores the previously selected main tab.

Closing main with other project windows open hides it. Reopen it from the Dock or the project switcher. Quitting checks every editor and preserves geometry. Startup opens main and then the saved windows. Missing folders appear as unavailable in main.

Manual checks

- Move a building Auto project out and back. Verify the same sessions and run continue.
- Check native alerts from unfocused windows and macOS menu targeting after switching focus.
- Close main first, reopen from the Dock, then quit with unsaved edits in multiple windows. Check cancellation, restart and geometry.
- Check Windows and Linux title bar buttons in both workspace window types.
