use patchbay_core::session::Request;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};
pub const INPUT_EVENT: &str = "patchbay://terminal-input";
const AUTHORITY: &str = "Viewer does not have terminal authority";
const FULL: &str = "Terminal input queue is full. Input was dropped.";
const MAX_ITEMS: usize = 256;
const MAX_BYTES: usize = 1024 * 1024;
type SendInput = dyn Fn(Request, &str) -> Result<(), (String, bool)> + Send + Sync;
type Report = dyn Fn(&str, &str, String, bool) + Send + Sync;
#[derive(Default)]
struct Queue {
    items: VecDeque<Request>,
    bytes: usize,
    pending_resizes: VecDeque<Request>,
}
fn resize_viewer(request: &Request) -> Option<&str> {
    match request {
        Request::Resize { viewer, .. } => Some(viewer.as_str()),
        _ => None,
    }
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
            Request::Write { id, data, .. } => (id.clone(), data.len(), None),
            Request::Resize { id, viewer, .. } => (id.clone(), 0, Some(viewer.clone())),
            _ => unreachable!(),
        };
        let mut queues = self.queues.lock().unwrap();
        let new = !queues.contains_key(&id);
        let q = queues.entry(id.clone()).or_default();
        if let Some(viewer) = resize {
            q.pending_resizes
                .retain(|r| resize_viewer(r) != Some(viewer.as_str()));
            if matches!(q.items.back(), Some(Request::Resize { viewer: back, .. }) if *back == viewer)
            {
                q.items.pop_back();
                q.items.push_back(request);
            } else if q.items.len() >= MAX_ITEMS || q.bytes >= MAX_BYTES {
                q.pending_resizes.push_back(request);
            } else {
                q.items.push_back(request);
            }
        } else {
            let empty = q.items.is_empty() && q.bytes == 0;
            if q.items.len() >= MAX_ITEMS || (q.bytes + size > MAX_BYTES && !empty) {
                if new {
                    queues.remove(&id);
                }
                return Err(FULL.into());
            }
            q.items.push_back(request);
            q.bytes += size;
        }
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
                    map.get(id)
                        .is_some_and(|q| q.items.is_empty() && q.pending_resizes.is_empty())
                })
                .unwrap();
            let Some(q) = queues.get_mut(id) else { return };
            let Some(req) = q
                .items
                .pop_front()
                .or_else(|| q.pending_resizes.pop_front())
            else {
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
        let big = "x".repeat(MAX_BYTES + 1);
        push("c", &big).unwrap();
        assert_eq!(next(), big);
        unlock.send(()).unwrap();
        assert!(reported.recv_timeout(Duration::from_secs(3)).unwrap());
        input.clear();
        assert!(rx.try_recv().is_err());
    }
    #[test]
    fn overflow_keeps_accepted_input_allows_one_oversized_paste_and_preserves_latest_resize() {
        let input = Arc::new(Input::default());
        let (tx, rx) = std::sync::mpsc::channel();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (unlock_tx, unlock_rx) = std::sync::mpsc::channel::<()>();
        let unlock_rx = Mutex::new(unlock_rx);
        let send: Arc<SendInput> = Arc::new(move |request, _| {
            if let Request::Write { data, .. } = &request
                && data == "hold"
            {
                ready_tx.send(()).unwrap();
                let _ = unlock_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
            }
            match request {
                Request::Write { viewer, data, .. } => tx.send(format!("{viewer}:{data}")).unwrap(),
                Request::Resize { cols, rows, .. } => {
                    tx.send(format!("resize:{cols}x{rows}")).unwrap()
                }
                _ => panic!(),
            }
            Ok(())
        });
        let report: Arc<Report> = Arc::new(|_, _, _, _| panic!("unexpected report"));
        let write = |id: &str, viewer: &str, data: &str| {
            input.push(
                Request::Write {
                    id: id.into(),
                    data: data.into(),
                    viewer: viewer.into(),
                },
                "service".into(),
                send.clone(),
                report.clone(),
            )
        };
        let resize = |id: &str, cols: u16, rows: u16| {
            input.push(
                Request::Resize {
                    id: id.into(),
                    cols,
                    rows,
                    viewer: "main".into(),
                },
                "service".into(),
                send.clone(),
                report.clone(),
            )
        };
        // Hold each worker on its first write so every later item deterministically queues.
        write("a", "other", "hold").unwrap();
        ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let big = "p".repeat(MAX_BYTES + 1);
        write("a", "main", &big).unwrap();
        assert!(write("a", "main", "rejected-over-bytes").is_err());
        resize("a", 80, 24).unwrap();
        resize("a", 120, 40).unwrap();
        write("b", "other", "hold").unwrap();
        ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        for i in 0..MAX_ITEMS {
            write("b", "other", &format!("k{i}")).unwrap();
        }
        assert!(write("b", "main", "rejected-over-count").is_err());
        resize("b", 100, 30).unwrap();
        unlock_tx.send(()).unwrap();
        unlock_tx.send(()).unwrap();
        let mut seen = Vec::new();
        while let Ok(item) = rx.recv_timeout(Duration::from_millis(500)) {
            seen.push(item);
        }
        assert!(seen.contains(&format!("main:{big}")));
        assert!(!seen.iter().any(|s| s.contains("rejected")));
        assert!(seen.contains(&"resize:120x40".to_string()));
        assert!(seen.contains(&"resize:100x30".to_string()));
        for i in 0..MAX_ITEMS {
            assert!(seen.contains(&format!("other:k{i}")));
        }
        input.clear();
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
    #[test]
    fn newer_resize_after_backpressure_clears_replaces_stale_pending_resize() {
        let input = Arc::new(Input::default());
        let (tx, rx) = std::sync::mpsc::channel();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (unlock_tx, unlock_rx) = std::sync::mpsc::channel::<()>();
        let unlock_rx = Mutex::new(unlock_rx);
        let send: Arc<SendInput> = Arc::new(move |request, _| {
            match request {
                Request::Write { data, .. } => {
                    if data == "hold" {
                        ready_tx.send(()).unwrap();
                        let _ = unlock_rx
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs(5));
                    }
                    tx.send(format!("write:{data}")).unwrap();
                }
                Request::Resize {
                    viewer, cols, rows, ..
                } => {
                    tx.send(format!("resize:{viewer}:{cols}x{rows}")).unwrap();
                }
                _ => panic!(),
            }
            Ok(())
        });
        let report: Arc<Report> = Arc::new(|_, _, _, _| panic!("unexpected report"));
        let write = |data: &str| {
            input.push(
                Request::Write {
                    id: "a".into(),
                    data: data.into(),
                    viewer: "main".into(),
                },
                "service".into(),
                send.clone(),
                report.clone(),
            )
        };
        let resize = |viewer: &str, cols: u16, rows: u16| {
            input.push(
                Request::Resize {
                    id: "a".into(),
                    cols,
                    rows,
                    viewer: viewer.into(),
                },
                "service".into(),
                send.clone(),
                report.clone(),
            )
        };
        write("hold").unwrap();
        ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        for i in 0..MAX_ITEMS {
            write(&format!("k{i}")).unwrap();
        }
        // Full queue stores resize in pending_resizes.
        resize("main", 80, 24).unwrap();
        // Simulate worker draining one item below capacity while still paused.
        {
            let mut queues = input.queues.lock().unwrap();
            let q = queues.get_mut("a").unwrap();
            let popped = q.items.pop_front().unwrap();
            if let Request::Write { data, .. } = popped {
                q.bytes -= data.len();
            }
        }
        // Newer resize goes into q.items and must clear the stale pending resize.
        resize("main", 120, 40).unwrap();
        unlock_tx.send(()).unwrap();
        let mut resizes = Vec::new();
        while let Ok(item) = rx.recv_timeout(Duration::from_millis(500)) {
            if item.starts_with("resize:") {
                resizes.push(item);
            }
        }
        assert_eq!(resizes, vec!["resize:main:120x40"]);
        input.clear();
    }
    #[test]
    fn resizes_from_different_viewers_do_not_overwrite_each_other() {
        let input = Arc::new(Input::default());
        let (tx, rx) = std::sync::mpsc::channel();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (unlock_tx, unlock_rx) = std::sync::mpsc::channel::<()>();
        let unlock_rx = Mutex::new(unlock_rx);
        let send: Arc<SendInput> = Arc::new(move |request, _| {
            match request {
                Request::Write { data, .. } => {
                    if data == "hold" {
                        ready_tx.send(()).unwrap();
                        let _ = unlock_rx
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs(5));
                    }
                }
                Request::Resize {
                    viewer, cols, rows, ..
                } => {
                    tx.send(format!("{viewer}:{cols}x{rows}")).unwrap();
                }
                _ => panic!(),
            }
            Ok(())
        });
        let report: Arc<Report> = Arc::new(|_, _, _, _| panic!("unexpected report"));
        let push = |req: Request| input.push(req, "service".into(), send.clone(), report.clone());
        let resize = |id: &str, viewer: &str, cols: u16, rows: u16| {
            push(Request::Resize {
                id: id.into(),
                cols,
                rows,
                viewer: viewer.into(),
            })
        };
        push(Request::Write {
            id: "a".into(),
            data: "hold".into(),
            viewer: "main".into(),
        })
        .unwrap();
        ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        // Back-to-back resizes from different viewers must both be delivered.
        resize("a", "popout", 120, 40).unwrap();
        resize("a", "main", 80, 24).unwrap();
        // Same viewer at the back still coalesces.
        resize("a", "main", 100, 30).unwrap();
        // Full queue keeps one pending resize per viewer.
        push(Request::Write {
            id: "b".into(),
            data: "hold".into(),
            viewer: "main".into(),
        })
        .unwrap();
        ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        for i in 0..MAX_ITEMS {
            push(Request::Write {
                id: "b".into(),
                data: format!("k{i}"),
                viewer: "main".into(),
            })
            .unwrap();
        }
        resize("b", "popout", 132, 43).unwrap();
        resize("b", "main", 90, 25).unwrap();
        resize("b", "popout", 140, 50).unwrap();
        unlock_tx.send(()).unwrap();
        unlock_tx.send(()).unwrap();
        let mut seen = Vec::new();
        while let Ok(item) = rx.recv_timeout(Duration::from_millis(500)) {
            seen.push(item);
        }
        assert!(seen.contains(&"popout:120x40".to_string()));
        assert!(seen.contains(&"main:100x30".to_string()));
        assert!(!seen.contains(&"main:80x24".to_string()));
        assert!(seen.contains(&"popout:140x50".to_string()));
        assert!(seen.contains(&"main:90x25".to_string()));
        assert!(!seen.contains(&"popout:132x43".to_string()));
        input.clear();
    }
}
