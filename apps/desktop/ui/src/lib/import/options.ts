/**
 * The choices of the import dialog and their storage.
 *
 * The UI keeps the last choices. It never opens with Move, because Move
 * removes files: a stored Move becomes Add.
 */
import type { ImportLayout, ImportMode } from './types';

export interface ImportForm {
  /** Source folder. Empty: not chosen. */
  source: string;
  mode: ImportMode;
  /** Destination folder of Copy and Move. Empty: not chosen. */
  destination: string;
  layout: ImportLayout;
  /** Include the subfolders of the source. */
  recursive: boolean;
}

export function defaultForm(): ImportForm {
  return { source: '', mode: 'add', destination: '', layout: 'yearDay', recursive: true };
}

/** The mode that the dialog opens with, after `last`. */
export function openingMode(last: ImportMode): ImportMode {
  return last === 'move' ? 'add' : last;
}

/** The key of the stored choices in `localStorage`. */
export const STORAGE_KEY = 'expose.import.options';

const MODES: readonly ImportMode[] = ['add', 'copy', 'move'];
const LAYOUTS: readonly ImportLayout[] = ['yearDay', 'yearMonth', 'day', 'flat'];

function textOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find((item) => item === value) ?? fallback;
}

/** Reads stored data. Each field that is not valid gets its default. */
function parseForm(data: unknown): ImportForm | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return null;
  }
  const stored = data as Record<string, unknown>;
  const base = defaultForm();
  return {
    source: textOr(stored['source'], base.source),
    mode: openingMode(oneOf(stored['mode'], MODES, base.mode)),
    destination: textOr(stored['destination'], base.destination),
    layout: oneOf(stored['layout'], LAYOUTS, base.layout),
    recursive: typeof stored['recursive'] === 'boolean' ? stored['recursive'] : base.recursive,
  };
}

export function loadForm(storage: Pick<Storage, 'getItem'> | null = defaultStorage()): ImportForm {
  if (storage === null) {
    return defaultForm();
  }
  try {
    const text = storage.getItem(STORAGE_KEY);
    if (text === null) {
      return defaultForm();
    }
    const form = parseForm(JSON.parse(text));
    if (form === null) {
      console.warn('The stored import options are not an object. The defaults are used.');
      return defaultForm();
    }
    return form;
  } catch (error: unknown) {
    console.warn('The stored import options cannot be read. The defaults are used.', error);
    return defaultForm();
  }
}

/** Stores the choices. A storage error only gives a console warning. */
export function saveForm(form: ImportForm, storage: Pick<Storage, 'setItem'> | null = defaultStorage()): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(form));
  } catch (error: unknown) {
    console.warn('The import options cannot be stored.', error);
  }
}

/** The browser storage, or null if it is missing or access is denied. */
function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch (error: unknown) {
    // Access to `localStorage` can throw (for example when storage is blocked).
    console.warn('The browser storage is not available.', error);
    return null;
  }
}
