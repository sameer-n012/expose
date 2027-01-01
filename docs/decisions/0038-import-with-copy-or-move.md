# 0038 — Library: import with copy or move

- **Status:** Accepted
- **Date:** 2027-01-01
- **Decided by:** Operator (copy and move are both in the first version), Claude (details)

## Context

Import only adds photos in place. The P1 item "Import with copy/move to a managed folder structure (date-based templates)" of section 1.1 is open. "Move" is the first function that removes an original file from its place. ADR 0010 says that originals are read-only, so this needs strict rules.

## Decisions

### Use

- "Import" opens a dialog: source folder, mode (Add, Copy, Move), destination folder, folder structure, and "Include subfolders". The default mode is Add, as before. The UI keeps the last choices, but it always starts with Add if the last mode was Move.
- Folder structures below the destination: year and day (`2024/2024-05-01`), year and month (`2024/2024-05`), day (`2024-05-01`), and one folder. The date is the capture time. Without a capture time, it is the modification time of the file.
- An import runs as a job with progress and cancel.

### Safety rules

- Each file goes to a temporary name in the destination folder. The job writes it to the disk, reads it back, and compares it with the source. Only then does the file get its final name. The job never replaces an existing file.
- Move = copy, check, add to the catalog, and then remove the source file. The job removes a source file only if all earlier steps succeeded and the size and the modification time of the source did not change.
- Move does not remove a file that the catalog already contains. It skips the file and reports it, because the catalog would lose its photo.
- A cancel stops between two files, or during a copy. Files that are complete stay. A source file is never removed after a cancel, unless its own import is complete.
- The destination must not be the source folder or a folder in it.

### Names

- A file keeps its name. If a different file has this name, the new file gets a number (`IMG_1-2.jpg`).
- If the same file is already at the destination, the job makes no second copy. It adds the existing file to the catalog if necessary. In the Move mode, the source file stays, and the job reports it.

### Details from the implementation

- The final name is a hard link to the checked temporary file. A hard link fails if the name exists, but a rename could replace a file. On a volume without hard links (for example exFAT), the job makes the final file with "create new", and copies and checks the data again.
- In the Move mode, the job also finds catalog files through links, by device and inode. It reads the file status of each catalog photo one time at the start.
- If the system cannot flush the copy or its folder, the photo is imported, but the source file stays.
- The name of a missing catalog photo is not free. Otherwise, the new file would get the edits of the missing photo.
- The job ignores links in the source folder. It never removes a folder, and it never makes the destination folder itself (a volume could be disconnected).
- The job stops early when the disk is full or read-only, when the source or destination folder is gone, or when the database fails.
- The date of a file without a capture time is its UTC date.

### Code

- The shell has the job (`import_start`, `import_cancel`, and progress events through a channel, as in the export). The catalog crate does not change.

## Consequences

- A move on one volume copies the data and is slower than a rename, but one path with a full check is simpler and safer.
- Removed source files do not go to the Trash.
- Files that the import does not support (sidecar files, videos) stay in the source folder.

- The read-back can come from the system file cache and not from the disk.

## Open

- A copy does not keep extended attributes (for example Finder tags) or the creation date. After a move, they are lost.
- Copy or move sidecar files together with the photo.
- Name templates, duplicate detection for the full catalog, and a second backup copy (P2 and P3 items).
