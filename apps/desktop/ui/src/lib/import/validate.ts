/**
 * Validation of the import choices. This is a text check only, so that the
 * dialog can show a problem early. The shell does the real check (links,
 * letter case, missing folders).
 */
import { isAbsolutePath } from '../export/validate';
import type { ImportForm } from './options';

export interface ImportFormErrors {
  source?: string;
  destination?: string;
}

/** One separator style, no empty or "." parts, and no separator at the end. */
function normalizePath(path: string): string {
  const parts = path.replaceAll('\\', '/').split('/');
  // The first part stays: it is empty for a POSIX path.
  const kept = parts.filter((part, index) => index === 0 || (part !== '' && part !== '.'));
  return kept.join('/');
}

/** True if `path` is `folder` or is in it. */
export function isSameOrInside(path: string, folder: string): boolean {
  const child = normalizePath(path);
  const parent = normalizePath(folder);
  return child === parent || child.startsWith(`${parent}/`);
}

/**
 * Checks the folders. Add needs the source only.
 * @returns the error text per field. An empty object means: valid.
 */
export function validateForm(form: ImportForm): ImportFormErrors {
  const errors: ImportFormErrors = {};
  if (form.source === '') {
    errors.source = 'Choose a source folder.';
  } else if (!isAbsolutePath(form.source)) {
    errors.source = 'The source must be an absolute path.';
  }
  if (form.mode === 'add') {
    return errors;
  }
  if (form.destination === '') {
    errors.destination = 'Choose a destination folder.';
  } else if (!isAbsolutePath(form.destination)) {
    errors.destination = 'The destination must be an absolute path.';
  } else if (errors.source === undefined && isSameOrInside(form.destination, form.source)) {
    errors.destination = 'The destination must not be the source folder or a folder in it.';
  }
  return errors;
}
