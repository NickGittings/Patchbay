//! Thin Tauri adapter over patchbay-core: commands in, terminal events out.

// Tests spawn helpers directly; shipped code starts no console programs of its own.
#![cfg_attr(test, allow(clippy::disallowed_methods))]

use patchbay_core::TerminalSpec;
use patchbay_core::access::{Access, AccessSnapshot, external_candidates};
use patchbay_core::actions::{ActionPlan, ActionReport, ActionRequest};
use patchbay_core::context::ContextSection;
use patchbay_core::devices::{self, DeviceManifest};
use patchbay_core::extensions::{self, Registry};
use patchbay_core::files::{self, DirEntry};
use patchbay_core::model;
use patchbay_core::navigation::{
    self, EditorLauncher, EditorPreferences, EditorTarget, FileSearchResult,
};
use patchbay_core::policy::AllowAll;
use patchbay_core::pty::Snapshot;
use patchbay_core::session::{self, PreviewScan, Record, Request};
use patchbay_core::stories;
use patchbay_core::tasks::{self, Task, TaskDraft, TaskPatch};
use patchbay_core::workspace::{self, Workspace};
use patchbay_core::{config, local_models::LocalModel};
use std::collections::{HashMap, HashSet};
mod agent_commands;
mod chat_teams;
mod error_log;
mod input;
mod layout;
mod native_menu;
mod orchestration;
mod power;
mod provider_auth;
mod service;
mod wake;
#[cfg(target_os = "windows")]
mod window_controls;
#[cfg(target_os = "macos")]
mod writing_tools;
use patchbay_core::{Project, context, detect, git, maintenance, watch};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[cfg(debug_assertions)]
mod dev_server;
#[cfg(debug_assertions)]
mod smoke;

/// Emitted with a window's label when it closes, so the others can pick a new active window.
const PROJECTS_CHANGED_EVENT: &str = "patchbay://projects-changed";
pub(crate) const PROJECT_RETURNED_EVENT: &str = "patchbay://project-returned";
const SETTINGS_EVENT: &str = "patchbay://settings";
/// Sent to every window before quitting stops the sessions.
const QUITTING_EVENT: &str = "patchbay://quitting";
pub(crate) const WAKE_REPORT_EVENT: &str = "patchbay://wake-report";
const WINDOW_CLOSED_EVENT: &str = "patchbay://window-closed";
const FILE_ACCESS_EVENT: &str = "patchbay://file-access";
const GIT_DIRTY_EVENT: &str = "patchbay://git-dirty";
/// A watched `HEAD` or ref changed, so worktree branches may have moved.
const BRANCHES_CHANGED_EVENT: &str = "patchbay://branches-changed";
const MENU_ACTION_EVENT: &str = "patchbay://menu-action";
const QUIT_REQUEST_EVENT: &str = "patchbay://quit-request";
const USAGE_CHANGED_EVENT: &str = "patchbay://usage";
const FIX_SELECTION_CHANGED_EVENT: &str = "patchbay://fix-selection";
/// How long an exit outside `quit_patchbay` waits to hand sessions a stop request.
const EXIT_STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

/// A component pop-out's window label. Must match `componentLabel` in `windows.ts`:
/// the code points of `JSON.stringify([projectId, componentId])` in hex.
pub(crate) fn component_window_label(project_id: &str, component_id: &str) -> String {
    let json = serde_json::to_string(&[project_id, component_id]).unwrap_or_default();
    let hex: Vec<String> = json
        .chars()
        .map(|c| format!("{:x}", u32::from(c)))
        .collect();
    format!("component-{}", hex.join("-"))
}

#[derive(Default)]
struct AppState {
    provider_auth: Arc<patchbay_core::provider_auth::AuthManager>,
    quitting: std::sync::atomic::AtomicBool,
    /// `quit_patchbay` is stopping sessions; another quit waits for it.
    stopping_sessions: std::sync::atomic::AtomicBool,
    layout_dirty: std::sync::atomic::AtomicBool,
    service: Arc<service::Bridge>,
    agent_commands: Mutex<Option<Arc<patchbay_core::agent_bridge::Server>>>,
    activities: patchbay_core::agent_commands::ActivityLog,
    questions: Arc<patchbay_core::agent_questions::Questions>,
    projects: RwLock<HashMap<String, Arc<ProjectAccess>>>,
    workspace: Mutex<Workspace>,
    returning: Mutex<std::collections::HashSet<String>>,
    moving: Mutex<std::collections::HashSet<String>>,
    focused: Mutex<String>,
    workspace_ready: std::sync::atomic::AtomicBool,
    extensions: Arc<Extensions>,
    /// Canonical paths returned by `chat_output_files`, allowed for Quick Look, Open and Reveal.
    chat_outputs: Arc<Mutex<HashSet<PathBuf>>>,
}
#[derive(Default)]
struct ProjectAccess {
    agent_project: RwLock<Option<Project>>,
    /// The user turned off "Let agents set up run & test automatically" (workspace layout).
    auto_setup_off: std::sync::atomic::AtomicBool,
    /// Set by `project_close`, for commands still holding this access.
    closed: std::sync::atomic::AtomicBool,
    maintenance: Mutex<Option<PendingPreview>>,
    access: Arc<Access>,
    watcher: watch::GitWatcher,
    /// The active task's worktree, watched besides the project's roots.
    task_root: Arc<Mutex<Option<PathBuf>>>,
    /// Recent `navigation_roots` worktree mappings, which otherwise run `git worktree list`.
    worktree_roots: Mutex<Option<Cached<WorktreeKey, Vec<PathBuf>>>>,
    /// The last file search's candidates, reused while the user types.
    search_paths: Mutex<Option<Cached<SearchKey, Arc<navigation::SearchIndex>>>>,
}
/// Project root, worktree and the scanned folders mapped into it.
type WorktreeKey = (PathBuf, String, Vec<PathBuf>);
/// Allowed roots and scanned folders.
type SearchKey = (Vec<PathBuf>, Vec<PathBuf>);
/// A value computed for `key`, reused until it is `ttl` old.
struct Cached<K, V> {
    key: K,
    at: std::time::Instant,
    value: V,
}
impl<K: PartialEq, V: Clone> Cached<K, V> {
    fn get_or<E>(
        slot: &Mutex<Option<Self>>,
        key: K,
        ttl: std::time::Duration,
        compute: impl FnOnce(&K) -> Result<V, E>,
    ) -> Result<V, E> {
        let lock = || {
            slot.lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        };
        if let Some(c) = lock().as_ref()
            && c.key == key
            && c.at.elapsed() < ttl
        {
            return Ok(c.value.clone());
        }
        // Computed without the lock, so one slow enumeration doesn't block other calls.
        let value = compute(&key)?;
        *lock() = Some(Self {
            key,
            at: std::time::Instant::now(),
            value: value.clone(),
        });
        Ok(value)
    }
}
const WORKTREE_ROOTS_TTL: std::time::Duration = std::time::Duration::from_secs(10);
const SEARCH_PATHS_TTL: std::time::Duration = std::time::Duration::from_secs(3);
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MapEdit {
    project: Project,
    lease: Option<String>,
}

#[derive(Clone)]
struct PendingPreview {
    draft: String,
    detectors: String,
    preview: maintenance::ReconciliationPreview,
}
impl PendingPreview {
    fn check(
        &self,
        project: &Project,
        access: &AccessSnapshot,
        detectors: &[extensions::DetectorContribution],
    ) -> CmdResult<()> {
        if self.draft != serde_json::to_string(project).map_err(err)?
            || self.preview.access_revision != access.revision()
            || self.detectors != serde_json::to_string(detectors).map_err(err)?
        {
            return Err("The draft or folder access changed; refresh the preview".into());
        }
        Ok(())
    }
}
/// The pending preview; a panic elsewhere can't poison it, since it is only ever replaced whole.
fn pending_preview(scoped: &ProjectAccess) -> std::sync::MutexGuard<'_, Option<PendingPreview>> {
    scoped
        .maintenance
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
static PREVIEW_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

impl AppState {
    fn project(&self, id: &str) -> CmdResult<Arc<ProjectAccess>> {
        self.projects
            .read()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "Project unavailable; locate its folder first".into())
    }
}

/// The extension registry, read from disk on first use. Callers run on blocking
/// workers, so loading never stalls the main thread or app startup.
#[derive(Default)]
struct Extensions(RwLock<Option<Arc<Registry>>>);

impl Extensions {
    fn get(&self) -> Arc<Registry> {
        if let Some(registry) = &*self.0.read().unwrap_or_else(PoisonError::into_inner) {
            return registry.clone();
        }
        self.0
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert_with(|| Arc::new(Registry::load()))
            .clone()
    }

    fn set(&self, registry: Registry) -> Registry {
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(registry.clone()));
        registry
    }

    fn set_hosts(&self, id: &str, hosts: Vec<String>) -> CmdResult<Registry> {
        self.update(|registry| registry.set_hosts(id, hosts))
    }

    fn set_enabled(&self, id: &str, enabled: bool) -> CmdResult<Registry> {
        self.update(|registry| registry.set_enabled(id, enabled))
    }

    fn approve(&self, id: &str, expected: &str) -> CmdResult<Registry> {
        self.update(|registry| registry.approve(id, expected))
    }

    fn update(
        &self,
        edit: impl FnOnce(&mut Registry) -> anyhow::Result<()>,
    ) -> CmdResult<Registry> {
        let mut slot = self.0.write().unwrap_or_else(PoisonError::into_inner);
        let mut registry = slot
            .get_or_insert_with(|| Arc::new(Registry::load()))
            .as_ref()
            .clone();
        edit(&mut registry).map_err(err)?;
        *slot = Some(Arc::new(registry.clone()));
        Ok(registry)
    }
}

fn allow_app_navigation(url: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    let no_credentials = url.username().is_empty() && url.password().is_none();
    if url.scheme() == "about" {
        return no_credentials
            && url.host_str().is_none()
            && url.port().is_none()
            && matches!(url.path(), "blank" | "srcdoc");
    }
    let app_origin = matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost"))
            | ("http" | "https", Some("tauri.localhost"))
            | ("patchbay-ext", Some("localhost"))
            | ("http" | "https", Some("patchbay-ext.localhost"))
            | ("asset", Some("localhost"))
            | ("http" | "https", Some("asset.localhost"))
    ) && url.port().is_none()
        && no_credentials;
    if app_origin {
        return true;
    }
    dev_url.is_some_and(|dev| {
        no_credentials
            && url.scheme() == dev.scheme()
            && url.host_str() == dev.host_str()
            && url.port_or_known_default() == dev.port_or_known_default()
    })
}

#[cfg(test)]
mod navigation_guard_tests {
    use super::allow_app_navigation;

    #[test]
    fn navigation_guard_allows_only_app_origins() {
        let dev = tauri::Url::parse("http://localhost:1420").unwrap();
        for ok in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html?component=a",
            "patchbay-ext://localhost/ext/__bootstrap.html",
            "http://patchbay-ext.localhost/ext/__bootstrap.html",
            "https://patchbay-ext.localhost/ext/__bootstrap.html",
            "asset://localhost/tmp/file.pdf",
            "http://asset.localhost/tmp/file.pdf",
            "https://asset.localhost/tmp/file.pdf",
            "about:srcdoc",
            "about:blank",
            "http://localhost:1420/",
        ] {
            let url = tauri::Url::parse(ok).unwrap();
            assert!(allow_app_navigation(&url, Some(&dev)), "{ok}");
        }
        assert!(!allow_app_navigation(&dev, None));
        for bad in [
            "https://example.com/",
            "http://localhost:9999/",
            "http://tauri.localhost:9999/",
            "https://user:pass@tauri.localhost/",
            "http://user:pass@localhost:1420/",
            "about:config",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            let url = tauri::Url::parse(bad).unwrap();
            assert!(!allow_app_navigation(&url, Some(&dev)), "{bad}");
        }
    }
}

fn is_workspace_window(label: &str) -> bool {
    label == "main" || label.starts_with("project-")
}
fn workspace_window_only(window: &WebviewWindow) -> CmdResult<()> {
    if !is_workspace_window(window.label()) {
        return Err("Requires a workspace window".into());
    }
    Ok(())
}
fn emit_to_owner(app: &AppHandle, event: &str, id: &str) {
    let label = workspace::window_label(id);
    let target = if app.get_webview_window(&label).is_some() {
        label.as_str()
    } else {
        "main"
    };
    let _ = app.emit_to(target, event, id);
}
fn main_only(window: &WebviewWindow) -> CmdResult<()> {
    if window.label() != "main" {
        return Err("Requires main window".into());
    }
    Ok(())
}

fn rewatch(app: &AppHandle, id: &str) {
    let state = app.state::<AppState>();
    let Ok(project) = state.project(id) else {
        return;
    };
    let access = project.access.clone();
    let task_root = project.task_root.clone();
    let handle = app.clone();
    let id = id.to_string();
    project.watcher.update(
        move || {
            let mut roots = access.watch_roots();
            let task = task_root.lock().unwrap_or_else(PoisonError::into_inner);
            roots.extend(
                task.iter()
                    .filter(|r| !roots.contains(r))
                    .cloned()
                    .collect::<Vec<_>>(),
            );
            roots
        },
        move |change: patchbay_core::watch::Change| {
            emit_to_owner(&handle, GIT_DIRTY_EVENT, &id);
            if change.branches {
                emit_to_owner(&handle, BRANCHES_CHANGED_EVENT, &id);
            }
        },
    );
}

/// Ask whether the external folders a `patchbay.json` lists may be read. The
/// file may come from a cloned repo, so nothing outside it is trusted unasked.
fn confirm_external(window: &WebviewWindow, root: &Path, dirs: &[PathBuf]) -> bool {
    let list: Vec<String> = dirs
        .iter()
        .map(|d| format!("  {}", model::relative_path(root, d)))
        .collect();
    window
        .dialog()
        .message(format!(
            "This project's map includes folders outside it:\n\n{}\n\nAllow Patchbay to show \
             their files, run git and start terminals there? If not, those components \
             stay locked until you pick their folders with Browse… or Add repo….",
            list.join("\n")
        ))
        .title("Folders outside the project")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Allow".into(),
            "Keep locked".into(),
        ))
        .parent(window)
        .blocking_show()
}

impl ProjectAccess {
    fn roots(&self) -> Vec<PathBuf> {
        self.access.roots()
    }
}

/// Run the backend's folder picker, starting in `start`, as a sheet of the
/// window that asked so that window can't be edited while it is open.
fn pick_folder(
    window: &WebviewWindow,
    title: &str,
    start: Option<&Path>,
) -> CmdResult<Option<PathBuf>> {
    let mut dialog = window.dialog().file().set_parent(window).set_title(title);
    if let Some(start) = start {
        dialog = dialog.set_directory(start);
    }
    dialog
        .blocking_pick_folder()
        .map(|p| p.into_path().map_err(err))
        .transpose()
}

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(err)?
}

#[tauri::command]
fn agent_provider(terminal: TerminalSpec) -> Option<patchbay_core::adapters::Adapter> {
    context::agent_provider(&terminal)
}

#[tauri::command]
async fn agent_hooks_check(
    window: WebviewWindow,
    state: State<'_, AppState>,
    provider: patchbay_core::adapters::Adapter,
    source_override: Option<PathBuf>,
) -> CmdResult<patchbay_core::agent_hooks::Integration> {
    workspace_window_only(&window)?;
    let bridge = state.service.clone();
    blocking(move || {
        let mut result = patchbay_core::agent_hooks::inspect(provider, source_override.as_deref())
            .map_err(err)?;
        result.reporting_sessions = bridge
            .list()
            .unwrap_or_default()
            .iter()
            .filter(|r| {
                r.snapshot.as_ref().is_some_and(|s| {
                    s.running
                        && s.status
                            .agent
                            .as_ref()
                            .is_some_and(|a| a.authoritative && a.provider == Some(provider))
                })
            })
            .count();
        Ok(result)
    })
    .await
}

#[tauri::command]
async fn agent_hooks_configure(
    window: WebviewWindow,
    provider: patchbay_core::adapters::Adapter,
    source_override: Option<PathBuf>,
    install: bool,
) -> CmdResult<patchbay_core::agent_hooks::Integration> {
    workspace_window_only(&window)?;
    blocking(move || {
        patchbay_core::agent_hooks::configure(
            provider,
            source_override.as_deref(),
            &service::helper(),
            install,
        )
        .map_err(err)
    })
    .await
}

/// The models `provider` offers, from its own CLI.
#[tauri::command]
async fn agent_models(
    window: WebviewWindow,
    provider: patchbay_core::adapters::Adapter,
) -> CmdResult<Vec<patchbay_core::agent_models::AgentModel>> {
    workspace_window_only(&window)?;
    blocking(move || patchbay_core::agent_models::list(provider).map_err(err)).await
}

#[tauri::command]
async fn usage_read(
    window: WebviewWindow,
    force: Option<bool>,
) -> CmdResult<patchbay_core::usage::Usage> {
    workspace_window_only(&window)?;
    blocking(move || {
        let now_ms = patchbay_core::pty::now_ms();
        Ok(if force == Some(true) {
            patchbay_core::usage::refresh(now_ms)
        } else {
            patchbay_core::usage::read(now_ms)
        })
    })
    .await
}

#[tauri::command]
async fn usage_status_line_check(
    window: WebviewWindow,
    source_override: Option<PathBuf>,
) -> CmdResult<patchbay_core::usage::StatusLine> {
    workspace_window_only(&window)?;
    blocking(move || {
        patchbay_core::usage::inspect_status_line(source_override.as_deref()).map_err(err)
    })
    .await
}

#[tauri::command]
async fn usage_status_line_configure(
    window: WebviewWindow,
    source_override: Option<PathBuf>,
    install: bool,
) -> CmdResult<patchbay_core::usage::StatusLine> {
    workspace_window_only(&window)?;
    blocking(move || {
        patchbay_core::usage::configure_status_line(
            source_override.as_deref(),
            &service::helper(),
            install,
        )
        .map_err(err)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Opened {
    id: String,
    fingerprint: String,
    project: Project,
    /// True when no `patchbay.json` existed and the map was auto-detected.
    detected: bool,
    /// Components whose folder is missing or outside the project and not allowed.
    locked: Vec<String>,
}

/// Open a project. If its `patchbay.json` lists folders outside it, the user
/// is asked (in a dialog run here, not in the webview) whether to allow them.
#[tauri::command]
async fn open_project(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    second: Option<bool>,
) -> CmdResult<Option<Opened>> {
    let extensions = state.extensions.clone();
    blocking(move || {
        let detectors = extensions.get().detectors();
        // Smoke tests may use only a root configured by the backend's environment.
        #[cfg(debug_assertions)]
        let preset = smoke::project_root(second.unwrap_or(false));
        #[cfg(not(debug_assertions))]
        let preset: Option<PathBuf> = {
            let _ = second;
            None
        };
        let picked = match preset {
            Some(root) => Some(root),
            None => pick_folder(&window, "Open project", None)?,
        };
        let Some(root) = picked else {
            return Ok(None);
        };
        let loaded = workspace::load_project(&root, &detectors).map_err(err)?;
        let scoped = {
            let state = app.state::<AppState>();
            let mut projects = state.projects.write().unwrap();
            projects.entry(loaded.id.clone()).or_default().clone()
        };
        let access = scoped.access.clone();
        if access.snapshot().root().is_none() {
            access.open(&loaded.project).map_err(err)?;
        }
        // Ask about the external folders not yet allowed, also when the project
        // is already open: a restored workspace never carries grants over.
        let granted = access.snapshot();
        let candidates: Vec<_> = external_candidates(&loaded.project, &loaded.root)
            .into_iter()
            .filter(|d| !granted.is_granted(d))
            .collect();
        if !candidates.is_empty() && confirm_external(&window, &loaded.root, &candidates) {
            for dir in candidates {
                access.grant(&dir).map_err(err)?;
            }
            let _ = app.emit(FILE_ACCESS_EVENT, ());
        }
        *scoped.agent_project.write().unwrap() = Some(loaded.project.clone());
        rewatch(&app, &loaded.id);
        Ok(Some(to_opened(loaded, &access.snapshot())))
    })
    .await
}

fn to_opened(loaded: workspace::Loaded, access: &AccessSnapshot) -> Opened {
    let locked = loaded
        .project
        .components
        .iter()
        .filter(|c| access.readable(&c.path).is_none())
        .map(|c| c.id.clone())
        .collect();
    Opened {
        id: loaded.id,
        fingerprint: loaded.fingerprint,
        project: loaded.project,
        detected: loaded.detected,
        locked,
    }
}

/// Components and links a rescan or an added folder put on the map, with their
/// final ids, for the webview to append to its (possibly since edited) map.
#[derive(Serialize)]
struct Added {
    components: Vec<model::Component>,
    links: Vec<model::Link>,
}

impl Added {
    /// What `project` gained beyond its first `components` and `links`
    /// (`merge_new` appends).
    fn since(project: Project, components: usize, links: usize) -> Self {
        Self {
            components: project.components.into_iter().skip(components).collect(),
            links: project.links.into_iter().skip(links).collect(),
        }
    }
}

/// Detected dependencies between components already on the map that it lacks.
#[tauri::command]
async fn detect_links(
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
) -> CmdResult<Vec<model::Link>> {
    let access = state.project(&project_id)?.access.snapshot();
    let extensions = state.extensions.clone();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        maintenance::new_links(&project, &access, &extensions.get().detectors()).map_err(err)
    })
    .await
}

/// Rescan proposes changes; only Apply selected changes the in-memory draft.
#[tauri::command]
async fn rescan_project(
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
) -> CmdResult<maintenance::ReconciliationPreview> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let extensions = state.extensions.clone();
    blocking(move || {
        let detectors = extensions.get().detectors();
        access.trust(&mut project).map_err(err)?;
        let mut preview = maintenance::preview(&project, &access, &detectors).map_err(err)?;
        preview.id = format!(
            "{}-{}",
            std::process::id(),
            PREVIEW_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        if scoped.access.snapshot().revision() != access.revision() {
            return Err("Folder access changed; refresh the preview".into());
        }
        *pending_preview(&scoped) = Some(PendingPreview {
            draft: serde_json::to_string(&project).map_err(err)?,
            detectors: serde_json::to_string(&detectors).map_err(err)?,
            preview: preview.clone(),
        });
        Ok(preview)
    })
    .await
}

#[tauri::command]
async fn map_issues(
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
) -> CmdResult<Vec<maintenance::MapIssue>> {
    let access = state.project(&project_id)?.access.snapshot();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        Ok(maintenance::issues(&project, &access))
    })
    .await
}

#[tauri::command]
async fn apply_reconciliation(
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
    preview_id: String,
    selected: Vec<String>,
) -> CmdResult<MapEdit> {
    let scoped = state.project(&project_id)?;
    let bridge = state.service.clone();
    let extensions = state.extensions.clone();
    blocking(move || {
        let access = scoped.access.snapshot();
        access.trust(&mut project).map_err(err)?;
        // Not held across the service call below, which may block until its timeout.
        let pending = pending_preview(&scoped)
            .clone()
            .filter(|p| p.preview.id == preview_id)
            .ok_or("Preview expired; refresh it")?;
        pending.check(&project, &access, &extensions.get().detectors())?;
        let affected = maintenance::affected(&pending.preview, &selected);
        let draft = maintenance::apply(&project, &pending.preview, &selected).map_err(err)?;
        for id in &affected {
            if let Some(component) = draft.component(id)
                && access.readable(&component.path).is_none()
            {
                return Err(
                    "The repaired folder is unavailable or locked; refresh the preview".into(),
                );
            }
        }
        let lease = if affected.is_empty() {
            None
        } else {
            Some(bridge.call::<String>(Request::MaintenanceGuard {
                project_id: project_id.clone(),
                component_ids: affected,
            })?)
        };
        // A newer preview replaced this one while the work was checked.
        let replaced = pending_preview(&scoped)
            .as_ref()
            .is_none_or(|p| p.preview.id != preview_id);
        let recheck = if replaced {
            Err("Preview expired; refresh it".into())
        } else {
            pending.check(
                &project,
                &scoped.access.snapshot(),
                &extensions.get().detectors(),
            )
        };
        if let Err(error) = recheck {
            if let Some(token) = lease {
                let _ = bridge
                    .call::<serde_json::Value>(Request::MaintenanceRelease { project_id, token });
            }
            return Err(error);
        }
        Ok(MapEdit {
            project: draft,
            lease,
        })
    })
    .await
}

/// Direct path edits/deletes use the same stopped-work guard as reconciliation.
#[tauri::command]
async fn edit_map_components(
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
    remove: Vec<String>,
    component_id: Option<String>,
    path: Option<String>,
) -> CmdResult<MapEdit> {
    let scoped = state.project(&project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let access = scoped.access.snapshot();
        access.trust(&mut project).map_err(err)?;
        let moved = component_id.as_deref().zip(path.as_deref());
        let (draft, affected) =
            maintenance::edit(&project, &access, &remove, moved).map_err(err)?;
        let lease = if affected.is_empty() {
            None
        } else {
            Some(bridge.call::<String>(Request::MaintenanceGuard {
                project_id: project_id.clone(),
                component_ids: affected,
            })?)
        };
        if scoped.access.snapshot().revision() != access.revision() {
            if let Some(token) = lease {
                let _ = bridge
                    .call::<serde_json::Value>(Request::MaintenanceRelease { project_id, token });
            }
            return Err("Folder access changed; retry the edit".into());
        }
        Ok(MapEdit {
            project: draft,
            lease,
        })
    })
    .await
}

#[tauri::command]
async fn release_map_edit(
    project_id: String,
    state: State<'_, AppState>,
    token: String,
) -> CmdResult<()> {
    service(&state, Request::MaintenanceRelease { project_id, token }).await
}

/// Complete scope cleanup only after the frontend accepted the resulting draft.
#[tauri::command]
async fn cleanup_component_scopes(
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
    removed: Vec<String>,
) -> CmdResult<()> {
    let access = state.project(&project_id)?.access.snapshot();
    blocking(move || {
        let root = access.trust(&mut project).map_err(err)?;
        if removed.iter().any(|id| project.component(id).is_some()) {
            return Err("A removed component is still present in the draft".into());
        }
        tasks::prune_components(&root, &removed).map_err(err)
    })
    .await
}

/// Ask for a folder (a repo beside the project, or a subfolder detection
/// missed) and add its components. The picker runs here rather than in the
/// webview so only folders the user chose become readable. `None` if cancelled.
#[tauri::command]
async fn add_folder(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
) -> CmdResult<Option<Added>> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.clone();
    let extensions = state.extensions.clone();
    blocking(move || {
        let detectors = extensions.get().detectors();
        let root = access.snapshot().trust(&mut project).map_err(err)?;
        let Some(dir) = pick_folder(&window, "Add a repo or folder", root.parent())? else {
            return Ok(None);
        };
        let snapshot = access.snapshot();
        let roots: Vec<_> = project
            .external_dirs()
            .into_iter()
            .filter(|folder| snapshot.is_granted(folder))
            .collect();
        let found =
            detect::detect_folder_in_roots_with(&project, &dir, &roots, &detectors).map_err(err)?;
        let (components, links) = (project.components.len(), project.links.len());
        detect::merge_new(&mut project, found);
        access.grant(&dir).map_err(err)?;
        rewatch(&app, &project_id);
        let _ = window.emit(FILE_ACCESS_EVENT, ());
        Ok(Some(Added::since(project, components, links)))
    })
    .await
}

/// Pick a component's folder (inside the project or beside it) and return it
/// relative to the root. `None` if cancelled.
#[tauri::command]
async fn pick_component_folder(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<Option<String>> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.clone();
    blocking(move || {
        let root = access.snapshot().root().ok_or("No project is open")?;
        let Some(dir) = pick_folder(&window, "Component folder", Some(&root))? else {
            return Ok(None);
        };
        let dir = dir.canonicalize().map_err(err)?;
        access.grant(&dir).map_err(err)?;
        rewatch(&app, &project_id);
        let _ = window.emit(FILE_ACCESS_EVENT, ());
        Ok(Some(model::relative_path(&root, &dir)))
    })
    .await
}

/// Narrow the readable folders to the component paths now on the map.
#[tauri::command]
async fn sync_roots(
    app: AppHandle,
    project_id: String,
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> CmdResult<()> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.clone();
    blocking(move || {
        access.sync(paths);
        rewatch(&app, &project_id);
        let _ = app.emit(FILE_ACCESS_EVENT, ());
        Ok(())
    })
    .await
}

/// Saves to the open project's root, whatever root the webview sent.
#[tauri::command]
fn save_project(
    project_id: String,
    state: State<AppState>,
    mut project: Project,
    expected_fingerprint: Option<String>,
) -> CmdResult<model::ProjectSave> {
    let scoped = state.project(&project_id)?;
    scoped.access.snapshot().trust(&mut project).map_err(err)?;
    project
        .save_checked(expected_fingerprint.as_deref())
        .map_err(err)
}

/// Reload the registered root without a folder picker or new access grants.
#[tauri::command]
fn reload_project(state: State<AppState>, project_id: String) -> CmdResult<Opened> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let root = access.root().ok_or("Project unavailable")?;
    let detectors = state.extensions.get().detectors();
    let loaded = workspace::load_project(&root, &detectors).map_err(err)?;
    Ok(to_opened(loaded, &access))
}

/// The briefing an agent terminal of this component would get.
#[tauri::command]
async fn component_context(
    project_id: String,
    state: State<'_, AppState>,
    project: Project,
    component_id: String,
    extra_context: Option<Vec<ContextSection>>,
    task: Option<String>,
    peers: Option<Vec<String>>,
) -> CmdResult<String> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let extensions = state.extensions.clone();
    let roots = scoped.roots();
    blocking(move || {
        let ids = std::slice::from_ref(&component_id);
        let project = access.restrict(project, ids).map_err(err)?;
        let (project, roots, section) = for_task(project, task.as_deref(), ids, roots)?;
        let (handoff, _) = handoff_sections(&project, &component_id, task.as_deref(), peers);
        let sections = briefing_sections(
            &extensions.get(),
            &project,
            ids,
            &roots,
            section.into_iter().chain(handoff),
            extra_context,
        );
        Ok(context::component_context(
            &project,
            &component_id,
            &sections,
        ))
    })
    .await
}

/// The briefing a planner terminal over these components would get, in the project folder.
#[tauri::command]
async fn plan_context(
    project_id: String,
    state: State<'_, AppState>,
    project: Project,
    component_ids: Vec<String>,
    extra_context: Option<Vec<ContextSection>>,
    story: Option<String>,
    planning_scope: Option<patchbay_core::planning::PlanningScope>,
) -> CmdResult<String> {
    let (story_root, scoped) = task_repo(&state, &project_id)?;
    let access = scoped.access.snapshot();
    let extensions = state.extensions.clone();
    let roots = scoped.roots();
    blocking(move || {
        let project = access.restrict(project, &component_ids).map_err(err)?;
        let (project, _, _) = for_task(
            project,
            planning_scope
                .as_ref()
                .and_then(patchbay_core::planning::PlanningScope::worktree_task),
            &component_ids,
            roots.clone(),
        )?;
        let story_section = stories::planner_section(&story_root, story.as_deref()).map_err(err)?;
        let sections = briefing_sections(
            &extensions.get(),
            &project,
            &component_ids,
            &roots,
            story_section,
            extra_context,
        );
        Ok(context::plan_context(&project, &component_ids, &sections))
    })
    .await
}

// Tauri commands take their IPC arguments individually.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn plan_start(
    request_id: String,
    auto: Option<context::AutoBrief>,
    resume: Option<bool>,
    fresh_conversation: Option<bool>,
    project_id: String,
    state: State<'_, AppState>,
    project: Project,
    component_ids: Vec<String>,
    terminal: TerminalSpec,
    extra_context: Option<Vec<ContextSection>>,
    kickoff: Option<context::Kickoff>,
    story: Option<String>,
    scan_round: Option<String>,
    plan_request: Option<String>,
    // The person's simple-mode planning conversation this planner continues.
    transferred_plan: Option<String>,
    planning_scope: patchbay_core::planning::PlanningScope,
    manual: Option<bool>,
) -> CmdResult<String> {
    let (story_root, scoped) = task_repo(&state, &project_id)?;
    let access = scoped.access.snapshot();
    let extensions = state.extensions.clone();
    let roots = scoped.roots();
    let bridge = state.service.clone();
    let agent_server = state.agent_commands.lock().unwrap().clone();
    // The explicit planning scope fixes the checkout, artifacts and session identity.
    blocking(move || {
        let records = bridge.call::<Vec<Record>>(Request::List)?;
        if records.iter().any(|r| {
            r.metadata.project_id == project_id
                && r.metadata.component_id == model::PLAN_SCOPE
                && r.metadata.task.is_none()
                && r.snapshot.as_ref().is_some_and(|s| s.running)
        }) {
            return Err(
                "Finish or stop the legacy project planner before starting a scoped planner".into(),
            );
        }
        let project = access.restrict(project, &component_ids).map_err(err)?;
        let (project, roots, task_section) = for_task(
            project,
            planning_scope.worktree_task(),
            &component_ids,
            roots,
        )?;
        let artifact_task = Some(planning_scope.artifact_task());
        if planning_scope.artifact_task() == patchbay_core::planning::DRAFT
            && patchbay_core::planning::pending_transfer(&story_root)
                .map_err(err)?
                .is_some()
        {
            return Err(
                "Finish the pending project draft transfer before starting its planner".into(),
            );
        }
        // A restarted planner keeps its conversation but gets a new briefing. Recover what the
        // earlier launch was asked to do, which its caller no longer knows.
        let previous = if resume.unwrap_or(false) {
            let sid =
                model::task_session_id(&project_id, model::PLAN_SCOPE, &terminal.id, artifact_task);
            bridge.call::<session::PlannerScanOptions>(session::Request::PlannerScanOptions {
                id: sid,
            })?
        } else {
            session::PlannerScanOptions::default()
        };
        let story_section = stories::planner_section(&story_root, story.as_deref()).map_err(err)?;
        let explicit_round = scan_round.is_some();
        let scan_round = scan_round.or(previous.scan_round);
        // An unfinished Auto run sends its own brief. A recovered one only keeps the goal, since
        // the person now directs the planner.
        let recovered_goal = auto.is_none();
        let auto = auto.or(previous.brief.filter(|_| story_section.is_none()));
        if story_section.is_some() && auto.is_some() {
            return Err("Stop the Auto run before using its planner for a story".into());
        }
        if kickoff == Some(context::Kickoff::PlanStory)
            && story_section.is_none()
            && !resume.unwrap_or(false)
        {
            return Err("Choose a story to plan".into());
        }
        let plan_request = plan_request
            .filter(|request| !request.trim().is_empty())
            .or(previous.plan_request);
        if kickoff == Some(context::Kickoff::PlanRequest)
            && plan_request.is_none()
            && !resume.unwrap_or(false)
        {
            return Err("Say what to plan".into());
        }
        let kickoff = if fresh_conversation.unwrap_or(false) {
            None
        } else if story_section.is_some() {
            Some(context::Kickoff::PlanStory)
        } else if kickoff == Some(context::Kickoff::PlanStory) {
            None
        } else {
            kickoff
        };
        let scan_goal = auto.as_ref().map(context::AutoBrief::agent_goal);
        let scan_goal = scan_goal.as_deref().unwrap_or("");
        let (scan_section, scan_notice) = match scan_round.as_deref() {
            Some(id) if explicit_round => {
                let section = patchbay_core::orchestration::planner_section(
                    &story_root,
                    &project_id,
                    id,
                    scan_goal,
                    &component_ids,
                )
                .map_err(err)?;
                (Some(section), None)
            }
            Some(id) => patchbay_core::orchestration::recovered_planner_section(
                &story_root,
                &project_id,
                id,
                scan_goal,
                &component_ids,
            ),
            None => (None, None),
        };
        let sections = briefing_sections(
            &extensions.get(),
            &project,
            &component_ids,
            &roots,
            task_section
                .into_iter()
                .chain(scan_section)
                .chain(story_section)
                .chain(plan_request.clone().map(|body| ContextSection {
                    source: None,
                    title: context::PLAN_REQUEST_TITLE.into(),
                    body,
                }))
                .chain(auto.as_ref().map(|brief| {
                    if recovered_goal {
                        brief.goal_section()
                    } else {
                        brief.plan_section()
                    }
                }))
                .chain(
                    transferred_plan
                        .filter(|text| !text.trim().is_empty())
                        .map(|body| ContextSection {
                            source: None,
                            title: "Transferred planning conversation".into(),
                            body,
                        }),
                ),
            extra_context,
        );
        let mut metadata = service::metadata(&project_id, &project, model::PLAN_SCOPE, &terminal);
        metadata.task = artifact_task.map(str::to_string);
        let mut spec = context::scoped_plan_session_spec(
            &project,
            &component_ids,
            &terminal,
            &planning_scope,
            &AllowAll,
            &sections,
            kickoff,
        )
        .map_err(err)?;
        spec.manual = manual.unwrap_or(false);
        if let Some(notice) = scan_notice {
            spec.notice = Some(match spec.notice.take() {
                Some(existing) => format!("{notice} · {existing}"),
                None => notice,
            });
        }
        let planned_round = scan_round.clone().filter(|_| explicit_round);
        session::PlannerScanOptions {
            scan_round,
            brief: auto,
            plan_request,
        }
        .store(&mut spec.env)
        .map_err(err)?;
        if terminal.kind == model::TerminalKind::Agent {
            agent_commands::inject(agent_server, &project_id, artifact_task, &mut spec);
        }
        let id = if fresh_conversation.unwrap_or(false) {
            bridge.new_conversation(spec, metadata, request_id)?
        } else {
            bridge.launch(spec, metadata, request_id, resume.unwrap_or(false))?
        };
        // The planner already runs, so failing to record it only keeps the panel's drift notice.
        if let Some(round) = planned_round {
            let _ = patchbay_core::orchestration::mark_planned(&story_root, &project_id, &round);
        }
        Ok(id)
    })
    .await
}

#[derive(Deserialize)]
struct ComponentPath {
    id: String,
    path: String,
}

/// `(id, canonical folder)` for the components whose folders the backend has
/// granted. The rest are left out, so the webview can't run git anywhere else
/// on disk.
fn readable_components(
    access: &AccessSnapshot,
    components: Vec<ComponentPath>,
) -> Vec<(String, PathBuf)> {
    components
        .into_iter()
        .filter_map(|c| Some((c.id, access.readable(&c.path)?)))
        .collect()
}

/// `project` (trusted and restricted) moved into `task`'s worktree when one is
/// given, with the readable roots there and the briefing section naming the
/// task. The task is looked up in the backend's store, so the webview only
/// names it.
fn for_task(
    project: Project,
    task: Option<&str>,
    required: &[String],
    roots: Vec<PathBuf>,
) -> CmdResult<(Project, Vec<PathBuf>, Option<context::ContextSection>)> {
    patchbay_core::agent_commands::for_task(project, task, required, roots).map_err(err)
}

/// A briefing's sections: the backend's own (`own`: the task, plan and peers),
/// whole and first, since core caps them itself, then the extension context
/// (component files and providers' `extra`) within the registry's budget.
fn briefing_sections(
    registry: &Registry,
    project: &Project,
    ids: &[String],
    roots: &[PathBuf],
    own: impl IntoIterator<Item = ContextSection>,
    extra: Option<Vec<ContextSection>>,
) -> Vec<ContextSection> {
    let mut sections: Vec<_> = own.into_iter().collect();
    sections.extend(registry.sections(project, ids, roots, extra.unwrap_or_default()));
    sections
}

/// What a component agent gets from planning: the saved plan and the other
/// components being changed with it (peers outside the trusted map are dropped).
/// Also returns the folders those sections name, for the agent to reach: the
/// peers' and, with a plan, the plans folder (the whole plan when it was cut).
fn handoff_sections(
    project: &Project,
    component_id: &str,
    task: Option<&str>,
    peers: Option<Vec<String>>,
) -> (Vec<ContextSection>, Vec<PathBuf>) {
    let root = Path::new(&project.root);
    // Highlight order is incidental; a stable order keeps Restart's fingerprint matching.
    let mut peers = peers.unwrap_or_default();
    peers.sort();
    peers.dedup();
    let plan = patchbay_core::plans::section(root, patchbay_core::planning::artifact_task(task));
    let mut dirs: Vec<PathBuf> = peers
        .iter()
        .filter(|id| *id != component_id)
        .filter_map(|id| project.component(id))
        .map(|c| project.component_dir(c))
        .collect();
    if plan.is_some() {
        dirs.extend(patchbay_core::plans::existing_dir(root));
    }
    let peers = context::peers_section(project, component_id, &peers);
    let assignments = patchbay_core::proposals::section(
        project,
        patchbay_core::planning::artifact_task(task),
        &[component_id.into()],
    );
    (
        plan.into_iter().chain(assignments).chain(peers).collect(),
        dirs,
    )
}

/// Save an image pasted or dropped into Chat's composer and return its path. The
/// body is the image's raw bytes, so a large screenshot isn't sent as JSON; the
/// project id travels percent-encoded in the `patchbay-project` header.
#[tauri::command]
async fn save_chat_attachment(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> CmdResult<String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the image's bytes".into());
    };
    // Refuse an oversized drop before copying it.
    if bytes.len() > patchbay_core::attachments::ATTACHMENT_LIMIT {
        return Err(format!(
            "Images must be {} MB or smaller",
            patchbay_core::attachments::ATTACHMENT_LIMIT / (1024 * 1024)
        ));
    }
    let project_id = request
        .headers()
        .get("patchbay-project")
        .and_then(|v| v.to_str().ok())
        .map(|v| {
            percent_encoding::percent_decode_str(v)
                .decode_utf8_lossy()
                .into_owned()
        })
        .ok_or_else(|| "Missing project".to_string())?;
    let (root, _) = task_repo(&state, &project_id)?;
    let bytes = bytes.clone();
    blocking(move || {
        patchbay_core::attachments::save(&root, &bytes)
            .map(|path| path.display().to_string())
            .map_err(err)
    })
    .await
}

/// The saved plan of the project (or `task`), empty when there is none.
#[tauri::command]
async fn plan_read(
    project_id: String,
    state: State<'_, AppState>,
    task: Option<String>,
    legacy_claims: Option<HashMap<String, Vec<String>>>,
) -> CmdResult<patchbay_core::plans::Plan> {
    let (root, _) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        if patchbay_core::plans::dir(&root)
            .map_err(err)?
            .join("scoped-migration.json")
            .exists()
        {
            return patchbay_core::plans::read(&root, task.as_deref()).map_err(err);
        }
        let records = bridge.call::<Vec<Record>>(Request::List)?;
        if !records.iter().any(|r| {
            r.metadata.project_id == project_id
                && r.metadata.component_id == model::PLAN_SCOPE
                && r.metadata.task.is_none()
                && r.snapshot.as_ref().is_some_and(|s| s.running)
        }) {
            let legacy: std::collections::HashSet<_> = records
                .iter()
                .filter(|r| {
                    r.metadata.project_id == project_id
                        && r.metadata.component_id == model::PLAN_SCOPE
                        && r.metadata.task.is_none()
                })
                .map(|r| r.id.as_str())
                .collect();
            let owners: Vec<_> = legacy_claims
                .unwrap_or_default()
                .into_iter()
                .filter(|(_, claims)| claims.iter().any(|id| legacy.contains(id.as_str())))
                .map(|(task, _)| {
                    if task.is_empty() {
                        patchbay_core::planning::MAIN.to_string()
                    } else {
                        task
                    }
                })
                .collect();
            let owner = (owners.len() == 1).then(|| owners[0].as_str());
            patchbay_core::planning::migrate_legacy(&root, owner).map_err(err)?;
        }
        patchbay_core::plans::read(&root, task.as_deref()).map_err(err)
    })
    .await
}

#[tauri::command]
async fn plan_transfer_pending(
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<Option<String>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || patchbay_core::planning::pending_transfer(&root).map_err(err)).await
}

/// Copy/acknowledge a stopped draft; the desktop persists history between these two calls.
#[tauri::command]
async fn plan_transfer(
    project_id: String,
    task: String,
    finish: bool,
    state: State<'_, AppState>,
) -> CmdResult<()> {
    let (root, _) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let records = bridge.call::<Vec<Record>>(Request::List)?;
        if records.iter().any(|r| {
            r.metadata.project_id == project_id
                && r.metadata.component_id == model::PLAN_SCOPE
                && r.metadata.task.as_deref() == Some(patchbay_core::planning::DRAFT)
                && r.snapshot.as_ref().is_some_and(|s| s.running)
        }) {
            return Err("Finish or stop the project draft planner before transferring it".into());
        }
        patchbay_core::planning::transfer_draft(&root, &task, finish).map_err(err)
    })
    .await
}

/// Replace the saved plan of the project (or `task`) while it still holds
/// `expected` (any content when `None`); `false` when it didn't.
#[tauri::command]
async fn plan_write(
    project_id: String,
    state: State<'_, AppState>,
    task: Option<String>,
    text: String,
    expected: Option<String>,
) -> CmdResult<bool> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || {
        if task.as_deref() == Some(patchbay_core::planning::DRAFT)
            && patchbay_core::planning::pending_transfer(&root)
                .map_err(err)?
                .is_some()
        {
            return Err("Finish the pending project draft transfer before editing its plan".into());
        }
        patchbay_core::plans::write_if(&root, task.as_deref(), &text, expected.as_deref())
            .map_err(err)
    })
    .await
}

/// `root` and `components` in `task`'s worktree, or unchanged without a task.
fn components_in_task(
    root: PathBuf,
    components: Vec<(String, PathBuf)>,
    task: Option<&str>,
) -> CmdResult<(PathBuf, Vec<(String, PathBuf)>)> {
    let Some(id) = task else {
        return Ok((root, components));
    };
    let task = tasks::stored(&root, id).map_err(err)?;
    git::in_worktree(&root, components, Some(&task.worktree)).map_err(err)
}

/// Takes only ids and folders for event-driven status refreshes.
#[tauri::command]
async fn git_status(
    project_id: String,
    state: State<'_, AppState>,
    components: Vec<ComponentPath>,
    task: Option<String>,
) -> CmdResult<git::GitStatus> {
    let scoped = state.project(&project_id)?;
    // Resolve folders on a copy so the lock isn't held for the filesystem calls.
    let access = scoped.access.snapshot();
    blocking(move || {
        let Some(root) = access.root() else {
            return Ok(git::GitStatus::default());
        };
        let components = readable_components(&access, components);
        let (root, components) = components_in_task(root, components, task.as_deref())?;
        Ok(git::status(&root, &components))
    })
    .await
}

/// One component's uncommitted changes. Takes every component on the map so
/// files are attributed exactly as `git_status` counts them.
#[tauri::command]
async fn git_changes(
    project_id: String,
    state: State<'_, AppState>,
    components: Vec<ComponentPath>,
    component_id: String,
    task: Option<String>,
) -> CmdResult<Vec<git::ChangedFile>> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        let Some(root) = access.root() else {
            return Ok(Vec::new());
        };
        let components = readable_components(&access, components);
        let (root, components) = components_in_task(root, components, task.as_deref())?;
        Ok(git::component_changes(&root, &components, &component_id))
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryQuery {
    worktree: Option<String>,
    repo: Option<String>,
    limit: Option<usize>,
    commit: Option<String>,
    path: Option<String>,
}

/// All history commands resolve repository paths through the same readable component snapshot.
#[tauri::command]
async fn git_history(
    project_id: String,
    state: State<'_, AppState>,
    components: Vec<ComponentPath>,
    query: HistoryQuery,
) -> CmdResult<serde_json::Value> {
    let HistoryQuery {
        worktree,
        repo,
        limit,
        commit,
        path,
    } = query;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        let root = access
            .root()
            .ok_or_else(|| "No project is open".to_string())?;
        let components = readable_components(&access, components);
        let (root, components) =
            git::in_worktree(&root, components, worktree.as_deref()).map_err(err)?;
        let repos = git::history_repos(&root, &components);
        let Some(repo) = repo else {
            return serde_json::to_value(
                repos
                    .iter()
                    .map(|g| g.root.to_string_lossy())
                    .collect::<Vec<_>>(),
            )
            .map_err(err);
        };
        let repo = repos
            .iter()
            .find(|g| g.root.to_string_lossy() == repo)
            .ok_or_else(|| "Repository is not readable".to_string())?;
        if let Some(commit) = commit {
            if let Some(path) = path {
                serde_json::to_value(git::history_diff(repo, &commit, &path).map_err(err)?)
                    .map_err(err)
            } else {
                serde_json::to_value(git::history_files(repo, &commit).map_err(err)?).map_err(err)
            }
        } else {
            serde_json::to_value(git::history(&repo.root, limit.unwrap_or(50)).map_err(err)?)
                .map_err(err)
        }
    })
    .await
}

/// A repository `git_history` lists for this worktree, resolved from the readable components.
fn readable_repo(
    access: &AccessSnapshot,
    components: Vec<ComponentPath>,
    worktree: Option<&str>,
    repo: &str,
) -> CmdResult<git::RepoGroup> {
    let root = access
        .root()
        .ok_or_else(|| "No project is open".to_string())?;
    let components = readable_components(access, components);
    let (root, components) = git::in_worktree(&root, components, worktree).map_err(err)?;
    git::history_repos(&root, &components)
        .into_iter()
        .find(|g| g.root.to_string_lossy() == repo)
        .ok_or_else(|| "Repository is not readable".to_string())
}

/// How a repository's current branch compares with its upstream, from local refs.
#[tauri::command]
async fn git_sync_status(
    project_id: String,
    state: State<'_, AppState>,
    components: Vec<ComponentPath>,
    worktree: Option<String>,
    repo: String,
) -> CmdResult<patchbay_core::remote::SyncStatus> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        let repo = readable_repo(&access, components, worktree.as_deref(), &repo)?;
        patchbay_core::remote::sync_status(&repo.root).map_err(err)
    })
    .await
}

/// Fetch, pull, or push a repository's current branch.
#[tauri::command]
async fn git_sync(
    window: WebviewWindow,
    project_id: String,
    state: State<'_, AppState>,
    components: Vec<ComponentPath>,
    worktree: Option<String>,
    repo: String,
    action: patchbay_core::remote::SyncAction,
) -> CmdResult<patchbay_core::remote::SyncStatus> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let status = blocking(move || {
        let repo = readable_repo(&access, components, worktree.as_deref(), &repo)?;
        patchbay_core::remote::sync(&repo.root, action).map_err(err)
    })
    .await?;
    // The watcher sees these changes too; telling the window now saves its debounce.
    let app = window.app_handle();
    emit_to_owner(app, GIT_DIRTY_EVENT, &project_id);
    emit_to_owner(app, BRANCHES_CHANGED_EVENT, &project_id);
    Ok(status)
}

#[tauri::command]
async fn git_uncommitted(
    project_id: String,
    state: State<'_, AppState>,
    components: Vec<ComponentPath>,
    worktree: Option<String>,
    repo: String,
) -> CmdResult<Vec<git::ChangedFile>> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        let repo = readable_repo(&access, components, worktree.as_deref(), &repo)?;
        git::uncommitted(&repo).map_err(err)
    })
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn git_commit(
    window: WebviewWindow,
    project_id: String,
    state: State<'_, AppState>,
    components: Vec<ComponentPath>,
    worktree: Option<String>,
    repo: String,
    files: Vec<git::ChangedFile>,
    message: String,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        let repo = readable_repo(&access, components, worktree.as_deref(), &repo)?;
        patchbay_core::commit::commit(&repo, &files, &message).map_err(err)
    })
    .await?;
    // The watcher sees these changes too; telling the window now saves its debounce.
    let app = window.app_handle();
    emit_to_owner(app, GIT_DIRTY_EVENT, &project_id);
    emit_to_owner(app, BRANCHES_CHANGED_EVENT, &project_id);
    Ok(())
}

/// The worktrees of the project root's repo, for review.
#[tauri::command]
async fn git_worktrees(
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<Vec<git::Worktree>> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        Ok(access
            .root()
            .map(|r| git::worktrees(&r))
            .unwrap_or_default())
    })
    .await
}

/// Local branches of the project root's repo, for choosing a review base.
#[tauri::command]
async fn git_branches(project_id: String, state: State<'_, AppState>) -> CmdResult<Vec<String>> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        Ok(access
            .root()
            .and_then(|r| git::branches(&r).ok())
            .unwrap_or_default())
    })
    .await
}

/// Snapshot of the project folder's `HEAD` and working-tree entries, or null outside Git.
#[tauri::command]
async fn git_worktree_fingerprint(
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<Option<git::WorktreeFingerprint>> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        let Some(root) = access.root() else {
            return Ok(None);
        };
        git::worktree_fingerprint(&root).map_err(err)
    })
    .await
}

/// Provider support level and limitation notes for optional read-only Chat lead mode.
#[tauri::command]
fn read_only_lead_capabilities() -> std::collections::BTreeMap<String, context::ReadOnlyLeadSupport>
{
    let mut out = std::collections::BTreeMap::new();
    for adapter in patchbay_core::adapters::Adapter::ALL {
        out.insert(
            adapter.name().to_owned(),
            context::read_only_lead_support(Some(adapter)),
        );
    }
    out.insert("custom".into(), context::read_only_lead_support(None));
    out
}

/// Branch management is scoped to registered worktrees of the project repository.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn git_branch_action(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    expected_head: String,
    expected_branch: Option<String>,
    action: patchbay_core::branches::BranchAction,
    worktree: Option<String>,
    stop_sessions: Option<bool>,
) -> CmdResult<patchbay_core::branches::BranchResult> {
    workspace_window_only(&window)?;
    let (root, _) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let trees = git::worktrees(&root);
        let target = trees
            .iter()
            .find(|t| worktree.as_ref().map_or(t.current, |path| &t.path == path))
            .ok_or("Choose a registered worktree of this repository")?;
        let root = PathBuf::from(&target.path);

        patchbay_core::branches::apply_with_sessions(
            &root,
            &expected_head,
            expected_branch.as_deref(),
            &action,
            stop_sessions.unwrap_or(false),
            &mut |request| bridge.call(request).map_err(anyhow::Error::msg),
        )
        .map_err(err)
    })
    .await
}

/// The diff of one of a component's changed files, `path` (and a rename's
/// `old_path`) relative to the root, in `worktree` (one `git_worktrees`
/// listed) or the open one.
// Tauri commands take their IPC arguments individually.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn git_diff(
    project_id: String,
    state: State<'_, AppState>,
    components: Vec<ComponentPath>,
    component_id: String,
    path: String,
    old_path: Option<String>,
    worktree: Option<String>,
    base: Option<String>,
) -> CmdResult<git::FileDiff> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        let root = access.root().ok_or("No project is open")?;
        let target = git::DiffTarget {
            component_id: &component_id,
            path: &path,
            old_path: old_path.as_deref(),
        };
        let components = readable_components(&access, components);
        git::diff_with_base(
            &root,
            components,
            worktree.as_deref(),
            target,
            base.as_deref(),
        )
        .map_err(err)
    })
    .await
}

#[tauri::command]
async fn git_discard_change(
    window: WebviewWindow,
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
    worktree: Option<String>,
    file: git::ChangedFile,
    confirmed: Option<String>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    let access = state.project(&project_id)?.access.snapshot();
    blocking(move || {
        let root = access.trust(&mut project).map_err(err)?;
        let folders = project
            .components
            .into_iter()
            .map(|c| ComponentPath {
                id: c.id,
                path: c.path,
            })
            .collect();
        let components = readable_components(&access, folders);
        git::discard_change(
            &root,
            components,
            worktree.as_deref(),
            &file,
            confirmed.as_deref(),
        )
        .map_err(err)
    })
    .await
}

/// Changes across the map, in `worktree` or the open one, plus the components
/// that depend on changed ones.
#[tauri::command]
async fn git_review(
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
    worktree: Option<String>,
    base: Option<String>,
) -> CmdResult<git::Review> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        let folders = project
            .components
            .iter()
            .map(|c| ComponentPath {
                id: c.id.clone(),
                path: c.path.clone(),
            })
            .collect();
        // Only folders readable in the open worktree are mapped into another.
        let components = readable_components(&access, folders);
        git::review(&project, components, worktree.as_deref(), base.as_deref()).map_err(err)
    })
    .await
}

/// A project's root and access, for task commands.
fn task_repo(state: &AppState, project_id: &str) -> CmdResult<(PathBuf, Arc<ProjectAccess>)> {
    let scoped = state.project(project_id)?;
    let root = scoped
        .access
        .snapshot()
        .root()
        .ok_or_else(|| "No project is open".to_string())?;
    Ok((root, scoped))
}

/// The tasks of the project's repo.
#[tauri::command]
async fn task_list(project_id: String, state: State<'_, AppState>) -> CmdResult<Vec<Task>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || tasks::list(&root).map_err(err)).await
}

#[tauri::command]
async fn story_list(
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<Vec<stories::Story>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || stories::load(&root).map_err(err)).await
}

#[tauri::command]
async fn story_create(
    project_id: String,
    state: State<'_, AppState>,
    draft: stories::StoryDraft,
) -> CmdResult<stories::Story> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || stories::create(&root, draft).map_err(err)).await
}

#[tauri::command]
async fn story_update(
    project_id: String,
    state: State<'_, AppState>,
    id: String,
    patch: stories::StoryPatch,
) -> CmdResult<stories::Story> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || stories::update(&root, &id, patch).map_err(err)).await
}

#[tauri::command]
async fn story_auto_links(
    project_id: String,
    state: State<'_, AppState>,
    expected: Vec<stories::Story>,
    change: stories::AutoLinks,
) -> CmdResult<Vec<stories::Story>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || stories::auto_links(&root, expected, change).map_err(err)).await
}

#[tauri::command]
async fn story_reorder(
    project_id: String,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> CmdResult<()> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || stories::reorder(&root, &ids).map_err(err)).await
}

#[tauri::command]
async fn story_remove(
    project_id: String,
    state: State<'_, AppState>,
    id: String,
    cascade: bool,
) -> CmdResult<()> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || stories::remove(&root, &id, cascade).map_err(err)).await
}

/// Open an imported item's tracker link, read from the saved board and validated again.
#[tauri::command]
async fn story_source_open(
    project_id: String,
    state: State<'_, AppState>,
    id: String,
) -> CmdResult<()> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || {
        let url = stories::load(&root)
            .map_err(err)?
            .into_iter()
            .find(|s| s.id == id)
            .and_then(|s| s.source)
            .and_then(|s| s.url)
            .ok_or("This item has no tracker link")?;
        let url = extensions::preview_url(&url).map_err(err)?;
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(err)
    })
    .await
}

#[tauri::command]
async fn story_complete_auto(
    project_id: String,
    state: State<'_, AppState>,
    task: String,
    run_id: String,
) -> CmdResult<Vec<stories::Story>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || stories::complete_auto(&root, &task, &run_id).map_err(err)).await
}

/// Tell an agent launched after a failed worktree setup, in its briefing.
/// Patchbay's own note that a task worktree's setup failed, for an agent starting there.
fn setup_warning(warning: String) -> ContextSection {
    ContextSection {
        source: None,
        title: "Worktree setup".into(),
        body: warning,
    }
}

#[tauri::command]
async fn worktree_setup(
    project_id: String,
    state: State<'_, AppState>,
    task: String,
    action: String,
) -> CmdResult<Option<patchbay_core::worktree_setup::Setup>> {
    let (root, _) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let mut call = |request| bridge.call(request).map_err(anyhow::Error::msg);
        // `read` is what the user sees; `gate` is what agent launches wait on.
        if action == "read" {
            return patchbay_core::worktree_setup::show(&root, &task, &mut call).map_err(err);
        }
        if action == "gate" {
            return patchbay_core::worktree_setup::read(&root, &task, &mut call).map_err(err);
        }
        let project = Project::load(&root)
            .map_err(err)?
            .ok_or("Save the project first")?;
        patchbay_core::worktree_setup::action(&project, &project_id, &task, &action, &mut call)
            .map_err(err)
    })
    .await
}

#[tauri::command]
async fn worktree_setup_enable(
    project_id: String,
    state: State<'_, AppState>,
    command: String,
) -> CmdResult<Option<String>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || patchbay_core::worktree_setup::enable(&root, &command).map_err(err)).await
}

/// Turn off locally enabled worktree preparation (Undo of an automatic setup).
#[tauri::command]
async fn worktree_setup_disable(project_id: String, state: State<'_, AppState>) -> CmdResult<()> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || patchbay_core::worktree_setup::disable(&root).map_err(err)).await
}

/// Create a branch and worktree beside the repo, and a task for them.
#[tauri::command]
async fn task_create(
    project_id: String,
    state: State<'_, AppState>,
    draft: TaskDraft,
) -> CmdResult<Task> {
    let (root, _) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let task = tasks::create(&root, draft).map_err(err)?;
        if let Some(setup) = &task.setup
            && !patchbay_core::worktree_setup::needs_approval(&root, &setup.command).map_err(err)?
            && let Some(project) = Project::load(&root).map_err(err)?
        {
            let _ = patchbay_core::worktree_setup::action(
                &project,
                &project_id,
                &task.id,
                "start",
                &mut |r| bridge.call(r).map_err(anyhow::Error::msg),
            );
        }
        tasks::stored(&root, &task.id).map_err(err)
    })
    .await
}

/// Make a task of one of the repo's existing worktrees.
#[tauri::command]
async fn task_attach(
    project_id: String,
    state: State<'_, AppState>,
    worktree: String,
    title: Option<String>,
    components: Vec<String>,
) -> CmdResult<Task> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || tasks::attach(&root, &worktree, title, components).map_err(err)).await
}

#[tauri::command]
async fn task_update(
    project_id: String,
    state: State<'_, AppState>,
    id: String,
    patch: TaskPatch,
) -> CmdResult<Task> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || tasks::update(&root, &id, patch).map_err(err)).await
}

/// End a deleted task's chat team and close its agents, including workers in other worktrees.
fn retire_chat_team(
    root: &Path,
    project_id: &str,
    task: Option<&str>,
    bridge: &service::Bridge,
) -> Result<(), String> {
    let sessions =
        patchbay_core::orchestration::chat::retire_task(root, project_id, task).map_err(err)?;
    for id in sessions {
        // A session already gone needs no closing, and one still running can't be forgotten.
        let stopped = bridge
            .call::<serde_json::Value>(patchbay_core::session::Request::Stop { id: id.clone() });
        if stopped.is_ok() {
            let _ =
                bridge.call::<serde_json::Value>(patchbay_core::session::Request::Forget { id });
        }
    }
    Ok(())
}

/// Forget a task and optionally remove its (clean) worktree; the branch stays.
/// The task's sessions are stopped first and forgotten afterwards; returns
/// whether that forgetting succeeded.
#[tauri::command]
async fn task_remove(
    app: AppHandle,
    project_id: String,
    state: State<'_, AppState>,
    id: String,
    delete_worktree: bool,
) -> CmdResult<bool> {
    let (root, scoped) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let removed =
            tasks::remove_with_sessions(&root, &id, delete_worktree, &*bridge).map_err(err)?;
        // The task is gone, so nothing can reach its team any more.
        let retired = retire_chat_team(&root, &project_id, Some(&id), &bridge);
        let worktree = Some(PathBuf::from(removed.task.worktree));
        let mut active = scoped
            .task_root
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if active.is_some() && *active == worktree {
            *active = None;
            drop(active);
            rewatch(&app, &project_id);
        }
        Ok(removed.sessions_cleared && retired.is_ok())
    })
    .await
}

/// Watch the worktree of the task the user switched to in this project (none
/// for the project's own).
#[tauri::command]
async fn task_activate(
    app: AppHandle,
    project_id: String,
    state: State<'_, AppState>,
    id: Option<String>,
) -> CmdResult<()> {
    let (root, scoped) = task_repo(&state, &project_id)?;
    blocking(move || {
        let worktree = match id {
            Some(id) => {
                let task = tasks::find(&root, &id).map_err(err)?;
                (!task.current).then(|| PathBuf::from(task.worktree))
            }
            None => None,
        };
        let mut active = scoped
            .task_root
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if *active != worktree {
            *active = worktree;
            drop(active);
            rewatch(&app, &project_id);
        }
        Ok(())
    })
    .await
}

#[tauri::command]
async fn list_devices(state: State<'_, AppState>) -> CmdResult<Vec<DeviceManifest>> {
    let extensions = state.extensions.clone();
    blocking(move || {
        let mut devices = devices::load_devices(&extensions.get());
        // A config.json that can't be read drops only its own presets; `load_devices` logged it.
        devices.extend(patchbay_core::profiles::devices().unwrap_or_default());
        Ok(devices)
    })
    .await
}

#[tauri::command]
async fn agent_profiles_list() -> CmdResult<Vec<patchbay_core::profiles::Profile>> {
    blocking(|| patchbay_core::profiles::list().map_err(err)).await
}

#[tauri::command]
async fn agent_profile_save(
    profile: patchbay_core::profiles::Profile,
    key: Option<String>,
    clear_key: bool,
) -> CmdResult<patchbay_core::profiles::Profile> {
    blocking(move || patchbay_core::profiles::save(profile, key, clear_key).map_err(err)).await
}

/// Export machine-wide settings to a file the user picks in a backend dialog. `None` when
/// they cancel; otherwise the path written.
#[tauri::command]
async fn settings_export(
    window: WebviewWindow,
    settings: serde_json::Map<String, serde_json::Value>,
) -> CmdResult<Option<String>> {
    use patchbay_core::settings_bundle;
    workspace_window_only(&window)?;
    blocking(move || {
        let mut bundle = settings_bundle::export(settings).map_err(err)?;
        if settings_bundle::has_environments(&bundle) {
            let private = if cfg!(unix) {
                "It is saved readable only by you; "
            } else {
                ""
            };
            let include = window
                .dialog()
                .message(format!(
                    "Some agent profiles set environment variables, which may hold tokens. \
                     Include their values in the exported file? {private}don't share it if it \
                     holds secrets. Leaving them out keeps this machine's values on import."
                ))
                .title("Export settings")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Include".into(),
                    "Leave out".into(),
                ))
                .parent(&window)
                .blocking_show();
            if !include {
                settings_bundle::drop_environments(&mut bundle);
            }
        }
        let name = format!("patchbay-settings-{}.json", &bundle.exported_at[..10]);
        let Some(path) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("Export settings")
            .set_file_name(name)
            .add_filter("Patchbay settings", &["json"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = path.into_path().map_err(err)?;
        settings_bundle::write(&path, &bundle).map_err(err)?;
        Ok(Some(path.display().to_string()))
    })
    .await
}

/// Import a settings file the user picks and confirms in backend dialogs. Editor preferences
/// and profiles are saved here; the workspace settings are returned for the frontend to apply.
#[tauri::command]
async fn settings_import(
    window: WebviewWindow,
) -> CmdResult<Option<patchbay_core::settings_bundle::Imported>> {
    use patchbay_core::settings_bundle;
    workspace_window_only(&window)?;
    blocking(move || {
        let Some(path) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("Import settings")
            .add_filter("Patchbay settings", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = path.into_path().map_err(err)?;
        let bundle = settings_bundle::read(&path).map_err(err)?;
        let profiles = bundle.agent_profiles.len();
        let confirmed = window
            .dialog()
            .message(format!(
                "Replace your agent roles, chat, Auto, notification, usage and editor settings \
                 with those exported on {}?\n\n{profiles} agent profile(s) will be added or \
                 updated; other profiles are kept. Keychain API keys are never part of the file.",
                bundle.exported_at.get(..10).unwrap_or("an unknown date")
            ))
            .title("Import settings")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Import".into(),
                "Cancel".into(),
            ))
            .parent(&window)
            .blocking_show();
        if !confirmed {
            return Ok(None);
        }
        settings_bundle::import(bundle).map(Some).map_err(err)
    })
    .await
}

#[tauri::command]
async fn save_device(window: WebviewWindow, device: DeviceManifest) -> CmdResult<()> {
    workspace_window_only(&window)?;
    blocking(move || devices::save_device(&device).map_err(err)).await
}

#[tauri::command]
async fn device_remove(window: WebviewWindow, id: String) -> CmdResult<()> {
    workspace_window_only(&window)?;
    blocking(move || devices::remove_device(&id).map_err(err)).await
}

#[tauri::command]
async fn local_models_list() -> CmdResult<Vec<LocalModel>> {
    blocking(|| {
        config::load()
            .map(|config| config.local_models)
            .map_err(err)
    })
    .await
}

/// Add a local model, or replace the one with the same id.
#[tauri::command]
async fn local_model_save(window: WebviewWindow, model: LocalModel) -> CmdResult<Vec<LocalModel>> {
    workspace_window_only(&window)?;
    blocking(move || {
        config::update(|config| {
            match config.local_models.iter_mut().find(|m| m.id == model.id) {
                Some(existing) => *existing = model,
                None => config.local_models.push(model),
            }
            Ok(config.local_models.clone())
        })
        .map_err(err)
    })
    .await
}

/// Remove a local model. Terminals linked to it keep their stored command.
#[tauri::command]
async fn local_model_remove(window: WebviewWindow, id: String) -> CmdResult<Vec<LocalModel>> {
    workspace_window_only(&window)?;
    blocking(move || {
        config::update(|config| {
            let before = config.local_models.len();
            config.local_models.retain(|m| m.id != id);
            anyhow::ensure!(config.local_models.len() < before, "No local model {id}");
            Ok(config.local_models.clone())
        })
        .map_err(err)
    })
    .await
}

/// Show `config.json` in the file manager, creating it first if needed.
#[tauri::command]
async fn config_reveal(window: WebviewWindow) -> CmdResult<()> {
    workspace_window_only(&window)?;
    blocking(|| {
        let path = config::path().map_err(err)?;
        // Built only when missing: a file that doesn't parse is still shown, to be fixed.
        if !path.exists() {
            config::load().map_err(err)?;
        }
        tauri_plugin_opener::reveal_item_in_dir(path).map_err(err)
    })
    .await
}

// Tauri commands take their IPC arguments individually.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn terminal_start(
    request_id: String,
    resume: Option<bool>,
    fresh_conversation: Option<bool>,
    project_id: String,
    state: State<'_, AppState>,
    project: Project,
    component_id: String,
    terminal_id: String,
    extra_context: Option<Vec<ContextSection>>,
    task: Option<String>,
    peers: Option<Vec<String>>,
    manual: Option<bool>,
) -> CmdResult<String> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let extensions = state.extensions.clone();
    let roots = scoped.roots();
    let bridge = state.service.clone();
    let agent_server = state.agent_commands.lock().unwrap().clone();
    blocking(move || {
        let ids = std::slice::from_ref(&component_id);
        let project = access.restrict(project, ids).map_err(err)?;
        let mut setup = None;
        if let Some(id) = task.as_deref()
            && project
                .component(&component_id)
                .and_then(|c| c.terminals.iter().find(|t| t.id == terminal_id))
                .is_some_and(|t| t.kind == model::TerminalKind::Agent)
            && let Some(warning) = patchbay_core::worktree_setup::require_ready(
                Path::new(&project.root),
                id,
                &mut |r| bridge.call(r).map_err(anyhow::Error::msg),
            )
            .map_err(err)?
        {
            setup = Some(setup_warning(warning));
        }
        let (project, roots, section) = for_task(project, task.as_deref(), ids, roots)?;
        let terminal = project
            .component(&component_id)
            .and_then(|c| c.terminals.iter().find(|t| t.id == terminal_id))
            .ok_or("Unknown terminal")?;
        // Only agents read a briefing, so skip the plan lookup for the rest.
        let (handoff, dirs) = if terminal.kind == model::TerminalKind::Agent {
            handoff_sections(&project, &component_id, task.as_deref(), peers)
        } else {
            Default::default()
        };
        let sections = briefing_sections(
            &extensions.get(),
            &project,
            ids,
            &roots,
            section.into_iter().chain(handoff).chain(setup),
            extra_context,
        );
        let mut metadata = service::metadata(&project_id, &project, &component_id, terminal);
        metadata.task.clone_from(&task);
        let mut spec = context::session_spec_with(
            &project,
            &component_id,
            &terminal_id,
            task.as_deref(),
            &AllowAll,
            &sections,
            &dirs,
        )
        .map_err(err)?;
        spec.manual = manual.unwrap_or(false);
        if terminal.kind == model::TerminalKind::Agent {
            agent_commands::inject(agent_server, &project_id, task.as_deref(), &mut spec);
        }
        let id = if fresh_conversation.unwrap_or(false) {
            bridge.new_conversation(spec, metadata, request_id)?
        } else {
            bridge.launch(spec, metadata, request_id, resume.unwrap_or(false))?
        };
        Ok(id)
    })
    .await
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum BuildAction {
    Inspect {
        request_id: Option<String>,
    },
    Reserve {
        request_id: String,
        terminal_id: String,
        story: Option<String>,
        build: patchbay_core::build::Approval,
    },
    Release {
        request_id: String,
    },
    Cancel {
        request_id: String,
    },
}

#[tauri::command]
async fn build_control(
    state: State<'_, AppState>,
    project_id: String,
    task: Option<String>,
    action: BuildAction,
) -> CmdResult<serde_json::Value> {
    use patchbay_core::build::Control;
    let (root, _) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let control = match action {
            BuildAction::Inspect { request_id } => Control::Inspect { request_id },
            BuildAction::Cancel { request_id } => Control::Cancel { request_id },
            BuildAction::Release { request_id } => Control::Release { request_id },
            BuildAction::Reserve {
                request_id,
                terminal_id,
                story,
                build,
            } => {
                let checkout = match task.as_deref() {
                    Some(id) => task_worktree_root(&root, id)?,
                    None => root,
                };
                Control::Reserve {
                    request_id,
                    story,
                    destination: model::task_session_id(
                        &project_id,
                        model::TASK_ROOT_SCOPE,
                        &terminal_id,
                        task.as_deref(),
                    ),
                    transition: build.prepare(&checkout, task.as_deref()).map_err(err)?,
                }
            }
        };
        bridge.call(Request::BuildControl {
            project_id,
            task,
            control: Box::new(control),
        })
    })
    .await
}

/// Coordinators keep their authenticated provider-run launch. Retire only the
/// generation that supplied this worktree plan, with the same checks as a direct Build.
#[tauri::command]
async fn finish_planning(
    state: State<'_, AppState>,
    project_id: String,
    task: Option<String>,
    build: patchbay_core::build::Approval,
) -> CmdResult<()> {
    let (root, _) = task_repo(&state, &project_id)?;
    let questions = state.questions.clone();
    let bridge = state.service.clone();
    blocking(move || {
        let root = match task.as_deref() {
            Some(id) => task_worktree_root(&root, id)?,
            None => root,
        };
        if questions
            .list()
            .iter()
            .any(|q| q.session_id == build.planner)
        {
            return Err("Answer the planner’s pending question before building".into());
        }
        let transition = Box::new(build.prepare(&root, task.as_deref()).map_err(err)?);
        bridge.call(Request::FinishPlanning {
            project_id,
            task,
            root,
            transition,
        })
    })
    .await
}

struct RootLaunch {
    purpose: Option<patchbay_core::pty::LaunchPurpose>,
    auto: Option<context::AutoBrief>,
    project_id: String,
    project: Project,
    component_ids: Vec<String>,
    terminal: TerminalSpec,
    task: Option<String>,
    extra_context: Option<Vec<ContextSection>>,
    kickoff: Option<context::Kickoff>,
    review_session: Option<String>,
    chat_team: Option<String>,
    manual: Option<bool>,
    build: Option<patchbay_core::build::Approval>,
    read_only_lead: Option<bool>,
}
struct PreparedRoot {
    spec: patchbay_core::pty::SessionSpec,
    metadata: session::Metadata,
    transition: Option<patchbay_core::build::Transition>,
}

impl RootLaunch {
    #[allow(clippy::too_many_arguments)]
    fn prepare(
        self,
        scoped: &ProjectAccess,
        extensions: &Extensions,
        bridge: &service::Bridge,
        agent_server: Option<Arc<patchbay_core::agent_bridge::Server>>,
        fresh_conversation: bool,
        questions: &patchbay_core::agent_questions::Questions,
        reviewer: Option<&str>,
    ) -> CmdResult<PreparedRoot> {
        let Self {
            purpose,
            auto,
            project_id,
            project,
            component_ids,
            terminal,
            task,
            extra_context,
            kickoff,
            review_session,
            chat_team,
            manual,
            build,
            read_only_lead,
        } = self;
        // The agent this launch may stop, and what to say while it waits for an answer.
        let source = match (&build, reviewer) {
            (Some(a), _) => Some((
                a.planner.clone(),
                "Answer the planner’s pending question before building",
            )),
            (None, Some(id)) => Some((
                id.to_owned(),
                "Answer the reviewer’s pending question before fixing",
            )),
            _ => None,
        };
        let mut project = project;
        let access = scoped.access.snapshot();
        let roots = scoped.roots();
        access.trust(&mut project).map_err(err)?;
        let mut setup = None;
        if terminal.kind == model::TerminalKind::Agent
            && let Some(id) = task.as_deref()
            && let Some(warning) = patchbay_core::worktree_setup::require_ready(
                Path::new(&project.root),
                id,
                &mut |r| bridge.call(r).map_err(anyhow::Error::msg),
            )
            .map_err(err)?
        {
            setup = Some(setup_warning(warning));
        }
        let mut fix =
            match (kickoff, review_session) {
                (Some(context::Kickoff::FixFindings), Some(session)) => Some(context::Fix::Review(
                    recorded_review(bridge, &project_id, &session)?,
                )),
                (Some(context::Kickoff::FixFindings), None) => Some(context::Fix::Again(
                    recorded_fix(bridge, &project_id, task.as_deref(), &terminal.id)?,
                )),
                _ => None,
            };
        if auto.is_none()
            && let Some(context::Fix::Review(review)) = &mut fix
        {
            patchbay_core::reviews::capture_selection(review).map_err(err)?;
        }
        // A review covers the whole branch, so its fix isn't limited to the highlights.
        let component_ids = if fix.is_some() {
            Vec::new()
        } else {
            component_ids
        };
        let project = access.restrict(project, &component_ids).map_err(err)?;
        let (project, roots, section) = for_task(project, task.as_deref(), &component_ids, roots)?;
        if kickoff.is_some() {
            let tree = patchbay_core::git::repo_root(Path::new(&project.root))
                .unwrap_or_else(|| PathBuf::from(&project.root));
            patchbay_core::orchestration::chat::implementation_available(
                Path::new(&project.root),
                &project_id,
                &tree,
                auto.is_some(),
                chat_team.as_deref(),
            )
            .map_err(err)?;
        }
        let selected = if component_ids.is_empty() {
            project.components.iter().map(|c| c.id.clone()).collect()
        } else {
            component_ids
        };
        let purpose = purpose.unwrap_or_default();
        let transition = build
            .map(|approval| approval.prepare(Path::new(&project.root), task.as_deref()))
            .transpose()
            .map_err(err)?;
        let (kickoff, handoff) = if purpose == patchbay_core::pty::LaunchPurpose::Chat {
            (None, Vec::new())
        } else {
            context::root_handoff(
                &project,
                task.as_deref(),
                &selected,
                kickoff,
                fix.as_ref(),
                false,
            )
            .map_err(err)?
        };
        let kickoff = if fresh_conversation { None } else { kickoff };
        let auto_section = auto.as_ref().map(|a| a.root_section(kickoff));
        let own = auto_section
            .into_iter()
            .chain(section)
            .chain(handoff)
            .chain(setup);
        let sections = briefing_sections(
            &extensions.get(),
            &project,
            &selected,
            &roots,
            own,
            extra_context,
        );
        let mut metadata =
            service::metadata(&project_id, &project, model::TASK_ROOT_SCOPE, &terminal);
        metadata.task.clone_from(&task);
        // Recorded so a later start of this terminal is still a fix (`recorded_fix`), even
        // one that starts plainly while its branch is away.
        metadata.branch = match fix {
            Some(context::Fix::Review(r) | context::Fix::Again(Some(r))) => {
                metadata.fix_selection = r.fix_selection;
                r.branch
            }
            _ => None,
        };
        let mut spec = if purpose == patchbay_core::pty::LaunchPurpose::Chat {
            context::chat_session_spec(
                &project,
                &selected,
                &terminal,
                task.as_deref(),
                &AllowAll,
                &sections,
                read_only_lead.unwrap_or(false),
            )
        } else {
            context::task_root_session_spec(
                &project,
                &selected,
                &terminal,
                task.as_deref(),
                &AllowAll,
                &sections,
                kickoff,
            )
        }
        .map_err(err)?;
        spec.manual = manual.unwrap_or(false);
        if terminal.kind == model::TerminalKind::Agent {
            agent_commands::inject(agent_server, &project_id, task.as_deref(), &mut spec);
        }

        if let Some((id, question)) = source {
            let verify = || -> CmdResult<()> {
                if access.revision() != scoped.access.snapshot().revision() {
                    return Err("Project access changed. Review the scope again.".into());
                }
                if questions.list().iter().any(|q| q.session_id == id) {
                    return Err(question.into());
                }
                let tree = patchbay_core::git::repo_root(Path::new(&project.root))
                    .unwrap_or_else(|| PathBuf::from(&project.root));
                patchbay_core::orchestration::chat::implementation_available(
                    Path::new(&project.root),
                    &project_id,
                    &tree,
                    auto.is_some(),
                    chat_team.as_deref(),
                )
                .map_err(err)
            };
            if let Err(error) = verify() {
                if let Some(file) = context::owned_briefing(&spec) {
                    context::remove_owned_briefing_file(&file);
                }
                return Err(error);
            }
        }
        Ok(PreparedRoot {
            spec,
            metadata,
            transition,
        })
    }
}

/// Start a configured root session with implementation instructions only.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn task_root_start(
    request_id: String,
    purpose: Option<patchbay_core::pty::LaunchPurpose>,
    auto: Option<context::AutoBrief>,
    resume: Option<bool>,
    fresh_conversation: Option<bool>,
    project_id: String,
    state: State<'_, AppState>,
    project: Project,
    component_ids: Vec<String>,
    terminal: TerminalSpec,
    task: Option<String>,
    extra_context: Option<Vec<ContextSection>>,
    kickoff: Option<context::Kickoff>,
    review_session: Option<String>,
    chat_team: Option<String>,
    manual: Option<bool>,
    build: Option<patchbay_core::build::Approval>,
    fix: Option<patchbay_core::fix::Handoff>,
    read_only_lead: Option<bool>,
) -> CmdResult<String> {
    // The findings and the conversation come from one recorded review.
    if fix.as_ref().is_some_and(|f| {
        review_session.as_ref() != Some(&f.reviewer)
            || kickoff != Some(context::Kickoff::FixFindings)
            || resume.unwrap_or(false)
            || fresh_conversation.unwrap_or(false)
    }) {
        return Err("Choose a review before starting Fix".into());
    }
    if build.is_some() != matches!(kickoff, Some(context::Kickoff::ImplementPlan)) {
        return Err("Review the plan before starting Build".into());
    }
    if build.is_some()
        && (resume.unwrap_or(false)
            || fresh_conversation.unwrap_or(false)
            || purpose == Some(patchbay_core::pty::LaunchPurpose::Chat)
            || terminal.kind != model::TerminalKind::Agent)
    {
        return Err("Build requires a dedicated Builder terminal".into());
    }
    let questions = state.questions.clone();
    let scoped = state.project(&project_id)?;
    let extensions = state.extensions.clone();
    let bridge = state.service.clone();
    let agent_server = state.agent_commands.lock().unwrap().clone();
    blocking(move || {
        let PreparedRoot {
            spec,
            metadata,
            transition,
        } = RootLaunch {
            purpose,
            auto,
            project_id,
            project,
            component_ids,
            terminal,
            task,
            extra_context,
            kickoff,
            review_session,
            chat_team,
            manual,
            build,
            read_only_lead,
        }
        .prepare(
            &scoped,
            &extensions,
            &bridge,
            agent_server,
            fresh_conversation.unwrap_or(false),
            &questions,
            fix.as_ref()
                .filter(|f| f.continue_review)
                .map(|f| f.reviewer.as_str()),
        )?;
        if let Some(transition) = transition {
            bridge.build(spec, metadata, request_id, transition)
        } else if let Some(handoff) = fix {
            bridge.fix(spec, metadata, request_id, handoff)
        } else if fresh_conversation.unwrap_or(false) {
            bridge.new_conversation(spec, metadata, request_id)
        } else {
            bridge.launch(spec, metadata, request_id, resume.unwrap_or(false))
        }
    })
    .await
}

/// Reuse or create a checkout of an existing local destination branch, without activating it.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn merge_destination_resolve(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    mut project: Project,
    source: String,
    source_branch: String,
    destination_branch: String,
    commit_source: Option<Vec<String>>,
) -> CmdResult<patchbay_core::merges::MergeRequest> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        patchbay_core::merges::resolve_destination(
            &project,
            &source,
            &source_branch,
            &destination_branch,
            commit_source.as_deref(),
        )
        .map_err(|error| format!("{error:#}"))
    })
    .await
}

/// The source worktree's uncommitted changes, for the merge dialog to confirm.
#[tauri::command]
async fn merge_source_changes(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    mut project: Project,
    source: String,
    source_branch: String,
) -> CmdResult<Vec<String>> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        patchbay_core::merges::source_changes(&project, &source, &source_branch)
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

/// Launch a merge agent in an existing destination worktree.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn merge_agent_start(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    mut project: Project,
    request: patchbay_core::merges::MergeRequest,
    terminal: TerminalSpec,
    request_id: String,
    auto: Option<context::AutoBrief>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        let job =
            patchbay_core::merges::prepare(&project, &request, &terminal, &AllowAll, auto.as_ref())
                .map_err(err)?;
        let metadata = service::metadata(&project_id, &project, model::MERGE_SCOPE, &job.terminal);
        bridge.start(job.spec, metadata, request_id)
    })
    .await
}

/// Launch the agent that proposes dependencies between the map's components,
/// at the project root. `terminal` is the chosen agent preset.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn map_agent_start(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    project: Project,
    terminal: TerminalSpec,
    request_id: String,
    resume: Option<bool>,
    manual: Option<bool>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    let agent_server = state.agent_commands.lock().unwrap().clone();
    blocking(move || {
        let project = access.restrict(project, &[]).map_err(err)?;
        let (job, mut spec) =
            patchbay_core::link_proposals::prepare(&project, &terminal, &AllowAll).map_err(err)?;
        spec.manual = manual.unwrap_or(false);
        let mut metadata = service::metadata(&project_id, &project, model::MAP_SCOPE, &job);
        // The preset, so a restart launches the same agent.
        metadata.lane = Some(terminal.id);
        agent_commands::inject(agent_server, &project_id, None, &mut spec);
        bridge.launch(spec, metadata, request_id, resume.unwrap_or(false))
    })
    .await
}

/// Launch the run & test detection agent, at the project root, beside dependency detection.
/// `terminal` is the chosen agent preset; `stack_id` targets a stack to replace and
/// `component_ids` narrows the checks it proposes.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn stack_agent_start(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    project: Project,
    terminal: TerminalSpec,
    request_id: String,
    resume: Option<bool>,
    stack_id: Option<String>,
    new_detection: Option<bool>,
    component_ids: Option<Vec<String>>,
    auto: Option<bool>,
    manual: Option<bool>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    let agent_server = state.agent_commands.lock().unwrap().clone();
    blocking(move || {
        let mut launch = patchbay_core::stack_proposals::Launch {
            stack_id,
            component_ids: component_ids.unwrap_or_default(),
            auto: auto.unwrap_or(false),
        };
        // Start/restart from a retained terminal must keep its target and selection after a
        // webview reload. Explicit new detection may clear them for an additive briefing.
        if !new_detection.unwrap_or(false)
            && launch.stack_id.is_none()
            && launch.component_ids.is_empty()
            && !launch.auto
        {
            let id = model::task_session_id(
                &project_id,
                model::MAP_SCOPE,
                patchbay_core::stack_proposals::STACK_TERMINAL,
                None,
            );
            launch = bridge.call(patchbay_core::session::Request::DetectionLaunch { id })?;
            // A restart by hand is reviewed, unless an agent still waits for this detection.
            launch.auto &= patchbay_core::auto_setup::running(&project_id);
        }
        let project = access.restrict(project, &[]).map_err(err)?;
        let (job, mut spec) =
            patchbay_core::stack_proposals::prepare_for(&project, &terminal, &launch, &AllowAll)
                .map_err(err)?;
        // An agent's own setup request stays automated, whoever's tile it runs in.
        spec.manual = manual.unwrap_or(false) && !launch.auto;
        let mut metadata = service::metadata(&project_id, &project, model::MAP_SCOPE, &job);
        // The preset, so a restart launches the same agent.
        metadata.lane = Some(terminal.id);
        agent_commands::inject(agent_server, &project_id, None, &mut spec);
        bridge.launch(spec, metadata, request_id, resume.unwrap_or(false))
    })
    .await
}

#[tauri::command]
async fn merge_conflicts(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    source: String,
    destination: String,
) -> CmdResult<Vec<String>> {
    workspace_window_only(&window)?;
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || patchbay_core::merges::conflicts(&root, &source, &destination).map_err(err))
        .await
}

#[tauri::command]
async fn merge_branch_outcome(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    source: String,
    source_branch: String,
    destination_branch: String,
) -> CmdResult<patchbay_core::merges::MergeOutcome> {
    workspace_window_only(&window)?;
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || {
        let outcome = patchbay_core::merges::branch_outcome(
            &root,
            &source,
            &source_branch,
            &destination_branch,
        )
        .map_err(err)?;
        record_merge_outcome(&root, &source, outcome)
    })
    .await
}

#[tauri::command]
async fn merge_outcome(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    mut project: Project,
    request: patchbay_core::merges::MergeRequest,
) -> CmdResult<patchbay_core::merges::MergeOutcome> {
    workspace_window_only(&window)?;
    let access = state.project(&project_id)?.access.snapshot();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        let outcome = patchbay_core::merges::outcome(&project, &request).map_err(err)?;
        record_merge_outcome(Path::new(&project.root), &request.source, outcome)
    })
    .await
}

fn record_merge_outcome(
    root: &Path,
    source: &str,
    outcome: patchbay_core::merges::MergeOutcome,
) -> CmdResult<patchbay_core::merges::MergeOutcome> {
    use patchbay_core::merges::MergeOutcome;
    if matches!(
        outcome,
        MergeOutcome::Merged | MergeOutcome::AlreadyIntegrated
    ) {
        stories::poll_merge(root, Path::new(source)).map_err(err)?;
    }
    Ok(outcome)
}

#[tauri::command]
async fn merge_cleanup_preview(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    mut project: Project,
    request: patchbay_core::merges::MergeRequest,
) -> CmdResult<patchbay_core::merges::CleanupPreview> {
    workspace_window_only(&window)?;
    let access = state.project(&project_id)?.access.snapshot();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        patchbay_core::merges::cleanup_preview(&project, &request).map_err(err)
    })
    .await
}

/// Limits a cleanup Patchbay decides on by itself to a worktree nothing else is using.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct OnlyIfUnused {
    /// Sessions of the run that finished there, which cleanup may stop.
    spare: Vec<String>,
}

/// Cleanup is restricted to the main window and registered repository. Like
/// [`task_remove`], returns whether the finished chat's sessions were cleared: a
/// failure to clear them or retire its chat never fails a cleanup that already
/// removed the worktree, though failing to remove the task's own record does.
#[tauri::command]
async fn merge_cleanup(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    mut project: Project,
    request: patchbay_core::merges::MergeRequest,
    only_if_unused: Option<OnlyIfUnused>,
) -> CmdResult<bool> {
    workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let access = scoped.access.snapshot();
    let open_roots: Vec<_> = state
        .projects
        .read()
        .unwrap()
        .values()
        .filter_map(|scoped| scoped.access.snapshot().root())
        .collect();
    let bridge = state.service.clone();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        project.root = root.to_string_lossy().into_owned();
        let preview = patchbay_core::merges::cleanup_preview(&project, &request).map_err(err)?;
        if open_roots.iter().any(|path| {
            path.to_string_lossy() == preview.removed_worktree
                || path
                    .canonicalize()
                    .is_ok_and(|p| p.to_string_lossy() == preview.removed_worktree)
        }) {
            return Err("The worktree to remove is open as a project".into());
        }
        // Refuse before anything below stops a session.
        if let Some(unused) = only_if_unused {
            if preview.restore {
                return Err("the run worked in the project folder".into());
            }
            let records: Vec<patchbay_core::session::Record> =
                bridge.call(patchbay_core::session::Request::List)?;
            let trees = git::worktrees(&root);
            if preview.agent_running(&request, &trees, &records, &unused.spare) {
                return Err("an agent is still open there".into());
            }
            // Automatic cleanup completes only the run's own stories via complete_auto.
            stories::poll_merge(&root, Path::new(&request.source)).map_err(err)?;
        } else {
            stories::complete_merge(&root, Path::new(&request.source)).map_err(err)?;
        }
        let known = tasks::list(&root).map_err(err)?;
        // Restoring keeps the source folder, but its feature branch and that work are finished.
        // Its chat is its task's, or the project's own; any other checkout has none.
        let source_is_root = root.canonicalize().is_ok_and(|root| {
            Path::new(&request.source)
                .canonicalize()
                .is_ok_and(|source| source == root)
        });
        let source_chat = known
            .iter()
            .find(|t| t.worktree == request.source)
            .map(|t| Some(t.id.clone()))
            .or(source_is_root.then_some(None));
        let task = known
            .into_iter()
            .find(|t| t.worktree == preview.removed_worktree);
        if let Some(task) = &task {
            tasks::TaskSessions::end_task(&*bridge, &task.id, false).map_err(err)?;
        }
        // Sessions can belong to a different project or have no task metadata.
        let records: Vec<patchbay_core::session::Record> =
            bridge.call(patchbay_core::session::Request::List)?;
        let removed = PathBuf::from(&preview.removed_worktree);
        let trees = git::worktrees(&root);
        // A merge agent runs in the destination, which cleanup keeps, so match it by its source:
        // left running it would reserve the destination against later work indefinitely.
        let merge_agent = |r: &patchbay_core::session::Record| {
            preview.owns_merge_agent(
                &request,
                &r.metadata.component_id,
                r.spec.merge_source.as_deref(),
            )
        };
        let merge_agents: std::collections::HashSet<String> = records
            .iter()
            .filter(|r| merge_agent(r))
            .map(|r| r.id.clone())
            .collect();
        // Only those whose source folder goes are forgotten; a restore keeps the source, so its
        // merge agents are just stopped, like the other sessions of a kept folder. Decided
        // before removal, while the folder still canonicalizes.
        let removed_canonical = removed.canonicalize().ok();
        let source_removed: std::collections::HashSet<String> = records
            .iter()
            .filter(|r| merge_agents.contains(&r.id))
            .filter(|r| {
                r.spec.merge_source.as_deref().is_some_and(|source| {
                    source == removed
                        || source
                            .canonicalize()
                            .is_ok_and(|c| removed_canonical.as_ref() == Some(&c))
                })
            })
            .map(|r| r.id.clone())
            .collect();
        let owned: Vec<_> = records
            .into_iter()
            .filter(|r| {
                merge_agents.contains(&r.id) || preview.owns_session(&request, &trees, &r.spec.cwd)
            })
            .collect();
        for record in &owned {
            bridge.call::<serde_json::Value>(patchbay_core::session::Request::Stop {
                id: record.id.clone(),
            })?;
        }
        let cleanup = bridge.call::<()>(patchbay_core::session::Request::MergeCleanup {
            project: Box::new(project),
            request,
        });
        // Even if branch deletion failed, retire sessions and task metadata once
        // the worktree is gone. Preserve the partial-failure message for the user.
        if removed.exists() {
            return cleanup.map(|()| true);
        }
        // Stop watching the removed worktree if it was the active one, as `task_remove` does.
        {
            let mut active = scoped
                .task_root
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if active.as_ref().is_some_and(|root| {
                *root == removed || removed_canonical.as_ref().is_some_and(|c| root == c)
            }) {
                *active = None;
                drop(active);
                rewatch(&app, &project_id);
            }
        }
        let finished_chat = source_chat
            .as_ref()
            .filter(|_| preview.restore && cleanup.is_ok());
        for record in owned.into_iter().filter(|r| {
            r.spec.cwd.starts_with(&removed)
                || source_removed.contains(&r.id)
                || finished_chat.is_some_and(|chat| {
                    r.metadata.kind == patchbay_core::TerminalKind::Agent
                        && r.metadata.project_id == project_id
                        && r.metadata.task == *chat
                        && patchbay_core::merges::chat_stage_scope(
                            &r.metadata.component_id,
                            r.metadata.task.as_deref(),
                        )
                })
        }) {
            let _ = bridge.call::<serde_json::Value>(patchbay_core::session::Request::Forget {
                id: record.id,
            });
        }
        let mut cleared = true;
        if let Some(task) = task {
            let removed =
                tasks::remove_with_sessions(&root, &task.id, true, &*bridge).map_err(err)?;
            cleared &= removed.sessions_cleared;
            cleared &= retire_chat_team(&root, &project_id, Some(&task.id), &bridge).is_ok();
        }
        if let Some(chat) = finished_chat {
            cleared &= retire_chat_team(&root, &project_id, chat.as_deref(), &bridge).is_ok();
        }
        cleanup.map(|()| cleared)
    })
    .await
}

/// Launch a review agent in a registered worktree.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn review_agent_start(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    mut project: Project,
    request: patchbay_core::reviews::ReviewRequest,
    terminal: TerminalSpec,
    request_id: String,
    auto: Option<context::AutoBrief>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        patchbay_core::orchestration::ensure_integrated(
            Path::new(&project.root),
            &project_id,
            Path::new(&request.worktree),
        )
        .map_err(err)?;
        let prepared = patchbay_core::reviews::prepare(
            &project,
            &request,
            &terminal,
            &AllowAll,
            auto.as_ref(),
        )
        .map_err(err)?;
        prepared.launch(|job| {
            let mut metadata =
                service::metadata(&project_id, &project, model::REVIEW_SCOPE, &job.terminal);
            metadata.branch = Some(request.branch);
            metadata.lane = request.lane.filter(|lane| !lane.is_empty());
            bridge.start_reporting(job.spec, metadata, request_id)
        })
    })
    .await
}

/// Review session `session` of `project_id` as the service recorded it, never
/// as the webview describes it.
fn recorded_review(
    bridge: &service::Bridge,
    project_id: &str,
    session: &str,
) -> CmdResult<patchbay_core::reviews::Session> {
    let record = bridge
        .list()?
        .into_iter()
        .find(|r| {
            r.id == session
                && r.metadata.project_id == project_id
                && r.metadata.component_id == model::REVIEW_SCOPE
        })
        .ok_or("Unknown review session")?;
    Ok(patchbay_core::reviews::Session {
        fix_selection: None,
        cwd: record.spec.cwd,
        branch: record.metadata.branch,
    })
}

/// The review an earlier run of root terminal `terminal_id` was started to fix,
/// from the branch its record keeps; `None` for any other root terminal. Only
/// asked for terminals the webview saw recorded as fixes, so ordinary launches
/// skip listing sessions.
fn recorded_fix(
    bridge: &service::Bridge,
    project_id: &str,
    task: Option<&str>,
    terminal_id: &str,
) -> CmdResult<Option<patchbay_core::reviews::Session>> {
    Ok(bridge.list()?.into_iter().find_map(|r| {
        (r.metadata.project_id == project_id
            && r.metadata.component_id == model::TASK_ROOT_SCOPE
            && r.metadata.terminal_id == terminal_id
            && r.metadata.task.as_deref() == task)
            .then_some(r.metadata.branch?)
            .map(|branch| patchbay_core::reviews::Session {
                fix_selection: r.metadata.fix_selection,
                cwd: r.spec.cwd,
                branch: Some(branch),
            })
    }))
}

/// The task a fix for review `session_id` runs in; `None` for the project folder.
/// Refuses everything the launch would, before the webview changes anything, and a
/// clean review unless `clean_ok` (Auto fixing validation failures beside it).
#[tauri::command]
async fn review_fix_task(
    state: State<'_, AppState>,
    project_id: String,
    session_id: String,
    clean_ok: Option<bool>,
    use_selection: Option<bool>,
) -> CmdResult<Option<String>> {
    let scoped = state.project(&project_id)?;
    let root = scoped
        .access
        .snapshot()
        .root()
        .ok_or("No project is open")?;
    let bridge = state.service.clone();
    let clean_ok = clean_ok.unwrap_or(false);
    let use_selection = use_selection.unwrap_or(!clean_ok);
    blocking(move || {
        let review = recorded_review(&bridge, &project_id, &session_id)?;
        patchbay_core::reviews::fix_task(&root, &review, clean_ok, use_selection).map_err(err)
    })
    .await
}

#[tauri::command]
async fn review_fix_selection_read(
    state: State<'_, AppState>,
    project_id: String,
    branch: String,
    commit: Option<String>,
    round: Option<String>,
) -> CmdResult<Option<patchbay_core::reviews::FixSelection>> {
    let scoped = state.project(&project_id)?;
    let root = scoped
        .access
        .snapshot()
        .root()
        .ok_or("No project is open")?;
    blocking(move || {
        Ok(patchbay_core::reviews::read_fix_selection(
            &root,
            &branch,
            commit.as_deref(),
            round.as_deref(),
        ))
    })
    .await
}

#[tauri::command]
async fn review_fix_selection_write(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    branch: String,
    selection: patchbay_core::reviews::FixSelection,
) -> CmdResult<patchbay_core::reviews::FixSelection> {
    let scoped = state.project(&project_id)?;
    let root = scoped
        .access
        .snapshot()
        .root()
        .ok_or("No project is open")?;
    let emit_project = project_id.clone();
    let emit_branch = branch.clone();
    let saved = blocking(move || {
        patchbay_core::reviews::write_fix_selection(&root, &branch, selection).map_err(err)
    })
    .await?;
    let _ = app.emit(
        FIX_SELECTION_CHANGED_EVENT,
        serde_json::json!({ "projectId": emit_project, "branch": emit_branch }),
    );
    Ok(saved)
}

#[tauri::command]
async fn review_read(
    state: State<'_, AppState>,
    project_id: String,
    branch: String,
) -> CmdResult<Option<patchbay_core::reviews::Findings>> {
    let scoped = state.project(&project_id)?;
    let root = scoped
        .access
        .snapshot()
        .root()
        .ok_or("No project is open")?;
    blocking(move || Ok(patchbay_core::reviews::read(&root, &branch))).await
}

#[tauri::command]
async fn check_for_updates(
    window: WebviewWindow,
) -> CmdResult<patchbay_core::updates::UpdateCheck> {
    workspace_window_only(&window)?;
    let current = env!("CARGO_PKG_VERSION");
    let now_ms = patchbay_core::pty::now_ms();
    blocking(move || patchbay_core::updates::check_latest_release(current, now_ms).map_err(err))
        .await
}

/// Drop saved reviews of deleted branches, best-effort; Review calls it once on opening.
#[tauri::command]
async fn review_prune(state: State<'_, AppState>, project_id: String) -> CmdResult<()> {
    let scoped = state.project(&project_id)?;
    let root = scoped
        .access
        .snapshot()
        .root()
        .ok_or("No project is open")?;
    blocking(move || patchbay_core::reviews::prune(&root).map_err(err)).await
}

/// Preview what a graph action would run.
#[tauri::command]
async fn graph_action_plan(
    project_id: String,
    state: State<'_, AppState>,
    mut project: Project,
    request: ActionRequest,
    task: Option<String>,
) -> CmdResult<ActionPlan> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let roots = scoped.roots();
    blocking(move || {
        access.trust(&mut project).map_err(err)?;
        let (project, _, _) = for_task(project, task.as_deref(), &[], roots)?;
        ActionPlan::build(&project, &project_id, request, task.as_deref()).map_err(err)
    })
    .await
}

/// Run a graph action in the session service, which owns the terminals it starts.
#[tauri::command]
async fn graph_action_run(
    app: AppHandle,
    project_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
    project: Project,
    request: ActionRequest,
    task: Option<String>,
) -> CmdResult<ActionReport> {
    workspace_window_only(&window)?;
    state.project(&project_id)?;
    blocking(move || {
        agent_commands::run_action(&app, &project_id, project, request, task.as_deref(), "User")
            .map(|(report, _)| report)
    })
    .await
}

#[tauri::command]
async fn graph_group_stop(
    app: AppHandle,
    project_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
    group_id: String,
    task: Option<String>,
) -> CmdResult<patchbay_core::actions::GroupStop> {
    workspace_window_only(&window)?;
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || {
        agent_commands::stop_group(&app, &project_id, &root, &group_id, task.as_deref(), "User")
    })
    .await
}

/// Stop the running validation; it still reports the validators that ran.
#[tauri::command]
async fn graph_validation_cancel(
    project_id: String,
    task: Option<String>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> CmdResult<bool> {
    workspace_window_only(&window)?;
    service(
        &state,
        Request::ActionCancel {
            project_id,
            checkout: Some(patchbay_core::session::Checkout { task }),
        },
    )
    .await
}

/// Run a session service request on a blocking worker, never the main thread.
async fn service<T: serde::de::DeserializeOwned + Send + 'static>(
    state: &AppState,
    request: Request,
) -> CmdResult<T> {
    let bridge = state.service.clone();
    blocking(move || bridge.call(request)).await
}

/// Keystrokes are queued in order and return at once.
#[tauri::command]
fn terminal_write(
    window: WebviewWindow,
    state: State<AppState>,
    session_id: String,
    data: String,
) -> CmdResult<()> {
    state.service.send(Request::Write {
        id: session_id,
        viewer: window.label().into(),
        data,
    })
}
/// A chat message: the service pastes and submits it for one generation and acknowledges both.
#[tauri::command]
async fn terminal_prompt(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
    generation: u64,
    text: String,
    force: Option<bool>,
) -> Result<(), PromptFailure> {
    let bridge = state.service.clone();
    let viewer = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let result = bridge.call_reporting::<session::ChatPrompt>(Request::ChatPrompt {
            id: session_id,
            viewer,
            generation,
            text,
            force: force.unwrap_or(false),
        });
        match result {
            Ok(session::ChatPrompt::Delivered) => Ok(()),
            Ok(session::ChatPrompt::Refused { error }) => Err(PromptFailure {
                message: error,
                uncertain: false,
            }),
            Ok(session::ChatPrompt::Uncertain { error }) => Err(PromptFailure {
                message: error,
                uncertain: true,
            }),
            Err((message, uncertain)) => Err(PromptFailure { message, uncertain }),
        }
    })
    .await
    .map_err(|e| PromptFailure {
        message: e.to_string(),
        uncertain: true,
    })?
}
#[derive(serde::Serialize)]
struct PromptFailure {
    message: String,
    uncertain: bool,
}
#[tauri::command]
fn terminal_resize(
    window: WebviewWindow,
    state: State<AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> CmdResult<()> {
    state.service.send(Request::Resize {
        id: session_id,
        viewer: window.label().into(),
        cols,
        rows,
    })
}
/// Chat's Interrupt: Esc for one generation, after which its prompt reads as ready.
#[tauri::command]
async fn terminal_interrupt(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
    generation: u64,
) -> CmdResult<()> {
    service(
        &state,
        Request::Interrupt {
            id: session_id,
            viewer: window.label().into(),
            generation,
        },
    )
    .await
}
#[tauri::command]
async fn terminal_stop(state: State<'_, AppState>, session_id: String) -> CmdResult<()> {
    service(&state, Request::Stop { id: session_id }).await
}
#[tauri::command]
async fn sessions_stop_all(state: State<'_, AppState>) -> CmdResult<()> {
    service(&state, Request::StopAll).await
}
/// Block launches from every webview while the saved terminal is being removed.
#[tauri::command]
async fn terminal_close_guard(
    project_id: String,
    component_id: String,
    terminal_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    state.project(&project_id)?;
    service(
        &state,
        Request::TerminalCloseGuard {
            project_id,
            component_id,
            terminal_id,
        },
    )
    .await
}
#[tauri::command]
async fn terminal_seen(state: State<'_, AppState>, session_id: String) -> CmdResult<()> {
    service(&state, Request::Seen { id: session_id }).await
}
#[tauri::command]
async fn terminal_snapshot(
    state: State<'_, AppState>,
    session_id: String,
    output_limit: Option<usize>,
) -> CmdResult<Option<Snapshot>> {
    service(
        &state,
        Request::Snapshot {
            id: session_id,
            output_limit,
        },
    )
    .await
}
/// Register this window as a viewer (and, with `claim`, the one that types and
/// sizes the PTY). Returns no output: windows hydrate with `terminal_snapshot`.
#[tauri::command]
async fn terminal_attach(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
    claim: bool,
) -> CmdResult<()> {
    let request = Request::Claim {
        id: session_id,
        viewer: window.label().into(),
        claim,
    };
    service(&state, request).await
}
#[tauri::command]
async fn terminal_detach(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
) -> CmdResult<()> {
    let request = Request::Detach {
        id: session_id,
        viewer: window.label().into(),
    };
    service(&state, request).await
}
#[tauri::command]
async fn sessions_list(state: State<'_, AppState>) -> CmdResult<Vec<Record>> {
    let bridge = state.service.clone();
    blocking(move || bridge.list()).await
}
#[tauri::command]
async fn session_resume(
    state: State<'_, AppState>,
    session_id: String,
    request_id: String,
    manual: Option<bool>,
) -> CmdResult<String> {
    let manual = manual.unwrap_or(false);
    let bridge = state.service.clone();
    let extensions = state.extensions.clone();
    let projects: HashMap<_, _> = state.projects.read().unwrap().clone();
    blocking(move || {
        let records = bridge.list()?;
        let record = records
            .iter()
            .find(|r| r.id == session_id)
            .ok_or("Unknown session")?;
        let scoped = projects
            .get(&record.metadata.project_id)
            .ok_or("Project unavailable; locate its folder first")?;
        // A task's terminal may only reach the task's worktree, as when it started.
        let root = scoped.access.snapshot().root();
        let mut roots = if record.metadata.component_id == model::MERGE_SCOPE {
            patchbay_core::merges::resume_roots(
                root.as_deref().ok_or("No project is open")?,
                &record.spec,
            )
            .map_err(err)?
        } else if record.metadata.component_id == model::REVIEW_SCOPE {
            patchbay_core::reviews::resume_roots(
                root.as_deref().ok_or("No project is open")?,
                &record.spec,
            )
            .map_err(err)?
        } else {
            match &record.metadata.task {
                Some(task) => {
                    let root = root.as_deref().ok_or("No project is open")?;
                    let worktree = tasks::stored(root, task).map_err(err)?.worktree;
                    vec![Path::new(&worktree).canonicalize().map_err(err)?]
                }
                None => scoped.roots(),
            }
        };
        // Planners and agents with a plan were handed the repo's plans folder,
        // which lies under `.git` (and every worktree shares). Quick tasks were handed outputs/.
        roots.extend(root.as_deref().and_then(patchbay_core::plans::existing_dir));
        roots.extend(
            root.as_deref()
                .and_then(patchbay_core::orchestration::existing_outputs_root),
        );
        session::check_resume(record, &roots).map_err(err)?;
        if let Some(extension_id) = &record.metadata.extension_id {
            extensions.get().allowed(extension_id, None).map_err(err)?;
        }
        // Interactive reviewers may update their attempt; Codex follow-ups retain saved findings.
        if record.metadata.component_id == model::REVIEW_SCOPE
            && let Some(attempt) =
                patchbay_core::reviews::resume_attempt(
                    root.as_deref().ok_or("No project is open")?,
                    &record.spec,
                    record.metadata.branch.as_deref().ok_or(
                        "This session predates recorded review branches; start a new review",
                    )?,
                    record.metadata.lane.as_deref(),
                )
                .map_err(err)?
        {
            return attempt.launch(|| bridge.resume_reporting(session_id, request_id, manual));
        }
        bridge
            .resume_reporting(session_id, request_id, manual)
            .map_err(|(e, _)| e)
    })
    .await
}
#[tauri::command]
async fn session_conversation(
    state: State<'_, AppState>,
    session_id: String,
    conversation_id: String,
) -> CmdResult<()> {
    let request = Request::Conversation {
        id: session_id,
        conversation_id,
    };
    service(&state, request).await
}
#[tauri::command]
async fn session_forget(state: State<'_, AppState>, session_id: String) -> CmdResult<()> {
    service(&state, Request::Forget { id: session_id }).await
}
/// Machine-local workspace setting: quitting stops every session and the terminal service.
/// On unless explicitly `false`, which keeps sessions running after Patchbay quits.
const STOP_SESSIONS_ON_QUIT_SETTING: &str = "stopSessionsOnQuit";
fn stop_sessions_enabled(settings: &serde_json::Value) -> bool {
    settings
        .get(STOP_SESSIONS_ON_QUIT_SETTING)
        .and_then(serde_json::Value::as_bool)
        != Some(false)
}
/// The saved setting: the restored workspace once loaded, otherwise the document on disk,
/// so a quit during restore still honors it. Reads disk; call off the main thread.
pub(crate) fn saved_stop_sessions_on_quit(state: &AppState) -> bool {
    if state
        .workspace_ready
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return stop_sessions_enabled(&state.workspace.lock().unwrap().settings);
    }
    workspace_path()
        .ok()
        .and_then(|path| Workspace::load(&path).ok())
        .is_none_or(|document| stop_sessions_enabled(&document.settings))
}
#[tauri::command]
fn set_stop_sessions_on_quit(
    window: WebviewWindow,
    state: State<'_, AppState>,
    enabled: bool,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    state.service.set_stop_on_exit(enabled);
    Ok(())
}
/// `stop_sessions` is the main window's current setting; `None` (still restoring) uses the
/// saved one. Sessions stop before exiting, while the main window shows that it is stopping.
#[tauri::command]
async fn quit_patchbay(
    app: AppHandle,
    state: State<'_, AppState>,
    stop_sessions: Option<bool>,
) -> CmdResult<()> {
    state
        .quitting
        .store(true, std::sync::atomic::Ordering::Release);
    layout::save(&app);
    let _ = app.emit(QUITTING_EVENT, ());
    let handle = app.clone();
    let stopped = blocking(move || {
        handle.state::<wake::WakeManager>().close();
        let state = handle.state::<AppState>();
        if stop_sessions.unwrap_or_else(|| saved_stop_sessions_on_quit(&state)) {
            state
                .stopping_sessions
                .store(true, std::sync::atomic::Ordering::Release);
            state.service.shutdown()
        } else {
            // Sessions stay: the service mustn't stop them when this process exits.
            state.service.keep_sessions_after_exit()
        }
    })
    .await;
    if let Err(e) = stopped {
        eprintln!("Couldn't settle sessions with the service on quit: {e}");
    }
    app.exit(0);
    Ok(())
}

/// Navigation roots are derived from backend grants and registered task/worktree identity.
fn navigation_roots(
    scoped: &ProjectAccess,
    task: Option<&str>,
    worktree: Option<&str>,
) -> CmdResult<(Vec<PathBuf>, Vec<PathBuf>)> {
    let roots = scoped.roots();
    let root = roots.first().ok_or("No project is open")?.clone();
    let scan = scoped.access.watch_roots();
    let task = task
        .map(|id| tasks::stored(&root, id).map_err(err))
        .transpose()?;
    let worktree = worktree.or_else(|| task.as_ref().map(|t| t.worktree.as_str()));
    let Some(worktree) = worktree else {
        return Ok((roots, scan));
    };
    let roots = Cached::get_or(
        &scoped.worktree_roots,
        (root, worktree.to_string(), scan),
        WORKTREE_ROOTS_TTL,
        |(root, worktree, scan)| {
            let components = scan
                .iter()
                .enumerate()
                .map(|(i, dir)| (i.to_string(), dir.clone()))
                .collect();
            let (task_root, mapped) =
                git::in_worktree(root, components, Some(worktree)).map_err(err)?;
            let mut roots = vec![task_root];
            // Folders in other repos (granted siblings, nested repos) aren't part of the task's
            // worktree, so they stay as they are; in-repo folders the worktree lacks are dropped.
            let repo = git::repo_root(root);
            let external = scan.iter().filter(|dir| git::repo_root(dir) != repo);
            for dir in mapped.into_iter().map(|(_, d)| d).chain(external.cloned()) {
                if !roots.contains(&dir) {
                    roots.push(dir);
                }
            }
            CmdResult::Ok(roots)
        },
    )?;
    Ok((roots.clone(), roots))
}

/// Lists the active task's folder, preserving relative project paths.
#[tauri::command]
async fn list_dir(
    project_id: String,
    state: State<'_, AppState>,
    path: String,
    task: Option<String>,
) -> CmdResult<Vec<DirEntry>> {
    let scoped = state.project(&project_id)?;
    blocking(move || {
        let (roots, _) = navigation_roots(&scoped, task.as_deref(), None)?;
        files::list_dir(&roots, Path::new(&path)).map_err(err)
    })
    .await
}

/// Reveal remains a separate, worktree-aware file-manager action.
#[tauri::command]
async fn reveal_path(
    project_id: String,
    state: State<'_, AppState>,
    path: String,
    task: Option<String>,
    worktree: Option<String>,
) -> CmdResult<()> {
    let scoped = state.project(&project_id)?;
    blocking(move || {
        let (roots, _) = navigation_roots(&scoped, task.as_deref(), worktree.as_deref())?;
        tauri_plugin_opener::reveal_item_in_dir(
            files::resolve(&roots, Path::new(&path)).map_err(err)?,
        )
        .map_err(err)
    })
    .await
}
/// The absolute path of `path` (relative to the project root) in the open folder or the task's
/// worktree, where Reveal and the editor find it.
#[tauri::command]
async fn resolve_path(
    project_id: String,
    state: State<'_, AppState>,
    path: String,
    task: Option<String>,
) -> CmdResult<String> {
    let scoped = state.project(&project_id)?;
    blocking(move || {
        let (roots, _) = navigation_roots(&scoped, task.as_deref(), None)?;
        files::absolute(&roots, Path::new(&path)).map_err(err)
    })
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ChatOutputKind {
    Image,
    Video,
    Pdf,
    Text,
    Other,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatOutputFile {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    asset_path: Option<String>,
    name: String,
    extension: String,
    exists: bool,
    size: Option<u64>,
    kind: ChatOutputKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
}

const CHAT_OUTPUT_TEXT_LIMIT: u64 = 64 * 1024;

fn is_image_magic(bytes: &[u8]) -> bool {
    // PNG
    bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])
        // JPEG
        || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        // GIF
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        // WebP
        || (bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
        // HEIC / HEIF
        || (bytes.len() >= 12
            && &bytes[4..8] == b"ftyp"
            && matches!(
                &bytes[8..12],
                b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1" | b"heim" | b"heis"
            ))
}

fn classify_output_extension(ext: &str) -> ChatOutputKind {
    match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "heic" => ChatOutputKind::Image,
        "mp4" | "mov" | "m4v" | "webm" => ChatOutputKind::Video,
        "pdf" => ChatOutputKind::Pdf,
        "txt" | "md" | "markdown" | "csv" | "json" | "log" => ChatOutputKind::Text,
        _ => ChatOutputKind::Other,
    }
}

fn output_path_authorized(
    canon: &Path,
    allowed_roots: &[PathBuf],
    recorded_outputs: &HashSet<PathBuf>,
) -> bool {
    recorded_outputs.contains(canon) || allowed_roots.iter().any(|root| canon.starts_with(root))
}

fn stat_chat_output(
    raw: &str,
    allowed_roots: &[PathBuf],
    recorded_outputs: &HashSet<PathBuf>,
) -> (ChatOutputFile, Option<PathBuf>) {
    use std::io::Read as _;
    let path = Path::new(raw);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(raw)
        .to_string();
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let missing = |kind| {
        (
            ChatOutputFile {
                path: raw.to_string(),
                asset_path: None,
                name: name.clone(),
                extension: extension.clone(),
                exists: false,
                size: None,
                kind,
                preview: None,
            },
            None,
        )
    };
    if !path.is_absolute() {
        return missing(classify_output_extension(&extension));
    }
    let Ok(canon) = std::fs::canonicalize(path) else {
        return missing(classify_output_extension(&extension));
    };
    if !output_path_authorized(&canon, allowed_roots, recorded_outputs) {
        return missing(classify_output_extension(&extension));
    }
    let Ok(meta) = std::fs::metadata(&canon) else {
        return missing(classify_output_extension(&extension));
    };
    if !meta.is_file() {
        return missing(classify_output_extension(&extension));
    }
    let size = meta.len();
    let mut kind = classify_output_extension(&extension);
    let mut preview = None;
    match kind {
        ChatOutputKind::Image => {
            let mut header = [0u8; 16];
            let read = std::fs::File::open(&canon)
                .and_then(|mut f| f.read(&mut header))
                .unwrap_or(0);
            if !is_image_magic(&header[..read]) {
                kind = ChatOutputKind::Other;
            }
        }
        ChatOutputKind::Text => {
            let mut bytes = Vec::new();
            if size > CHAT_OUTPUT_TEXT_LIMIT
                || std::fs::File::open(&canon)
                    .and_then(|f| f.take(CHAT_OUTPUT_TEXT_LIMIT + 1).read_to_end(&mut bytes))
                    .map_or(true, |n| n as u64 > CHAT_OUTPUT_TEXT_LIMIT)
                || bytes.contains(&0)
            {
                kind = ChatOutputKind::Other;
            } else {
                preview = Some(String::from_utf8_lossy(&bytes).into_owned());
            }
        }
        ChatOutputKind::Video | ChatOutputKind::Pdf | ChatOutputKind::Other => {}
    }
    (
        ChatOutputFile {
            path: raw.to_string(),
            asset_path: Some(canon.display().to_string()),
            name,
            extension,
            exists: true,
            size: Some(size),
            kind,
            preview,
        },
        Some(canon),
    )
}

/// Stat structured task output paths within a project's trusted roots, outputs folder, or
/// persisted orchestration outputs, allow them on the asset protocol scope, and remember them for
/// Quick Look, Open and Reveal.
#[tauri::command]
async fn chat_output_files(
    window: WebviewWindow,
    app: AppHandle,
    project_id: String,
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> CmdResult<Vec<ChatOutputFile>> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let mut allowed_roots = scoped.roots();
    let Some(root) = allowed_roots.first().cloned() else {
        return Err("Project unavailable; locate its folder first".into());
    };
    let allowed = state.chat_outputs.clone();
    blocking(move || {
        if let Some(out_root) = patchbay_core::orchestration::existing_outputs_root(&root) {
            allowed_roots.push(out_root);
        }
        if let Ok(task_list) = tasks::list(&root) {
            for task in task_list {
                if let Ok(wt) = std::fs::canonicalize(&task.worktree) {
                    allowed_roots.push(wt);
                }
            }
        }
        let capped_paths: Vec<String> = paths.into_iter().take(200).collect();
        let needs_extra = capped_paths.iter().any(|raw| {
            let path = Path::new(raw);
            path.is_absolute()
                && std::fs::canonicalize(path)
                    .is_ok_and(|canon| !allowed_roots.iter().any(|root| canon.starts_with(root)))
        });
        let mut recorded_outputs: HashSet<PathBuf> = HashSet::new();
        if needs_extra {
            if let Ok(runs) = patchbay_core::orchestration::list(&root, &project_id) {
                recorded_outputs.extend(
                    runs.into_iter()
                        .flat_map(|r| r.jobs)
                        .flat_map(|j| j.outputs)
                        .filter_map(|p| std::fs::canonicalize(Path::new(&p)).ok()),
                );
            }
            let still_needs_archive = capped_paths.iter().any(|raw| {
                let path = Path::new(raw);
                path.is_absolute()
                    && std::fs::canonicalize(path).is_ok_and(|canon| {
                        !output_path_authorized(&canon, &allowed_roots, &recorded_outputs)
                    })
            });
            if still_needs_archive
                && let Ok(all) = patchbay_core::orchestration::recorded_outputs(&root, &project_id)
            {
                recorded_outputs.extend(
                    all.into_iter()
                        .filter_map(|p| std::fs::canonicalize(Path::new(&p)).ok()),
                );
            }
        }
        let scope = app.asset_protocol_scope();
        let mut results = Vec::with_capacity(capped_paths.len());
        let mut newly_allowed = Vec::new();
        for raw in capped_paths {
            let (entry, canonical) = stat_chat_output(&raw, &allowed_roots, &recorded_outputs);
            if let Some(canon) = canonical {
                let _ = scope.allow_file(&canon);
                newly_allowed.push(canon);
            }
            results.push(entry);
        }
        if !newly_allowed.is_empty() {
            let mut guard = allowed.lock().unwrap();
            for canon in newly_allowed {
                guard.insert(canon);
            }
        }
        Ok(results)
    })
    .await
}

fn allowed_chat_output(allowed: &Mutex<HashSet<PathBuf>>, raw: &str) -> CmdResult<PathBuf> {
    let canon = std::fs::canonicalize(Path::new(raw))
        .map_err(|_| "File no longer exists or cannot be accessed".to_string())?;
    let guard = allowed.lock().unwrap();
    if !guard.contains(&canon) {
        return Err("Path is not an allowed chat output".into());
    }
    Ok(canon)
}

/// Preview an allowed task output file natively with macOS Quick Look.
#[tauri::command]
async fn quick_look(
    window: WebviewWindow,
    path: String,
    state: State<'_, AppState>,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let allowed = state.chat_outputs.clone();
    #[cfg(target_os = "macos")]
    {
        blocking(move || {
            let canon = allowed_chat_output(&allowed, &path)?;
            // macOS only: no console windows to hide.
            #[allow(clippy::disallowed_methods)]
            let mut child = std::process::Command::new("qlmanage")
                .arg("-p")
                .arg(&canon)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(err)?;
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            Ok(())
        })
        .await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (allowed, path);
        Err("Quick Look is only available on macOS".into())
    }
}

/// Open an allowed task output file in its default application via the opener plugin.
#[tauri::command]
async fn chat_output_open(
    window: WebviewWindow,
    path: String,
    state: State<'_, AppState>,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let allowed = state.chat_outputs.clone();
    blocking(move || {
        let canon = allowed_chat_output(&allowed, &path)?;
        tauri_plugin_opener::open_path(canon, None::<&str>).map_err(err)
    })
    .await
}

/// Reveal an allowed task output file in the file manager via the opener plugin.
#[tauri::command]
async fn chat_output_reveal(
    window: WebviewWindow,
    path: String,
    state: State<'_, AppState>,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let allowed = state.chat_outputs.clone();
    blocking(move || {
        let canon = allowed_chat_output(&allowed, &path)?;
        tauri_plugin_opener::reveal_item_in_dir(canon).map_err(err)
    })
    .await
}
#[tauri::command]
async fn editor_preferences() -> CmdResult<EditorPreferences> {
    blocking(|| navigation::preferences().map_err(err)).await
}
#[tauri::command]
async fn editor_save_preferences(preferences: EditorPreferences) -> CmdResult<()> {
    blocking(move || navigation::save_preferences(&preferences).map_err(err)).await
}
#[tauri::command]
async fn editor_discover() -> CmdResult<Vec<EditorLauncher>> {
    blocking(|| Ok(navigation::discover())).await
}
#[tauri::command]
async fn editor_open(
    project_id: String,
    state: State<'_, AppState>,
    target: EditorTarget,
    task: Option<String>,
    worktree: Option<String>,
) -> CmdResult<()> {
    let scoped = state.project(&project_id)?;
    blocking(move || {
        let prefs = navigation::preferences().map_err(err)?;
        let (roots, _) = navigation_roots(&scoped, task.as_deref(), worktree.as_deref())?;
        navigation::open(&prefs, &roots, &target).map_err(err)
    })
    .await
}
#[tauri::command]
async fn editor_resolve_target(
    state: State<'_, AppState>,
    project_id: String,
    task: Option<String>,
    worktree: Option<String>,
    path: String,
) -> CmdResult<serde_json::Value> {
    let scoped = state.project(&project_id)?;
    blocking(move || {
        let (roots, _) = navigation_roots(&scoped, task.as_deref(), worktree.as_deref())?;
        let resolved = files::resolve(&roots, std::path::Path::new(&path)).map_err(err)?;
        Ok(serde_json::json!({ "path": resolved.to_string_lossy(), "isDir": resolved.is_dir() }))
    })
    .await
}
#[tauri::command]
async fn text_file_read(
    state: State<'_, AppState>,
    project_id: String,
    task: Option<String>,
    worktree: Option<String>,
    path: String,
) -> CmdResult<files::TextFile> {
    let scoped = state.project(&project_id)?;
    blocking(move || {
        let (roots, _) = navigation_roots(&scoped, task.as_deref(), worktree.as_deref())?;
        files::read_text(&roots, std::path::Path::new(&path)).map_err(err)
    })
    .await
}
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri injects app/state alongside the scoped save arguments.
async fn text_file_save(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    task: Option<String>,
    worktree: Option<String>,
    path: String,
    text: String,
    expected: String,
) -> CmdResult<files::TextFile> {
    let scoped = state.project(&project_id)?;
    let result = blocking(move || {
        let (roots, _) = navigation_roots(&scoped, task.as_deref(), worktree.as_deref())?;
        files::save_text(&roots, std::path::Path::new(&path), &text, &expected).map_err(err)
    })
    .await?;
    let _ = app.emit(FILE_ACCESS_EVENT, ());
    let _ = app.emit(GIT_DIRTY_EVENT, ());
    Ok(result)
}
#[tauri::command]
async fn file_search(
    project_id: String,
    state: State<'_, AppState>,
    query: String,
    task: Option<String>,
) -> CmdResult<Vec<FileSearchResult>> {
    let scoped = state.project(&project_id)?;
    blocking(move || {
        let (roots, scan) = navigation_roots(&scoped, task.as_deref(), None)?;
        let paths = Cached::get_or(
            &scoped.search_paths,
            (roots.clone(), scan),
            SEARCH_PATHS_TTL,
            |(roots, scan)| {
                let paths = navigation::candidates(roots, scan)?;
                navigation::SearchIndex::new(roots, &paths).map(Arc::new)
            },
        )
        .map_err(err)?;
        paths.search(&roots, &query).map_err(err)
    })
    .await
}
/// A terminal link uses its recorded launch directory and process generation,
/// never the current tab or a search for similarly named files.
#[tauri::command]
async fn terminal_open_reference(
    state: State<'_, AppState>,
    session_id: String,
    generation: u64,
    reference: String,
    resolve_only: Option<bool>,
) -> CmdResult<Option<serde_json::Value>> {
    let bridge = state.service.clone();
    let projects = state.projects.read().unwrap().clone();
    blocking(move || {
        let records = bridge.list()?;
        let record = records
            .iter()
            .find(|r| r.id == session_id)
            .ok_or("Unknown terminal session")?;
        let snapshot = record
            .snapshot
            .iter()
            .chain(record.history.iter())
            .find(|s| s.generation == generation)
            .ok_or(
                "This file reference belongs to an earlier process whose history is unavailable",
            )?;
        let launch_directory = snapshot
            .launch_directory
            .as_ref()
            .or_else(|| {
                (record.snapshot.as_ref().map(|s| s.generation) == Some(generation))
                    .then_some(&record.spec.cwd)
            })
            .ok_or("The original launch folder of this historical process is unknown")?;
        let scoped = projects
            .get(&record.metadata.project_id)
            .ok_or("Originating project is unavailable")?;
        let (roots, _) = navigation_roots(scoped, record.metadata.task.as_deref(), None)?;
        let mut target = navigation::reference_or_path(&reference).map_err(err)?;
        let resolved =
            files::resolve(&roots, &launch_directory.join(&target.path)).map_err(|e| {
                format!(
                    "Cannot resolve {reference} from recorded launch folder {} (paths are resolved relative to the terminal's starting folder and must stay within granted project roots): {e}",
                    launch_directory.display()
                )
            })?;
        target.path = resolved.to_string_lossy().into_owned();
        if resolve_only.unwrap_or(false) {
            return Ok(Some(serde_json::json!({"target": target, "isDir": resolved.is_dir(), "projectId": record.metadata.project_id, "task": record.metadata.task})));
        }
        navigation::open(&navigation::preferences().map_err(err)?, &roots, &target).map_err(err)?;
        Ok(None)
    })
    .await
}

/// Debug smoke helper: stops every session and returns the highest generation
/// seen, so late events from the stopped sessions can be ignored. Refused in
/// release builds, where it would end all running work.
#[tauri::command]
async fn terminal_reset(state: State<'_, AppState>) -> CmdResult<u64> {
    #[cfg(not(debug_assertions))]
    {
        let _ = state;
        Err("terminal_reset is only available in debug builds".into())
    }
    #[cfg(debug_assertions)]
    {
        let bridge = state.service.clone();
        blocking(move || {
            let mut floor = 0;
            for r in bridge.call::<Vec<Record>>(Request::List)? {
                floor = r
                    .snapshot
                    .iter()
                    .chain(&r.history)
                    .map(|s| s.generation)
                    .fold(floor, u64::max);
            }
            bridge.call::<()>(Request::StopAll)?;
            Ok(floor)
        })
        .await
    }
}

/// # Panics
/// Panics if the Tauri runtime fails to start.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg_attr(not(debug_assertions), allow(unused_mut))]
    let mut context = tauri::generate_context!();
    #[cfg(debug_assertions)]
    dev_server::apply(&mut context);
    let builder = tauri::Builder::default();
    #[cfg(debug_assertions)]
    let builder = smoke::install(builder);
    builder
        .register_asynchronous_uri_scheme_protocol("patchbay-ext", extension_protocol)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .on_window_event(|window, event| {
            let fallback = if matches!(event, WindowEvent::Destroyed) {
                let state = window.state::<AppState>();
                let doc = state.workspace.lock().unwrap();
                doc.windows[window.label()]["projectId"]
                    .as_str()
                    .filter(|_| !is_workspace_window(window.label()))
                    .map_or("main", |id| doc.owner(id))
                    .to_owned()
            } else {
                String::new()
            };
            layout::event(window, event);
            if window.label() == "main" && matches!(event, WindowEvent::Destroyed) {
                window.state::<power::PowerManager>().close();
            }
            match event {
                WindowEvent::Focused(true) => {
                    let state = window.state::<AppState>();
                    let target = if is_workspace_window(window.label()) {
                        window.label().to_owned()
                    } else {
                        let doc = state.workspace.lock().unwrap();
                        doc.windows[window.label()]["projectId"]
                            .as_str()
                            .map_or("main", |id| doc.owner(id))
                            .to_owned()
                    };
                    *state.focused.lock().unwrap() = target.clone();
                    let _ = window.app_handle().emit_to(target, GIT_DIRTY_EVENT, ());
                }
                WindowEvent::Destroyed => {
                    if window.label() == "main" {
                        for (label, popout) in window.app_handle().webview_windows() {
                            if label.starts_with("component-") {
                                let _ = popout.destroy();
                            }
                        }
                    }
                    let state = window.state::<AppState>();
                    state.questions.watch(window.label(), Vec::new());
                    state
                        .provider_auth
                        .cancel_prefix(&format!("{}/", window.label()));
                    let bridge = window.app_handle().state::<AppState>().service.clone();
                    let viewer = window.label().to_string();
                    std::thread::spawn(move || {
                        let _ = bridge.call::<()>(Request::DetachViewer { viewer });
                    });
                    let _ = window.app_handle().emit(
                        WINDOW_CLOSED_EVENT,
                        serde_json::json!({"label":window.label(),"owner":fallback}),
                    );
                }
                _ => {}
            }
        })
        .on_menu_event(|app, event| {
            if let Some(action) = event.id().as_ref().strip_prefix("patchbay:") {
                let label = app.state::<AppState>().focused.lock().unwrap().clone();
                if let Some(main) = app
                    .get_webview_window(&label)
                    .or_else(|| app.get_webview_window("main"))
                {
                    if action != native_menu::SAVE_MENU_ACTION {
                        let _ = main.set_focus();
                    }
                    let _ = main.emit_to(main.label(), MENU_ACTION_EVENT, action);
                }
            }
        })
        .manage(AppState::default())
        .manage(power::PowerManager::default())
        .manage(wake::WakeManager::default())
        .setup(|app| {
            #[cfg(debug_assertions)]
            smoke::setup(app);
            // Built here rather than by Tauri (`create: false`) so smoke runs can adjust it.
            let config = app.config().app.windows.first().cloned();
            let config = config.ok_or("tauri.conf.json defines no main window")?;
            let dev_url = if cfg!(debug_assertions) {
                app.config().build.dev_url.clone()
            } else {
                None
            };
            // Auto's scheduler must continue while the main window is hidden/minimized.
            let main = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
                .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
                .on_navigation(move |url| allow_app_navigation(url, dev_url.as_ref()));
            // Open on the saved display, already maximized, so launch never shows a resize.
            let main = match layout::saved_main(app.handle()) {
                Some((x, y, width, height)) => main.position(x, y).inner_size(width, height),
                None => main,
            };
            #[cfg(target_os = "macos")]
            let main = writing_tools::disable(main);
            #[cfg(debug_assertions)]
            let main = smoke::window(main);
            #[cfg(target_os = "windows")]
            let main = window_controls::configure(main, false);
            #[cfg(target_os = "linux")]
            let main = main.decorations(false);
            let _main = main.build()?;
            #[cfg(debug_assertions)]
            smoke::conceal(&_main);
            // A window built hidden (as smoke runs build it) ignores the config's `maximized`
            // and stays at its saved size once shown; a visible build is maximized already.
            if config.maximized && !_main.is_maximized().unwrap_or(true) {
                _main.maximize()?;
            }
            #[cfg(target_os = "windows")]
            window_controls::verify(&_main)?;
            #[cfg(target_os = "macos")]
            writing_tools::hide_affordance(&_main);
            #[cfg(target_os = "macos")]
            native_menu::install(app.handle())?;
            app.state::<AppState>().service.run(app.handle().clone());
            let usage_app = app.handle().clone();
            patchbay_core::usage::set_change_notifier(move || {
                let _ = usage_app.emit(USAGE_CHANGED_EVENT, ());
            });
            #[cfg(target_os = "windows")]
            std::thread::spawn(|| {
                if let Err(e) = patchbay_core::usage::refresh_status_line(&service::helper()) {
                    eprintln!("Claude usage capture could not be updated: {e:#}");
                }
            });
            *app.state::<AppState>().agent_commands.lock().unwrap() =
                agent_commands::start(app.handle().clone())
                    .map_err(|e| eprintln!("Patchbay agent commands are unavailable: {e}"))
                    .ok();
            Ok(())
        })
        .invoke_handler(|invoke| {
            // Extension code runs in sandboxed, opaque-origin frames inside `main`.
            // The boundary is Tauri's per-launch invoke key: every IPC message
            // (custom protocol or postMessage, plugin commands included) must carry
            // it, and the init scripts holding it run in the top frame only, so
            // those frames can't invoke anything (smoke/extensions.js probes both
            // transports). This check is defense in depth for protocol requests,
            // whose Origin the browser sets; postMessage headers are caller-supplied.
            if invoke
                .message
                .headers()
                .get("origin")
                .is_some_and(|origin| origin == "null")
            {
                invoke.resolver.reject("opaque origins cannot invoke Tauri");
                return true;
            }
            #[cfg(debug_assertions)]
            if invoke.message.command() == "inspect_native_menu" {
                let inspect: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool =
                    tauri::generate_handler![native_menu::inspect_native_menu];
                return inspect(invoke);
            }
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                power::set_auto_keep_awake_demand,
                wake::sync_auto_wakes,
                wake::auto_wake_helper,
                native_menu::update_native_menu,
                agent_provider,
                agent_models,
                provider_auth::provider_auth_check,
                provider_auth::provider_login_start,
                provider_auth::provider_login_cancel,
                provider_auth::provider_login_write,
                provider_auth::provider_login_resize,
                agent_hooks_check,
                agent_hooks_configure,
                usage_read,
                usage_status_line_check,
                usage_status_line_configure,
                open_project,
                rescan_project,
                detect_links,
                map_issues,
                apply_reconciliation,
                edit_map_components,
                cleanup_component_scopes,
                release_map_edit,
                add_folder,
                pick_component_folder,
                sync_roots,
                save_project,
                reload_project,
                component_context,
                git_status,
                task_list,
                story_list,
                story_create,
                story_update,
                story_auto_links,
                story_reorder,
                story_remove,
                story_complete_auto,
                story_source_open,
                task_create,
                worktree_setup,
                worktree_setup_enable,
                task_attach,
                task_update,
                task_remove,
                task_activate,
                git_changes,
                git_diff,
                git_history,
                git_sync_status,
                git_sync,
                git_uncommitted,
                git_commit,
                git_review,
                git_discard_change,
                git_worktrees,
                git_branches,
                git_worktree_fingerprint,
                read_only_lead_capabilities,
                git_branch_action,
                chat_teams::chat_teams,
                chat_teams::preview_history,
                chat_teams::chat_team_initialize,
                chat_teams::chat_team_delegate_shared,
                chat_teams::chat_team_control,
                chat_teams::chat_history_read,
                chat_teams::chat_history_write,
                chat_teams::chat_team_message,
                chat_teams::chat_team_new_lead,
                chat_teams::chat_continue,
                chat_teams::auto_worktree_ownership,
                chat_output_files,
                quick_look,
                chat_output_open,
                chat_output_reveal,
                orchestration::orchestration_damage,
                orchestration::orchestration_recover,
                session_history_recover,
                orchestration::provider_runs,
                orchestration::archived_task_runs,
                orchestration::provider_run_read,
                orchestration::provider_run_create,
                orchestration::provider_run_control,
                orchestration::provider_job_start,
                plan_context,
                plan_read,
                save_chat_attachment,
                plan_transfer,
                plan_transfer_pending,
                task_root_start,
                build_control,
                finish_planning,
                merge_destination_resolve,
                merge_source_changes,
                merge_agent_start,
                map_agent_start,
                stack_agent_start,
                worktree_setup_disable,
                agent_commands::auto_setup_set,
                agent_commands::auto_setup_report,
                merge_branch_outcome,
                merge_outcome,
                merge_cleanup,
                merge_cleanup_preview,
                merge_conflicts,
                review_agent_start,
                review_read,
                review_fix_task,
                review_fix_selection_read,
                review_fix_selection_write,
                review_prune,
                check_for_updates,
                agent_commands::task_activities,
                agent_commands::agent_questions,
                agent_commands::agent_questions_watch,
                agent_commands::agent_question_claim,
                agent_commands::agent_question_answer,
                agent_commands::sync_agent_project,
                agent_commands::proposal_read,
                agent_commands::map_links_read,
                agent_commands::map_links_clear,
                agent_commands::validation_proposal_read,
                agent_commands::validation_proposal_clear,
                agent_commands::stack_proposal_read,
                agent_commands::stack_proposal_clear,
                agent_commands::proposal_apply,
                plan_start,
                plan_write,
                list_devices,
                save_device,
                device_remove,
                local_models_list,
                local_model_save,
                local_model_remove,
                config_reveal,
                agent_profiles_list,
                agent_profile_save,
                settings_export,
                settings_import,
                terminal_start,
                terminal_attach,
                terminal_detach,
                sessions_list,
                session_resume,
                session_history,
                session_conversation,
                session_forget,
                quit_patchbay,
                service_status,
                service_retire,
                worktree_reservations,
                project_fingerprint,
                project_close,
                project_window_open,
                project_take,
                workspace_window_show,
                windows_projects,
                window_open,
                window_layout,
                window_tab,
                window_panels,
                workspace_load,
                error_log::interface_error_log,
                workspace_save,
                project_relink,
                graph_action_plan,
                graph_action_run,
                graph_group_stop,
                graph_validation_cancel,
                terminal_write,
                terminal_prompt,
                terminal_interrupt,
                terminal_resize,
                terminal_stop,
                sessions_stop_all,
                set_stop_sessions_on_quit,
                terminal_close_guard,
                terminal_seen,
                terminal_reset,
                terminal_snapshot,
                list_dir,
                reveal_path,
                resolve_path,
                editor_preferences,
                editor_save_preferences,
                editor_discover,
                editor_open,
                editor_resolve_target,
                text_file_read,
                text_file_save,
                file_search,
                terminal_open_reference,
                list_extensions,
                set_extension_enabled,
                reload_extensions,
                install_extension,
                approve_extension,
                reveal_extensions_dir,
                command_run,
                extension_terminal_run,
                extension_terminal_start,
                extension_storage_get,
                extension_storage_set,
                extension_storage_set_key,
                extension_file_read,
                extension_file_preview,
                extension_file_write,
                extension_map_preview,
                extension_map_apply,
                extension_sessions_list,
                extension_url_open,
                extension_stories_list,
                extension_stories_upsert,
                extension_file_pick,
                extension_http_fetch,
                extension_secret_set,
                extension_secret_has,
                extension_secret_delete,
                set_extension_hosts,
            ];
            handler(invoke)
        })
        .build(context)
        .expect("error while building Patchbay")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if matches!(event, RunEvent::Reopen { .. })
                && let Some(main) = app.get_webview_window("main")
            {
                let _ = main.show();
                let _ = main.set_focus();
            }
            if let RunEvent::ExitRequested { api, code, .. } = &event {
                let state = app.state::<AppState>();
                if code.is_none()
                    && state
                        .stopping_sessions
                        .load(std::sync::atomic::Ordering::Acquire)
                {
                    // `quit_patchbay` exits once its sessions have stopped.
                    api.prevent_exit();
                } else if code.is_none()
                    && !state.quitting.load(std::sync::atomic::Ordering::Acquire)
                    && app.get_webview_window("main").is_some()
                {
                    api.prevent_exit();
                    let _ = app.emit_to("main", QUIT_REQUEST_EVENT, ());
                } else {
                    state
                        .quitting
                        .store(true, std::sync::atomic::Ordering::Release);
                    layout::save(app);
                }
            }
            if let RunEvent::Exit = event {
                app.state::<wake::WakeManager>().close();
                app.state::<AppState>().provider_auth.cancel_prefix("");
                app.state::<AppState>()
                    .quitting
                    .store(true, std::sync::atomic::Ordering::Release);
                layout::save(app);
                for project in app.state::<AppState>().projects.read().unwrap().values() {
                    project.watcher.stop();
                }
                if let Some(server) = app
                    .state::<AppState>()
                    .agent_commands
                    .lock()
                    .unwrap()
                    .take()
                {
                    server.stop();
                }
                // `quit_patchbay` already stopped or disconnected the service; this covers
                // quits that bypass the main window. It runs off the event loop, waiting a
                // bounded time: the service finishes stopping once it has the request.
                let service = app.state::<AppState>().service.clone();
                if !service.is_stopped() {
                    let handle = app.clone();
                    let (done, finished) = std::sync::mpsc::channel();
                    std::thread::spawn(move || {
                        let result = if saved_stop_sessions_on_quit(&handle.state::<AppState>()) {
                            service.shutdown()
                        } else {
                            service.keep_sessions_after_exit()
                        };
                        if let Err(e) = result {
                            eprintln!("Couldn't settle sessions with the service on quit: {e}");
                        }
                        let _ = done.send(());
                    });
                    let _ = finished.recv_timeout(EXIT_STOP_WAIT);
                }
                app.state::<AppState>().service.disconnect();
            }
        });
}

#[tauri::command]
async fn list_extensions(window: WebviewWindow, state: State<'_, AppState>) -> CmdResult<Registry> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || Ok(extensions.get().as_ref().clone())).await
}
#[tauri::command]
async fn set_extension_enabled(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
) -> CmdResult<Registry> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || extensions.set_enabled(&id, enabled)).await
}
#[tauri::command]
async fn reload_extensions(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> CmdResult<Registry> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || Ok(extensions.set(Registry::load()))).await
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InstalledExtension {
    registry: Registry,
    /// The new extension, which waits for the person's approval before it runs.
    id: String,
}
#[tauri::command]
async fn install_extension(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> CmdResult<Option<InstalledExtension>> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        let Some(source) = pick_folder(&window, "Install extension from folder", None)? else {
            return Ok(None);
        };
        let dir = extensions::user_extensions_dir().ok_or("no home directory")?;
        let id = extensions::install(&source, &dir).map_err(err)?;
        Ok(Some(InstalledExtension {
            registry: extensions.set(Registry::load()),
            id,
        }))
    })
    .await
}
/// Record the person's approval of an extension's permissions and files, then enable it.
/// Only Patchbay's own approval dialog calls this.
#[tauri::command]
async fn approve_extension(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
    expected: String,
) -> CmdResult<Registry> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || extensions.approve(&id, &expected)).await
}
#[tauri::command]
async fn reveal_extensions_dir(window: WebviewWindow) -> CmdResult<()> {
    workspace_window_only(&window)?;
    blocking(|| {
        let dir = extensions::user_extensions_dir().ok_or("no home directory")?;
        std::fs::create_dir_all(&dir).map_err(err)?;
        tauri_plugin_opener::open_path(dir, None::<&str>).map_err(err)
    })
    .await
}

/// Run a declarative (`run`) command as an ad-hoc terminal of the component.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Named IPC fields preserve the existing command contract.
async fn command_run(
    project_id: String,
    request_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
    project: Project,
    component_id: String,
    command_id: String,
    task: Option<String>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    launch_extension_terminal(
        project_id,
        request_id,
        &state,
        project,
        component_id,
        task,
        // An extension's command decides its own launches.
        false,
        move |registry| {
            let owner = registry
                .extensions
                .iter()
                .find(|e| {
                    e.enabled
                        && e.errors.is_empty()
                        && e.manifest
                            .contributes
                            .commands
                            .iter()
                            .any(|c| c.id == command_id)
                })
                .ok_or("Unknown enabled extension command")?;
            Ok(ExtensionLaunch {
                terminal: extensions::command_terminal(registry, &command_id).map_err(err)?,
                extension_id: owner.id.clone(),
                command_id: Some(command_id),
                key: None,
                declared: None,
            })
        },
    )
    .await
}

/// What an extension launch starts and how its session is labelled.
struct ExtensionLaunch {
    terminal: TerminalSpec,
    extension_id: String,
    /// A contributed `run` command.
    command_id: Option<String>,
    /// A `terminals.run` session's name.
    key: Option<String>,
    declared: Option<patchbay_core::session::DeclaredRun>,
}

/// Spawn a terminal that isn't on the map, with the component's file context.
#[allow(clippy::too_many_arguments)]
async fn launch_extension_terminal(
    project_id: String,
    request_id: String,
    state: &AppState,
    project: Project,
    component_id: String,
    task: Option<String>,
    manual: bool,
    terminal: impl FnOnce(&Registry) -> CmdResult<ExtensionLaunch> + Send + 'static,
) -> CmdResult<String> {
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let roots = scoped.roots();
    let extensions = state.extensions.clone();
    let bridge = state.service.clone();
    let agent_server = state.agent_commands.lock().unwrap().clone();
    blocking(move || {
        let registry = extensions.get();
        let ExtensionLaunch {
            terminal,
            extension_id,
            command_id,
            key,
            declared,
        } = terminal(&registry)?;
        let project = access
            .restrict(project, std::slice::from_ref(&component_id))
            .map_err(err)?;
        let ids = std::slice::from_ref(&component_id);
        let (project, roots, section) = for_task(project, task.as_deref(), ids, roots)?;
        let sections = briefing_sections(&registry, &project, ids, &roots, section, None);
        let mut metadata = service::metadata(&project_id, &project, &component_id, &terminal);
        metadata.task.clone_from(&task);
        metadata.extension_id = Some(extension_id);
        metadata.command_id = command_id;
        metadata.key = key;
        metadata.declared = declared;
        let agent = terminal.kind == patchbay_core::TerminalKind::Agent;
        let mut spec =
            context::extra_session_spec(project, &component_id, terminal, &AllowAll, &sections)
                .map_err(err)?;
        spec.manual = manual;
        if agent {
            agent_commands::inject(agent_server, &project_id, task.as_deref(), &mut spec);
        }
        let id = bridge.start(spec, metadata, request_id)?;
        Ok(id)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionTerminalRequest {
    extension_id: String,
    component_id: String,
    /// A free-form command, which needs `terminals:any`.
    #[serde(default)]
    command: Option<String>,
    /// One of the extension's `terminalCommands`, which needs `terminals`.
    #[serde(default)]
    command_id: Option<String>,
    #[serde(default)]
    args: HashMap<String, String>,
    /// Names the terminal, so repeating a run reuses its session.
    key: String,
}

/// An extension's `terminals.run`, which needs its `terminals` permission.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn extension_terminal_run(
    project_id: String,
    request_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
    project: Project,
    request: ExtensionTerminalRequest,
    task: Option<String>,
    manual: Option<bool>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    let ExtensionTerminalRequest {
        extension_id,
        component_id,
        command,
        command_id,
        args,
        key,
    } = request;
    launch_extension_terminal(
        project_id,
        request_id,
        &state,
        project,
        component_id,
        task,
        manual.unwrap_or(false),
        move |registry| {
            let mut declared = None;
            let command = match (command_id, command) {
                (Some(id), None) => {
                    let extension = registry
                        .allowed(&extension_id, Some("terminals"))
                        .map_err(err)?;
                    let command =
                        extensions::declared_command(extension, &id, &args).map_err(err)?;
                    declared = Some(patchbay_core::session::DeclaredRun {
                        command_id: id,
                        args: args.into_iter().collect(),
                    });
                    command
                }
                (None, Some(command)) => {
                    registry
                        .allowed(&extension_id, Some("terminals:any"))
                        .map_err(|_| {
                            "Running a free-form command needs the terminals:any permission; \
                             declare it in terminalCommands instead"
                        })?;
                    command
                }
                _ => return Err("Give either a command or a commandId".into()),
            };
            Ok(ExtensionLaunch {
                terminal: extensions::run_terminal(&extension_id, command, &key).map_err(err)?,
                extension_id,
                command_id: None,
                key: Some(key),
                declared,
            })
        },
    )
    .await
}

/// An extension's `terminals.start`: a configured task or shell terminal on the map, never
/// an agent, which would act with the person's agent permissions.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn extension_terminal_start(
    request_id: String,
    project_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
    project: Project,
    extension_id: String,
    component_id: String,
    terminal_id: String,
    task: Option<String>,
) -> CmdResult<String> {
    workspace_window_only(&window)?;
    let registry = state.extensions.clone();
    let check = {
        let (project, component_id, terminal_id) =
            (project.clone(), component_id.clone(), terminal_id.clone());
        blocking(move || {
            registry
                .get()
                .allowed(&extension_id, Some("terminals"))
                .map_err(err)?;
            let terminal = project
                .component(&component_id)
                .and_then(|c| c.terminals.iter().find(|t| t.id == terminal_id))
                .ok_or("Unknown terminal")?;
            if terminal.kind == model::TerminalKind::Agent {
                return Err("Extensions can't start agent terminals".into());
            }
            Ok(())
        })
    };
    check.await?;
    terminal_start(
        request_id,
        None,
        None,
        project_id,
        state,
        project,
        component_id,
        terminal_id,
        None,
        task,
        None,
        None,
    )
    .await
}

#[tauri::command]
async fn extension_storage_get(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
) -> CmdResult<serde_json::Value> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions.get().allowed(&extension_id, None).map_err(err)?;
        extensions::storage_get(&extension_id).map_err(err)
    })
    .await
}

#[tauri::command]
async fn extension_storage_set(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    data: serde_json::Value,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions.get().allowed(&extension_id, None).map_err(err)?;
        extensions::storage_set(&extension_id, &data).map_err(err)
    })
    .await
}

#[tauri::command]
async fn extension_storage_set_key(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    key: String,
    value: Option<serde_json::Value>,
    remove: Option<bool>,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions.get().allowed(&extension_id, None).map_err(err)?;
        let next = if remove.unwrap_or(false) {
            None
        } else {
            Some(value.unwrap_or(serde_json::Value::Null))
        };
        extensions::storage_set_key(&extension_id, &key, next.as_ref()).map_err(err)
    })
    .await
}

/// A task's worktree, which becomes the only root for an extension acting there.
fn task_worktree_root(root: &Path, task: &str) -> CmdResult<PathBuf> {
    let task = tasks::stored(root, task).map_err(err)?;
    let (mapped_root, _) = git::in_worktree(root, vec![], Some(&task.worktree)).map_err(err)?;
    Ok(mapped_root)
}

/// Snapshot a project's root and allowed roots without doing filesystem I/O on the async thread.
fn extension_project_roots(
    state: &AppState,
    project_id: &str,
) -> CmdResult<(PathBuf, Vec<PathBuf>)> {
    let scoped = state.project(project_id)?;
    let root = scoped
        .access
        .snapshot()
        .root()
        .ok_or("Project unavailable")?;
    Ok((root, scoped.roots()))
}

/// Resolve the roots an extension file call uses on a blocking worker: the task's worktree,
/// else the project's roots.
fn resolve_extension_roots(
    root: &Path,
    default_roots: Vec<PathBuf>,
    task: Option<&str>,
) -> CmdResult<Vec<PathBuf>> {
    match task {
        Some(task) => Ok(vec![task_worktree_root(root, task)?]),
        None => Ok(default_roots),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionFilePreview {
    /// The file as it is now, or `None` for a new file.
    current: Option<files::TextFile>,
}

/// What an extension's `files.write` would replace, for Patchbay's review dialog.
#[tauri::command]
async fn extension_file_preview(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    extension_id: String,
    path: String,
    task: Option<String>,
) -> CmdResult<ExtensionFilePreview> {
    workspace_window_only(&window)?;
    let (root, default_roots) = extension_project_roots(&state, &project_id)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        let roots = resolve_extension_roots(&root, default_roots, task.as_deref())?;
        let registry = extensions.get();
        let extension = registry
            .allowed(&extension_id, Some("files:write"))
            .map_err(err)?;
        let exists = extensions::check_write_in(extension, &roots, &path).map_err(err)?;
        Ok(ExtensionFilePreview {
            current: if exists {
                Some(files::read_text(&roots, Path::new(&path)).map_err(err)?)
            } else {
                None
            },
        })
    })
    .await
}

/// Write the text the person approved in Patchbay's review dialog: replace the file they saw
/// (`expected` fingerprint), or create it when `expected` is `None`. Only that dialog calls this.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn extension_file_write(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    extension_id: String,
    path: String,
    text: String,
    expected: Option<String>,
    task: Option<String>,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let (root, default_roots) = extension_project_roots(&state, &project_id)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        let roots = resolve_extension_roots(&root, default_roots, task.as_deref())?;
        let registry = extensions.get();
        let extension = registry
            .allowed(&extension_id, Some("files:write"))
            .map_err(err)?;
        let exists = extensions::check_write_in(extension, &roots, &path).map_err(err)?;
        let path = Path::new(&path);
        match expected {
            Some(expected) => files::save_text(&roots, path, &text, &expected).map_err(err)?,
            None => {
                if exists {
                    return Err("The file already exists".into());
                }
                files::create_text(&roots, path, &text).map_err(err)?
            }
        };
        Ok(())
    })
    .await?;
    let _ = app.emit(FILE_ACCESS_EVENT, ());
    let _ = app.emit(GIT_DIRTY_EVENT, ());
    Ok(())
}

/// Describe an extension's proposed map changes, checking them against the map.
#[tauri::command]
async fn extension_map_preview(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    project: Project,
    changes: Vec<extensions::MapChange>,
) -> CmdResult<Vec<String>> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions
            .get()
            .allowed(&extension_id, Some("project:write"))
            .map_err(err)?;
        Ok(extensions::apply_map_changes(&project, &changes)
            .map_err(err)?
            .1)
    })
    .await
}

/// The map with the extension's changes the person approved. Saving stays the map's own.
#[tauri::command]
async fn extension_map_apply(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    extension_id: String,
    mut project: Project,
    changes: Vec<extensions::MapChange>,
) -> CmdResult<Project> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions
            .get()
            .allowed(&extension_id, Some("project:write"))
            .map_err(err)?;
        scoped.access.snapshot().trust(&mut project).map_err(err)?;
        Ok(extensions::apply_map_changes(&project, &changes)
            .map_err(err)?
            .0)
    })
    .await
}

#[tauri::command]
async fn extension_file_read(
    window: WebviewWindow,
    project_id: String,
    state: State<'_, AppState>,
    extension_id: String,
    path: String,
    task: Option<String>,
) -> CmdResult<String> {
    let scoped = state.project(&project_id)?;
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    let mut roots = scoped.roots();
    let root = scoped
        .access
        .snapshot()
        .root()
        .ok_or("Project unavailable")?;
    blocking(move || {
        extensions
            .get()
            .allowed(&extension_id, Some("files:read"))
            .map_err(err)?;
        if let Some(task) = task {
            roots = vec![task_worktree_root(&root, &task)?];
        }
        extensions::read_file(&roots, Path::new(&path)).map_err(err)
    })
    .await
}

const EXTENSION_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' patchbay-ext: http://patchbay-ext.localhost https://patchbay-ext.localhost; style-src 'unsafe-inline'; img-src data:; connect-src patchbay-ext: http://patchbay-ext.localhost https://patchbay-ext.localhost; frame-src 'none'; form-action 'none'; base-uri 'none'";

/// Serves extension hosts and their assets to the main window, on a blocking worker.
fn extension_protocol(
    ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let main = is_workspace_window(ctx.webview_label());
    let extensions = ctx.app_handle().state::<AppState>().extensions.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (status, body, mime) = match extension_asset(main, &extensions, &request) {
            Ok((body, mime)) => (200, body, mime),
            Err(e) => (403, e.into_bytes(), "text/plain"),
        };
        let response = tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", mime)
            .header("Access-Control-Allow-Origin", "null")
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Security-Policy", EXTENSION_CSP)
            .body(body);
        if let Ok(response) = response {
            responder.respond(response);
        }
    });
}

fn extension_asset(
    main: bool,
    extensions: &Extensions,
    request: &tauri::http::Request<Vec<u8>>,
) -> CmdResult<(Vec<u8>, &'static str)> {
    if !main || request.method() != tauri::http::Method::GET {
        return Err("extension assets are main-window only".into());
    }
    let path = percent_encoding::percent_decode_str(request.uri().path())
        .decode_utf8()
        .map_err(err)?;
    let host = request.uri().host().unwrap_or_default();
    let (id, path) = extensions::asset_request(host, &path).ok_or("missing extension path")?;
    let registry = extensions.get();
    let extension = registry.allowed(id, None).map_err(err)?;
    if path != "__bootstrap.html" {
        return extensions::read_asset(&extension.dir, path).map_err(err);
    }
    let main = extension
        .manifest
        .main
        .as_ref()
        .ok_or("extension has no main")?;
    let main = serde_json::to_string(&format!("./{main}")).map_err(err)?;
    let bootstrap = include_str!("../../src/extensions/bootstrap.js");
    let html = format!(
        "<!doctype html><meta charset=utf-8><script>{bootstrap}</script><script type=module>try {{ const m = await import({main}); window.__patchbayDeactivate = m.deactivate; await m.activate?.(patchbay); parent.postMessage({{patchbay:1,method:'ready'}}, '*') }} catch(e) {{ parent.postMessage({{patchbay:1,method:'failed',error:String(e)}}, '*') }}</script>"
    );
    Ok((html.into_bytes(), "text/html"))
}

fn workspace_path() -> CmdResult<PathBuf> {
    workspace::default_path().map_err(err)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Restored {
    document: Workspace,
    live: Vec<String>,
    opened: Vec<Opened>,
    errors: HashMap<String, String>,
}
#[tauri::command]
async fn workspace_load(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> CmdResult<Restored> {
    workspace_window_only(&window)?;
    restore_window(app, window.label().into(), state.extensions.clone(), None).await
}
#[tauri::command]
async fn project_take(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
) -> CmdResult<Restored> {
    main_only(&window)?;
    restore_window(
        app,
        "main".into(),
        state.extensions.clone(),
        Some(project_id),
    )
    .await
}
async fn restore_window(
    app: AppHandle,
    label: String,
    extensions: Arc<Extensions>,
    only: Option<String>,
) -> CmdResult<Restored> {
    blocking(move || {
        let state = app.state::<AppState>();
        if label == "main"
            && !state
                .workspace_ready
                .load(std::sync::atomic::Ordering::Acquire)
        {
            let mut doc = Workspace::load(&workspace_path()?).map_err(err)?;
            if let Some(w) = doc.windows.as_object_mut() {
                w.retain(|k, _| match k.strip_prefix("project-") {
                    Some(id) => doc
                        .projects
                        .iter()
                        .any(|p| p.id == id && Path::new(&p.root).is_dir()),
                    None => true,
                });
            }
            state
                .service
                .set_stop_on_exit(stop_sessions_enabled(&doc.settings));
            *state.workspace.lock().unwrap() = doc;
            state
                .workspace_ready
                .store(true, std::sync::atomic::Ordering::Release);
        }
        let mut document = state.workspace.lock().unwrap().clone();
        document.projects = std::mem::take(&mut document.projects)
            .into_iter()
            .filter(|p| {
                document.owner(&p.id) == label && only.as_ref().is_none_or(|id| id == &p.id)
            })
            .collect();
        let mut live = vec![];
        for p in &document.projects {
            if state.moving.lock().unwrap().remove(&p.id) {
                live.push(p.id.clone());
            }
        }
        if let Some(jobs) = document
            .settings
            .get_mut("mergeCleanupJobs")
            .and_then(|v| v.as_array_mut())
        {
            jobs.retain(|j| document.projects.iter().any(|p| j["projectId"] == p.id));
        }
        let mut opened = vec![];
        let mut errors = HashMap::new();
        for entry in &document.projects {
            let result = (|| -> CmdResult<Opened> {
                let loaded = workspace::restore_project(entry, &extensions.get().detectors())
                    .map_err(err)?;
                if let Ok(existing) = state.project(&entry.id) {
                    return Ok(to_opened(loaded, &existing.access.snapshot()));
                }
                let scoped = Arc::new(ProjectAccess::default());
                scoped.access.open(&loaded.project).map_err(err)?;
                // External grants are revalidated by trusted pickers; restoration cannot
                // grant them. Opening the project again asks for them.
                let id = loaded.id.clone();
                *scoped.agent_project.write().unwrap() = Some(loaded.project.clone());
                let restored = to_opened(loaded, &scoped.access.snapshot());
                app.state::<AppState>()
                    .projects
                    .write()
                    .unwrap()
                    .insert(id.clone(), scoped);
                rewatch(&app, &id);
                Ok(restored)
            })();
            match result {
                Ok(project) => opened.push(project),
                Err(e) => {
                    errors.insert(entry.id.clone(), e);
                }
            }
        }
        Ok(Restored {
            live,
            document,
            opened,
            errors,
        })
    })
    .await
}
#[tauri::command]
async fn workspace_save(
    window: WebviewWindow,
    state: State<'_, AppState>,
    incoming: Workspace,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let mut stored = state.workspace.lock().unwrap();
    incoming.validate().map_err(err)?;
    let mut document = stored.clone();
    let mut changes = incoming.settings.clone();
    if let Some(obj) = changes.as_object_mut() {
        obj.remove("mergeCleanupJobs");
    }
    let mut incoming = incoming;
    // While project_take reads a map on a worker, an unrelated main autosave
    // can still carry the tab list from before the native window closed.
    if window.label() == "main" {
        let mut returning = state.returning.lock().unwrap();
        returning.retain(|id| !incoming.projects.iter().any(|p| p.id == *id));
        for p in &stored.projects {
            if returning.contains(&p.id) {
                incoming.projects.push(p.clone());
            }
        }
        if let Some(jobs) = incoming
            .settings
            .get_mut("mergeCleanupJobs")
            .and_then(serde_json::Value::as_array_mut)
        {
            jobs.extend(
                stored.settings["mergeCleanupJobs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|j| {
                        j["projectId"]
                            .as_str()
                            .is_some_and(|id| returning.contains(id))
                    })
                    .cloned(),
            );
        }
    }
    document.merge_window(window.label(), incoming);
    document.validate().map_err(err)?;
    document.save(&workspace_path()?).map_err(err)?;
    state
        .service
        .set_stop_on_exit(stop_sessions_enabled(&document.settings));
    let changed = stored
        .projects
        .iter()
        .map(|p| &p.id)
        .ne(document.projects.iter().map(|p| &p.id))
        || stored.active_project != document.active_project;
    let stored_resumes = document.settings[workspace::USAGE_RESUMES].clone();
    *stored = document;
    drop(stored);
    if changed {
        let _ = window.emit(PROJECTS_CHANGED_EVENT, ());
    }
    // Other windows get the merged resumes, not this window's snapshot of theirs.
    if let Some(value) = changes.get_mut(workspace::USAGE_RESUMES) {
        value.clone_from(&stored_resumes);
    }
    if changes.as_object().is_some_and(|o| !o.is_empty()) {
        for label in window
            .app_handle()
            .webview_windows()
            .keys()
            .filter(|l| is_workspace_window(l) && *l != window.label())
        {
            let _ = window.emit_to(label.as_str(), SETTINGS_EVENT, &changes);
        }
    }
    Ok(())
}
#[tauri::command]
async fn project_relink(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
) -> CmdResult<Option<Opened>> {
    main_only(&window)?;
    if !state
        .workspace
        .lock()
        .unwrap()
        .projects
        .iter()
        .any(|p| p.id == project_id)
    {
        return Err("Unknown unavailable project".into());
    }
    // Folders already registered (another open tab) must survive a failed relink.
    let registered: std::collections::HashSet<String> =
        state.projects.read().unwrap().keys().cloned().collect();
    let Some(mut opened) = open_project(app.clone(), window, state, None).await? else {
        return Ok(None);
    };
    let state = app.state::<AppState>();
    let chosen = workspace::Loaded {
        id: opened.id.clone(),
        root: PathBuf::from(&opened.project.root),
        project: opened.project.clone(),
        detected: opened.detected,
        fingerprint: opened.fingerprint.clone(),
    };
    let document = state.workspace.lock().unwrap().clone();
    if let Err(e) = workspace::relink_project(&document, &project_id, &chosen) {
        // `open_project` registered the folder under its own identity; undo that.
        if opened.id != project_id
            && !registered.contains(&opened.id)
            && let Some(scoped) = state.projects.write().unwrap().remove(&opened.id)
        {
            scoped.watcher.stop();
        }
        return Err(err(e));
    }
    let entry_id = project_id;
    let scoped = state
        .projects
        .write()
        .unwrap()
        .remove(&opened.id)
        .ok_or("Chosen project unavailable")?;
    scoped.watcher.stop();
    let relinked = Arc::new(ProjectAccess {
        agent_project: RwLock::new(scoped.agent_project.read().unwrap().clone()),
        auto_setup_off: std::sync::atomic::AtomicBool::new(
            scoped
                .auto_setup_off
                .load(std::sync::atomic::Ordering::Relaxed),
        ),
        closed: std::sync::atomic::AtomicBool::default(),
        maintenance: Mutex::default(),
        access: scoped.access.clone(),
        watcher: watch::GitWatcher::default(),
        task_root: scoped.task_root.clone(),
        worktree_roots: Mutex::default(),
        search_paths: Mutex::default(),
    });
    state
        .projects
        .write()
        .unwrap()
        .insert(entry_id.clone(), relinked);
    rewatch(&app, &entry_id);
    opened.id = entry_id;
    Ok(Some(opened))
}
#[tauri::command]
async fn session_history_recover(
    window: tauri::WebviewWindow,
    choice: patchbay_core::recovery::Choice,
) -> CmdResult<()> {
    main_only(&window)?;
    blocking(move || {
        session::recover_history(&session::runtime_dir().map_err(err)?, choice).map_err(err)
    })
    .await
}

#[tauri::command]
fn service_status(state: State<AppState>) -> serde_json::Value {
    state.service.status()
}
/// Running merge agents that reserve `path`, by the service's own (canonical) rule, so a manual
/// launch there can say what still runs beside it.
#[tauri::command]
async fn worktree_reservations(
    state: State<'_, AppState>,
    path: String,
) -> CmdResult<Vec<serde_json::Value>> {
    let bridge = state.service.clone();
    blocking(move || {
        let records = bridge.list()?;
        Ok(session::reservations(&records, Path::new(&path))
            .into_iter()
            .map(|r| serde_json::json!({"id": r.id, "name": r.metadata.name}))
            .collect())
    })
    .await
}
/// Stop a session service left running by another Patchbay version, ending its
/// running work, so this build's service can start (the bridge reconnects).
#[tauri::command]
async fn service_retire(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    let bridge = state.service.clone();
    blocking(move || bridge.retire(&app)).await
}
#[tauri::command]
fn project_fingerprint(state: State<AppState>, project_id: String) -> CmdResult<String> {
    let root = state
        .project(&project_id)?
        .access
        .snapshot()
        .root()
        .ok_or("Project unavailable")?;
    workspace::fingerprint(&root).map_err(err)
}
#[tauri::command]
async fn project_close(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    {
        let mut doc = state.workspace.lock().unwrap();
        if doc.owner(&project_id) != window.label() {
            return Err("Project belongs to another window".into());
        }
        let mut updated = doc.clone();
        updated.projects.retain(|p| p.id != project_id);
        if let Some(w) = updated.windows.as_object_mut() {
            w.remove(&workspace::window_label(&project_id));
        }
        if state
            .workspace_ready
            .load(std::sync::atomic::Ordering::Acquire)
        {
            updated.save(&workspace_path()?).map_err(err)?;
        }
        state.returning.lock().unwrap().remove(&project_id);
        *doc = updated;
    }
    let _ = window.emit(PROJECTS_CHANGED_EVENT, ());
    if let Some(project) = state.projects.write().unwrap().remove(&project_id) {
        project.watcher.stop();
        // Before the release: a command still waiting to drive then finds it closed.
        project
            .closed
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
    blocking(move || {
        orchestration::restored(&project_id)
            .lock()
            .unwrap()
            .release();
        Ok(())
    })
    .await
}
#[tauri::command]
fn windows_projects(state: State<AppState>) -> serde_json::Value {
    let open: std::collections::HashSet<String> =
        state.projects.read().unwrap().keys().cloned().collect();
    let doc = state.workspace.lock().unwrap();
    serde_json::Value::Array(
        doc.projects
            .iter()
            .map(|p| {
                serde_json::json!({
                    "id": p.id,
                    "name": p.name,
                    "root": p.root,
                    "owner": doc.owner(&p.id),
                    "active": doc.active_project.as_ref() == Some(&p.id),
                    "unavailable": !open.contains(&p.id),
                })
            })
            .collect(),
    )
}
#[tauri::command]
fn workspace_window_show(window: WebviewWindow, label: String) -> CmdResult<()> {
    workspace_window_only(&window)?;
    if !is_workspace_window(&label) {
        return Err("Invalid window".into());
    }
    let target = window
        .app_handle()
        .get_webview_window(&label)
        .ok_or("Window unavailable")?;
    target.show().map_err(err)?;
    target.unminimize().map_err(err)?;
    target.set_focus().map_err(err)
}
#[tauri::command]
async fn project_window_open(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
) -> CmdResult<()> {
    main_only(&window)?;
    let label = workspace::window_label(&project_id);
    if window.app_handle().get_webview_window(&label).is_some() {
        return workspace_window_show(window, label);
    }
    let title = {
        let mut doc = state.workspace.lock().unwrap();
        let Some(project) = doc.projects.iter().find(|p| p.id == project_id) else {
            if let Some(w) = doc.windows.as_object_mut()
                && w.remove(&label).is_some()
                && state
                    .workspace_ready
                    .load(std::sync::atomic::Ordering::Acquire)
                && let Ok(path) = workspace_path()
            {
                let _ = doc.save(&path);
            }
            return Err("Project unavailable".into());
        };
        project.name.clone()
    };
    let geometry = window_register(&window, &state, &label, &project_id, "")?;
    if state.project(&project_id).is_ok() {
        state.moving.lock().unwrap().insert(project_id.clone());
    }
    let url = format!(
        "index.html?projectWindow={}",
        percent_encoding::utf8_percent_encode(&project_id, percent_encoding::NON_ALPHANUMERIC)
    );
    let result = build_window(window.clone(), label.clone(), title, geometry, url, true).await;
    if result.is_err() {
        if let Some(w) = state.workspace.lock().unwrap().windows.as_object_mut() {
            w.remove(&label);
        }
        state.moving.lock().unwrap().remove(&project_id);
    }
    let _ = window.emit(PROJECTS_CHANGED_EVENT, ());
    result
}
/// Opens a component pop-out. Built here rather than by the webview so macOS can switch
/// Writing Tools off before WebKit creates it (`writing_tools.rs`).
#[tauri::command]
async fn window_open(
    window: WebviewWindow,
    state: State<'_, AppState>,
    project_id: String,
    component_id: String,
    title: String,
) -> CmdResult<()> {
    let label = component_window_label(&project_id, &component_id);
    let geometry = window_register(&window, &state, &label, &project_id, &component_id)?;
    build_window(
        window,
        label,
        title,
        geometry,
        format!(
            "index.html?component={}&project={}",
            percent_encoding::utf8_percent_encode(
                &component_id,
                percent_encoding::NON_ALPHANUMERIC
            ),
            percent_encoding::utf8_percent_encode(&project_id, percent_encoding::NON_ALPHANUMERIC)
        ),
        false,
    )
    .await
}
async fn build_window(
    window: WebviewWindow,
    label: String,
    title: String,
    geometry: serde_json::Value,
    url: String,
    full: bool,
) -> CmdResult<()> {
    let number = |key: &str| geometry[key].as_f64().unwrap_or_default();
    let (x, y, width, height) = (number("x"), number("y"), number("width"), number("height"));
    let maximized = geometry["maximized"].as_bool().unwrap_or(false);
    let app = window.app_handle().clone();
    let dev_url = if cfg!(debug_assertions) {
        app.config().build.dev_url.clone()
    } else {
        None
    };
    let build = move || -> CmdResult<()> {
        let builder =
            tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::App(url.into()))
                .title(title)
                .inner_size(width, height)
                .min_inner_size(
                    if full { 900.0 } else { 600.0 },
                    if full { 600.0 } else { 400.0 },
                )
                .position(x, y)
                .maximized(maximized)
                .on_navigation(move |url| allow_app_navigation(url, dev_url.as_ref()));
        let builder = if full {
            builder
                .disable_drag_drop_handler()
                .decorations(cfg!(target_os = "macos"))
                .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        } else {
            builder
        };
        #[cfg(target_os = "macos")]
        let builder = writing_tools::disable(builder)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(12.0, 22.0));
        #[cfg(debug_assertions)]
        let builder = smoke::window(builder);
        #[cfg(target_os = "windows")]
        let builder = window_controls::configure(builder, !full);
        let _popout = builder.build().map_err(err)?;
        #[cfg(debug_assertions)]
        smoke::conceal(&_popout);
        #[cfg(target_os = "windows")]
        window_controls::verify(&_popout).map_err(err)?;
        #[cfg(target_os = "macos")]
        writing_tools::hide_affordance(&_popout);
        Ok(())
    };
    // macOS webview configurations are main-thread objects. Elsewhere build on a blocking
    // worker: creating a webview from the main thread's event handlers deadlocks WebView2
    // on Windows, and waiting for webview creation must not block the async runtime.
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        window
            .run_on_main_thread(move || {
                let _ = tx.send(build());
            })
            .map_err(err)?;
        blocking(move || rx.recv().map_err(err)?).await
    }
    #[cfg(not(target_os = "macos"))]
    blocking(build).await
}

fn window_register(
    window: &WebviewWindow,
    state: &AppState,
    label: &str,
    project_id: &str,
    component_id: &str,
) -> CmdResult<serde_json::Value> {
    workspace_window_only(window)?;
    if !component_id.is_empty() {
        state.project(project_id)?;
    }
    // Monitor queries wait on the main thread, whose window events take workspace.
    let monitors = window.available_monitors().map_err(err)?;
    let mut document = state.workspace.lock().unwrap();
    if !document.windows.is_object() {
        document.windows = serde_json::json!({});
    }
    let entry = document
        .windows
        .as_object_mut()
        .unwrap()
        .entry(label.to_owned())
        .or_insert_with(|| serde_json::json!({}));
    entry["projectId"] = serde_json::json!(project_id);
    if !component_id.is_empty() {
        entry["componentId"] = serde_json::json!(component_id);
    }
    let geometry = layout::clamp_to_monitors(&monitors, entry, component_id.is_empty())?;
    state
        .layout_dirty
        .store(true, std::sync::atomic::Ordering::Release);
    Ok(geometry)
}
#[tauri::command]
fn window_layout(window: WebviewWindow, state: State<AppState>) -> serde_json::Value {
    state
        .workspace
        .lock()
        .unwrap()
        .windows
        .get(window.label())
        .cloned()
        .unwrap_or_default()
}
#[tauri::command]
fn window_tab(window: WebviewWindow, state: State<AppState>, tab: String) -> CmdResult<()> {
    if tab != "files" && tab != "changes" {
        return Err("Unknown pop-out tab".into());
    }
    let mut document = state.workspace.lock().unwrap();
    if let Some(entry) = document.windows.get_mut(window.label()) {
        entry["tab"] = serde_json::json!(tab);
    }
    state
        .layout_dirty
        .store(true, std::sync::atomic::Ordering::Release);
    Ok(())
}
#[tauri::command]
fn window_panels(window: WebviewWindow, state: State<AppState>, panels: serde_json::Value) {
    let mut document = state.workspace.lock().unwrap();
    if let Some(entry) = document.windows.get_mut(window.label()) {
        entry["panels"] = panels;
    }
    state
        .layout_dirty
        .store(true, std::sync::atomic::Ordering::Release);
}

#[tauri::command]
async fn session_history(
    state: State<'_, AppState>,
    session_id: String,
    incarnation: usize,
) -> CmdResult<Option<Snapshot>> {
    let request = Request::History {
        id: session_id,
        incarnation,
    };
    service(&state, request).await
}

#[cfg(test)]
mod navigation_tests {
    use super::*;
    use std::process::Command;

    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn navigation_maps_nested_project_targets_to_registered_task_and_review_worktrees() {
        let dir = std::env::temp_dir().join(format!(
            "patchbay-navigation-native-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let fixture = Fixture(dir);
        let repo = fixture.0.join("repo");
        let project_root = repo.join("apps/project");
        let sibling = fixture.0.join("sibling");
        std::fs::create_dir_all(&project_root).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::write(project_root.join("target.txt"), "target").unwrap();
        std::fs::write(sibling.join("external.txt"), "external").unwrap();
        let git = |args: &[&str]| {
            let output = Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "-q"]);
        git(&["add", "."]);
        git(&[
            "-c",
            "user.name=smoke",
            "-c",
            "user.email=smoke@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "fixture",
        ]);
        let worktree = fixture.0.join("task");
        git(&[
            "worktree",
            "add",
            "-qb",
            "navigation-task",
            worktree.to_str().unwrap(),
        ]);
        let worktree = worktree.canonicalize().unwrap();
        let mut project = detect::detect(&project_root.canonicalize().unwrap()).unwrap();
        project.components.push(patchbay_core::Component {
            id: "sibling".into(),
            detection: None,
            name: "Sibling".into(),
            kind: patchbay_core::ComponentKind::Other,
            path: model::relative_path(Path::new(&project.root), &sibling.canonicalize().unwrap()),
            notes: String::new(),
            terminals: vec![],
            position: model::Position::default(),
        });
        let scoped = ProjectAccess::default();
        scoped.access.open(&project).unwrap();
        let denied = navigation_roots(&scoped, None, None).unwrap().0;
        assert!(files::resolve(&denied, &sibling.join("external.txt")).is_err());
        scoped.access.grant(&sibling).unwrap();
        let allowed = navigation_roots(&scoped, None, None).unwrap().0;
        assert!(files::resolve(&allowed, &sibling.join("external.txt")).is_ok());
        let task = tasks::attach(
            Path::new(&project.root),
            worktree.to_str().unwrap(),
            None,
            vec![],
        )
        .unwrap();
        let mapped = navigation_roots(&scoped, Some(&task.id), None).unwrap().0;
        assert_eq!(
            files::resolve(&mapped, Path::new("target.txt")).unwrap(),
            worktree.join("apps/project/target.txt")
        );
        // A granted sibling isn't part of the task's worktree and stays reachable as it is.
        assert_eq!(
            files::resolve(&mapped, &sibling.join("external.txt")).unwrap(),
            sibling.canonicalize().unwrap().join("external.txt")
        );
        assert!(
            !mapped
                .iter()
                .any(|r| r.starts_with(repo.canonicalize().unwrap()))
        );
        let explicit = navigation_roots(&scoped, None, worktree.to_str())
            .unwrap()
            .0;
        assert_eq!(mapped, explicit);
        assert!(navigation_roots(&scoped, None, sibling.to_str()).is_err());
    }
}

#[cfg(test)]
mod maintenance_tests {
    use super::*;
    #[test]
    fn preview_rechecks_draft_access_and_detector_availability() {
        let root = std::env::temp_dir().join(format!(
            "patchbay-preview-token-{}",
            PREVIEW_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&root).unwrap();
        let mut project: Project = serde_json::from_value(serde_json::json!({"name":"P","root":root.display().to_string(),"components":[{"id":"web","name":"Web","path":"."}]})).unwrap();
        let access = Access::default();
        access.open(&project).unwrap();
        let preview = maintenance::ReconciliationPreview {
            id: "token".into(),
            access_revision: access.snapshot().revision(),
            issues: vec![],
            proposals: vec![],
        };
        let pending = PendingPreview {
            draft: serde_json::to_string(&project).unwrap(),
            detectors: "[]".into(),
            preview,
        };
        assert!(pending.check(&project, &access.snapshot(), &[]).is_ok());
        project.components[0].notes = "changed during scan".into();
        assert!(pending.check(&project, &access.snapshot(), &[]).is_err());
        project.components[0].notes.clear();
        let detector = extensions::DetectorContribution {
            id: "extension:new:detector".into(),
            files: vec!["manifest".into()],
            kind: model::ComponentKind::Other,
            terminals: vec![],
        };
        assert!(
            pending
                .check(&project, &access.snapshot(), &[detector])
                .is_err()
        );
        access.sync(vec!["other".into()]);
        assert!(pending.check(&project, &access.snapshot(), &[]).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// Extension summaries are permission checked natively and narrowed to one component/task.
#[tauri::command]
async fn extension_sessions_list(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    project_id: String,
    project: Project,
    component_id: String,
    task: Option<String>,
) -> CmdResult<Vec<extensions::ComponentSessionSummary>> {
    workspace_window_only(&window)?;
    let scoped = state.project(&project_id)?;
    let access = scoped.access.snapshot();
    let roots = scoped.roots();
    let extensions = state.extensions.clone();
    let bridge = state.service.clone();
    blocking(move || {
        extensions
            .get()
            .allowed(&extension_id, Some("sessions:read"))
            .map_err(err)?;
        let project = access
            .restrict(project, std::slice::from_ref(&component_id))
            .map_err(err)?;
        let (_, roots, _) = for_task(
            project,
            task.as_deref(),
            std::slice::from_ref(&component_id),
            roots,
        )?;
        // List intentionally omits output. Filter first, then let the service scan each
        // (at most 32) backlog for URLs, so no output crosses the bridge.
        let mut summaries = extensions::session_summaries(
            &bridge.list()?,
            &project_id,
            task.as_deref(),
            &component_id,
            &roots,
        );
        for summary in &mut summaries {
            let scan: Option<PreviewScan> = bridge.call(Request::PreviewUrls {
                id: summary.session_id.clone(),
            })?;
            if let Some(scan) = scan.filter(|s| s.generation == summary.generation) {
                summary.urls = scan.urls;
                summary.running = scan.running;
            }
        }
        Ok(summaries)
    })
    .await
}
/// Only the native broker can open preview URLs, under a separate permission.
#[tauri::command]
async fn extension_url_open(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    project_id: String,
    url: String,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    state.project(&project_id)?;
    let url = extensions::preview_url(&url).map_err(err)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions
            .get()
            .allowed(&extension_id, Some("urls:open"))
            .map_err(err)?;
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(err)
    })
    .await
}

/// The board, for an extension with `stories:read`.
#[tauri::command]
async fn extension_stories_list(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    project_id: String,
) -> CmdResult<Vec<stories::Story>> {
    workspace_window_only(&window)?;
    let (root, _) = task_repo(&state, &project_id)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions
            .get()
            .allowed(&extension_id, Some("stories:read"))
            .map_err(err)?;
        stories::load(&root).map_err(err)
    })
    .await
}

/// Create or update tracker items for an extension with `stories:write`. Items are matched
/// on the extension's own source ids, so it can't overwrite anything it didn't import.
#[tauri::command]
async fn extension_stories_upsert(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    project_id: String,
    items: Vec<stories::ExternalItem>,
) -> CmdResult<stories::ImportReport> {
    workspace_window_only(&window)?;
    let (root, _) = task_repo(&state, &project_id)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions
            .get()
            .allowed(&extension_id, Some("stories:write"))
            .map_err(err)?;
        stories::upsert_external(&root, &extension_id, items).map_err(err)
    })
    .await
}

/// Largest file `files.pick` returns.
const PICKED_FILE_LIMIT: u64 = 1024 * 1024;

#[derive(serde::Serialize)]
struct PickedFile {
    name: String,
    text: String,
}

/// A file the user chooses in a native dialog, for an extension with `files:pick`.
/// The user's choice is the grant: nothing else outside the project becomes readable.
#[tauri::command]
async fn extension_file_pick(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    title: Option<String>,
    extensions: Vec<String>,
) -> CmdResult<Option<PickedFile>> {
    workspace_window_only(&window)?;
    let registry = state.extensions.clone();
    blocking(move || {
        let extension = registry
            .get()
            .allowed(&extension_id, Some("files:pick"))
            .map_err(err)?
            .clone();
        let name = extension
            .manifest
            .display_name
            .clone()
            .unwrap_or_else(|| extension.id.clone());
        let title: String = title
            .unwrap_or_else(|| format!("Choose a file for {name}"))
            .chars()
            .filter(|c| !c.is_control())
            .take(120)
            .collect();
        let filters: Vec<String> = extensions
            .into_iter()
            .filter(|e| {
                !e.is_empty() && e.len() <= 16 && e.bytes().all(|b| b.is_ascii_alphanumeric())
            })
            .take(16)
            .collect();
        let mut dialog = window.dialog().file().set_parent(&window).set_title(title);
        if !filters.is_empty() {
            let filters: Vec<&str> = filters.iter().map(String::as_str).collect();
            dialog = dialog.add_filter("Supported files", &filters);
        }
        let Some(path) = dialog.blocking_pick_file() else {
            return Ok(None);
        };
        let path = path.into_path().map_err(err)?;
        let mut bytes = vec![];
        std::io::Read::read_to_end(
            &mut std::io::Read::take(
                std::fs::File::open(&path).map_err(err)?,
                PICKED_FILE_LIMIT + 1,
            ),
            &mut bytes,
        )
        .map_err(err)?;
        if bytes.len() as u64 > PICKED_FILE_LIMIT {
            return Err("Choose a file of at most 1 MiB".into());
        }
        Ok(Some(PickedFile {
            name: path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            text: String::from_utf8_lossy(&bytes).into_owned(),
        }))
    })
    .await
}

/// An HTTP request through the native broker, for an extension with `network`, limited to
/// its manifest's and the user's approved origins.
#[tauri::command]
async fn extension_http_fetch(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    request: patchbay_core::net::HttpRequest,
) -> CmdResult<patchbay_core::net::HttpResponse> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        let registry = extensions.get();
        if request.auth.is_some() {
            registry
                .allowed(&extension_id, Some("secrets"))
                .map_err(err)?;
        }
        let hosts = registry.network_hosts(&extension_id).map_err(err)?;
        patchbay_core::net::fetch(&extension_id, &hosts, &request).map_err(|e| format!("{e:#}"))
    })
    .await
}

/// Save a credential the user typed into Patchbay's own prompt (never the extension's).
#[tauri::command]
async fn extension_secret_set(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    name: String,
    value: String,
    hosts: Vec<String>,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        let registry = extensions.get();
        registry
            .allowed(&extension_id, Some("secrets"))
            .map_err(err)?;
        let current = registry.network_hosts(&extension_id).map_err(err)?;
        let displayed = hosts
            .iter()
            .map(|host| patchbay_core::net::HostPattern::parse(host))
            .collect::<anyhow::Result<std::collections::BTreeSet<_>>>()
            .map_err(err)?;
        if current
            .iter()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .ne(&displayed)
        {
            return Err("Approved servers changed. Reopen the credential prompt.".into());
        }
        patchbay_core::secrets::set(&extension_id, &name, &value, &current).map_err(err)
    })
    .await
}

#[tauri::command]
async fn extension_secret_has(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    name: String,
) -> CmdResult<bool> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        let registry = extensions.get();
        registry
            .allowed(&extension_id, Some("secrets"))
            .map_err(err)?;
        let hosts = registry.network_hosts(&extension_id).map_err(err)?;
        patchbay_core::secrets::has(&extension_id, &name, &hosts).map_err(err)
    })
    .await
}

#[tauri::command]
async fn extension_secret_delete(
    window: WebviewWindow,
    state: State<'_, AppState>,
    extension_id: String,
    name: String,
) -> CmdResult<()> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || {
        extensions
            .get()
            .allowed(&extension_id, Some("secrets"))
            .map_err(err)?;
        patchbay_core::secrets::delete(&extension_id, &name).map_err(err)
    })
    .await
}

/// Replace the network origins the user approved for an extension, then reload.
#[tauri::command]
async fn set_extension_hosts(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
    hosts: Vec<String>,
) -> CmdResult<Registry> {
    workspace_window_only(&window)?;
    let extensions = state.extensions.clone();
    blocking(move || extensions.set_hosts(&id, hosts)).await
}

#[cfg(test)]
mod window_label_tests {
    #[test]
    fn workspace_commands_exclude_component_windows() {
        assert!(super::is_workspace_window("main"));
        assert!(super::is_workspace_window("project-ab"));
        assert!(!super::is_workspace_window("component-ab"));
    }

    /// Pinned in `src/lib/windows.test.ts` too: pop-out events are routed by this label.
    #[test]
    fn component_window_labels_match_the_frontend() {
        assert_eq!(
            super::component_window_label("p-1", "web"),
            "component-5b-22-70-2d-31-22-2c-22-77-65-62-22-5d"
        );
        assert_eq!(
            super::component_window_label("p", "a\"/ü😀"),
            "component-5b-22-70-22-2c-22-61-5c-22-2f-fc-1f600-22-5d"
        );
    }
}

#[cfg(test)]
mod quit_tests {
    /// The key is pinned in `src/lib/quitSettings.test.ts` too.
    #[test]
    fn stop_sessions_on_quit_unless_the_saved_setting_is_off() {
        use super::stop_sessions_enabled;
        assert!(stop_sessions_enabled(
            &serde_json::json!({"stopSessionsOnQuit": true})
        ));
        assert!(!stop_sessions_enabled(
            &serde_json::json!({"stopSessionsOnQuit": false})
        ));
        assert!(stop_sessions_enabled(
            &serde_json::json!({"stopSessionsOnQuit": "yes"})
        ));
        assert!(stop_sessions_enabled(&serde_json::json!({})));
        assert!(stop_sessions_enabled(&serde_json::Value::Null));
    }
}

#[cfg(test)]
mod chat_output_tests {
    use super::{ChatOutputKind, stat_chat_output};
    use std::collections::HashSet;

    #[test]
    fn stat_chat_output_checks_authorization_magic_bytes_sizes_and_missing_files() {
        let dir =
            std::env::temp_dir().join(format!("patchbay-chat-outputs-{}", std::process::id()));
        let outside = std::env::temp_dir().join(format!(
            "patchbay-chat-outputs-outside-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let allowed_roots = vec![std::fs::canonicalize(&dir).unwrap()];
        let recorded = HashSet::new();

        let png = dir.join("shot.png");
        std::fs::write(&png, b"\x89PNG\r\n\x1a\nrest").unwrap();
        let (info, canon) = stat_chat_output(&png.display().to_string(), &allowed_roots, &recorded);
        assert!(info.exists);
        assert_eq!(info.kind, ChatOutputKind::Image);
        assert!(canon.is_some());

        // A file outside allowed roots is rejected unless explicitly recorded as a job output.
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, b"top secret").unwrap();
        let (info, canon) =
            stat_chat_output(&secret.display().to_string(), &allowed_roots, &recorded);
        assert!(!info.exists);
        assert!(info.preview.is_none());
        assert!(canon.is_none());

        let recorded_with_secret = HashSet::from([std::fs::canonicalize(&secret).unwrap()]);
        let (info, canon) = stat_chat_output(
            &secret.display().to_string(),
            &allowed_roots,
            &recorded_with_secret,
        );
        assert!(info.exists);
        assert_eq!(info.preview.as_deref(), Some("top secret"));
        assert!(canon.is_some());

        let spoofed = dir.join("fake.png");
        std::fs::write(&spoofed, b"not a real png").unwrap();
        let (info, _) = stat_chat_output(&spoofed.display().to_string(), &allowed_roots, &recorded);
        assert!(info.exists);
        assert_eq!(info.kind, ChatOutputKind::Other);

        let clip = dir.join("clip.mp4");
        std::fs::write(&clip, b"video").unwrap();
        let (info, _) = stat_chat_output(&clip.display().to_string(), &allowed_roots, &recorded);
        assert_eq!(info.kind, ChatOutputKind::Video);

        let pdf = dir.join("doc.pdf");
        std::fs::write(&pdf, b"%PDF-1.4").unwrap();
        let (info, _) = stat_chat_output(&pdf.display().to_string(), &allowed_roots, &recorded);
        assert_eq!(info.kind, ChatOutputKind::Pdf);

        let txt = dir.join("notes.txt");
        let lines = (1..=25)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(&txt, &lines).unwrap();
        let (info, _) = stat_chat_output(&txt.display().to_string(), &allowed_roots, &recorded);
        assert_eq!(info.kind, ChatOutputKind::Text);
        assert_eq!(info.preview.as_deref(), Some(lines.as_str()));

        let report = dir.join("report.markdown");
        let body = format!("# Report\n{lines}\n\n**Conclusion**\n");
        std::fs::write(&report, &body).unwrap();
        let (info, _) = stat_chat_output(&report.display().to_string(), &allowed_roots, &recorded);
        assert_eq!(info.preview.as_deref(), Some(body.as_str()));

        let large_txt = dir.join("big.log");
        std::fs::write(&large_txt, vec![b'a'; 65 * 1024]).unwrap();
        let (info, _) =
            stat_chat_output(&large_txt.display().to_string(), &allowed_roots, &recorded);
        assert_eq!(info.kind, ChatOutputKind::Other);
        assert!(info.preview.is_none());

        let missing = dir.join("gone.xlsx");
        let (info, canon) =
            stat_chat_output(&missing.display().to_string(), &allowed_roots, &recorded);
        assert!(!info.exists);
        assert!(canon.is_none());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }
}
