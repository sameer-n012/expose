//! Commands for import with copy or move.
//!
//! The logic is in [`crate::import_job`]. The import in place is
//! [`super::catalog::import_folder`].

use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};

use super::run_blocking;
use crate::error::CommandError;
use crate::export::JobId;
use crate::import_job::{self, ImportEvent, ImportManager};
use crate::state::CatalogState;

/// Checks an import request, starts the job, and returns the job id at
/// once. The job sends its events to `on_event`.
///
/// # Errors
///
/// No events are sent after an error.
///
/// - `invalidInput`: a value of the request is not valid, a folder does not
///   exist, the destination is the source or is in it, or another import
///   job runs.
/// - `unavailable`: the catalog did not open.
/// - `internal`: the import worker is not available.
#[tauri::command]
pub async fn import_start<R: Runtime>(
    app: AppHandle<R>,
    request: serde_json::Value,
    on_event: Channel<ImportEvent>,
) -> Result<JobId, CommandError> {
    let request = import_job::request::parse(request)?;
    run_blocking(move || {
        // The worker needs this state. `setup` adds it one time and it
        // stays, so the job finds it too.
        app.try_state::<CatalogState>()
            .ok_or_else(|| CommandError::internal("the catalog state is not registered"))?
            .ensure_available()?;
        let plan = import_job::request::validate(&request)?;
        let worker_app = app.clone();
        let manager = app
            .try_state::<ImportManager>()
            .ok_or_else(|| CommandError::internal("the import worker is not available"))?;
        manager.submit(move |control| {
            let mut emit = |event: ImportEvent| {
                if let Err(error) = on_event.send(event) {
                    // The window can close while a job runs. The job
                    // continues, as the export does.
                    tracing::warn!(job = control.id(), %error, "cannot send an import event");
                }
            };
            let catalog = worker_app.state::<CatalogState>();
            import_job::run(&plan, control, catalog.inner(), &mut emit);
        })
    })
    .await
}

/// Requests a cancel of an import job. The job stops between two files or
/// during a copy, and then sends `finished` with `cancelled: true`. Files
/// that are complete stay.
///
/// # Errors
///
/// `notFound` if the job is not known or is finished.
#[tauri::command]
#[allow(
    clippy::needless_pass_by_value,
    reason = "Tauri passes the application handle by value"
)]
pub fn import_cancel<R: Runtime>(app: AppHandle<R>, job_id: JobId) -> Result<(), CommandError> {
    app.try_state::<ImportManager>()
        .ok_or_else(|| CommandError::internal("the import worker is not available"))?
        .cancel(job_id)
}
