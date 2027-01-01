/**
 * The undo history of the develop settings. It has no DOM dependency.
 *
 * - A history has a start document, a list of steps, and a cursor. Cursor 0
 *   is the start document; cursor `n` is the document of step `n`.
 * - Edits with the same merge key that follow each other quickly merge into
 *   one step (a slider drag gives one step).
 * - `DevelopHistories` keeps one history for each photo.
 */
import type { DevelopDocument } from './settings';

/** The maximum number of steps of one photo. */
export const HISTORY_STEP_LIMIT = 100;
/** The maximum number of photos with a history. */
export const HISTORY_PHOTO_LIMIT = 50;
/** An edit merges into the last step when it comes sooner than this after the last edit of that step. */
export const HISTORY_MERGE_MS = 1000;

export type Clock = () => number;

/** The `crop` field of a document. `present` is false when the document has no such field. */
export interface CropField {
  readonly present: boolean;
  readonly value: unknown;
}

export function cropFieldOf(doc: DevelopDocument): CropField {
  return { present: 'crop' in doc, value: doc['crop'] };
}

/** Returns a copy of `doc` with the given `crop` field. */
export function withCropField(doc: DevelopDocument, crop: CropField): DevelopDocument {
  if (crop.present) {
    return { ...doc, crop: crop.value };
  }
  const { crop: _removed, ...rest } = doc;
  return rest as DevelopDocument;
}

/** The form of a value as the shell stores it: 32-bit numbers, and no meaning in the key order. */
function storedForm(value: unknown): unknown {
  if (typeof value === 'number') {
    return Math.fround(value);
  }
  if (Array.isArray(value)) {
    return value.map(storedForm);
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Readonly<Record<string, unknown>>;
    return Object.keys(record)
      .sort()
      .map((key) => [key, storedForm(record[key])]);
  }
  return value;
}

/**
 * True when the two documents are the same after a save and a load.
 *
 * `sameDocument` is not sufficient here: the shell keeps the numbers as 32-bit
 * values (0.35 loads as 0.3499999940395355) and writes the keys in its own
 * order.
 */
export function sameStoredDocument(a: DevelopDocument, b: DevelopDocument): boolean {
  return JSON.stringify(storedForm(a)) === JSON.stringify(storedForm(b));
}

export interface HistoryStep {
  readonly label: string;
  readonly document: DevelopDocument;
}

/** A step with a number that grows with the creation order. */
interface Entry extends HistoryStep {
  readonly id: number;
}

export class DevelopHistory {
  #start = $state.raw<Entry>() as Entry;
  #steps = $state.raw<readonly Entry[]>([]);
  #cursor = $state(0);
  #lastId = 0;
  /** The merge key and the time of the last edit, while a merge is possible. */
  #open: { readonly key: string; readonly time: number } | null = null;
  /** True during a pointer gesture: a pause then does not end the merge. */
  #held = false;
  readonly #now: Clock;

  constructor(start: DevelopDocument, now: Clock) {
    this.#start = { id: 0, label: 'Start', document: start };
    this.#now = now;
  }

  get steps(): readonly HistoryStep[] {
    return this.#steps;
  }

  get cursor(): number {
    return this.#cursor;
  }

  /** The document at the cursor. */
  get current(): DevelopDocument {
    return this.#entryAt(this.#cursor).document;
  }

  get canUndo(): boolean {
    return this.#cursor > 0;
  }

  get canRedo(): boolean {
    return this.#cursor < this.#steps.length;
  }

  /**
   * Adds the step that leads to `document`, and removes the redo steps. No
   * change gives no step. A `mergeKey` of null never merges.
   */
  record(document: DevelopDocument, label: string, mergeKey: string | null): void {
    if (sameStoredDocument(this.current, document)) {
      return;
    }
    const time = this.#now();
    const open = this.#open;
    const last = this.#steps.length;
    const merges =
      mergeKey !== null &&
      open !== null &&
      open.key === mergeKey &&
      (this.#held || time - open.time < HISTORY_MERGE_MS) &&
      this.#cursor === last &&
      last > 0;
    if (merges) {
      const kept = this.#steps.slice(0, -1);
      if (sameStoredDocument(this.#entryAt(last - 1).document, document)) {
        // The edits of the step cancel each other.
        this.#steps = kept;
        this.#cursor = kept.length;
        this.#open = null;
        return;
      }
      this.#steps = [...kept, { id: this.#entryAt(last).id, label, document }];
    } else {
      const steps: Entry[] = [...this.#steps.slice(0, this.#cursor), { id: ++this.#lastId, label, document }];
      while (steps.length > HISTORY_STEP_LIMIT) {
        // The oldest step becomes the start document.
        this.#start = steps.shift() as Entry; // The list is longer than the limit, so it is not empty.
      }
      this.#steps = steps;
      this.#cursor = steps.length;
    }
    this.#open = mergeKey === null ? null : { key: mergeKey, time };
  }

  /** The next edit starts a new step. */
  endMerge(): void {
    this.#open = null;
  }

  /**
   * Starts a pointer gesture. Until `release`, edits with the same merge key
   * are one step, also when the pointer rests longer than `HISTORY_MERGE_MS`.
   */
  hold(): void {
    this.#open = null;
    this.#held = true;
  }

  /** Ends the gesture. The next edit starts a new step. */
  release(): void {
    this.#open = null;
    this.#held = false;
  }

  /** Goes one step back. Returns the document, or null when there is no step. */
  undo(): DevelopDocument | null {
    return this.jump(this.#cursor - 1);
  }

  redo(): DevelopDocument | null {
    return this.jump(this.#cursor + 1);
  }

  /** Moves the cursor (0 = start). Returns the document, or null when the cursor does not move. */
  jump(index: number): DevelopDocument | null {
    this.#open = null;
    if (!Number.isInteger(index) || index < 0 || index > this.#steps.length || index === this.#cursor) {
      return null;
    }
    this.#cursor = index;
    return this.current;
  }

  /**
   * Replaces the document at the cursor with an equal one (see
   * `sameStoredDocument`), for example the one that the shell loaded.
   */
  adopt(document: DevelopDocument): void {
    if (this.#cursor === 0) {
      this.#start = { ...this.#start, document };
    } else {
      this.#steps = this.#steps.map((step, i) => (i === this.#cursor - 1 ? { ...step, document } : step));
    }
  }

  /** Ends the merge and returns a mark for `replaceCrop`. */
  mark(): number {
    this.#open = null;
    return this.#lastId;
  }

  /**
   * Takes a cancelled crop out of the steps that were made after `mark`: they
   * get the `crop` field, and a step that then changes nothing is removed.
   */
  replaceCrop(mark: number, crop: CropField): void {
    const rewrite = (entry: Entry): Entry =>
      entry.id > mark ? { ...entry, document: withCropField(entry.document, crop) } : entry;
    this.#start = rewrite(this.#start);
    const kept: Entry[] = [];
    let previous = this.#start.document;
    let cursor = this.#cursor;
    this.#steps.forEach((step, i) => {
      const next = rewrite(step);
      if (step.id > mark && sameStoredDocument(previous, next.document)) {
        if (i < this.#cursor) {
          cursor--;
        }
        return;
      }
      kept.push(next);
      previous = next.document;
    });
    this.#steps = kept;
    this.#cursor = cursor;
    this.#open = null;
  }

  /** The entry of a cursor position in `0..=steps.length`. */
  #entryAt(position: number): Entry {
    // Every caller gives a position in the range, so the step exists.
    return position === 0 ? this.#start : (this.#steps[position - 1] as Entry);
  }
}

export class DevelopHistories {
  /** The order of the keys is the order of use: the first is the oldest. */
  readonly #byPhoto = new Map<number, DevelopHistory>();
  readonly #now: Clock;

  constructor(now: Clock) {
    this.#now = now;
  }

  /**
   * The history for a photo with the loaded settings. It is the old history
   * when its current document equals the loaded settings, else a new one.
   */
  open(photoId: number, loaded: DevelopDocument): DevelopHistory {
    let history = this.#byPhoto.get(photoId);
    if (history !== undefined && sameStoredDocument(history.current, loaded)) {
      history.endMerge();
      history.adopt(loaded);
    } else {
      history = new DevelopHistory(loaded, this.#now);
    }
    this.#byPhoto.delete(photoId);
    this.#byPhoto.set(photoId, history);
    for (const oldest of this.#byPhoto.keys()) {
      if (this.#byPhoto.size <= HISTORY_PHOTO_LIMIT) {
        break;
      }
      this.#byPhoto.delete(oldest);
    }
    return history;
  }
}
