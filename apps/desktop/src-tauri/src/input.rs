use patchbay_core::session::Request;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};
pub const INPUT_EVENT: &str = "patchbay://terminal-input";
const AUTHORITY: &str = "Viewer does not have terminal authority";
const FULL: &str = "Terminal input queue is full. Input was dropped.";
type SendInput = dyn Fn(Request, &str) -> Result<(), (String, bool)> + Send + Sync;
type Report = dyn Fn(&str, &str, String, bool) + Send + Sync;
#[derive(Default)]
struct Queue {
    items: VecDeque<Request>,
    bytes: usize,
}
#[derive(Default)]
pub struct Input {
    queues: Mutex<HashMap<String, Queue>>,
    wake: Condvar,
}
impl Input {
    pub fn clear(&self) {
        self.queues.lock().unwrap().clear();
        self.wake.notify_all();
    }
    pub fn push(
        self: &Arc<Self>,
        request: Request,
        instance: String,
        send: Arc<SendInput>,
        report: Arc<Report>,
    ) -> Result<(), String> {
        let (id, size, resize) = match &request {
            Request::Write { id, data, .. } => (id.clone(), data.len(), false),
            Request::Resize { id, .. } => (id.clone(), 0, true),
            _ => unreachable!(),
        };
        let mut queues = self.queues.lock().unwrap();
        let new = !queues.contains_key(&id);
        let q = queues.entry(id.clone()).or_default();
        if resize && matches!(q.items.back(), Some(Request::Resize { .. })) {
            q.items.pop_back();
        }
        if q.items.len() >= 256 || q.bytes + size > 1024 * 1024 {
            if resize {
                return Ok(());
            }
            q.items.clear();
            q.bytes = 0;
            if new {
                queues.remove(&id);
            }
            return Err(FULL.into());
        }
        q.items.push_back(request);
        q.bytes += size;
        if new {
            let input = self.clone();
            std::thread::spawn(move || input.work(&id, &instance, &send, &report));
        }
        self.wake.notify_all();
        Ok(())
    }
    fn work(&self, id: &str, instance: &str, send: &Arc<SendInput>, report: &Arc<Report>) {
        loop {
            let queues = self.queues.lock().unwrap();
            let (mut queues, _) = self
                .wake
                .wait_timeout_while(queues, Duration::from_secs(30), |map| {
                    map.get(id).is_some_and(|q| q.items.is_empty())
                })
                .unwrap();
            let Some(q) = queues.get_mut(id) else { return };
            let Some(req) = q.items.pop_front() else {
                queues.remove(id);
                return;
            };
            let viewer = if let Request::Write { viewer, data, .. } = &req {
                q.bytes -= data.len();
                Some(viewer.clone())
            } else {
                None
            };
            drop(queues);
            if let Err((message, uncertain)) = send(req, instance) {
                // Only this window lost the terminal. Input queued by the one that has it stands.
                if !uncertain && message.contains(AUTHORITY) {
                    continue;
                }
                let pending = self.queues.lock().unwrap().remove(id);
                let mut viewers = std::collections::HashSet::new();
                if let Some(v) = viewer {
                    viewers.insert(v);
                }
                for req in pending.into_iter().flat_map(|q| q.items) {
                    if let Request::Write { viewer, .. } = req {
                        viewers.insert(viewer);
                    }
                }
                for v in viewers {
                    report(&v, id, message.clone(), uncertain);
                }
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stalled_input_is_isolated_and_uncertain_keys_are_discarded() {
        let input = Arc::new(Input::default());
        let (tx, rx) = std::sync::mpsc::channel();
        let (unlock, wait) = std::sync::mpsc::channel();
        let wait = Mutex::new(wait);
        let send: Arc<SendInput> = Arc::new(move |request, _| {
            let Request::Write { id, data, .. } = request else {
                panic!()
            };
            tx.send(data).unwrap();
            if id == "a" {
                wait.lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
                return Err(("lost".into(), true));
            }
            Ok(())
        });
        let (error, reported) = std::sync::mpsc::channel();
        let report: Arc<Report> =
            Arc::new(move |_, _, _, uncertain| error.send(uncertain).unwrap());
        let push = |id: &str, data: &str| {
            input.push(
                Request::Write {
                    id: id.into(),
                    data: data.into(),
                    viewer: "main".into(),
                },
                "service".into(),
                send.clone(),
                report.clone(),
            )
        };
        let next = || rx.recv_timeout(Duration::from_secs(3)).unwrap();
        push("a", "first").unwrap();
        assert_eq!(next(), "first");
        push("a", "discard").unwrap();
        push("b", "second").unwrap();
        push("b", "third").unwrap();
        assert_eq!(next(), "second");
        assert_eq!(next(), "third");
        assert!(push("c", &"x".repeat(1024 * 1024 + 1)).is_err());
        unlock.send(()).unwrap();
        assert!(reported.recv_timeout(Duration::from_secs(3)).unwrap());
        input.clear();
        assert!(rx.try_recv().is_err());
    }
    #[test]
    fn a_window_without_authority_loses_only_its_own_input() {
        let input = Arc::new(Input::default());
        let (tx, rx) = std::sync::mpsc::channel();
        let (unlock, wait) = std::sync::mpsc::channel::<()>();
        let wait = Mutex::new(wait);
        let send: Arc<SendInput> = Arc::new(move |request, _| {
            let Request::Write { viewer, data, .. } = request else {
                panic!()
            };
            tx.send(data).unwrap();
            if viewer == "popout" {
                let _ = wait.lock().unwrap().recv_timeout(Duration::from_secs(5));
                return Err((AUTHORITY.into(), false));
            }
            Ok(())
        });
        let (error, reported) = std::sync::mpsc::channel();
        let report: Arc<Report> = Arc::new(move |_, _, message, _| error.send(message).unwrap());
        for (viewer, data) in [("popout", "reply"), ("main", "typed"), ("main", "more")] {
            input
                .push(
                    Request::Write {
                        id: "a".into(),
                        data: data.into(),
                        viewer: viewer.into(),
                    },
                    "service".into(),
                    send.clone(),
                    report.clone(),
                )
                .unwrap();
        }
        unlock.send(()).unwrap();
        for expected in ["reply", "typed", "more"] {
            assert_eq!(rx.recv_timeout(Duration::from_secs(3)).unwrap(), expected);
        }
        assert!(reported.try_recv().is_err());
        input.clear();
    }
}
