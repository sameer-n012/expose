//! Import with copy or move (ADR 0038).
//!
//! # Flow
//!
//! [`request::validate`] checks the folders. [`ImportManager`] runs one job
//! at a time on its own thread. The job scans the source folder first, and
//! then does these steps for each file:
//!
//! 1. Move only: skip the file if the catalog knows it.
//! 2. Find the date folder ([`layout`]) and a free name.
//! 3. Copy the file to a hidden temporary name, flush it, read it back, and
//!    compare it with the source.
//! 4. Give the copy its final name. This never replaces a file.
//! 5. Add the photo to the catalog.
//! 6. Move only: remove the source file, if all steps succeeded and the
//!    source did not change.
//!
//! # Removal of files
//!
//! Only two places remove a file:
//!
//! - `files::OwnFile` removes a file that the job made and did not
//!   complete.
//! - `job::Importer::remove_source` removes a source file after a move. Its
//!   documentation has the conditions.
//!
//! The job never removes a folder.

mod catalog;
mod files;
mod job;
pub mod layout;
pub mod request;

#[cfg(test)]
mod tests;

pub use job::{ImportEvent, JobIssue, MAX_ISSUES};
pub use request::{ImportMode, ImportPlan, ImportRequest};

use crate::error::CommandError;
use crate::export::{ExportManager, JobControl, JobId};
use crate::state::CatalogState;

/// The worker thread of the import jobs (Tauri managed state). It uses the
/// queue of the export, but it refuses a job while another job runs.
#[derive(Debug)]
pub struct ImportManager(ExportManager);

impl ImportManager {
    /// Starts the worker thread.
    ///
    /// # Errors
    ///
    /// Returns the error of the operating system if the thread cannot
    /// start.
    pub fn start() -> std::io::Result<Self> {
        ExportManager::start_kind("import").map(Self)
    }

    /// Starts a job and returns its id.
    ///
    /// # Errors
    ///
    /// - `InvalidInput` if an import job runs already.
    /// - `Internal` if the worker thread stopped.
    pub fn submit(
        &self,
        task: impl FnOnce(&JobControl) + Send + 'static,
    ) -> Result<JobId, CommandError> {
        self.0.submit_exclusive(Box::new(task))
    }

    /// Requests a cancel. The job stops between two files or during a copy.
    ///
    /// # Errors
    ///
    /// `NotFound` if the job is not known or is finished.
    pub fn cancel(&self, id: JobId) -> Result<(), CommandError> {
        self.0.cancel(id)
    }
}

/// Runs one import job with the catalog and the file system of the
/// application. Sends `finished` exactly one time.
pub fn run(
    plan: &ImportPlan,
    control: &JobControl,
    catalog: &CatalogState,
    emit: &mut dyn FnMut(ImportEvent),
) {
    job::run_job(plan, control, catalog, &files::NativeOps, emit);
}
