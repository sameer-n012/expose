//! The file work of an import job: scan, copy with a check, and the final
//! name. This module does not know the catalog.
//!
//! # Rules
//!
//! - No function here replaces an existing file. Each new file is made
//!   with "create new", and a file gets its final name with a hard link,
//!   which fails if the name exists.
//! - The only code here that removes files is the drop of [`OwnFile`]. It
//!   removes only the file that this job made through the same handle.
//! - The removal of a source file is in [`super::job`].

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use expose_catalog::{ImportIssue, is_supported_file};

use super::request::ImportPlan;
use crate::editor::save::random_u64;

/// The number of bytes between two checks for a cancel.
pub(super) const CHUNK_BYTES: usize = 1 << 20;

/// The number of tries to find a free temporary name.
const TEMP_TRIES: u32 = 16;

/// Identifies a file or folder, independent of its path.
///
/// On Unix this is the device and the inode: links, other letter case, and
/// other path forms give the same identity. On other systems it is the
/// canonical path, which does not find hard links.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct FileIdentity {
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(not(unix))]
    path: PathBuf,
}

impl FileIdentity {
    /// The identity of the file or folder at `path`. Follows links.
    pub(super) fn of(path: &Path) -> io::Result<Self> {
        #[cfg(unix)]
        {
            Ok(Self::from_metadata(&fs::metadata(path)?))
        }
        #[cfg(not(unix))]
        {
            Ok(Self {
                path: path.canonicalize()?,
            })
        }
    }

    #[cfg(unix)]
    fn from_metadata(metadata: &fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
        }
    }
}

/// The state of a regular file. If two stamps of a path are equal, the
/// file did not change (as far as the file system shows).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct FileStamp {
    pub(super) identity: FileIdentity,
    pub(super) size: u64,
    pub(super) modified: SystemTime,
}

impl FileStamp {
    /// Reads the stamp of the file at `path`. Does not follow a link: a
    /// link, a folder, or a device is an error.
    pub(super) fn read(path: &Path) -> io::Result<Self> {
        let metadata = fs::symlink_metadata(path)?;
        if !metadata.is_file() {
            return Err(io::Error::other("the path is not a regular file"));
        }
        Ok(Self {
            #[cfg(unix)]
            identity: FileIdentity::from_metadata(&metadata),
            #[cfg(not(unix))]
            identity: FileIdentity::of(path)?,
            size: metadata.len(),
            modified: metadata.modified()?,
        })
    }

    /// The modification time in Unix milliseconds, or `None` if it does
    /// not fit.
    pub(super) fn modified_ms(&self) -> Option<i64> {
        match self.modified.duration_since(SystemTime::UNIX_EPOCH) {
            Ok(after) => i64::try_from(after.as_millis()).ok(),
            Err(before) => i64::try_from(before.duration().as_millis())
                .ok()
                .map(|ms| -ms),
        }
    }
}

/// The reason why a step did not complete.
#[derive(Debug)]
pub(super) enum Fault {
    /// The UI cancelled the job.
    Cancelled,
    /// The job cannot continue (for example, the disk is full).
    Stop(String),
    /// Only this file failed.
    File(String),
}

/// The file operations that tests replace to cause failures.
pub(super) trait FileOps {
    /// Writes one chunk of a copy.
    fn write(&self, file: &mut File, chunk: &[u8]) -> io::Result<()> {
        file.write_all(chunk)
    }

    /// Is called after a copy is on the disk and before its check.
    fn copied(&self, _source: &Path, _copy: &Path) {}

    /// Gives a file a second name. Must fail if `to` exists.
    fn hard_link(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::hard_link(from, to)
    }

    /// Flushes a folder to the disk.
    fn sync_folder(&self, folder: &Path) -> io::Result<()> {
        sync_folder(folder)
    }

    /// Removes a source file. Only [`super::job`] calls this.
    fn remove_source(&self, path: &Path) -> io::Result<()> {
        fs::remove_file(path)
    }
}

/// The real file operations.
#[derive(Debug)]
pub(super) struct NativeOps;

impl FileOps for NativeOps {}

#[cfg(unix)]
fn sync_folder(folder: &Path) -> io::Result<()> {
    File::open(folder)?.sync_all()
}

/// The standard library cannot flush a folder on this system.
#[cfg(not(unix))]
#[allow(
    clippy::unnecessary_wraps,
    reason = "the signature is the same on all systems"
)]
fn sync_folder(_folder: &Path) -> io::Result<()> {
    Ok(())
}

/// One file of the scan.
#[derive(Debug, Clone)]
pub(super) struct ScannedFile {
    pub(super) path: PathBuf,
    pub(super) name: String,
    pub(super) stamp: FileStamp,
}

/// The result of a scan.
#[derive(Debug, Default)]
pub(super) struct Scan {
    /// The supported files, sorted by path in each folder.
    pub(super) files: Vec<ScannedFile>,
    /// The entries that could not be read.
    pub(super) issues: Vec<ImportIssue>,
}

/// Finds the supported files in `root`. It uses the rules of the import in
/// place (no hidden entries, only supported extensions), but it ignores
/// all links: a move must not remove a link or the target of a link.
pub(super) fn scan(
    root: &Path,
    recursive: bool,
    cancelled: &dyn Fn() -> bool,
) -> Result<Scan, Fault> {
    let mut scan = Scan::default();
    let mut pending = vec![root.to_path_buf()];
    while let Some(folder) = pending.pop() {
        let entries = match fs::read_dir(&folder) {
            Ok(entries) => entries,
            Err(error) if folder == root => {
                return Err(Fault::Stop(format!(
                    "cannot read the source folder: {error}"
                )));
            }
            Err(error) => {
                scan.issue(&folder, format!("cannot read the folder: {error}"));
                continue;
            }
        };
        let mut found = Vec::new();
        for entry in entries {
            if cancelled() {
                return Err(Fault::Cancelled);
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    scan.issue(&folder, format!("cannot read an entry: {error}"));
                    continue;
                }
            };
            let path = entry.path();
            let Ok(name) = entry.file_name().into_string() else {
                scan.issue(&path, "the file name is not valid UTF-8".into());
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            // The type of the entry itself: a link is not a file here.
            match entry.file_type() {
                Ok(kind) if kind.is_dir() && recursive => pending.push(path),
                Ok(kind) if kind.is_file() && is_supported_file(&name) => {
                    match FileStamp::read(&path) {
                        Ok(stamp) => found.push(ScannedFile { path, name, stamp }),
                        Err(error) => scan.issue(&path, format!("cannot read the file: {error}")),
                    }
                }
                Ok(_) => {}
                Err(error) => scan.issue(&path, format!("cannot read the entry: {error}")),
            }
        }
        found.sort_by(|a, b| a.name.cmp(&b.name));
        scan.files.append(&mut found);
    }
    Ok(scan)
}

impl Scan {
    fn issue(&mut self, path: &Path, message: String) {
        self.issues.push(ImportIssue {
            path: path.to_path_buf(),
            message,
        });
    }
}

/// A file that this job made. The drop removes it, except after
/// [`OwnFile::keep`]. Thus an error, a cancel, or a panic leaves no
/// incomplete file.
#[derive(Debug)]
pub(super) struct OwnFile {
    path: PathBuf,
    file: File,
    keep: bool,
}

impl OwnFile {
    /// Makes a new file. Fails with `AlreadyExists` if the name is used.
    fn create(path: PathBuf) -> io::Result<Self> {
        let file = File::options().write(true).create_new(true).open(&path)?;
        Ok(Self {
            path,
            file,
            keep: false,
        })
    }

    /// Makes a hidden temporary file in `folder`. The name does not use
    /// the name of the photo, which can have the maximum length.
    fn create_temp(folder: &Path) -> io::Result<Self> {
        let mut tries = 0;
        loop {
            let name = format!(".expose-import-{:016x}.tmp", random_u64());
            match Self::create(folder.join(name)) {
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    tries += 1;
                    if tries == TEMP_TRIES {
                        return Err(error);
                    }
                }
                result => return result,
            }
        }
    }

    /// Keeps the file at its path.
    fn keep(mut self) {
        self.keep = true;
    }

    /// Returns `true` if the path still has the file of this handle.
    fn is_at_path(&self) -> io::Result<bool> {
        let at_path = fs::symlink_metadata(&self.path)?;
        #[cfg(unix)]
        {
            let own = FileIdentity::from_metadata(&self.file.metadata()?);
            Ok(own == FileIdentity::from_metadata(&at_path))
        }
        // No identity of an open file here. The name was free when this
        // job made the file.
        #[cfg(not(unix))]
        {
            Ok(at_path.is_file())
        }
    }

    fn remove(&mut self) -> io::Result<()> {
        // One try only: a second try could find a file of someone else.
        self.keep = true;
        if self.is_at_path()? {
            fs::remove_file(&self.path)
        } else {
            Err(io::Error::other(
                "a different file is now at the path of this file",
            ))
        }
    }
}

impl Drop for OwnFile {
    fn drop(&mut self) {
        if self.keep {
            return;
        }
        if let Err(error) = self.remove() {
            tracing::warn!(path = %self.path.display(), %error, "cannot remove a temporary file");
        }
    }
}

/// The result of [`FileWork::publish`].
#[derive(Debug)]
pub(super) enum Published {
    /// The file has its final name.
    Done(PublishedFile),
    /// A file with the name exists. Nothing changed.
    NameTaken,
}

/// A checked copy with its final name.
#[derive(Debug)]
pub(super) struct PublishedFile {
    pub(super) stamp: FileStamp,
    /// Problems that do not change the copy, but that must keep the source
    /// file in place (for example, the folder did not flush).
    pub(super) doubts: Vec<String>,
}

/// The file work of one job.
pub(super) struct FileWork<'a> {
    pub(super) plan: &'a ImportPlan,
    pub(super) ops: &'a dyn FileOps,
    pub(super) cancelled: &'a dyn Fn() -> bool,
    /// The folders whose entry in the parent folder is flushed.
    flushed: HashSet<PathBuf>,
}

/// An error of [`FileWork::compare`], with its side.
enum CompareError {
    Cancelled,
    Source(io::Error),
    Other(io::Error),
}

impl<'a> FileWork<'a> {
    pub(super) fn new(
        plan: &'a ImportPlan,
        ops: &'a dyn FileOps,
        cancelled: &'a dyn Fn() -> bool,
    ) -> Self {
        Self {
            plan,
            ops,
            cancelled,
            flushed: HashSet::new(),
        }
    }

    fn check_cancel(&self) -> Result<(), Fault> {
        if (self.cancelled)() {
            return Err(Fault::Cancelled);
        }
        Ok(())
    }

    /// Returns `true` if the destination folder of the request is still at
    /// its path.
    fn has_destination(&self) -> bool {
        FileIdentity::of(&self.plan.destination)
            .is_ok_and(|identity| identity == self.plan.destination_identity)
    }

    /// The fault for an error on the destination side. It stops the job if
    /// all other files will also fail.
    pub(super) fn target_fault(&self, action: &str, path: &Path, error: &io::Error) -> Fault {
        let message = format!("{action} {}: {error}", path.display());
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => {
                Fault::Stop(format!("the destination disk is full: {message}"))
            }
            io::ErrorKind::ReadOnlyFilesystem => {
                Fault::Stop(format!("the destination disk is read-only: {message}"))
            }
            _ if !self.has_destination() => {
                Fault::Stop(format!("the destination folder is gone: {message}"))
            }
            io::ErrorKind::PermissionDenied
                if path.parent() == Some(self.plan.destination.as_path()) =>
            {
                Fault::Stop(format!("the destination folder is not writable: {message}"))
            }
            _ => Fault::File(message),
        }
    }

    /// The fault for an error on the source side.
    pub(super) fn source_fault(&self, path: &Path, error: &io::Error) -> Fault {
        let message = format!("cannot read {}: {error}", path.display());
        let present = FileIdentity::of(&self.plan.source)
            .is_ok_and(|identity| identity == self.plan.source_identity);
        if present {
            Fault::File(message)
        } else {
            Fault::Stop(format!("the source folder is gone: {message}"))
        }
    }

    /// Returns a fault if the source file is not as it was in the scan.
    pub(super) fn check_source(&self, path: &Path, expected: &FileStamp) -> Result<(), Fault> {
        let now = FileStamp::read(path).map_err(|error| self.source_fault(path, &error))?;
        if now == *expected {
            Ok(())
        } else {
            Err(source_changed())
        }
    }

    /// Makes the folder `relative` below the destination. It never makes
    /// the destination itself.
    ///
    /// The second value is a problem with the flush of the new folders.
    pub(super) fn make_folder(
        &mut self,
        relative: &Path,
    ) -> Result<(PathBuf, Option<String>), Fault> {
        if !self.has_destination() {
            return Err(Fault::Stop(format!(
                "the destination folder {} is gone",
                self.plan.destination.display()
            )));
        }
        let mut folder = self.plan.destination.clone();
        let mut doubt = None;
        for component in relative.components() {
            let parent = folder.clone();
            folder.push(component);
            match fs::create_dir(&folder) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    if !folder.is_dir() {
                        return Err(Fault::File(format!(
                            "{} exists and is not a folder",
                            folder.display()
                        )));
                    }
                }
                Err(error) => {
                    return Err(self.target_fault("cannot make the folder", &folder, &error));
                }
            }
            // Also flush a folder that exists: an earlier flush can have
            // failed.
            if !self.flushed.contains(&folder) {
                match self.ops.sync_folder(&parent) {
                    Ok(()) => {
                        self.flushed.insert(folder.clone());
                    }
                    Err(error) => doubt = Some(flush_message(&parent, &error)),
                }
            }
        }
        Ok((folder, doubt))
    }

    /// Copies `source` to a new temporary file in `folder`, flushes it, and
    /// compares it with the source.
    pub(super) fn copy_to_temp(
        &self,
        source: &Path,
        stamp: &FileStamp,
        folder: &Path,
    ) -> Result<OwnFile, Fault> {
        let mut temp = OwnFile::create_temp(folder).map_err(|error| {
            self.target_fault(
                "cannot make a temporary file for",
                // The path of the final file: it has the same parent.
                &folder.join(source.file_name().unwrap_or_default()),
                &error,
            )
        })?;
        self.fill(source, stamp, &mut temp)?;
        Ok(temp)
    }

    /// Copies the bytes of `source` into `target`, flushes them, reads them
    /// back from `target`, and compares them with the source. The source
    /// must be as in `stamp` before and after.
    fn fill(&self, source: &Path, stamp: &FileStamp, target: &mut OwnFile) -> Result<(), Fault> {
        self.check_cancel()?;
        self.check_source(source, stamp)?;
        let mut input = File::open(source).map_err(|error| self.source_fault(source, &error))?;
        let mut chunk = vec![0; CHUNK_BYTES];
        let mut copied = 0_u64;
        loop {
            self.check_cancel()?;
            let count = read_chunk(&mut input, &mut chunk)
                .map_err(|error| self.source_fault(source, &error))?;
            if count == 0 {
                break;
            }
            self.ops
                .write(&mut target.file, &chunk[..count])
                .map_err(|error| self.target_fault("cannot write", &target.path, &error))?;
            copied += count as u64;
        }
        if copied != stamp.size {
            return Err(source_changed());
        }
        target.file.set_modified(stamp.modified).map_err(|error| {
            self.target_fault("cannot set the modification time of", &target.path, &error)
        })?;
        target
            .file
            .sync_all()
            .map_err(|error| self.target_fault("cannot flush", &target.path, &error))?;
        self.ops.copied(source, &target.path);

        match self.compare(source, &target.path) {
            Ok(true) => {}
            Ok(false) => {
                return Err(Fault::File(
                    "the check of the copy failed: the copy is not equal to the source".into(),
                ));
            }
            Err(CompareError::Cancelled) => return Err(Fault::Cancelled),
            Err(CompareError::Source(error)) => return Err(self.source_fault(source, &error)),
            Err(CompareError::Other(error)) => {
                return Err(self.target_fault("cannot read back", &target.path, &error));
            }
        }
        self.check_source(source, stamp)
    }

    /// Compares the bytes of two files.
    fn compare(&self, source: &Path, other: &Path) -> Result<bool, CompareError> {
        let mut a = File::open(source).map_err(CompareError::Source)?;
        let mut b = File::open(other).map_err(CompareError::Other)?;
        let mut chunk_a = vec![0; CHUNK_BYTES];
        let mut chunk_b = vec![0; CHUNK_BYTES];
        loop {
            if (self.cancelled)() {
                return Err(CompareError::Cancelled);
            }
            let count_a = read_chunk(&mut a, &mut chunk_a).map_err(CompareError::Source)?;
            let count_b = read_chunk(&mut b, &mut chunk_b).map_err(CompareError::Other)?;
            if chunk_a[..count_a] != chunk_b[..count_b] {
                return Ok(false);
            }
            if count_a == 0 {
                return Ok(true);
            }
        }
    }

    /// Returns the stamp of `existing` if it is a regular file with the
    /// same bytes as the source.
    ///
    /// A file that cannot be read counts as different: the new file then
    /// gets a different name, and nothing is lost.
    pub(super) fn same_content(
        &self,
        source: &Path,
        stamp: &FileStamp,
        existing: &Path,
    ) -> Result<Option<FileStamp>, Fault> {
        let found = match FileStamp::read(existing) {
            Ok(found) if found.size == stamp.size => found,
            _ => return Ok(None),
        };
        match self.compare(source, existing) {
            Ok(true) => Ok(Some(found)),
            Ok(false) => Ok(None),
            Err(CompareError::Cancelled) => Err(Fault::Cancelled),
            Err(CompareError::Source(error)) => Err(self.source_fault(source, &error)),
            Err(CompareError::Other(error)) => {
                tracing::warn!(path = %existing.display(), %error, "cannot compare an existing file");
                Ok(None)
            }
        }
    }

    /// Gives the checked copy `temp` the name `target` in the same folder.
    /// Never replaces a file.
    ///
    /// A hard link does this in one step. Some volumes have no hard links
    /// (for example exFAT). There, the function makes the final file with
    /// "create new" and copies and checks the bytes again. A rename is not
    /// used, because it can replace a file that another program made after
    /// a check of the name.
    pub(super) fn publish(
        &self,
        source: &Path,
        source_stamp: &FileStamp,
        temp: &mut OwnFile,
        target: &Path,
    ) -> Result<Published, Fault> {
        self.check_cancel()?;
        let mut doubts = Vec::new();
        let stamp = match self.ops.hard_link(&temp.path, target) {
            Ok(()) => {
                let same = FileIdentity::of(&temp.path);
                let stamp = self.read_published(target, source_stamp)?;
                #[cfg(unix)]
                if !same.is_ok_and(|identity| identity == stamp.identity) {
                    return Err(Fault::File(format!(
                        "{} changed during the import",
                        target.display()
                    )));
                }
                #[cfg(not(unix))]
                let _ = same;
                stamp
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                return Ok(Published::NameTaken);
            }
            // "Not supported" has different error codes on different
            // systems. If the error has a different cause, the next step
            // fails with that cause.
            Err(error) => {
                tracing::debug!(%error, "no hard link; the final file gets its own copy");
                let mut file = match OwnFile::create(target.to_path_buf()) {
                    Ok(file) => file,
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                        return Ok(Published::NameTaken);
                    }
                    Err(error) => return Err(self.target_fault("cannot write", target, &error)),
                };
                self.fill(source, source_stamp, &mut file)?;
                let stamp = self.read_published(target, source_stamp)?;
                file.keep();
                stamp
            }
        };
        if let Err(error) = temp.remove() {
            doubts.push(format!(
                "cannot remove the temporary file {}: {error}",
                temp.path.display()
            ));
        }
        if let Some(folder) = target.parent() {
            if let Err(error) = self.ops.sync_folder(folder) {
                doubts.push(flush_message(folder, &error));
            }
        }
        Ok(Published::Done(PublishedFile { stamp, doubts }))
    }

    fn read_published(&self, target: &Path, source: &FileStamp) -> Result<FileStamp, Fault> {
        let stamp = FileStamp::read(target)
            .map_err(|error| self.target_fault("cannot read", target, &error))?;
        if stamp.size == source.size {
            Ok(stamp)
        } else {
            Err(Fault::File(format!(
                "{} changed during the import",
                target.display()
            )))
        }
    }
}

fn source_changed() -> Fault {
    Fault::File("the source file changed during the import".into())
}

fn flush_message(folder: &Path, error: &io::Error) -> String {
    format!("cannot flush the folder {}: {error}", folder.display())
}

/// Fills `chunk` as far as possible. Returns fewer bytes than the length of
/// `chunk` only at the end of the file.
fn read_chunk(file: &mut File, chunk: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0;
    while filled < chunk.len() {
        match file.read(&mut chunk[filled..]) {
            Ok(0) => break,
            Ok(count) => filled += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(filled)
}

/// Returns the names of all entries in `folder`.
pub(super) fn list_names(folder: &Path) -> io::Result<Vec<String>> {
    fs::read_dir(folder)?
        .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
        .collect()
}

/// Returns the name that the volume stores for the existing file `name`.
/// It can have a different letter case or a different Unicode form.
pub(super) fn stored_name(folder: &Path, name: &str) -> Option<String> {
    let names = list_names(folder).ok()?;
    if names.iter().any(|entry| entry == name) {
        return Some(name.to_owned());
    }
    let wanted = FileStamp::read(&folder.join(name)).ok()?.identity;
    names.into_iter().find(|entry| {
        FileStamp::read(&folder.join(entry)).is_ok_and(|stamp| stamp.identity == wanted)
    })
}
