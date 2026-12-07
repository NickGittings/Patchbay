use crate::status::SessionStatus;
use serde::{Deserialize, Serialize};

/// Structured terminal events. Every consumer (UI, CLI, future audit log) sees the same stream.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
// Status is the common event and is cloned into the bounded event ring, so it stays inline.
#[allow(clippy::large_enum_variant)]
pub enum TerminalEvent {
    Started {
        #[serde(default)]
        chat_startup: Option<crate::status::ChatStartup>,
        session_id: String,
        generation: u64,
        /// Unix milliseconds.
        started_ms: u64,
        /// Why an agent's briefing wasn't injected normally, if it wasn't.
        notice: Option<String>,
    },
    Output {
        session_id: String,
        generation: u64,
        seq: u64,
        data: Vec<u8>,
    },
    Exited {
        session_id: String,
        generation: u64,
        exit_code: i32,
        /// Unix milliseconds.
        exited_ms: u64,
    },
    Reply {
        session_id: String,
        generation: u64,
        /// The sequence of the reply this run accepted before this one, `None` for its first.
        previous: Option<u64>,
        reply: crate::status::Reply,
    },
    Activity {
        session_id: String,
        generation: u64,
        activity: crate::status::Activity,
    },
    /// A turn's tool counts, failures or plan changed (see [`crate::status::TurnProgress`]).
    Progress {
        session_id: String,
        generation: u64,
        progress: crate::status::TurnProgress,
    },
    /// What a running session is doing changed (see [`SessionStatus`]).
    Status {
        #[serde(default)]
        chat_startup: Option<crate::status::ChatStartup>,
        session_id: String,
        generation: u64,
        status: SessionStatus,
    },
}

impl TerminalEvent {
    #[must_use]
    pub fn session_id(&self) -> &str {
        match self {
            Self::Started { session_id, .. }
            | Self::Output { session_id, .. }
            | Self::Exited { session_id, .. }
            | Self::Status { session_id, .. }
            | Self::Activity { session_id, .. }
            | Self::Progress { session_id, .. }
            | Self::Reply { session_id, .. } => session_id,
        }
    }
}

pub trait EventSink: Send + Sync {
    fn emit(&self, event: TerminalEvent);
}
