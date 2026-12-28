//! Desktop lifecycle and event bridge. Only the helper owns PTYs.
use crate::input::{INPUT_EVENT, Input};
use patchbay_core::pty::SessionSpec;
use patchbay_core::session::{
    self, Batch, Client, Envelope, Metadata, POLL_LIMIT, Record, Request,
};
use serde::de::DeserializeOwned;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// Terminal events: every one to the main window on this channel, and each to
/// its component's pop-out on `patchbay://terminal/<label>`. Mirrored in `ipc.ts`.
pub const TERMINAL_EVENT: &str = "patchbay://terminal";

const SERVICE_EVENT: &str = "patchbay://service";
const SERVICE_RETIREMENT_EVENT: &str = "patchbay://service-retirement";
const DISCONNECTED: &str =
    "Disconnected from session service. Wait for reconciliation before trying again.";
/// Idle pooled connections; the service drops connections idle for 120s.
const POOL_SIZE: usize = 4;
const POOL_IDLE: Duration = Duration::from_secs(60);

/// Commands run on pooled connections in parallel (the service answers each
/// connection on its own thread), so a slow start, stop or resume never holds up
/// typing or polling. All connections share one client name, and so one terminal
/// authority. Keystrokes and resizes go through one writer thread, in order.
pub struct Bridge {
    name: String,
    /// The service instance the poller is connected to; `None` while disconnected.
    instance: Mutex<Option<String>>,
    pool: Mutex<Vec<(Client, Instant)>>,
    writes: Mutex<Arc<Input>>,
    app: std::sync::OnceLock<AppHandle>,
    /// Session id → the label of the pop-out that shows it.
    routes: Mutex<HashMap<String, [String; 2]>>,
    stopped: AtomicBool,
    retirement: Mutex<Retirement>,
    /// Why the last connection attempts failed; cleared on connecting.
    problem: Mutex<Problem>,
    /// The connected service is a previous build that kept running work through an update.
    outdated: AtomicBool,
    /// Held by the poller while it connects (possibly starting a service), so `shutdown`
    /// stops whatever that start produced.
    ensuring: Mutex<()>,
    /// Whether the service stops every session if this process exits without quitting
    /// cleanly (the "Stop all sessions when Patchbay quits" setting); see `Request::Owner`.
    stop_on_exit: AtomicBool,
    /// Whether `stop_on_exit` has been initialized or explicitly updated.
    stop_on_exit_set: AtomicBool,
}
#[derive(Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum RetirementState {
    #[default]
    Idle,
    Stopping,
    Reconnecting,
}
#[derive(Default, serde::Serialize)]
struct Retirement {
    state: RetirementState,
    error: Option<String>,
}
#[derive(Default, serde::Serialize)]
struct Problem {
    issue: Option<session::ServiceIssue>,
    startup: Option<session::StartupFailure>,
}
/// How long, and how far apart, recovery looks for a launch whose reply was lost.
/// The service lists a launch only once it spawned, which takes well under a second.
const RECOVERY_DEADLINE: Duration = Duration::from_secs(2);
const RECOVERY_PAUSE: Duration = Duration::from_millis(200);
/// A launch `result`, or for a lost reply the session `find` recovers. `find` looks
/// again `pause` apart until `deadline` passes; a failed look (`Err`) ends the search.
/// A launch it never finds stays uncertain.
fn recovered(
    result: Result<String, (String, bool)>,
    deadline: Duration,
    pause: Duration,
    mut find: impl FnMut() -> Result<Option<String>, String>,
) -> Result<String, (String, bool)> {
    let Err((error, true)) = result else {
        return result;
    };
    let end = Instant::now() + deadline;
    loop {
        match find() {
            Ok(Some(id)) => return Ok(id),
            Ok(None) if Instant::now() + pause < end => std::thread::sleep(pause),
            _ => return Err((error, true)),
        }
    }
}
/// The session a launch with `request_id` started, if the service recorded it.
fn launched(records: &[Record], request_id: &str) -> Option<String> {
    records
        .iter()
        .find(|r| r.request_ids.iter().any(|id| id == request_id))
        .map(|r| r.id.clone())
}
impl Default for Bridge {
    fn default() -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        Self {
            name: format!("desktop-{}-{nanos:x}", std::process::id()),
            instance: Mutex::default(),
            pool: Mutex::default(),
            writes: Mutex::default(),
            app: Default::default(),
            routes: Mutex::default(),
            stopped: AtomicBool::new(false),
            retirement: Mutex::default(),
            problem: Mutex::default(),
            outdated: AtomicBool::new(false),
            ensuring: Mutex::default(),
            stop_on_exit: AtomicBool::new(true),
            stop_on_exit_set: AtomicBool::new(false),
        }
    }
}
impl Bridge {
    /// Run one request on an idle pooled connection, or a new one.
    pub fn call<T: DeserializeOwned>(&self, request: Request) -> Result<T, String> {
        self.call_reporting(request).map_err(|(e, _)| e)
    }
    /// Like `call`; an error also says whether the service may have handled the
    /// request anyway (its reply was lost), rather than certainly not running it.
    ///
    /// # Errors
    /// Fails when the service is disconnected, refuses the request or its reply is lost.
    pub fn call_reporting<T: DeserializeOwned>(
        &self,
        request: Request,
    ) -> Result<T, (String, bool)> {
        self.call_instance(request, None)
    }
    fn call_instance<T: DeserializeOwned>(
        &self,
        request: Request,
        expected: Option<&str>,
    ) -> Result<T, (String, bool)> {
        session::with_pending_briefing(request, |request| {
            let instance = self
                .instance
                .lock()
                .unwrap()
                .clone()
                .ok_or_else(|| (DISCONNECTED.to_string(), false))?;
            if expected.is_some_and(|e| e != instance) {
                return Err((DISCONNECTED.into(), false));
            }
            let mut client = self.take(&instance).map_err(|e| (e, false))?;
            let result = client
                .call(request)
                .map_err(|e| (e.to_string(), client.is_broken()));
            if !client.is_broken() {
                let mut pool = self.pool.lock().unwrap();
                if pool.len() < POOL_SIZE
                    && self.instance.lock().unwrap().as_ref() == Some(&instance)
                {
                    pool.push((client, Instant::now()));
                }
            }
            result
        })
    }
    fn take(&self, instance: &str) -> Result<Client, String> {
        {
            let mut pool = self.pool.lock().unwrap();
            while let Some((client, used)) = pool.pop() {
                if client.instance == instance && used.elapsed() < POOL_IDLE {
                    return Ok(client);
                }
            }
        }
        let dir = session::runtime_dir().map_err(|e| e.to_string())?;
        let client = Client::connect_as(&dir, Some(&self.name)).map_err(|e| e.to_string())?;
        // A restarted service is reconciled by the poller before anyone uses it.
        if client.instance != instance {
            return Err(DISCONNECTED.into());
        }
        Ok(client)
    }
    pub fn send(self: &Arc<Self>, request: Request) -> Result<(), String> {
        let input = self.writes.lock().unwrap();
        let instance = self.instance.lock().unwrap().clone().ok_or(DISCONNECTED)?;
        let bridge = Arc::downgrade(self);
        let app = self.app.get().ok_or(DISCONNECTED)?.clone();
        input.push(
            request,
            instance,
            Arc::new(move |request, instance| {
                bridge
                    .upgrade()
                    .ok_or_else(|| (DISCONNECTED.to_owned(), false))?
                    .call_instance(request, Some(instance))
            }),
            Arc::new(move |viewer, id, message, uncertain| {
                let _ = app.emit_to(
                    viewer,
                    INPUT_EVENT,
                    serde_json::json!({"sessionId":id,"message":message,"uncertain":uncertain}),
                );
            }),
        )
    }
    pub fn start(
        &self,
        spec: SessionSpec,
        metadata: Metadata,
        request_id: String,
    ) -> Result<String, String> {
        self.launch(spec, metadata, request_id, false)
    }
    /// Sends one idempotent launch request; Restart selects resume or fresh launch.
    ///
    /// # Errors
    /// Fails when the service is disconnected, refuses the launch or its reply is lost.
    pub fn launch(
        &self,
        spec: SessionSpec,
        metadata: Metadata,
        request_id: String,
        resume: bool,
    ) -> Result<String, String> {
        self.launch_reporting(spec, metadata, request_id, resume)
            .map_err(|(e, _)| e)
    }
    /// Like `start`; an error also says whether the session may have started anyway
    /// (the reply was lost and the session list couldn't confirm it either way), so
    /// callers undo their preparation only on a certain refusal.
    ///
    /// # Errors
    /// Fails when the service is disconnected, refuses the launch or its reply is lost.
    pub fn start_reporting(
        &self,
        spec: SessionSpec,
        metadata: Metadata,
        request_id: String,
    ) -> Result<String, (String, bool)> {
        self.launch_reporting(spec, metadata, request_id, false)
    }
    fn launch_reporting(
        &self,
        spec: SessionSpec,
        metadata: Metadata,
        request_id: String,
        resume: bool,
    ) -> Result<String, (String, bool)> {
        let label = [
            crate::component_window_label(&metadata.project_id, &metadata.component_id),
            patchbay_core::workspace::window_label(&metadata.project_id),
        ];
        let metadata = Box::new(metadata);
        let lookup = request_id.clone();
        let request = if resume {
            Request::Restart {
                request_id,
                metadata,
                spec,
            }
        } else {
            Request::Start {
                request_id,
                metadata,
                spec,
            }
        };
        let id = self.recovering(&lookup, |bridge| bridge.call_reporting(request))?;
        self.routes.lock().unwrap().insert(id.clone(), label);
        Ok(id)
    }
    pub(crate) fn build(
        &self,
        spec: SessionSpec,
        metadata: Metadata,
        request_id: String,
        transition: patchbay_core::build::Transition,
    ) -> Result<String, String> {
        let label = [
            crate::component_window_label(&metadata.project_id, &metadata.component_id),
            patchbay_core::workspace::window_label(&metadata.project_id),
        ];
        let lookup = request_id.clone();
        let request = Request::Build {
            spec,
            metadata: Box::new(metadata),
            request_id,
            transition: Box::new(transition),
        };
        let id = self
            .recovering(&lookup, |bridge| bridge.call_reporting(request))
            .map_err(|(error, unknown)| {
                if unknown {
                    format!(
                        "Build delivery uncertain. Inspect the Builder before retrying. {error}"
                    )
                } else {
                    error
                }
            })?;
        self.routes.lock().unwrap().insert(id.clone(), label);
        Ok(id)
    }
    /// Start a fix that may continue its reviewer. An unknown outcome is reported as such, and
    /// the caller looks the exact request up before anything launches again.
    pub(crate) fn fix(
        &self,
        spec: SessionSpec,
        metadata: Metadata,
        request_id: String,
        handoff: patchbay_core::fix::Handoff,
    ) -> Result<String, String> {
        let label = [
            crate::component_window_label(&metadata.project_id, &metadata.component_id),
            patchbay_core::workspace::window_label(&metadata.project_id),
        ];
        let lookup = request_id.clone();
        let request = Request::Fix {
            spec,
            metadata: Box::new(metadata),
            request_id,
            handoff,
        };
        let id = self
            .recovering(&lookup, |bridge| bridge.call_reporting(request))
            .map_err(|(error, _)| error)?;
        self.routes.lock().unwrap().insert(id.clone(), label);
        Ok(id)
    }
    pub fn new_conversation(
        &self,
        spec: SessionSpec,
        metadata: Metadata,
        request_id: String,
    ) -> Result<String, String> {
        let label = [
            crate::component_window_label(&metadata.project_id, &metadata.component_id),
            patchbay_core::workspace::window_label(&metadata.project_id),
        ];
        let lookup = request_id.clone();
        let request = Request::NewConversation {
            request_id,
            metadata: Box::new(metadata),
            spec,
        };
        let id = self
            .recovering(&lookup, |bridge| bridge.call_reporting(request))
            .map_err(|(e, _)| e)?;
        self.routes.lock().unwrap().insert(id.clone(), label);
        Ok(id)
    }
    /// Resume session `id`, recovering a lost reply as launches do.
    ///
    /// # Errors
    /// Fails when the service is disconnected, refuses the resume or its reply is lost;
    /// the flag says whether the session may have resumed anyway.
    pub fn resume_reporting(
        &self,
        id: String,
        request_id: String,
        manual: bool,
    ) -> Result<String, (String, bool)> {
        let resume = Request::Resume {
            id,
            request_id: request_id.clone(),
            manual,
        };
        self.recovering(&request_id, |bridge| bridge.call_reporting(resume))
    }
    /// Run a launch; when its reply was lost, look the launch up by its request id,
    /// which the service lists once the launch spawned, for up to `RECOVERY_DEADLINE`,
    /// since it may still be spawning. A launch the list never shows stays uncertain.
    fn recovering(
        &self,
        request_id: &str,
        launch: impl FnOnce(&Self) -> Result<String, (String, bool)>,
    ) -> Result<String, (String, bool)> {
        recovered(launch(self), RECOVERY_DEADLINE, RECOVERY_PAUSE, || {
            self.list().map(|records| launched(&records, request_id))
        })
    }
    pub fn list(&self) -> Result<Vec<Record>, String> {
        let records: Vec<Record> = self.call(Request::List)?;
        self.learn(&records);
        Ok(records)
    }
    fn learn(&self, records: &[Record]) {
        let mut routes = self.routes.lock().unwrap();
        for r in records {
            routes.insert(
                r.id.clone(),
                [
                    crate::component_window_label(&r.metadata.project_id, &r.metadata.component_id),
                    patchbay_core::workspace::window_label(&r.metadata.project_id),
                ],
            );
        }
    }
    pub fn status(&self) -> serde_json::Value {
        let instance = self.instance.lock().unwrap().clone();
        let retirement = self.retirement.lock().unwrap();
        let problem = self.problem.lock().unwrap();
        serde_json::json!({"connected": instance.is_some(), "instanceId": instance.unwrap_or_default(), "issue": problem.issue, "startup": problem.startup, "retirement": *retirement, "outdated": self.outdated.load(Ordering::Acquire)})
    }
    /// One stop action is shared by all tiles and webviews until reconnection.
    pub fn retire(&self, app: &AppHandle) -> Result<(), String> {
        self.retire_with(
            |status| {
                let _ = app.emit(SERVICE_RETIREMENT_EVENT, status);
            },
            || {
                let dir = session::runtime_dir().map_err(|e| e.to_string())?;
                if self.outdated.load(Ordering::Acquire) {
                    let retired = session::retire_outdated_build(&dir, &helper(), true)
                        .map_err(|e| e.to_string())?;
                    // Nothing older is running any more (it exited, or the app was reinstalled).
                    if !retired {
                        self.outdated.store(false, Ordering::Release);
                    }
                    return Ok(retired);
                }
                session::retire_outdated(&dir, true).map_err(|e| e.to_string())?;
                Ok(true)
            },
        )
    }
    fn retire_with(
        &self,
        notify: impl Fn(serde_json::Value),
        stop: impl FnOnce() -> Result<bool, String>,
    ) -> Result<(), String> {
        // A service that blocks connecting, or a connected previous build left by an update.
        let before = self.instance.lock().unwrap().clone();
        {
            let mut retirement = self.retirement.lock().unwrap();
            if retirement.state != RetirementState::Idle
                || (before.is_some() && !self.outdated.load(Ordering::Acquire))
            {
                return Ok(());
            }
            retirement.state = RetirementState::Stopping;
            retirement.error = None;
            notify(serde_json::to_value(&*retirement).unwrap());
        }
        let result = stop();
        let mut retirement = self.retirement.lock().unwrap();
        let instance = self.instance.lock().unwrap().clone();
        // Only a service that was actually stopped leaves a reconnection to wait for.
        retirement.state = if result == Ok(true) && (instance.is_none() || instance == before) {
            RetirementState::Reconnecting
        } else {
            RetirementState::Idle
        };
        retirement.error = result.as_ref().err().cloned();
        notify(serde_json::to_value(&*retirement).unwrap());
        result.map(|_| ())
    }
    /// Record a failed connection attempt and return the event that reports it. A retry that fails
    /// before it starts the service again says nothing new, so a startup failure stays reported.
    fn failed(&self, error: &anyhow::Error) -> serde_json::Value {
        let mut problem = self.problem.lock().unwrap();
        let issue = session::service_issue(error);
        if issue.is_some() || problem.issue != Some(session::ServiceIssue::StartupFailed) {
            *problem = Problem {
                issue,
                startup: session::startup_failure(error).cloned(),
            };
        }
        serde_json::json!({"connected": false, "issue": problem.issue, "startup": problem.startup})
    }
    fn connected(&self, instance: &str) {
        // The same lock keeps a completed stop from restoring Reconnecting after
        // the poller has already connected to the replacement service.
        let mut retirement = self.retirement.lock().unwrap();
        *self.instance.lock().unwrap() = Some(instance.into());
        self.outdated.store(false, Ordering::Release);
        *retirement = Retirement::default();
        *self.problem.lock().unwrap() = Problem::default();
    }
    fn disconnected(&self) {
        let mut input = self.writes.lock().unwrap();
        self.instance.lock().unwrap().take();
        std::mem::take(&mut *input).clear();
        drop(input);
        // Whatever replaces it is checked again on connecting.
        self.outdated.store(false, Ordering::Release);
        self.pool.lock().unwrap().clear();
    }
    /// Stop every session and the service itself (the "Stop all sessions when Patchbay
    /// quits" setting). Stopping the poller first keeps it from launching a replacement;
    /// one it is starting right now is waited for, then stopped too. The service finishes
    /// stopping once it has read the request, even if this process exits first.
    ///
    /// # Errors
    /// Fails when no service can be reached or it refuses to shut down.
    pub fn shutdown(&self) -> Result<(), String> {
        self.stopped.store(true, Ordering::Release);
        drop(self.ensuring.lock().unwrap());
        let result = match self.call::<serde_json::Value>(Request::Shutdown { stop_running: true })
        {
            Ok(_) => Ok(()),
            // Between reconnects, or serving an older build or protocol: reach it directly.
            Err(e) => shutdown_directly().map_err(|direct| format!("{e}; {direct}")),
        };
        self.disconnect();
        result
    }
    /// Whether the bridge was disconnected or shut down for good.
    #[must_use]
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    /// Seed `stop_on_exit` from disk off the main thread before connecting, unless a live
    /// workspace load or user toggle already set it.
    pub fn init_stop_on_exit(&self, enabled: bool) {
        if !self.stop_on_exit_set.swap(true, Ordering::AcqRel) {
            self.stop_on_exit.store(enabled, Ordering::Release);
        }
    }
    /// Tell the service whether to stop every session if this process exits without
    /// quitting cleanly. Sent again on every connection, so a replacement service learns
    /// it too.
    pub fn set_stop_on_exit(&self, enabled: bool) {
        self.stop_on_exit_set.store(true, Ordering::Release);
        self.stop_on_exit.store(enabled, Ordering::Release);
    }
    /// Before quitting without stopping sessions: tell the service, waiting for its answer,
    /// that this process's exit must not stop them. Stops the poller first so it doesn't
    /// launch a replacement; falls back to a direct connection if the bridge is disconnected
    /// or its pooled connection failed.
    ///
    /// # Errors
    /// Fails when a running service could not be reached to record `stop_on_exit: false`,
    /// in which case it may still stop sessions on exit if it was previously told to.
    pub fn keep_sessions_after_exit(&self) -> Result<(), String> {
        self.stop_on_exit_set.store(true, Ordering::Release);
        self.stop_on_exit.store(false, Ordering::Release);
        self.stopped.store(true, Ordering::Release);
        drop(self.ensuring.lock().unwrap());
        let result = match self.call::<serde_json::Value>(self.owner()) {
            Ok(_) => Ok(()),
            Err(e) => owner_directly(self.owner()).map_err(|direct| format!("{e}; {direct}")),
        };
        self.disconnect();
        result
    }
    fn owner(&self) -> Request {
        Request::Owner {
            pid: std::process::id(),
            stop_on_exit: self.stop_on_exit.load(Ordering::Acquire),
        }
    }
    pub fn disconnect(&self) {
        self.stopped.store(true, Ordering::Release);

        self.disconnected();
    }
    fn route(&self, app: &AppHandle, envelope: &Envelope) {
        let _ = app.emit_to("main", TERMINAL_EVENT, envelope);
        let label = self
            .routes
            .lock()
            .unwrap()
            .get(envelope.event.session_id())
            .cloned();
        for label in label
            .into_iter()
            .flatten()
            .filter(|l| !l.is_empty() && app.get_webview_window(l).is_some())
        {
            let _ = app.emit_to(&label, &format!("{TERMINAL_EVENT}/{label}"), envelope);
        }
    }
    pub fn run(self: &Arc<Self>, app: AppHandle) {
        let _ = self.app.set(app.clone());
        let bridge = self.clone();
        std::thread::spawn(move || {
            bridge.init_stop_on_exit(crate::saved_stop_sessions_on_quit(
                &app.state::<crate::AppState>(),
            ));
            let helper = helper();
            let mut poller: Option<Client> = None;
            let mut synced_stop_on_exit: Option<bool> = None;
            let mut after = 0;
            let mut delay = 100;
            let mut layout_changed = None;
            while !bridge.stopped.load(Ordering::Acquire) {
                if app
                    .state::<crate::AppState>()
                    .layout_dirty
                    .swap(false, Ordering::AcqRel)
                {
                    layout_changed = Some(Instant::now());
                }
                if layout_changed
                    .is_some_and(|at: Instant| at.elapsed() >= Duration::from_millis(500))
                {
                    crate::layout::save(&app);
                    layout_changed = None;
                }
                let Some(client) = poller.as_mut() else {
                    let ensuring = bridge.ensuring.lock().unwrap();
                    if bridge.stopped.load(Ordering::Acquire) {
                        break;
                    }
                    let connection = session::runtime_dir()
                        .and_then(|dir| Client::ensure_as(&dir, &helper, Some(&bridge.name)));
                    drop(ensuring);
                    match connection {
                        Ok(mut client) => {
                            // Subscribe to the event cursor before reconciling snapshots.
                            let baseline: Result<Batch, _> =
                                client.call(Request::Poll { after: 0 });
                            let records: Result<Vec<Record>, _> = client.call(Request::List);
                            let stop_on_exit = bridge.stop_on_exit.load(Ordering::Acquire);
                            let owned: Result<(), _> = client.call(Request::Owner {
                                pid: std::process::id(),
                                stop_on_exit,
                            });
                            if let (Ok(batch), Ok(records), Ok(())) = (baseline, records, owned) {
                                after = batch.end;
                                bridge.learn(&records);
                                bridge.pool.lock().unwrap().clear();
                                bridge.connected(&client.instance);
                                bridge.outdated.store(client.outdated, Ordering::Release);
                                synced_stop_on_exit = Some(stop_on_exit);
                                // If `stop_on_exit` changed before `connected()` made `writes`
                                // usable, sync the latest value immediately on this connection.
                                let latest = bridge.stop_on_exit.load(Ordering::Acquire);
                                if latest != stop_on_exit
                                    && client
                                        .call::<()>(Request::Owner {
                                            pid: std::process::id(),
                                            stop_on_exit: latest,
                                        })
                                        .is_ok()
                                {
                                    synced_stop_on_exit = Some(latest);
                                }
                                let _ = app.emit(SERVICE_EVENT, serde_json::json!({"connected": true, "instanceId": client.instance, "records": records, "outdated": client.outdated}));
                                poller = Some(client);
                                delay = 100;
                            }
                        }
                        Err(e) => {
                            let _ = app.emit(SERVICE_EVENT, bridge.failed(&e));
                            std::thread::sleep(Duration::from_millis(delay));
                            delay = (delay * 2).min(5000);
                        }
                    }
                    continue;
                };
                let want = bridge.stop_on_exit.load(Ordering::Acquire);
                if synced_stop_on_exit != Some(want)
                    && client
                        .call::<()>(Request::Owner {
                            pid: std::process::id(),
                            stop_on_exit: want,
                        })
                        .is_ok()
                {
                    synced_stop_on_exit = Some(want);
                }
                let pause = match client.call::<Batch>(Request::Poll { after }) {
                    Ok(batch) if batch.gap => {
                        // Lost events: windows re-read the sessions that fell behind.
                        if let Ok(records) = client.call::<Vec<Record>>(Request::List) {
                            after = batch.end;
                            bridge.learn(&records);
                            let _ = app.emit(SERVICE_EVENT, serde_json::json!({"connected": true, "instanceId": batch.instance_id, "records": records}));
                        }
                        0
                    }
                    Ok(batch) => {
                        let count = batch.events.len();
                        // Sessions the service started itself (graph actions) or
                        // another client started: learn their windows before routing.
                        let unknown = {
                            let routes = bridge.routes.lock().unwrap();
                            batch
                                .events
                                .iter()
                                .any(|e| !routes.contains_key(e.event.session_id()))
                        };
                        if unknown && let Ok(records) = client.call::<Vec<Record>>(Request::List) {
                            bridge.learn(&records);
                            // Ids with no record go to main only, without asking again.
                            let mut routes = bridge.routes.lock().unwrap();
                            for e in &batch.events {
                                routes.entry(e.event.session_id().into()).or_default();
                            }
                        }
                        for envelope in &batch.events {
                            after = envelope.sequence;
                            bridge.route(&app, envelope);
                        }
                        // A full batch means more is waiting: fetch it straight away.
                        if count >= POLL_LIMIT {
                            0
                        } else if count > 0 {
                            25
                        } else {
                            100
                        }
                    }
                    Err(_) => {
                        poller = None;
                        synced_stop_on_exit = None;
                        bridge.disconnected();
                        let _ = app.emit(SERVICE_EVENT, serde_json::json!({"connected": false}));
                        0
                    }
                };
                if pause > 0 {
                    std::thread::sleep(Duration::from_millis(pause));
                }
            }
        });
    }
}
/// Shut down the service without the bridge: an older protocol or build is retired with
/// its running work stopped, a current one is sent `Shutdown`. Never starts a service.
fn shutdown_directly() -> Result<(), String> {
    let dir = session::runtime_dir().map_err(|e| e.to_string())?;
    if session::retire_outdated(&dir, true)
        .map_err(|e| e.to_string())?
        .is_some()
        || session::retire_outdated_build(&dir, &helper(), true).map_err(|e| e.to_string())?
    {
        return Ok(());
    }
    session::Client::connect(&dir)
        .and_then(|mut client| {
            client.call::<serde_json::Value>(Request::Shutdown { stop_running: true })
        })
        .map(|_| ())
        .map_err(|e| e.to_string())
}
/// Tell a running service directly without starting a new one. If no service endpoint
/// exists, there is nothing running to stop sessions on exit.
fn owner_directly(request: Request) -> Result<(), String> {
    let dir = session::runtime_dir().map_err(|e| e.to_string())?;
    if !dir.join("endpoint.json").exists() {
        return Ok(());
    }
    session::Client::connect(&dir)
        .and_then(|mut client| client.call::<serde_json::Value>(request))
        .map(|_| ())
        .map_err(|e| e.to_string())
}
pub(crate) fn helper() -> PathBuf {
    std::env::current_exe()
        .unwrap_or_default()
        .with_file_name(if cfg!(windows) {
            "patchbay-sessiond.exe"
        } else {
            "patchbay-sessiond"
        })
}
pub fn metadata(
    project_id: &str,
    project: &patchbay_core::Project,
    component: &str,
    terminal: &patchbay_core::TerminalSpec,
) -> Metadata {
    // A linked preset's current command and adapter, as the launch builders use. When the
    // config can't be read the builder reports it; the record keeps the stored terminal.
    let terminal =
        &patchbay_core::config::resolve_terminal(terminal).unwrap_or_else(|_| terminal.clone());
    Metadata {
        device: terminal.device.clone(),
        project_id: project_id.into(),
        project_name: project.name.clone(),
        project_root: project.root.clone(),
        component_id: component.into(),
        terminal_id: terminal.id.clone(),
        task: None,
        task_title: None,
        name: terminal.name.clone(),
        kind: terminal.kind,
        // The rule Chat and Auto use to tell a preset's provider, so one they recognize as a
        // supported provider is also launched with that provider's reporter.
        adapter: patchbay_core::context::agent_provider(terminal),
        conversation_id: None,
        conversation_pinned: false,
        extension_id: None,
        command_id: None,
        key: None,
        declared: None,
        fix_selection: None,
        branch: None,
        lane: None,
        command: terminal.command.clone(),
        model: patchbay_core::session::launched_model(terminal),
    }
}

impl patchbay_core::tasks::TaskSessions for Bridge {
    fn end_task(&self, task: &str, forget: bool) -> anyhow::Result<()> {
        self.call::<serde_json::Value>(Request::EndTask {
            task: task.into(),
            forget,
        })
        .map(drop)
        .map_err(anyhow::Error::msg)
    }
}

#[cfg(test)]
mod retirement_tests {
    use super::*;

    #[test]
    fn records_take_the_provider_chat_and_auto_infer() {
        let project: patchbay_core::Project = serde_json::from_value(serde_json::json!({
            "name": "p", "components": [], "links": []
        }))
        .unwrap();
        let terminal = |command: &str, adapter: Option<&str>| -> patchbay_core::TerminalSpec {
            serde_json::from_value(serde_json::json!({
                "id": "agent", "name": "Agent", "command": command, "kind": "agent",
                "adapter": adapter,
            }))
            .unwrap()
        };
        use patchbay_core::adapters::Adapter;
        for (command, adapter, expected) in [
            ("claude", None, Some(Adapter::Claude)),
            ("FOO=1 claude --model opus", None, Some(Adapter::Claude)),
            ("env FOO=1 codex", None, Some(Adapter::Codex)),
            ("echo codex", None, None),
            ("my-agent", Some("codex"), Some(Adapter::Codex)),
            ("agy --mode plan", None, Some(Adapter::Antigravity)),
            ("my-agent", Some("antigravity"), Some(Adapter::Antigravity)),
            ("muse --model muse-spark-1.3", None, Some(Adapter::Muse)),
            ("my-agent", Some("muse"), Some(Adapter::Muse)),
            ("opencode --model pb-lan/m", None, None),
            (
                "PATCHBAY_LOCAL_MODEL=lan PATCHBAY_OPENCODE_URL=http://h/v1 opencode --model pb-lan/m",
                None,
                Some(Adapter::OpenCode),
            ),
        ] {
            let spec = terminal(command, adapter);
            let recorded = metadata("p", &project, "c", &spec).adapter;
            assert_eq!(recorded, expected, "{command}");
            assert_eq!(recorded, patchbay_core::context::agent_provider(&spec));
        }
    }

    #[test]
    fn only_a_lost_reply_is_recovered_and_an_unconfirmed_one_stays_uncertain() {
        let ok = |id: &str| Ok::<_, (String, bool)>(id.to_string());
        let (deadline, pause) = (Duration::from_secs(5), Duration::ZERO);
        assert_eq!(
            recovered(ok("s"), deadline, pause, || panic!("listed")),
            ok("s")
        );
        let refused = Err(("refused".to_string(), false));
        assert_eq!(
            recovered(refused.clone(), deadline, pause, || panic!("listed")),
            refused
        );
        let lost = || Err(("lost".to_string(), true));
        // A launch still spawning is listed on a later look.
        let mut looks = 0;
        let found = recovered(lost(), deadline, pause, || {
            looks += 1;
            Ok((looks == 3).then(|| "s".into()))
        });
        assert_eq!((found, looks), (ok("s"), 3));
        // A failed list ends the search at once.
        let mut looks = 0;
        let failed = recovered(lost(), deadline, pause, || {
            looks += 1;
            Err("disconnected".into())
        });
        assert_eq!((failed, looks), (lost(), 1));
        // One that never shows stays uncertain once the deadline passes.
        let start = Instant::now();
        let missing = recovered(
            lost(),
            Duration::from_millis(50),
            Duration::from_millis(10),
            || Ok(None),
        );
        assert_eq!(missing, lost());
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_startup_failure_stays_reported_until_connected() {
        let bridge = Bridge::default();
        let startup = session::StartupFailure {
            message: "History is invalid".into(),
            damage: None,
        };
        bridge.failed(&startup.into());
        let later = bridge.failed(&anyhow::anyhow!("startup lock unavailable"));
        assert_eq!(later["issue"], "startupFailed");
        assert_eq!(later["startup"]["message"], "History is invalid");
        assert_eq!(bridge.status()["startup"], later["startup"]);
        bridge.connected("replacement");
        assert!(bridge.status()["issue"].is_null());
        assert!(bridge.failed(&anyhow::anyhow!("gone"))["startup"].is_null());
    }

    #[test]
    fn duplicate_stops_are_ignored_until_reconnection() {
        let bridge = Bridge::default();
        bridge
            .retire_with(
                |_| {},
                || {
                    // Another webview calls while the first stop is in flight.
                    bridge.retire_with(|_| {}, || panic!("duplicate stop"))?;
                    Ok(true)
                },
            )
            .unwrap();
        assert_eq!(bridge.status()["retirement"]["state"], "reconnecting");
        bridge
            .retire_with(|_| {}, || panic!("stop before reconnect"))
            .unwrap();
        bridge.connected("replacement");
        assert_eq!(bridge.status()["retirement"]["state"], "idle");
        bridge
            .retire_with(|_| {}, || panic!("stop after reconnect"))
            .unwrap();
    }

    #[test]
    fn a_connected_previous_build_can_be_restarted_only_while_outdated() {
        let bridge = Bridge::default();
        bridge.connected("previous");
        // A current service that is connected is never stopped from here.
        bridge
            .retire_with(|_| {}, || panic!("stop a current service"))
            .unwrap();
        bridge.outdated.store(true, Ordering::Release);
        assert_eq!(bridge.status()["outdated"], true);
        // Nothing was left to stop: the button comes back rather than waiting forever.
        bridge.retire_with(|_| {}, || Ok(false)).unwrap();
        assert_eq!(bridge.status()["retirement"]["state"], "idle");
        bridge.retire_with(|_| {}, || Ok(true)).unwrap();
        // The poller has not seen the old service exit yet.
        assert_eq!(bridge.status()["retirement"]["state"], "reconnecting");
        bridge.connected("replacement");
        assert_eq!(bridge.status()["retirement"]["state"], "idle");
        assert_eq!(bridge.status()["outdated"], false);
    }

    #[test]
    fn failed_stop_can_retry_and_early_reconnect_clears_stopping() {
        let bridge = Bridge::default();
        assert!(
            bridge
                .retire_with(|_| {}, || Err("failure".into()))
                .is_err()
        );
        assert_eq!(bridge.status()["retirement"]["state"], "idle");
        assert_eq!(bridge.status()["retirement"]["error"], "failure");
        bridge
            .retire_with(
                |_| {},
                || {
                    bridge.connected("replacement");
                    Ok(true)
                },
            )
            .unwrap();
        assert_eq!(bridge.status()["retirement"]["state"], "idle");
        assert!(bridge.status()["retirement"]["error"].is_null());
    }
}
