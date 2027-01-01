//! Tests of full import jobs on real files in temporary folders.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, SystemTime};

use expose_catalog::{
    AddOutcome, CatalogStore, ImageInfo, NewEditorOutput, NewPhoto, PhotoId, SqliteStore,
    StdFileSystem,
};

use super::catalog::{FolderPhotos, ImportCatalog};
use super::files::{FileOps, NativeOps};
use super::job::run_job;
use super::layout::Layout;
use super::request::{ImportMode, ImportPlan, ImportRequest, validate};
use super::*;
use crate::capture::tiny_png;
use crate::error::ErrorKind;
use crate::service;

const WAIT: Duration = Duration::from_secs(30);

/// A JPEG with the capture time 2023-07-14 21:05:33.
const EXIF_JPEG: &[u8] =
    include_bytes!("../../../../../crates/expose-raw/tests/fixtures/pillow_exif.jpg");

/// 2024-05-01 12:00:00 UTC.
const MAY_2024: u64 = 1_714_564_800;

type PathHook = Box<dyn Fn(&Path, &Path) + Send>;
type WriteHook = Box<dyn Fn() -> io::Result<()> + Send>;

/// File operations with hooks.
#[derive(Default)]
struct TestOps {
    copied: Option<PathHook>,
    write: Option<WriteHook>,
    no_hard_links: bool,
    /// Runs immediately before the hard link (or its failure).
    before_link: Option<PathHook>,
    no_folder_flush: bool,
    fail_removal: bool,
}

impl FileOps for TestOps {
    fn write(&self, file: &mut File, chunk: &[u8]) -> io::Result<()> {
        if let Some(hook) = &self.write {
            hook()?;
        }
        NativeOps.write(file, chunk)
    }

    fn copied(&self, source: &Path, copy: &Path) {
        if let Some(hook) = &self.copied {
            hook(source, copy);
        }
    }

    fn hard_link(&self, from: &Path, to: &Path) -> io::Result<()> {
        if let Some(hook) = &self.before_link {
            hook(from, to);
        }
        if self.no_hard_links {
            return Err(io::ErrorKind::Unsupported.into());
        }
        NativeOps.hard_link(from, to)
    }

    fn sync_folder(&self, folder: &Path) -> io::Result<()> {
        if self.no_folder_flush {
            return Err(io::Error::other("test flush failure"));
        }
        NativeOps.sync_folder(folder)
    }

    fn remove_source(&self, path: &Path) -> io::Result<()> {
        if self.fail_removal {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        NativeOps.remove_source(path)
    }
}

type AddHook = Box<dyn Fn(&Path, &CatalogState) -> Result<(), CommandError> + Send>;

/// The real catalog, with a hook before (`true`) each add.
struct TestCatalog {
    state: Arc<CatalogState>,
    before_add: Option<AddHook>,
    after_add: Option<AddHook>,
}

impl ImportCatalog for TestCatalog {
    fn all_photos(&self) -> Result<(Vec<FolderPhotos>, i64), CommandError> {
        self.state.all_photos()
    }
    fn photo_path(&self, id: PhotoId) -> Result<Option<PathBuf>, CommandError> {
        ImportCatalog::photo_path(&*self.state, id)
    }
    fn find_photo(&self, path: &Path) -> Result<Option<PhotoId>, CommandError> {
        self.state.find_photo(path)
    }
    fn is_known(&self, path: &Path) -> Result<bool, CommandError> {
        self.state.is_known(path)
    }
    fn names_in(&self, folder: &Path) -> Result<HashSet<String>, CommandError> {
        self.state.names_in(folder)
    }
    fn add(&self, folder: &Path, photo: NewPhoto) -> Result<AddOutcome, CommandError> {
        if let Some(hook) = &self.before_add {
            hook(folder, &self.state)?;
        }
        let outcome = self.state.add(folder, photo)?;
        if let Some(hook) = &self.after_add {
            hook(folder, &self.state)?;
        }
        Ok(outcome)
    }
    fn set_info(&self, id: PhotoId, info: ImageInfo) -> Result<(), CommandError> {
        self.state.set_info(id, info)
    }
}

/// The values of a `finished` event.
#[derive(Debug)]
struct Done {
    imported: u32,
    skipped: u32,
    failed: u32,
    moved: u32,
    cancelled: bool,
    issues: Vec<JobIssue>,
    issue_count: u32,
    events: Vec<ImportEvent>,
}

impl Done {
    /// (imported, skipped, failed, moved)
    fn counts(&self) -> (u32, u32, u32, u32) {
        (self.imported, self.skipped, self.failed, self.moved)
    }

    fn has_issue(&self, path: &Path, text: &str) -> bool {
        self.issues
            .iter()
            .any(|issue| Path::new(&issue.path) == path && issue.message.contains(text))
    }
}

struct Setup {
    _dir: tempfile::TempDir,
    root: PathBuf,
    source: PathBuf,
    destination: PathBuf,
    state: Arc<CatalogState>,
    manager: Arc<ImportManager>,
}

impl Setup {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let (source, destination) = (root.join("card"), root.join("library"));
        fs::create_dir(&source).unwrap();
        fs::create_dir(&destination).unwrap();
        let store = SqliteStore::open_in_memory().unwrap();
        Self {
            _dir: dir,
            root,
            source,
            destination,
            state: Arc::new(CatalogState::from_store(None, store)),
            manager: Arc::new(ImportManager::start().unwrap()),
        }
    }

    /// Writes a source file with the modification time 2024-05-01.
    fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
        write(&self.source.join(name), bytes)
    }

    fn plan(&self, mode: ImportMode, layout: Layout) -> ImportPlan {
        validate(&ImportRequest {
            source: self.source.to_str().unwrap().into(),
            destination: self.destination.to_str().unwrap().into(),
            recursive: true,
            mode,
            layout,
        })
        .unwrap()
    }

    fn run(&self, mode: ImportMode, layout: Layout) -> Done {
        self.run_with(mode, layout, TestOps::default())
    }

    fn run_with(&self, mode: ImportMode, layout: Layout, ops: TestOps) -> Done {
        self.run_full(self.plan(mode, layout), ops, None, None)
    }

    /// Runs one job and checks the rules that are true for all jobs.
    fn run_full(
        &self,
        plan: ImportPlan,
        ops: TestOps,
        before_add: Option<AddHook>,
        after_add: Option<AddHook>,
    ) -> Done {
        let catalog = TestCatalog {
            state: Arc::clone(&self.state),
            before_add,
            after_add,
        };
        let (sender, receiver) = mpsc::channel();
        let id = self
            .manager
            .submit(move |control| {
                run_job(&plan, control, &catalog, &ops, &mut |event| {
                    sender.send(event).unwrap();
                });
            })
            .unwrap();
        // The channel closes when the job is done, so this finds events
        // after `finished` too.
        let mut events = Vec::new();
        loop {
            match receiver.recv_timeout(WAIT) {
                Ok(event) => events.push(event),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(error) => panic!("the job did not finish: {error}"),
            }
        }
        check_events(id, &events);
        assert_eq!(hidden_files(&self.root), Vec::<PathBuf>::new());

        let Some(ImportEvent::Finished {
            imported,
            skipped,
            failed,
            moved,
            cancelled,
            destination,
            issues,
            issue_count,
            ..
        }) = events.last().cloned()
        else {
            panic!("the last event is not `finished`: {events:?}");
        };
        assert_eq!(Path::new(&destination), self.destination);
        Done {
            imported,
            skipped,
            failed,
            moved,
            cancelled,
            issues,
            issue_count,
            events,
        }
    }

    fn import_in_place(&self, folder: &Path) {
        service::import_folder(&self.state, &StdFileSystem, folder.to_str().unwrap(), true)
            .unwrap();
    }

    fn photo_id(&self, path: &Path) -> Option<PhotoId> {
        self.state.find_photo(path).unwrap()
    }

    fn photo_count(&self) -> usize {
        let (folders, _) = self.state.all_photos().unwrap();
        folders.iter().map(|folder| folder.names.len()).sum()
    }

    /// All files below the destination, relative and sorted.
    ///
    /// On volumes without extended attributes (for example exFAT), macOS
    /// makes `._` files. They are ignored, so that the tests can run there
    /// (set `TMPDIR`).
    fn destination_files(&self) -> Vec<String> {
        let mut files: Vec<_> = walk(&self.destination)
            .iter()
            .filter(|path| {
                !path
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("._")
            })
            .map(|path| {
                path.strip_prefix(&self.destination)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        files.sort();
        files
    }
}

/// Checks the order of the events: `started` first, `progress` with no gap,
/// and one `finished` at the end.
fn check_events(id: JobId, events: &[ImportEvent]) {
    let mut expected_done = 0;
    let mut expected_total = None;
    for (index, event) in events.iter().enumerate() {
        match event {
            ImportEvent::Started { job_id, total } => {
                assert_eq!((index, *job_id), (0, id));
                expected_total = Some(*total);
            }
            ImportEvent::Progress {
                job_id,
                done,
                total,
                ..
            } => {
                expected_done += 1;
                assert_eq!((*job_id, *done), (id, expected_done));
                assert_eq!(Some(*total), expected_total);
            }
            ImportEvent::Finished { job_id, .. } => {
                assert_eq!((index, *job_id), (events.len() - 1, id));
            }
        }
    }
}

fn write(path: &Path, bytes: &[u8]) -> PathBuf {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
    set_time(path, MAY_2024);
    path.to_path_buf()
}

fn set_time(path: &Path, seconds: u64) {
    File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds))
        .unwrap();
}

fn walk(folder: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in fs::read_dir(folder).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            files.extend(walk(&entry.path()));
        } else {
            files.push(entry.path());
        }
    }
    files
}

/// The temporary files of a job that are still there.
fn hidden_files(folder: &Path) -> Vec<PathBuf> {
    walk(folder)
        .into_iter()
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .contains(".expose-import")
        })
        .collect()
}

#[test]
fn each_layout_uses_the_capture_time_or_the_modification_time() {
    for (layout, exif, plain) in [
        (
            Layout::YearDay,
            "2023/2023-07-14/exif.jpg",
            "2024/2024-05-01/plain.png",
        ),
        (
            Layout::YearMonth,
            "2023/2023-07/exif.jpg",
            "2024/2024-05/plain.png",
        ),
        (Layout::Day, "2023-07-14/exif.jpg", "2024-05-01/plain.png"),
        (Layout::Flat, "exif.jpg", "plain.png"),
    ] {
        let setup = Setup::new();
        let sources = [
            setup.file("exif.jpg", EXIF_JPEG),
            setup.file("sub/plain.png", &tiny_png()),
        ];
        let done = setup.run(ImportMode::Copy, layout);
        assert_eq!(done.counts(), (2, 0, 0, 0), "{layout:?} {done:?}");
        assert_eq!(done.issue_count, 0);
        assert_eq!(setup.destination_files(), [exif, plain]);
        // A copy keeps the sources, the bytes, and the modification time.
        for source in &sources {
            assert!(source.exists());
        }
        let copy = setup.destination.join(exif);
        assert_eq!(fs::read(&copy).unwrap(), EXIF_JPEG);
        assert_eq!(
            fs::metadata(&copy).unwrap().modified().unwrap(),
            SystemTime::UNIX_EPOCH + Duration::from_secs(MAY_2024)
        );
        // The catalog has the capture time and the size.
        let photo = service::get_photo(&setup.state, setup.photo_id(&copy).unwrap()).unwrap();
        assert_eq!(photo.capture_time_ms, Some(1_689_368_733_000));
        assert_eq!((photo.width, photo.height), (Some(32), Some(16)));
        assert_eq!(
            photo.file_modified_ms,
            i64::try_from(MAY_2024).unwrap() * 1000
        );
        assert!(setup.photo_id(&sources[0]).is_none());
    }
}

#[test]
fn events_have_the_contract_json() {
    let setup = Setup::new();
    setup.file("plain.png", &tiny_png());
    let done = setup.run(ImportMode::Move, Layout::Flat);
    let json = serde_json::to_value(&done.events).unwrap();
    assert_eq!(
        json,
        serde_json::json!([
            { "kind": "started", "jobId": 1, "total": 1 },
            { "kind": "progress", "jobId": 1, "done": 1, "total": 1, "fileName": "plain.png" },
            { "kind": "finished", "jobId": 1, "imported": 1, "skipped": 0, "failed": 0,
              "moved": 1, "cancelled": false,
              "destination": setup.destination.to_str().unwrap(),
              "issues": [], "issueCount": 0 },
        ])
    );
    let issue = JobIssue {
        path: "/a".into(),
        message: "b".into(),
    };
    assert_eq!(
        serde_json::to_value(issue).unwrap(),
        serde_json::json!({ "path": "/a", "message": "b" })
    );
}

#[test]
fn move_removes_the_sources_and_keeps_the_folders_and_other_files() {
    let setup = Setup::new();
    let photos = [
        setup.file("a.png", &tiny_png()),
        setup.file("sub/b.jpg", EXIF_JPEG),
    ];
    let others = [
        setup.file("a.xmp", b"sidecar"),
        setup.file("clip.mov", b"video"),
        setup.file(".hidden.jpg", EXIF_JPEG),
        setup.file(".cache/c.jpg", EXIF_JPEG),
    ];
    let done = setup.run(ImportMode::Move, Layout::Flat);
    assert_eq!(done.counts(), (2, 0, 0, 2), "{done:?}");
    assert_eq!(done.issue_count, 0);
    assert_eq!(setup.destination_files(), ["a.png", "b.jpg"]);
    assert_eq!(
        fs::read(setup.destination.join("b.jpg")).unwrap(),
        EXIF_JPEG
    );
    assert!(photos.iter().all(|path| !path.exists()));
    assert!(others.iter().all(|path| path.exists()));
    assert!(setup.source.join("sub").is_dir());
}

#[cfg(unix)]
#[test]
fn links_in_the_source_are_ignored() {
    use std::os::unix::fs::symlink;

    let setup = Setup::new();
    let outside = write(&setup.root.join("outside/real.png"), &tiny_png());
    symlink(&outside, setup.source.join("link.png")).unwrap();
    symlink(setup.root.join("outside"), setup.source.join("folder")).unwrap();
    symlink(setup.root.join("nothing"), setup.source.join("broken.png")).unwrap();
    let done = setup.run(ImportMode::Move, Layout::Flat);
    assert_eq!(done.counts(), (0, 0, 0, 0));
    assert_eq!(done.issue_count, 0);
    assert!(outside.exists() && setup.source.join("link.png").exists());
}

#[test]
fn non_recursive_import_ignores_subfolders() {
    let setup = Setup::new();
    setup.file("a.png", &tiny_png());
    let below = setup.file("sub/b.jpg", EXIF_JPEG);
    let mut plan = setup.plan(ImportMode::Move, Layout::Flat);
    plan.recursive = false;
    let done = setup.run_full(plan, TestOps::default(), None, None);
    assert_eq!(done.counts(), (1, 0, 0, 1));
    assert!(below.exists());
}

#[test]
fn move_skips_files_that_the_catalog_knows() {
    let setup = Setup::new();
    let known = setup.file("known.jpg", EXIF_JPEG);
    setup.import_in_place(&setup.source);
    let new = setup.file("new.png", &tiny_png());

    let done = setup.run(ImportMode::Move, Layout::Flat);
    assert_eq!(done.counts(), (1, 1, 0, 1), "{done:?}");
    assert!(done.has_issue(&known, "already has"));
    assert!(known.exists() && !new.exists());
    assert_eq!(setup.destination_files(), ["new.png"]);

    // A copy of a known file is permitted.
    let done = setup.run(ImportMode::Copy, Layout::Flat);
    assert_eq!(done.counts(), (1, 0, 0, 0), "{done:?}");
    assert!(known.exists());
}

/// The catalog has the source with a different path: through a link to the
/// folder, or as a link to the file.
#[cfg(unix)]
#[test]
fn move_skips_files_that_the_catalog_knows_through_a_link() {
    use std::os::unix::fs::symlink;

    let setup = Setup::new();
    let by_folder = setup.file("one/a.jpg", EXIF_JPEG);
    let by_file = setup.file("two/b.png", &tiny_png());
    let folder_link = setup.root.join("folder-link");
    symlink(setup.source.join("one"), &folder_link).unwrap();
    setup.import_in_place(&folder_link);
    let links = setup.root.join("links");
    fs::create_dir(&links).unwrap();
    symlink(&by_file, links.join("c.png")).unwrap();
    setup.import_in_place(&links);
    assert_eq!(setup.photo_count(), 2);

    let done = setup.run(ImportMode::Move, Layout::Flat);
    assert_eq!(done.counts(), (0, 2, 0, 0), "{done:?}");
    assert!(by_folder.exists() && by_file.exists());
}

#[test]
fn move_skips_editor_outputs() {
    let setup = Setup::new();
    let image = setup.file("out-edit.png", &tiny_png());
    setup.import_in_place(&setup.source);
    let output = write(&setup.source.join("second.tif"), b"image");
    setup
        .state
        .lock()
        .unwrap()
        .add_editor_output(&NewEditorOutput {
            image_path: output.clone(),
            file_size: 5,
            file_modified_ms: 0,
            info: ImageInfo::default(),
            document_path: setup.source.join("second.exdoc"),
            source_photo_id: None,
        })
        .unwrap();
    let done = setup.run(ImportMode::Move, Layout::Flat);
    assert_eq!(done.counts(), (0, 2, 0, 0));
    assert!(image.exists() && output.exists());
}

/// A different command adds the source in place while the job copies it.
#[test]
fn move_keeps_a_source_that_enters_the_catalog_during_the_job() {
    let setup = Setup::new();
    let source = setup.file("a.png", &tiny_png());
    let folder = setup.source.clone();
    let hook: AddHook = Box::new(move |_, state| {
        service::import_folder(state, &StdFileSystem, folder.to_str().unwrap(), true).map(|_| ())
    });
    let plan = setup.plan(ImportMode::Move, Layout::Flat);
    let done = setup.run_full(plan, TestOps::default(), Some(hook), None);
    assert_eq!(done.counts(), (1, 0, 0, 0), "{done:?}");
    assert!(done.has_issue(&source, "already has the source file"));
    assert!(source.exists());
}

#[test]
fn same_file_at_the_destination_is_not_copied_again() {
    for mode in [ImportMode::Copy, ImportMode::Move] {
        let setup = Setup::new();
        let source = setup.file("a.png", &tiny_png());
        let existing = write(&setup.destination.join("a.png"), &tiny_png());

        // The catalog does not know the existing file: it is added.
        let done = setup.run(mode, Layout::Flat);
        assert_eq!(done.counts(), (1, 0, 0, 0), "{done:?}");
        assert!(setup.photo_id(&existing).is_some());

        // Now the catalog knows it.
        let again = setup.run(mode, Layout::Flat);
        assert_eq!(again.counts(), (0, 1, 0, 0), "{again:?}");

        assert!(source.exists() && existing.exists());
        assert_eq!(setup.destination_files(), ["a.png"]);
        let expected = u32::from(mode == ImportMode::Move);
        assert_eq!((done.issue_count, again.issue_count), (expected, expected));
        assert_eq!(done.has_issue(&source, "source file stays"), expected == 1);
    }
}

#[test]
fn a_different_file_with_the_same_name_gets_a_number() {
    let setup = Setup::new();
    // Two sources with one name, and a third file at the destination.
    setup.file("one/a.png", &tiny_png());
    setup.file("two/a.png", b"second");
    let existing = write(&setup.destination.join("a.png"), b"keep!!");
    let done = setup.run(ImportMode::Move, Layout::Flat);
    assert_eq!(done.counts(), (2, 0, 0, 2), "{done:?}");
    assert_eq!(setup.destination_files(), ["a-2.png", "a-3.png", "a.png"]);
    assert_eq!(fs::read(&existing).unwrap(), b"keep!!");
    let contents: HashSet<_> = ["a-2.png", "a-3.png"]
        .iter()
        .map(|name| fs::read(setup.destination.join(name)).unwrap())
        .collect();
    assert_eq!(contents, HashSet::from([tiny_png(), b"second".to_vec()]));
}

#[test]
fn a_second_import_adds_nothing() {
    let setup = Setup::new();
    setup.file("one/a.png", &tiny_png());
    setup.file("two/a.png", b"second");
    setup.file("two/b.jpg", EXIF_JPEG);
    let first = setup.run(ImportMode::Copy, Layout::YearDay);
    assert_eq!(first.counts(), (3, 0, 0, 0));
    let files = setup.destination_files();
    let second = setup.run(ImportMode::Copy, Layout::YearDay);
    assert_eq!(second.counts(), (0, 3, 0, 0), "{second:?}");
    assert_eq!(second.issue_count, 0);
    assert_eq!(setup.destination_files(), files);
    assert_eq!(setup.photo_count(), 3);
}

#[test]
fn names_that_differ_only_in_case_are_a_conflict() {
    let setup = Setup::new();
    setup.file("one/IMG_1.PNG", &tiny_png());
    write(&setup.destination.join("img_1.png"), b"other");
    let done = setup.run(ImportMode::Copy, Layout::Flat);
    assert_eq!(done.counts(), (1, 0, 0, 0));
    assert_eq!(setup.destination_files(), ["IMG_1-2.PNG", "img_1.png"]);

    // The same bytes: the existing file is used with its stored name.
    let setup = Setup::new();
    setup.file("IMG_1.PNG", &tiny_png());
    let existing = write(&setup.destination.join("img_1.png"), &tiny_png());
    let done = setup.run(ImportMode::Copy, Layout::Flat);
    assert_eq!(done.counts(), (1, 0, 0, 0));
    assert_eq!(setup.destination_files(), ["img_1.png"]);
    assert!(setup.photo_id(&existing).is_some());
}

/// The catalog row of a missing file has edits. A new file must not get
/// this row.
#[test]
fn the_name_of_a_missing_catalog_photo_is_not_free() {
    let setup = Setup::new();
    let lost = write(&setup.destination.join("a.png"), b"lost");
    setup.import_in_place(&setup.destination);
    fs::remove_file(&lost).unwrap();
    setup.file("a.png", &tiny_png());
    let done = setup.run(ImportMode::Move, Layout::Flat);
    assert_eq!(done.counts(), (1, 0, 0, 1), "{done:?}");
    assert_eq!(setup.destination_files(), ["a-2.png"]);
}

/// A different program makes the final file after the job listed the names.
#[test]
fn a_file_that_appears_during_the_job_is_not_replaced() {
    for no_hard_links in [false, true] {
        let setup = Setup::new();
        let source = setup.file("a.png", &tiny_png());
        let ops = TestOps {
            no_hard_links,
            before_link: Some(Box::new(|_, to| {
                if to.file_name().unwrap() == "a.png" {
                    fs::write(to, b"from a different program").unwrap();
                }
            })),
            ..TestOps::default()
        };
        let done = setup.run_with(ImportMode::Move, Layout::Flat, ops);
        assert_eq!(done.counts(), (1, 0, 0, 1), "{done:?}");
        assert_eq!(setup.destination_files(), ["a-2.png", "a.png"]);
        assert_eq!(
            fs::read(setup.destination.join("a.png")).unwrap(),
            b"from a different program"
        );
        assert!(!source.exists());
    }
}

#[test]
fn volumes_without_hard_links_work() {
    let setup = Setup::new();
    let source = setup.file("a.jpg", EXIF_JPEG);
    let ops = TestOps {
        no_hard_links: true,
        ..TestOps::default()
    };
    let done = setup.run_with(ImportMode::Move, Layout::YearDay, ops);
    assert_eq!(done.counts(), (1, 0, 0, 1), "{done:?}");
    let copy = setup.destination.join("2023/2023-07-14/a.jpg");
    assert_eq!(fs::read(copy).unwrap(), EXIF_JPEG);
    assert!(!source.exists());
}

#[test]
fn a_copy_that_is_not_equal_is_removed_and_the_source_stays() {
    // The failure in the first copy, and in the second copy of a volume
    // without hard links.
    for failing_copy in [1, 2] {
        let setup = Setup::new();
        let source = setup.file("a.png", &tiny_png());
        let calls = AtomicU32::new(0);
        let ops = TestOps {
            no_hard_links: true,
            copied: Some(Box::new(move |_, copy| {
                if calls.fetch_add(1, Ordering::Relaxed) + 1 == failing_copy {
                    let mut bytes = fs::read(copy).unwrap();
                    bytes[20] ^= 1;
                    fs::write(copy, bytes).unwrap();
                }
            })),
            ..TestOps::default()
        };
        let done = setup.run_with(ImportMode::Move, Layout::Flat, ops);
        assert_eq!(done.counts(), (0, 0, 1, 0), "{done:?}");
        assert!(done.has_issue(&source, "check of the copy failed"));
        assert_eq!(fs::read(&source).unwrap(), tiny_png());
        assert_eq!(setup.destination_files(), Vec::<String>::new());
        assert_eq!(setup.photo_count(), 0);
    }
}

#[test]
fn a_source_that_changes_during_the_copy_fails() {
    let setup = Setup::new();
    let source = setup.file("a.png", &tiny_png());
    let other = setup.file("b.jpg", EXIF_JPEG);
    let ops = TestOps {
        copied: Some(Box::new(|source, _| {
            // The same bytes, but a new modification time.
            if source.file_name().unwrap() == "a.png" {
                set_time(source, MAY_2024 + 60);
            }
        })),
        ..TestOps::default()
    };
    let done = setup.run_with(ImportMode::Move, Layout::Flat, ops);
    // The failure does not stop the job.
    assert_eq!(done.counts(), (1, 0, 1, 1), "{done:?}");
    assert!(done.has_issue(&source, "changed"));
    assert!(source.exists() && !other.exists());
    assert_eq!(setup.destination_files(), ["b.jpg"]);
}

/// The source or the copy changes after the copy has its final name.
#[test]
fn a_late_change_keeps_the_source() {
    for change_copy in [false, true] {
        let setup = Setup::new();
        let source = setup.file("a.png", &tiny_png());
        let changed = if change_copy {
            setup.destination.join("a.png")
        } else {
            source.clone()
        };
        let hook: AddHook = Box::new(move |_, _| {
            fs::write(&changed, b"new content").unwrap();
            Ok(())
        });
        let plan = setup.plan(ImportMode::Move, Layout::Flat);
        let done = setup.run_full(plan, TestOps::default(), None, Some(hook));
        assert_eq!(done.counts(), (1, 0, 0, 0), "{done:?}");
        assert!(done.has_issue(&source, "source file stays"));
        assert!(source.exists());
    }
}

#[test]
fn a_catalog_error_keeps_the_source() {
    for kind in [ErrorKind::Database, ErrorKind::InvalidInput] {
        let setup = Setup::new();
        let sources = [
            setup.file("a.png", &tiny_png()),
            setup.file("b.jpg", EXIF_JPEG),
        ];
        let hook: AddHook = Box::new(move |_, _| Err(CommandError::new(kind, "test failure")));
        let plan = setup.plan(ImportMode::Move, Layout::Flat);
        let done = setup.run_full(plan, TestOps::default(), Some(hook), None);
        // A database failure stops the job at the first file.
        let failed = if kind == ErrorKind::Database { 1 } else { 2 };
        assert_eq!(done.counts(), (0, 0, failed, 0), "{done:?}");
        assert!(done.has_issue(&sources[0], "test failure"));
        assert!(sources.iter().all(|path| path.exists()));
        assert_eq!(setup.photo_count(), 0);
    }
}

#[test]
fn a_flush_or_removal_failure_keeps_the_source() {
    for no_folder_flush in [false, true] {
        let setup = Setup::new();
        let source = setup.file("a.png", &tiny_png());
        let ops = TestOps {
            no_folder_flush,
            fail_removal: !no_folder_flush,
            ..TestOps::default()
        };
        let done = setup.run_with(ImportMode::Move, Layout::Flat, ops);
        assert_eq!(done.counts(), (1, 0, 0, 0), "{done:?}");
        assert!(done.has_issue(&source, "source file stays"));
        assert!(source.exists());
        assert_eq!(setup.destination_files(), ["a.png"]);
    }
}

#[test]
fn a_full_disk_stops_the_job() {
    let setup = Setup::new();
    let sources = [
        setup.file("a.png", &tiny_png()),
        setup.file("b.png", b"b"),
        setup.file("c.png", b"c"),
    ];
    let ops = TestOps {
        write: Some(Box::new(|| Err(io::ErrorKind::StorageFull.into()))),
        ..TestOps::default()
    };
    let done = setup.run_with(ImportMode::Move, Layout::Flat, ops);
    assert_eq!(done.counts(), (0, 0, 1, 0), "{done:?}");
    assert_eq!(done.issue_count, 1);
    assert!(done.has_issue(&sources[0], "disk is full"));
    assert!(done.has_issue(&sources[0], "2 more files"));
    assert!(!done.cancelled);
    assert!(sources.iter().all(|path| path.exists()));
}

#[test]
fn a_destination_that_goes_away_stops_the_job_and_is_not_made_again() {
    let setup = Setup::new();
    let sources = [setup.file("a.png", &tiny_png()), setup.file("b.png", b"b")];
    let (destination, away) = (setup.destination.clone(), setup.root.join("away"));
    let ops = TestOps {
        copied: Some(Box::new(move |_, _| {
            fs::rename(&destination, &away).unwrap();
        })),
        ..TestOps::default()
    };
    let plan = setup.plan(ImportMode::Move, Layout::Flat);
    let (sender, receiver) = mpsc::channel();
    let state = Arc::clone(&setup.state);
    setup
        .manager
        .submit(move |control| {
            run_job(&plan, control, &*state, &ops, &mut |event| {
                sender.send(event).unwrap();
            });
        })
        .unwrap();
    let last = receiver.iter().last().unwrap();
    let ImportEvent::Finished {
        failed,
        moved,
        issues,
        ..
    } = last
    else {
        panic!("{last:?}");
    };
    assert_eq!((failed, moved), (1, 0));
    assert!(issues[0].message.contains("gone"), "{issues:?}");
    assert!(sources.iter().all(|path| path.exists()));
    assert!(!setup.destination.exists());
}

#[cfg(unix)]
#[test]
fn a_read_only_destination_stops_the_job() {
    use std::os::unix::fs::PermissionsExt;

    for layout in [Layout::Flat, Layout::YearDay] {
        let setup = Setup::new();
        let sources = [setup.file("a.png", &tiny_png()), setup.file("b.png", b"b")];
        let set_mode = |mode| {
            fs::set_permissions(&setup.destination, fs::Permissions::from_mode(mode)).unwrap();
        };
        set_mode(0o555);
        let done = setup.run(ImportMode::Move, layout);
        set_mode(0o755);
        assert_eq!(done.counts(), (0, 0, 1, 0), "{done:?}");
        assert!(done.has_issue(&sources[0], "not writable"), "{done:?}");
        assert!(sources.iter().all(|path| path.exists()));
    }
}

#[cfg(unix)]
#[test]
fn a_read_only_source_folder_keeps_the_source() {
    use std::os::unix::fs::PermissionsExt;

    let setup = Setup::new();
    let source = setup.file("a.png", &tiny_png());
    let set_mode = |mode| {
        fs::set_permissions(&setup.source, fs::Permissions::from_mode(mode)).unwrap();
    };
    set_mode(0o555);
    let done = setup.run(ImportMode::Move, Layout::Flat);
    set_mode(0o755);
    assert_eq!(done.counts(), (1, 0, 0, 0), "{done:?}");
    assert!(done.has_issue(&source, "cannot remove"));
    assert!(source.exists());
}

#[test]
fn cancel_before_the_start() {
    let setup = Setup::new();
    let source = setup.file("a.png", &tiny_png());
    let plan = setup.plan(ImportMode::Move, Layout::Flat);
    let (sender, receiver) = mpsc::channel();
    let (gate, opened) = mpsc::channel::<()>();
    let state = Arc::clone(&setup.state);
    let id = setup
        .manager
        .submit(move |control| {
            opened.recv_timeout(WAIT).unwrap();
            run_job(&plan, control, &*state, &NativeOps, &mut |event| {
                sender.send(event).unwrap();
            });
        })
        .unwrap();

    // A second job is refused while this one runs.
    let error = setup.manager.submit(|_| {}).unwrap_err();
    assert_eq!(error.kind, ErrorKind::InvalidInput);

    setup.manager.cancel(id).unwrap();
    gate.send(()).unwrap();
    let events: Vec<_> = receiver.iter().collect();
    assert!(
        matches!(
            events[..],
            [ImportEvent::Finished {
                cancelled: true,
                imported: 0,
                ..
            }]
        ),
        "{events:?}"
    );
    assert!(source.exists());
    assert_eq!(setup.destination_files(), Vec::<String>::new());
}

/// The cancel comes while the job copies the second file.
#[test]
fn cancel_during_a_copy_keeps_complete_files() {
    let setup = Setup::new();
    let first = setup.file("a.png", &tiny_png());
    // More than one chunk, so that the cancel is inside the copy.
    let second = setup.file("b.png", &vec![7; super::files::CHUNK_BYTES * 2 + 5]);
    let third = setup.file("c.jpg", EXIF_JPEG);
    let manager = Arc::clone(&setup.manager);
    let writes = AtomicU32::new(0);
    let ops = TestOps {
        write: Some(Box::new(move || {
            if writes.fetch_add(1, Ordering::Relaxed) == 1 {
                manager.cancel(1).unwrap();
            }
            Ok(())
        })),
        ..TestOps::default()
    };
    let done = setup.run_with(ImportMode::Move, Layout::Flat, ops);
    assert!(done.cancelled);
    assert_eq!(done.counts(), (1, 0, 0, 1), "{done:?}");
    assert_eq!(setup.destination_files(), ["a.png"]);
    assert!(!first.exists() && second.exists() && third.exists());
}

#[test]
fn a_panic_in_one_file_does_not_stop_the_job() {
    let setup = Setup::new();
    let source = setup.file("a.png", &tiny_png());
    setup.file("b.jpg", EXIF_JPEG);
    let ops = TestOps {
        copied: Some(Box::new(|source, _| {
            assert!(source.file_name().unwrap() != "a.png", "test panic");
        })),
        ..TestOps::default()
    };
    let done = setup.run_with(ImportMode::Move, Layout::Flat, ops);
    assert_eq!(done.counts(), (1, 0, 1, 1), "{done:?}");
    assert!(done.has_issue(&source, "panic"));
    assert!(source.exists());
}

/// A panic outside the work on a file also gives one `finished`.
#[test]
fn a_panic_in_the_job_sends_finished_once() {
    let setup = Setup::new();
    setup.file("a.png", &tiny_png());
    let plan = setup.plan(ImportMode::Copy, Layout::Flat);
    let (sender, receiver) = mpsc::channel();
    let state = Arc::clone(&setup.state);
    setup
        .manager
        .submit(move |control| {
            run_job(&plan, control, &*state, &NativeOps, &mut |event| {
                let started = matches!(event, ImportEvent::Started { .. });
                sender.send(event).unwrap();
                assert!(!started, "test panic");
            });
        })
        .unwrap();
    let events: Vec<_> = receiver.iter().collect();
    assert!(
        matches!(
            &events[..],
            [ImportEvent::Started { .. }, ImportEvent::Finished { issues, .. }]
                if issues.len() == 1 && issues[0].message.contains("panic")
        ),
        "{events:?}"
    );
}

#[test]
fn a_scan_error_gives_one_issue() {
    let setup = Setup::new();
    let plan = setup.plan(ImportMode::Move, Layout::Flat);
    fs::remove_dir(&setup.source).unwrap();
    let done = setup.run_full(plan, TestOps::default(), None, None);
    assert_eq!(done.counts(), (0, 0, 0, 0));
    assert_eq!((done.issue_count, done.events.len()), (1, 1));
    // The manager accepts the next job.
    fs::create_dir(&setup.source).unwrap();
    setup.run(ImportMode::Move, Layout::Flat);
}

#[test]
fn the_issue_list_has_a_limit() {
    let setup = Setup::new();
    for index in 0..=MAX_ISSUES {
        // No valid image: each photo is imported with one issue.
        setup.file(&format!("{index:04}.jpg"), format!("{index}").as_bytes());
    }
    let done = setup.run(ImportMode::Copy, Layout::Flat);
    assert_eq!(done.imported as usize, MAX_ISSUES + 1);
    assert_eq!(done.issues.len(), MAX_ISSUES);
    assert_eq!(done.issue_count as usize, MAX_ISSUES + 1);
}

/// The source folder is a date folder in the destination, so a file is its
/// own target.
#[test]
fn a_file_that_is_its_own_target_stays() {
    let mut setup = Setup::new();
    setup.source = setup.destination.join("2024/2024-05-01");
    let source = setup.file("a.png", &tiny_png());
    for (mode, imported) in [(ImportMode::Copy, 1), (ImportMode::Move, 0)] {
        let done = setup.run(mode, Layout::YearDay);
        assert_eq!(done.counts(), (imported, 1 - imported, 0, 0), "{done:?}");
        assert_eq!(fs::read(&source).unwrap(), tiny_png());
        assert_eq!(setup.destination_files(), ["2024/2024-05-01/a.png"]);
    }

    // Move first: the file is not in the catalog yet.
    let mut setup = Setup::new();
    setup.source = setup.destination.join("2024/2024-05-01");
    let source = setup.file("a.png", &tiny_png());
    let done = setup.run(ImportMode::Move, Layout::YearDay);
    assert_eq!(done.counts(), (1, 0, 0, 0), "{done:?}");
    assert!(source.exists() && setup.photo_id(&source).is_some());
}
