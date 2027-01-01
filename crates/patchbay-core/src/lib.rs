//! Patchbay core: the component map model, project detection, terminal sessions,
//! agent context and terminal presets. Has no UI dependency so it can be driven
//! by the desktop app, the CLI, or a future server.

// Tests spawn helpers directly; shipped code uses `process::background_command`.
#![cfg_attr(test, allow(clippy::disallowed_methods))]

pub mod access;
pub mod actions;
pub mod agent_context;
pub mod attachments;
pub mod branches;
pub mod build;
pub mod chat_history;
mod codex;
mod codex_config;
pub mod commit;
pub mod config;
pub mod container_runtime;
pub mod context;
pub mod detect;
pub mod devices;
pub mod events;
pub mod extensions;
pub mod files;
pub mod fix;
pub mod git;
pub mod link_proposals;
pub mod local_models;
pub mod maintenance;
pub mod merges;
pub mod model;
pub mod navigation;
pub mod net;
pub mod opencode;
pub mod orchestration;
pub mod planning;
pub mod plans;
pub mod policy;
pub mod process;
pub mod profiles;
pub mod proposals;
pub mod provider_auth;
pub mod pty;
pub mod recovery;
pub mod remote;
pub mod reviews;
pub mod secrets;
pub mod settings_bundle;
pub mod status;
pub mod stories;
pub mod tasks;
pub mod updates;
pub mod usage;
pub mod watch;

pub use events::{EventSink, TerminalEvent};
pub use model::{Component, ComponentKind, Link, Project, TerminalKind, TerminalSpec};

pub mod adapters;
pub mod agent_bridge;
pub mod agent_commands;
pub mod agent_hooks;
pub mod agent_models;
pub mod agent_questions;
pub mod auto_setup;
pub mod session;
pub mod stack_proposals;
mod submissions;
pub mod validation_proposals;
pub mod workspace;

pub mod worktree_setup;
