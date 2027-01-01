//! The import of the files of one job, and the events of the job.

use std::collections::{HashMap, HashSet};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};

use expose_catalog::{AddOutcome, ImageInfo, NewPhoto, PhotoId};
use serde::Serialize;

use super::catalog::{ImportCatalog, KnownFiles};
use super::files::{
    Fault, FileOps, FileStamp, FileWork, OwnFile, Published, PublishedFile, ScannedFile,
    list_names, scan, stored_name,
};
use super::layout::{name_key, numbered_name};
use super::request::{ImportMode, ImportPlan};
use crate::capture::read_image_info;
use crate::error::{CommandError, ErrorKind};
use crate::export::{JobControl, JobId};

/// The maximum number of issues in the `finished` event.
pub const MAX_ISSUES: usize = 200;

/// The number of names that the job tries for one file.
const MAX_NAME_NUMBER: u32 = 10_000;

/// A problem with one file or folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobIssue {
    /// The path of the file or folder. This is text, because a path that is
    /// not valid UTF-8 cannot be JSON.
    pub path: String,
    /// The text for the user.
    pub message: String,
}

/// An event of an import job. The UI receives it as JSON with a `kind`
/// field (camelCase).
///
/// The order is: `started`, then one `progress` for each file, then one
/// `finished`. `finished` is always the last event. If the scan fails or is
/// cancelled, `finished` is the only event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ImportEvent {
    /// The scan is complete.
    Started {
        /// The job.
        job_id: JobId,
        /// The number of supported files.
        total: u32,
    },
    /// The job is done with one file (also if the file failed).
    Progress {
        /// The job.
        job_id: JobId,
        /// The number of files that are done.
        done: u32,
        /// The number of supported files.
        total: u32,
        /// The name of the source file.
        file_name: String,
    },
    /// The job stopped. This is the last event.
    Finished {
        /// The job.
        job_id: JobId,
        /// The number of photos that were added to the catalog.
        imported: u32,
        /// The number of files that were not added, because the catalog
        /// knows them.
        skipped: u32,
        /// The number of files with an error.
        failed: u32,
        /// The number of source files that were removed.
        moved: u32,
        /// `true` if a cancel stopped the job before all files.
        cancelled: bool,
        /// The destination folder.
        destination: String,
        /// The first [`MAX_ISSUES`] problems.
        issues: Vec<JobIssue>,
        /// The number of all problems.
        issue_count: u32,
    },
}

/// The counts and the issues of a job.
#[derive(Debug, Default)]
struct Tally {
    imported: u32,
    skipped: u32,
    failed: u32,
    moved: u32,
    cancelled: bool,
    issues: Vec<JobIssue>,
    issue_count: u32,
}

impl Tally {
    fn issue(&mut self, path: &Path, message: impl Into<String>) {
        let message = message.into();
        tracing::warn!(path = %path.display(), %message, "import problem");
        self.issue_count = self.issue_count.saturating_add(1);
        if self.issues.len() < MAX_ISSUES {
            self.issues.push(JobIssue {
                path: path.to_string_lossy().into_owned(),
                message,
            });
        }
    }
}

/// Runs one job and sends its events to `emit`. Sends `finished` exactly
/// one time, also after a panic in the job.
///
/// The function calls [`JobControl::retire`] before it sends `finished`, so
/// that the UI can start the next job immediately.
pub(super) fn run_job(
    plan: &ImportPlan,
    control: &JobControl,
    catalog: &dyn ImportCatalog,
    ops: &dyn FileOps,
    emit: &mut dyn FnMut(ImportEvent),
) {
    let job_id = control.id();
    let mut tally = Tally::default();
    let result = catch_unwind(AssertUnwindSafe(|| {
        import_all(plan, control, catalog, ops, emit, &mut tally)
    }));
    match result {
        Ok(Ok(())) => {}
        Ok(Err(Fault::Cancelled)) => tally.cancelled = true,
        Ok(Err(Fault::Stop(message) | Fault::File(message))) => tally.issue(&plan.source, message),
        Err(_) => tally.issue(
            &plan.source,
            "the import stopped because of an internal error (a panic); see the log",
        ),
    }
    control.retire();
    tracing::info!(
        job = job_id,
        imported = tally.imported,
        skipped = tally.skipped,
        failed = tally.failed,
        moved = tally.moved,
        cancelled = tally.cancelled,
        issues = tally.issue_count,
        "import job finished"
    );
    emit(ImportEvent::Finished {
        job_id,
        imported: tally.imported,
        skipped: tally.skipped,
        failed: tally.failed,
        moved: tally.moved,
        cancelled: tally.cancelled,
        destination: plan.destination.to_string_lossy().into_owned(),
        issues: tally.issues,
        issue_count: tally.issue_count,
    });
}

/// Scans the source and imports the files one after the other.
fn import_all(
    plan: &ImportPlan,
    control: &JobControl,
    catalog: &dyn ImportCatalog,
    ops: &dyn FileOps,
    emit: &mut dyn FnMut(ImportEvent),
    tally: &mut Tally,
) -> Result<(), Fault> {
    let job_id = control.id();
    let cancelled = || control.is_cancelled();
    if cancelled() {
        return Err(Fault::Cancelled);
    }
    let found = scan(&plan.source, plan.recursive, &cancelled)?;
    for issue in found.issues {
        tally.issue(&issue.path, issue.message);
    }
    let total = u32::try_from(found.files.len())
        .map_err(|_| Fault::Stop("the source folder has too many files".into()))?;
    emit(ImportEvent::Started { job_id, total });

    let known = match plan.mode {
        ImportMode::Copy => None,
        ImportMode::Move => Some(KnownFiles::load(catalog, &cancelled)?),
    };
    let mut importer = Importer {
        work: FileWork::new(plan, ops, &cancelled),
        catalog,
        known,
        names: HashMap::new(),
    };
    for (done, file) in (1_u32..).zip(&found.files) {
        if cancelled() {
            return Err(Fault::Cancelled);
        }
        let counted = (tally.imported, tally.skipped);
        let result = catch_unwind(AssertUnwindSafe(|| importer.import_file(file, tally)))
            .unwrap_or_else(|_| {
                Err(Fault::File(
                    "an internal error occurred (a panic); see the log".into(),
                ))
            });
        let mut stop = false;
        match result {
            Ok(()) => {}
            Err(Fault::Cancelled) => return Err(Fault::Cancelled),
            Err(fault) => {
                // A file that is in the catalog already has its count.
                if counted == (tally.imported, tally.skipped) {
                    tally.failed += 1;
                }
                let message = match fault {
                    Fault::Stop(message) => {
                        stop = true;
                        format!(
                            "{message}. The import stopped; {} more files were not imported",
                            total - done
                        )
                    }
                    Fault::File(message) => message,
                    Fault::Cancelled => String::new(),
                };
                tally.issue(&file.path, message);
            }
        }
        emit(ImportEvent::Progress {
            job_id,
            done,
            total,
            file_name: file.name.clone(),
        });
        if stop {
            break;
        }
    }
    Ok(())
}

/// The names that are used in one destination folder.
#[derive(Debug)]
struct FolderNames {
    /// The entries on the disk, by [`name_key`]. A volume that uses letter
    /// case can have more than one entry for a key.
    disk: HashMap<String, Vec<String>>,
    /// The keys of the photos that the catalog has in the folder. The file
    /// of such a photo can be missing. Its name is not free: the new file
    /// would get the edits and labels of the missing photo.
    catalog: HashSet<String>,
}

impl FolderNames {
    fn add(&mut self, name: String) {
        let names = self.disk.entry(name_key(&name)).or_default();
        if !names.contains(&name) {
            names.push(name);
        }
    }
}

/// The file at the destination for one source file.
enum Placed {
    /// This job made the file and checked it.
    New(PathBuf, PublishedFile),
    /// The file was there, with the same bytes.
    Existing(PathBuf, FileStamp),
}

struct Importer<'a> {
    work: FileWork<'a>,
    catalog: &'a dyn ImportCatalog,
    /// The files of the catalog. `Some` only in the Move mode.
    known: Option<KnownFiles>,
    names: HashMap<PathBuf, FolderNames>,
}

impl Importer<'_> {
    /// Imports one file. An `Err` means that the photo is not in the
    /// catalog and that the source file is in place. Problems after the
    /// catalog row is written are issues in `tally`.
    fn import_file(&mut self, file: &ScannedFile, tally: &mut Tally) -> Result<(), Fault> {
        // The catalog does not accept this name. Find this before the copy.
        if file.name.contains('\\') {
            return Err(Fault::File(
                "the file name contains a path separator (\\)".into(),
            ));
        }
        if self.is_known_source(file).map_err(|e| catalog_fault(&e))? {
            tally.skipped += 1;
            tally.issue(
                &file.path,
                "the catalog already has this file, so the file was not moved",
            );
            return Ok(());
        }
        self.work.check_source(&file.path, &file.stamp)?;

        let (info, info_error) = match read_image_info(&file.path) {
            Ok(info) => (info, None),
            Err(message) => (ImageInfo::default(), Some(message)),
        };
        let date_ms = info
            .capture_time_ms
            .or_else(|| file.stamp.modified_ms())
            .ok_or_else(|| Fault::File("the modification time is out of range".into()))?;
        let relative = self.work.plan.layout.folder(date_ms);
        let (folder, folder_doubt) = self.work.make_folder(&relative)?;
        let placed = self.place(file, &folder)?;

        let (path, stamp) = match &placed {
            Placed::New(path, published) => (path, &published.stamp),
            Placed::Existing(path, stamp) => (path, stamp),
        };
        let outcome = self.add_photo(&folder, path, stamp)?;
        let (AddOutcome::Added(id) | AddOutcome::AlreadyKnown(id)) = outcome;
        if let AddOutcome::Added(id) = outcome {
            tally.imported += 1;
            if let Some(message) = info_error {
                tally.issue(path, message);
            }
            if let Err(error) = self.catalog.set_info(id, info) {
                tally.issue(path, format!("cannot store the image information: {error}"));
            }
        } else {
            tally.skipped += 1;
        }

        match placed {
            Placed::New(path, mut published) => {
                published.doubts.extend(folder_doubt);
                let safe = published.doubts.is_empty();
                for doubt in published.doubts {
                    tally.issue(&path, doubt);
                }
                if self.known.is_none() {
                    return Ok(());
                }
                let removed = if safe {
                    self.remove_source(file, &path, &published.stamp, id)
                } else {
                    Err("the copy is possibly not safe on the disk".into())
                };
                match removed {
                    Ok(()) => tally.moved += 1,
                    Err(reason) => tally.issue(
                        &file.path,
                        format!("the photo was copied, but the source file stays: {reason}"),
                    ),
                }
            }
            Placed::Existing(path, _) => {
                if self.known.is_some() {
                    tally.issue(
                        &file.path,
                        format!(
                            "the same file is already at {}, so the source file stays",
                            path.display()
                        ),
                    );
                }
            }
        }
        Ok(())
    }

    /// Puts the file into `folder` with a free name, or finds the same file
    /// there.
    fn place(&mut self, file: &ScannedFile, folder: &Path) -> Result<Placed, Fault> {
        if !self.names.contains_key(folder) {
            let names = self.load_names(folder)?;
            self.names.insert(folder.to_path_buf(), names);
        }
        let Some(names) = self.names.get_mut(folder) else {
            return Err(Fault::File("the names of the folder are missing".into()));
        };
        // The copy is made one time, when the first free name is found.
        let mut temp: Option<OwnFile> = None;
        for number in 1..=MAX_NAME_NUMBER {
            let name = numbered_name(&file.name, number);
            let key = name_key(&name);
            if let Some(entries) = names.disk.get(&key) {
                for entry in entries {
                    let path = folder.join(entry);
                    if let Some(stamp) = self.work.same_content(&file.path, &file.stamp, &path)? {
                        return Ok(Placed::Existing(path, stamp));
                    }
                }
                continue;
            }
            if names.catalog.contains(&key) {
                continue;
            }
            let copy = match &mut temp {
                Some(copy) => copy,
                None => temp.insert(self.work.copy_to_temp(&file.path, &file.stamp, folder)?),
            };
            let target = folder.join(&name);
            match self.work.publish(&file.path, &file.stamp, copy, &target)? {
                Published::Done(published) => {
                    names.add(name);
                    return Ok(Placed::New(target, published));
                }
                // The name is not in the list: a different program made the
                // file now, or the volume sees a different Unicode form of
                // the name as equal.
                Published::NameTaken => {
                    let path = folder.join(stored_name(folder, &name).unwrap_or(name));
                    if let Some(stamp) = self.work.same_content(&file.path, &file.stamp, &path)? {
                        return Ok(Placed::Existing(path, stamp));
                    }
                }
            }
        }
        Err(Fault::File(format!(
            "no free name for {} in {}",
            file.name,
            folder.display()
        )))
    }

    fn load_names(&self, folder: &Path) -> Result<FolderNames, Fault> {
        let catalog = self
            .catalog
            .names_in(folder)
            .map_err(|error| catalog_fault(&error))?;
        let mut names = FolderNames {
            disk: HashMap::new(),
            catalog: catalog.iter().map(|name| name_key(name)).collect(),
        };
        let entries = list_names(folder)
            .map_err(|error| self.work.target_fault("cannot list", folder, &error))?;
        for entry in entries {
            names.add(entry);
        }
        Ok(names)
    }

    fn add_photo(
        &self,
        folder: &Path,
        path: &Path,
        stamp: &FileStamp,
    ) -> Result<AddOutcome, Fault> {
        let (Some(file_name), Some(file_modified_ms)) = (
            path.file_name().and_then(|name| name.to_str()),
            stamp.modified_ms(),
        ) else {
            return Err(Fault::File(format!(
                "the catalog cannot store the name or the time of {}",
                path.display()
            )));
        };
        let photo = NewPhoto {
            file_name: file_name.to_owned(),
            file_size: stamp.size,
            file_modified_ms,
        };
        self.catalog.add(folder, photo).map_err(|error| {
            let message = format!(
                "the file {} is complete, but it is not in the catalog: {error}",
                path.display()
            );
            catalog_fault(&CommandError::new(error.kind, message))
        })
    }

    /// Returns `true` if the job is a move and the catalog knows the source
    /// file, by its path or by its identity.
    fn is_known_source(&mut self, file: &ScannedFile) -> Result<bool, CommandError> {
        let Some(known) = &mut self.known else {
            return Ok(false);
        };
        known.refresh(self.catalog)?;
        if known.contains(&file.stamp.identity) || self.catalog.is_known(&file.path)? {
            return Ok(true);
        }
        match file.path.canonicalize() {
            Ok(real) => self.catalog.is_known(&real),
            // The source is gone or not readable. The next step of the
            // caller reads it again and reports this.
            Err(_) => Ok(false),
        }
    }

    /// Removes a source file after a move. This is the only place that
    /// removes a source file.
    ///
    /// The caller made `target` in this call (it is not a file that was
    /// there before), compared its bytes with the source, and flushed the
    /// file and its folders without an error. This function does all the
    /// other checks again, immediately before the removal:
    ///
    /// - The catalog has `target` as photo `id`.
    /// - The catalog does not know the source file.
    /// - `target` is a regular file and did not change after the check.
    /// - The source is a regular file, is the file of the scan, and did not
    ///   change (identity, size, and modification time).
    /// - The source and `target` are not the same file.
    ///
    /// Returns the reason if the file stays.
    fn remove_source(
        &mut self,
        file: &ScannedFile,
        target: &Path,
        copy: &FileStamp,
        id: PhotoId,
    ) -> Result<(), String> {
        let text = |error: CommandError| format!("cannot check the catalog: {error}");
        if self.catalog.find_photo(target).map_err(text)? != Some(id) {
            return Err("the copy is not in the catalog".into());
        }
        if self.is_known_source(file).map_err(text)? {
            return Err("the catalog already has the source file".into());
        }
        let target_now = FileStamp::read(target)
            .map_err(|error| format!("cannot check the copy {}: {error}", target.display()))?;
        if target_now != *copy {
            return Err(format!("the copy {} changed", target.display()));
        }
        let source_now = FileStamp::read(&file.path)
            .map_err(|error| format!("cannot check the source file: {error}"))?;
        if source_now != file.stamp {
            return Err("the source file changed during the import".into());
        }
        if source_now.identity == target_now.identity {
            return Err("the source file and the copy are the same file".into());
        }
        self.work
            .ops
            .remove_source(&file.path)
            .map_err(|error| format!("cannot remove the source file: {error}"))
    }
}

/// A database failure also affects all other files, so it stops the job.
fn catalog_fault(error: &CommandError) -> Fault {
    match error.kind {
        ErrorKind::Database | ErrorKind::Internal | ErrorKind::Unavailable => {
            Fault::Stop(error.message.clone())
        }
        _ => Fault::File(error.message.clone()),
    }
}
