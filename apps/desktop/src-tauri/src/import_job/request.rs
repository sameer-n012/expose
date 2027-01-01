//! The request of an import job, and its checks.

use std::path::{Path, PathBuf};

use expose_catalog::normalize_folder_path;
use serde::Deserialize;

use super::files::FileIdentity;
use super::layout::Layout;
use crate::error::CommandError;

/// What the job does with the source files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportMode {
    /// The source files stay.
    Copy,
    /// The job removes a source file after its copy is checked and is in
    /// the catalog.
    Move,
}

/// The arguments of `import_start`, as the UI sends them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportRequest {
    /// The folder with the files to import (absolute).
    pub source: String,
    /// The folder that receives the files (absolute). It must exist.
    pub destination: String,
    /// If `true`, also import the files of all subfolders.
    pub recursive: bool,
    /// Copy or move.
    pub mode: ImportMode,
    /// The folder structure below the destination.
    pub layout: Layout,
}

/// A checked import request.
#[derive(Debug, Clone)]
pub struct ImportPlan {
    /// The source folder, normalized, with links not resolved.
    pub source: PathBuf,
    /// The destination folder, normalized, with links not resolved. The
    /// catalog stores folders in this form.
    pub destination: PathBuf,
    /// The identity of the source folder at the check.
    pub(super) source_identity: FileIdentity,
    /// The identity of the destination folder at the check. The job stops
    /// if a different folder is at the path later (for example, because
    /// the volume is gone).
    pub(super) destination_identity: FileIdentity,
    /// Also import subfolders.
    pub recursive: bool,
    /// Copy or move.
    pub mode: ImportMode,
    /// The folder structure.
    pub layout: Layout,
}

/// Parses the JSON value of a request.
///
/// # Errors
///
/// `InvalidInput` if a field is missing, not known, or has a wrong value.
pub fn parse(value: serde_json::Value) -> Result<ImportRequest, CommandError> {
    serde_json::from_value(value).map_err(|error| {
        CommandError::invalid_input(format!("the import request is not valid: {error}"))
    })
}

/// Checks a request. The function reads the file system (folders only)
/// and changes nothing.
///
/// The job does not make the destination folder itself: if the volume of
/// the destination is not connected, a new folder would be on a different
/// volume.
///
/// # Errors
///
/// `InvalidInput` if a path is relative or is not an existing folder, or if
/// the destination is the source folder or a folder in it.
pub fn validate(request: &ImportRequest) -> Result<ImportPlan, CommandError> {
    let (source, real_source, source_identity) = folder("source", &request.source)?;
    let (destination, real_destination, destination_identity) =
        folder("destination", &request.destination)?;
    // The comparison of the identities also finds the folder on volumes
    // that ignore letter case, and through links.
    let mut inside = real_destination.starts_with(&real_source);
    for ancestor in real_destination.ancestors() {
        let identity = FileIdentity::of(ancestor).map_err(|error| {
            CommandError::invalid_input(format!(
                "cannot check the destination folder {}: {error}",
                ancestor.display()
            ))
        })?;
        inside |= identity == source_identity;
    }
    if inside {
        return Err(CommandError::invalid_input(format!(
            "the destination {} is the source folder or a folder in it",
            destination.display()
        )));
    }
    Ok(ImportPlan {
        source,
        destination,
        source_identity,
        destination_identity,
        recursive: request.recursive,
        mode: request.mode,
        layout: request.layout,
    })
}

/// Checks one folder. Returns its normalized path, its path with all links
/// resolved, and its identity.
fn folder(role: &str, text: &str) -> Result<(PathBuf, PathBuf, FileIdentity), CommandError> {
    let path = normalize_folder_path(Path::new(text))
        .map_err(|error| CommandError::invalid_input(format!("the {role} folder: {error}")))?;
    let unreadable = |error: std::io::Error| {
        CommandError::invalid_input(format!(
            "cannot open the {role} folder {}: {error}",
            path.display()
        ))
    };
    let real = path.canonicalize().map_err(unreadable)?;
    if !real.is_dir() {
        return Err(CommandError::invalid_input(format!(
            "the {role} {} is not a folder",
            path.display()
        )));
    }
    let identity = FileIdentity::of(&real).map_err(unreadable)?;
    Ok((path, real, identity))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;

    use super::*;
    use crate::error::ErrorKind;

    fn check(source: &Path, destination: &Path) -> Result<ImportPlan, CommandError> {
        validate(&ImportRequest {
            source: source.to_str().unwrap().into(),
            destination: destination.to_str().unwrap().into(),
            recursive: true,
            mode: ImportMode::Move,
            layout: Layout::Flat,
        })
    }

    fn assert_invalid(result: Result<ImportPlan, CommandError>) {
        assert_eq!(result.unwrap_err().kind, ErrorKind::InvalidInput);
    }

    #[test]
    fn parses_the_contract() {
        for (mode, expected_mode) in [("copy", ImportMode::Copy), ("move", ImportMode::Move)] {
            for (layout, expected_layout) in [
                ("yearDay", Layout::YearDay),
                ("yearMonth", Layout::YearMonth),
                ("day", Layout::Day),
                ("flat", Layout::Flat),
            ] {
                let request = parse(json!({
                    "source": "/a", "destination": "/b", "recursive": true,
                    "mode": mode, "layout": layout,
                }))
                .unwrap();
                assert_eq!(
                    (request.mode, request.layout),
                    (expected_mode, expected_layout)
                );
            }
        }
        for bad in [
            json!({}),
            json!({ "source": "/a", "destination": "/b", "recursive": true,
                    "mode": "add", "layout": "flat" }),
            json!({ "source": "/a", "destination": "/b", "recursive": true,
                    "mode": "copy", "layout": "week" }),
            json!({ "source": "/a", "destination": "/b", "recursive": "yes",
                    "mode": "copy", "layout": "flat" }),
        ] {
            assert_eq!(parse(bad).unwrap_err().kind, ErrorKind::InvalidInput);
        }
    }

    #[test]
    fn rejects_relative_missing_and_file_paths() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file.jpg");
        fs::write(&file, b"x").unwrap();
        let good = dir.path().join("good");
        fs::create_dir(&good).unwrap();
        for bad in [
            Path::new("relative/path"),
            Path::new(""),
            &dir.path().join("missing"),
            &good.join("../good"),
            &file,
        ] {
            assert_invalid(check(bad, &good));
            assert_invalid(check(&good, bad));
        }
    }

    #[test]
    fn rejects_a_destination_that_is_or_is_in_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("Card");
        let inside = source.join("sub/deep");
        fs::create_dir_all(&inside).unwrap();
        let other = dir.path().join("Card2");
        fs::create_dir(&other).unwrap();

        assert_invalid(check(&source, &source));
        assert_invalid(check(&source, &inside));
        // A common name prefix is not "inside".
        check(&source, &other).unwrap();
        // The source can be in the destination.
        check(&inside, &source).unwrap();

        // On a volume that ignores letter case, a different case is the
        // same folder. On other volumes, the folder does not exist.
        assert_invalid(check(&source, &dir.path().join("cARD/sub")));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_a_destination_in_the_source_through_links() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("card");
        let inside = source.join("sub");
        fs::create_dir_all(&inside).unwrap();
        let source_link = dir.path().join("source-link");
        let inside_link = dir.path().join("inside-link");
        symlink(&source, &source_link).unwrap();
        symlink(&inside, &inside_link).unwrap();

        assert_invalid(check(&source, &source_link));
        assert_invalid(check(&source_link, &source));
        assert_invalid(check(&source, &inside_link));
        assert_invalid(check(&source_link, &inside_link));
    }
}
