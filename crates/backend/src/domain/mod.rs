//! Core domain layer: configuration, identity, application state, and storage helpers.

pub(crate) mod config;
pub(crate) mod durable_commit;
pub(crate) mod groups;
pub(crate) mod history_window;
pub(crate) mod identity;
pub(crate) mod state;
pub(crate) mod state_store;
pub(crate) mod storage;
pub(crate) mod work_budget;
