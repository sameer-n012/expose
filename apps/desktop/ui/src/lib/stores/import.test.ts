/** Tests of the import store: events, cancel, errors, refresh, and one job at a time. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportReport } from '../catalog';
import { defaultForm, type ImportForm } from '../import/options';
import type { ImportEvent, ImportRequest } from '../import/types';
import { ImportStore, type ImportApi } from './import.svelte';
import { ToastStore } from './toasts.svelte';

const REPORT: ImportReport = { root: '/card', added: 2, skipped: 1, ignored: 0, addedIds: [], errors: [] };

function finished(over: Partial<Extract<ImportEvent, { kind: 'finished' }>> = {}): ImportEvent {
  return {
    kind: 'finished',
    jobId: 7,
    imported: 3,
    skipped: 1,
    failed: 0,
    moved: 0,
    cancelled: false,
    destination: '/pictures',
    issues: [],
    issueCount: 0,
    ...over,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: Deferred<T>['resolve'] = () => undefined;
  let reject: Deferred<T>['reject'] = () => undefined;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let toasts: ToastStore;

function setup(over: Partial<ImportForm> = {}) {
  const starts: { request: ImportRequest; emit: (event: ImportEvent) => void; answer: Deferred<number> }[] = [];
  const adds: Deferred<ImportReport>[] = [];
  const cancel = vi.fn(async (_jobId: number) => undefined);
  const api: ImportApi = {
    add: vi.fn(() => {
      const answer = deferred<ImportReport>();
      adds.push(answer);
      return answer.promise;
    }),
    start: vi.fn((request, emit) => {
      const answer = deferred<number>();
      starts.push({ request, emit, answer });
      return answer.promise;
    }),
    cancel,
  };
  const onDone = vi.fn(async () => undefined);
  const saveForm = vi.fn();
  const store = new ImportStore({
    toasts,
    onDone,
    api,
    saveForm,
    loadForm: () => ({ ...defaultForm(), source: '/card', destination: '/pictures', mode: 'copy', ...over }),
  });
  store.openDialog();
  const job = (index = 0) => {
    const found = starts[index];
    if (found === undefined) {
      throw new Error(`There is no job ${index}.`);
    }
    return found;
  };
  return { store, api, adds, job, cancel, onDone, saveForm };
}

beforeEach(() => {
  toasts = new ToastStore();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  toasts.clear();
  vi.restoreAllMocks();
});

describe('add in place', () => {
  it('keeps the dialog open until the command answers, then closes, reports, and refreshes', async () => {
    const { store, api, adds, onDone } = setup({ mode: 'add' });
    const run = store.submit();
    expect(api.add).toHaveBeenCalledWith('/card', true);
    expect(store.busy).toBe(true);
    expect(store.isOpen).toBe(true);
    expect(store.showsProgress).toBe(false);
    adds[0]?.resolve(REPORT);
    await run;
    expect(store.isOpen).toBe(false);
    expect(store.busy).toBe(false);
    expect(onDone).toHaveBeenCalledOnce();
    expect(toasts.items[0]).toMatchObject({ kind: 'success', message: 'Imported 2 photos. Skipped 1. Errors: 0.' });
  });

  it('shows the error in the dialog, or as a toast if the dialog is closed', async () => {
    const { store, adds, onDone } = setup({ mode: 'add' });
    let run = store.submit();
    adds[0]?.reject({ kind: 'io', message: 'No access.' });
    await run;
    expect(store.error).toBe('No access.');
    expect(store.isOpen).toBe(true);
    expect(store.busy).toBe(false);
    expect(toasts.items).toHaveLength(0);

    run = store.submit();
    expect(store.error).toBeNull();
    store.closeDialog();
    adds[1]?.reject({ kind: 'io', message: 'No access.' });
    await run;
    expect(toasts.items[0]).toMatchObject({ kind: 'error', detail: 'No access.' });
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe('copy and move', () => {
  it('follows the events of a job that the start call answered first', async () => {
    const { store, job, onDone, saveForm } = setup();
    const run = store.submit();
    expect(job().request).toEqual({
      source: '/card',
      destination: '/pictures',
      recursive: true,
      mode: 'copy',
      layout: 'yearDay',
    });
    expect(saveForm).toHaveBeenCalledOnce();
    job().answer.resolve(7);
    await run;
    expect(store.isOpen).toBe(false);
    expect(store.jobId).toBe(7);

    job().emit({ kind: 'started', jobId: 7, total: 4 });
    job().emit({ kind: 'progress', jobId: 7, done: 2, total: 4, fileName: 'IMG_2.jpg' });
    expect([store.done, store.total, store.fileName]).toEqual([2, 4, 'IMG_2.jpg']);
    expect(store.showsProgress).toBe(true);
    expect(onDone).not.toHaveBeenCalled();

    job().emit(finished());
    expect(store.busy).toBe(false);
    expect(onDone).toHaveBeenCalledOnce();
    expect(toasts.items).toHaveLength(1);
    expect(toasts.items[0]).toMatchObject({ kind: 'success', message: 'Imported 3 photos. Skipped 1. Failed: 0.' });
  });

  it('handles all events before the start call answers', async () => {
    const { store, job, onDone } = setup();
    const run = store.submit();
    job().emit({ kind: 'started', jobId: 7, total: 1 });
    job().emit({ kind: 'progress', jobId: 7, done: 1, total: 1, fileName: 'a.jpg' });
    job().emit(finished());
    expect(store.busy).toBe(false);
    expect(store.isOpen).toBe(false);

    // The late answer must not change a dialog that the user opened again.
    store.openDialog();
    job().answer.resolve(7);
    await run;
    expect(store.isOpen).toBe(true);
    expect(store.busy).toBe(false);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('reports removed originals and the first issue for Move', async () => {
    const { store, job } = setup();
    store.setMode('move');
    const run = store.submit();
    job().answer.resolve(7);
    await run;
    job().emit(
      finished({ moved: 2, failed: 1, issueCount: 250, issues: [{ path: '/card/x.jpg', message: 'Changed.' }] }),
    );
    expect(toasts.items[0]).toMatchObject({
      kind: 'warning',
      message: 'Imported 3 photos. Skipped 1. Failed: 1. Originals removed: 2. Issues: 250.',
      detail: '/card/x.jpg: Changed.',
    });
    // The dialog opens with Add after a Move.
    store.openDialog();
    expect(store.form.mode).toBe('add');
  });

  it('cancels, says that finished files stay, and refreshes', async () => {
    const { store, job, cancel, onDone } = setup();
    const run = store.submit();
    job().answer.resolve(7);
    await run;
    await store.cancel();
    await store.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(7);
    expect(store.cancelling).toBe(true);
    job().emit(finished({ cancelled: true }));
    expect(store.cancelling).toBe(false);
    expect(onDone).toHaveBeenCalledOnce();
    expect(toasts.items[0]).toMatchObject({
      kind: 'info',
      message: 'Import cancelled. Imported 3 photos. Skipped 1. Failed: 0. Finished files stay.',
    });
  });

  it.each(['the started event', 'the start call'])('sends an early cancel when %s gives the id', async (source) => {
    const { store, job, cancel } = setup();
    const run = store.submit();
    await store.cancel();
    expect(cancel).not.toHaveBeenCalled();
    if (source === 'the started event') {
      job().emit({ kind: 'started', jobId: 7, total: 2 });
      expect(cancel).toHaveBeenCalledWith(7);
    }
    job().answer.resolve(7);
    await run;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(7);
  });

  it('keeps the job running if the cancel call fails', async () => {
    const { store, job, cancel } = setup();
    cancel.mockRejectedValueOnce(new Error('gone'));
    const run = store.submit();
    job().answer.resolve(7);
    await run;
    await store.cancel();
    expect(store.cancelling).toBe(false);
    expect(store.busy).toBe(true);
    expect(toasts.items[0]).toMatchObject({ kind: 'error', detail: 'gone' });
  });

  it('keeps the dialog open and shows the error if the start fails', async () => {
    const { store, job, onDone } = setup();
    const run = store.submit();
    job().answer.reject({ kind: 'invalid', message: 'The destination is in the source.' });
    await run;
    expect(store.error).toBe('The destination is in the source.');
    expect(store.isOpen).toBe(true);
    expect(store.busy).toBe(false);
    expect(onDone).not.toHaveBeenCalled();
    // A new choice removes the old error.
    store.setMode('move');
    expect(store.error).toBeNull();
  });

  it('runs one import at a time and drops the events of an old job', async () => {
    const { store, api, job } = setup();
    const first = store.submit();
    void store.submit();
    expect(api.start).toHaveBeenCalledTimes(1);
    job().answer.resolve(7);
    await first;
    store.openDialog();
    expect(store.isOpen).toBe(false);
    expect(toasts.items[0]?.message).toBe('An import is running. Wait until it finishes.');
    job().emit(finished());

    store.openDialog();
    void store.submit();
    job(0).emit({ kind: 'progress', jobId: 7, done: 9, total: 9, fileName: 'old.jpg' });
    expect(store.done).toBe(0);
    expect(store.fileName).toBe('');
  });

  it('does not start with a destination in the source', async () => {
    const { store, api } = setup({ destination: '/card/sub' });
    await store.submit();
    expect(api.start).not.toHaveBeenCalled();
  });
});
