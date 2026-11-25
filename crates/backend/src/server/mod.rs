//! Server lifecycle: error types, process boot, diagnostics, and HTTP runtime wiring.

pub(crate) mod boot;
pub(crate) mod browser;
pub(crate) mod diagnostics;
pub(crate) mod embedded;
pub(crate) mod runtime;
mod work_admission;
