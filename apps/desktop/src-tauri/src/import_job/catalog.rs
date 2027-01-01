//! The catalog work of an import job.
//!
//! Each function of [`ImportCatalog`] holds the catalog lock only for the
//! database work. The file work of [`KnownFiles`] has no lock.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use expose_catalog::{AddOutcome, CatalogStore, ImageInfo, NewPhoto, PhotoId, PhotoQuery};

use super::files::{Fault, FileIdentity};
use crate::error::CommandError;
use crate::state::CatalogState;

/// The photo files of one catalog folder.
#[derive(Debug)]
pub(super) struct FolderPhotos {
    pub(super) folder: PathBuf,
    pub(super) names: Vec<String>,
}

/// The catalog functions that the job needs. Tests replace them to cause
/// failures.
pub(super) trait ImportCatalog {
    /// Returns all photos of the catalog, and the highest photo id.
    fn all_photos(&self) -> Result<(Vec<FolderPhotos>, i64), CommandError>;

    /// Returns the file of a photo, or `None` if the id does not exist.
    fn photo_path(&self, id: PhotoId) -> Result<Option<PathBuf>, CommandError>;

    /// Returns the photo with this file.
    fn find_photo(&self, path: &Path) -> Result<Option<PhotoId>, CommandError>;

    /// Returns `true` if `path` is a photo or a file of an editor output.
    fn is_known(&self, path: &Path) -> Result<bool, CommandError>;

    /// Returns the photo file names of a folder.
    fn names_in(&self, folder: &Path) -> Result<HashSet<String>, CommandError>;

    /// Adds one photo. The row is committed when the function returns.
    fn add(&self, folder: &Path, photo: NewPhoto) -> Result<AddOutcome, CommandError>;

    /// Stores the capture time and the size of a photo.
    fn set_info(&self, id: PhotoId, info: ImageInfo) -> Result<(), CommandError>;
}

impl ImportCatalog for CatalogState {
    fn all_photos(&self) -> Result<(Vec<FolderPhotos>, i64), CommandError> {
        // One lock for all reads: a photo that is added later has an id
        // above the highest id of this list.
        let store = self.lock()?;
        let mut highest = 0;
        let mut folders = Vec::new();
        for folder in store.list_folders()? {
            let photos = store.list_photos(&PhotoQuery::new(folder.id))?;
            highest = photos
                .iter()
                .map(|photo| photo.id.0)
                .fold(highest, i64::max);
            folders.push(FolderPhotos {
                folder: folder.path,
                names: photos.into_iter().map(|photo| photo.file_name).collect(),
            });
        }
        Ok((folders, highest))
    }

    fn photo_path(&self, id: PhotoId) -> Result<Option<PathBuf>, CommandError> {
        Ok(self.lock()?.photo_path(id)?)
    }

    fn find_photo(&self, path: &Path) -> Result<Option<PhotoId>, CommandError> {
        Ok(self.lock()?.find_photo_by_path(path)?)
    }

    fn is_known(&self, path: &Path) -> Result<bool, CommandError> {
        let store = self.lock()?;
        Ok(store.find_photo_by_path(path)?.is_some() || store.is_editor_output_path(path)?)
    }

    fn names_in(&self, folder: &Path) -> Result<HashSet<String>, CommandError> {
        let store = self.lock()?;
        match store.find_folder(folder)? {
            Some(folder) => Ok(store.known_file_names(folder.id)?),
            None => Ok(HashSet::new()),
        }
    }

    fn add(&self, folder: &Path, photo: NewPhoto) -> Result<AddOutcome, CommandError> {
        let mut store = self.lock()?;
        let folder = store.add_folder(folder)?;
        store
            .add_photos(folder.id, &[photo])?
            .into_iter()
            .next()
            .ok_or_else(|| CommandError::internal("the catalog gave no result for the photo"))
    }

    fn set_info(&self, id: PhotoId, info: ImageInfo) -> Result<(), CommandError> {
        Ok(self.lock()?.set_image_info(id, info)?)
    }
}

/// The identities of all photo files that the catalog knows.
///
/// A comparison of paths is not sufficient before the removal of a source
/// file: the catalog can know the file through a link, or with other letter
/// case. The identity finds these cases too.
#[derive(Debug)]
pub(super) struct KnownFiles {
    identities: HashSet<FileIdentity>,
    /// The first photo id that is not in `identities`.
    next_id: i64,
}

impl KnownFiles {
    /// Reads the identity of each catalog photo from the file system.
    pub(super) fn load(
        catalog: &dyn ImportCatalog,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Self, Fault> {
        let (folders, highest) = catalog.all_photos().map_err(|error| {
            Fault::Stop(format!("cannot read the photos of the catalog: {error}"))
        })?;
        let mut known = Self {
            identities: HashSet::new(),
            next_id: highest + 1,
        };
        for FolderPhotos { folder, names } in folders {
            // All photos of a missing folder are missing. This saves many
            // slow calls if a volume is not connected.
            if let Err(error) = std::fs::metadata(&folder) {
                if error.kind() == std::io::ErrorKind::NotFound {
                    continue;
                }
            }
            for name in names {
                if cancelled() {
                    return Err(Fault::Cancelled);
                }
                known.insert(&folder.join(name));
            }
        }
        Ok(known)
    }

    /// Adds the photos that the catalog got after the last call (from this
    /// job or from a different command). New photos always get the next
    /// free id.
    pub(super) fn refresh(&mut self, catalog: &dyn ImportCatalog) -> Result<(), CommandError> {
        while let Some(path) = catalog.photo_path(PhotoId(self.next_id))? {
            self.insert(&path);
            self.next_id += 1;
        }
        Ok(())
    }

    pub(super) fn contains(&self, identity: &FileIdentity) -> bool {
        self.identities.contains(identity)
    }

    fn insert(&mut self, path: &Path) {
        match FileIdentity::of(path) {
            Ok(identity) => {
                self.identities.insert(identity);
            }
            // A missing photo cannot be a source file. The check by path in
            // the job does not use the file system.
            Err(error) => {
                tracing::debug!(path = %path.display(), %error, "cannot identify a catalog photo");
            }
        }
    }
}
