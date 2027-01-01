/**
 * State of the import: the dialog (its choices and the last error) and the
 * import that runs.
 *
 * - Add in place is one command. The dialog stays open until it answers.
 * - Copy and Move are jobs. The dialog closes when the job starts, and the
 *   job sends progress events. Events can arrive before the start call
 *   answers.
 * - Only one import runs at a time.
 * - At the end, a toast shows the result, and the library loads again.
 */
import { importFolder, pickFolder, type ImportReport } from '../catalog';
import { cancelImport, startImport } from '../import/api';
import { defaultForm, loadForm, openingMode, saveForm, type ImportForm } from '../import/options';
import type { ImportEvent, ImportMode, ImportRequest } from '../import/types';
import { validateForm, type ImportFormErrors } from '../import/validate';
import { describeError, type ToastStore } from './toasts.svelte';

export interface ImportApi {
  add(path: string, recursive: boolean): Promise<ImportReport>;
  start(request: ImportRequest, onEvent: (event: ImportEvent) => void): Promise<number>;
  cancel(jobId: number): Promise<void>;
}

export interface ImportStoreOptions {
  readonly toasts: Pick<ToastStore, 'error' | 'info' | 'success' | 'warning'>;
  /** Loads the library again after an import. */
  readonly onDone: () => Promise<void>;
  readonly api?: ImportApi;
  /** Chooses a folder. Default: the native folder dialog. */
  readonly pickFolder?: () => Promise<string | null>;
  /** Loads the choices at the start. Default: the stored choices. */
  readonly loadForm?: () => ImportForm;
  /** Stores the choices at a start. Default: browser storage. */
  readonly saveForm?: (form: ImportForm) => void;
}

export type ImportPhase = 'idle' | 'starting' | 'running';

type FinishedEvent = Extract<ImportEvent, { kind: 'finished' }>;

const REAL_API: ImportApi = { add: importFolder, start: startImport, cancel: cancelImport };

export class ImportStore {
  isOpen = $state(false);
  form = $state<ImportForm>(defaultForm());
  /** The error of the shell that the dialog shows. */
  error = $state<string | null>(null);

  phase = $state<ImportPhase>('idle');
  /** The mode of the import that runs (or ran last). The form can change after the start. */
  jobMode = $state<ImportMode>('add');
  jobId = $state<number | null>(null);
  total = $state(0);
  done = $state(0);
  fileName = $state('');
  /** True after the user asks to cancel and before the job finishes. */
  cancelling = $state(false);

  readonly #toasts: ImportStoreOptions['toasts'];
  readonly #onDone: () => Promise<void>;
  readonly #api: ImportApi;
  readonly #pick: () => Promise<string | null>;
  readonly #save: (form: ImportForm) => void;
  /** The number of the current job. Events of an earlier job are dropped. */
  #run = 0;
  /** True if the user cancelled before the job id was known. */
  #cancelWanted = false;

  constructor(options: ImportStoreOptions) {
    this.#toasts = options.toasts;
    this.#onDone = options.onDone;
    this.#api = options.api ?? REAL_API;
    this.#pick = options.pickFolder ?? pickFolder;
    this.#save = options.saveForm ?? ((form) => saveForm(form));
    this.form = (options.loadForm ?? loadForm)();
  }

  /** True while an import starts or runs. */
  get busy(): boolean {
    return this.phase !== 'idle';
  }

  /** True while a job with progress (Copy or Move) starts or runs. */
  get showsProgress(): boolean {
    return this.busy && this.jobMode !== 'add';
  }

  /** The error text per folder of the dialog. */
  get errors(): ImportFormErrors {
    return validateForm(this.form);
  }

  openDialog(): void {
    if (this.busy) {
      this.#toasts.info('An import is running. Wait until it finishes.');
      return;
    }
    this.form.mode = openingMode(this.form.mode);
    this.error = null;
    this.isOpen = true;
  }

  /** Closes the dialog. It does not stop an import that runs. */
  closeDialog(): void {
    this.isOpen = false;
  }

  setMode(mode: ImportMode): void {
    this.form.mode = mode;
    this.error = null;
  }

  chooseSource(): Promise<void> {
    return this.#choose('source');
  }

  chooseDestination(): Promise<void> {
    return this.#choose('destination');
  }

  /** Starts the import of the dialog. It does nothing if the choices are not valid. */
  async submit(): Promise<void> {
    if (!this.isOpen || this.busy || Object.keys(this.errors).length > 0) {
      return;
    }
    const { source, destination, recursive, mode, layout } = this.form;
    this.#save(this.form);
    this.error = null;
    this.jobMode = mode;
    this.jobId = null;
    this.total = 0;
    this.done = 0;
    this.fileName = '';
    this.cancelling = false;
    this.#cancelWanted = false;
    if (mode === 'add') {
      await this.#add(source, recursive);
    } else {
      await this.#startJob({ source, destination, recursive, mode, layout });
    }
  }

  /** Asks the job to stop. Files that are complete stay. Add cannot be cancelled. */
  async cancel(): Promise<void> {
    if (!this.showsProgress || this.cancelling) {
      return;
    }
    this.cancelling = true;
    if (this.jobId === null) {
      this.#cancelWanted = true;
      return;
    }
    await this.#sendCancel(this.jobId);
  }

  async #choose(field: 'source' | 'destination'): Promise<void> {
    try {
      const path = await this.#pick();
      if (path !== null) {
        this.form[field] = path;
        this.error = null;
      }
    } catch (error: unknown) {
      this.error = `Choosing the folder failed: ${describeError(error)}`;
    }
  }

  async #add(source: string, recursive: boolean): Promise<void> {
    this.phase = 'running';
    try {
      let report: ImportReport;
      try {
        report = await this.#api.add(source, recursive);
      } catch (error: unknown) {
        this.#fail(error);
        return;
      }
      this.closeDialog();
      const message = `Imported ${report.added} photos. Skipped ${report.skipped}. Errors: ${report.errors.length}.`;
      const first = report.errors[0];
      if (first === undefined) {
        this.#toasts.success(message);
      } else {
        this.#toasts.warning(message, { detail: `${first.path}: ${first.message}` });
      }
      await this.#onDone();
    } finally {
      this.phase = 'idle';
    }
  }

  async #startJob(request: ImportRequest): Promise<void> {
    const run = ++this.#run;
    this.phase = 'starting';
    let jobId: number;
    try {
      jobId = await this.#api.start(request, (event) => this.#onEvent(run, event));
    } catch (error: unknown) {
      if (run === this.#run && this.busy) {
        this.phase = 'idle';
        this.#fail(error);
      }
      return;
    }
    // The job can be finished already. Then there is nothing left to do.
    if (run !== this.#run || !this.busy) {
      return;
    }
    this.phase = 'running';
    this.closeDialog();
    this.#adoptJob(jobId);
  }

  /** Shows a failed start in the dialog, or as a toast if the user closed it. */
  #fail(error: unknown): void {
    if (this.isOpen) {
      this.error = describeError(error);
    } else {
      this.#toasts.error('Import photos failed.', error);
    }
  }

  #adoptJob(jobId: number): void {
    if (this.jobId !== null) {
      return;
    }
    this.jobId = jobId;
    if (this.#cancelWanted) {
      this.#cancelWanted = false;
      void this.#sendCancel(jobId);
    }
  }

  async #sendCancel(jobId: number): Promise<void> {
    try {
      await this.#api.cancel(jobId);
    } catch (error: unknown) {
      this.cancelling = false;
      this.#toasts.error('Cancelling the import failed.', error);
    }
  }

  #onEvent(run: number, event: ImportEvent): void {
    if (run !== this.#run || !this.busy) {
      return;
    }
    switch (event.kind) {
      case 'started':
        this.total = event.total;
        this.phase = 'running';
        this.#adoptJob(event.jobId);
        break;
      case 'progress':
        this.done = event.done;
        this.total = event.total;
        this.fileName = event.fileName;
        break;
      case 'finished':
        this.#finish(event);
        break;
    }
  }

  #finish(event: FinishedEvent): void {
    this.phase = 'idle';
    this.cancelling = false;
    this.#cancelWanted = false;
    // The finish can come before the start call answers.
    this.closeDialog();

    const parts = [`Imported ${event.imported} photos.`, `Skipped ${event.skipped}.`, `Failed: ${event.failed}.`];
    if (this.jobMode === 'move') {
      parts.push(`Originals removed: ${event.moved}.`);
    }
    if (event.issueCount > 0) {
      parts.push(`Issues: ${event.issueCount}.`);
    }
    if (event.cancelled) {
      parts.unshift('Import cancelled.');
      parts.push('Finished files stay.');
    }
    const message = parts.join(' ');

    const first = event.issues[0];
    if (first !== undefined) {
      this.#toasts.warning(message, { detail: `${first.path}: ${first.message}` });
    } else if (event.failed > 0 || event.issueCount > 0) {
      this.#toasts.warning(message);
    } else if (event.cancelled) {
      this.#toasts.info(message);
    } else {
      this.#toasts.success(message);
    }
    void this.#onDone();
  }
}
