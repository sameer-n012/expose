/**
 * Types of the import commands of the Rust backend (copy and move jobs,
 * ADR 0038). Import in place uses `importFolder` of `../catalog`.
 *
 * They match the serde (camelCase) JSON of the desktop shell. Keep them in
 * sync.
 */
import type { ImportIssue } from '../catalog';

/** Add in place, copy to a destination, or move to a destination. */
export type ImportMode = 'add' | 'copy' | 'move';

/** The folder structure below the destination. */
export type ImportLayout = 'yearDay' | 'yearMonth' | 'day' | 'flat';

export interface ImportRequest {
  source: string;
  destination: string;
  recursive: boolean;
  mode: Exclude<ImportMode, 'add'>;
  layout: ImportLayout;
}

export type ImportEvent =
  | { kind: 'started'; jobId: number; total: number }
  | { kind: 'progress'; jobId: number; done: number; total: number; fileName: string }
  | {
      kind: 'finished';
      jobId: number;
      /** Photos added to the catalog. */
      imported: number;
      /** Files that the catalog knows already, or that are at the destination already. */
      skipped: number;
      failed: number;
      /** Source files removed. */
      moved: number;
      cancelled: boolean;
      destination: string;
      /** At most 200 entries. `issueCount` is the full number. */
      issues: ImportIssue[];
      issueCount: number;
    };
