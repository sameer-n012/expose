/**
 * Shares one frame transport between the main preview and the "before"
 * preview.
 *
 * The shell has one waiting slot for the frame requests of all sessions: a
 * new request replaces the waiting one, which then fails with `superseded`.
 * Thus a before request must never go out while a main request is in
 * flight.
 *
 * - `main` passes requests on at once and counts them.
 * - `before` keeps at most one waiting request. It sends it when no main
 *   request is in flight. A newer before request replaces the waiting one.
 *   If the shell replaces a sent before request, and no newer one exists, it
 *   is sent again.
 *
 * Each send of a before request starts from a timer. This lets the main
 * client send its next request first, and it prevents a busy loop.
 */
import { isSuperseded } from './previewClient';
import type { DevelopSettingsJson, FrameTransport, RenderOptions } from './transport';

/** The wait before a before request is sent again after `superseded`. */
export const BEFORE_RETRY_MS = 30;

interface Job {
  readonly id: number;
  readonly session: number;
  readonly settings: DevelopSettingsJson;
  readonly options: RenderOptions | undefined;
  readonly resolve: (body: ArrayBuffer) => void;
  readonly reject: (error: unknown) => void;
}

/** The error of a before request that is not sent. `isSuperseded` is true for it. */
function replaced(): { kind: 'superseded'; message: string } {
  return { kind: 'superseded', message: 'The before frame request is no longer necessary.' };
}

export class CompareTransport {
  /** The transport of the main preview. */
  readonly main: FrameTransport;
  /** The transport of the before preview. */
  readonly before: FrameTransport;

  readonly #base: FrameTransport;
  #mainInFlight = 0;
  #waiting: Job | null = null;
  /** The id of the newest before request. Older requests are not sent again. */
  #newest = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #disposed = false;

  constructor(base: FrameTransport) {
    this.#base = base;
    this.main = {
      name: base.name,
      render: (session, settings, options) => this.#renderMain(session, settings, options),
    };
    this.before = {
      name: base.name,
      render: (session, settings, options) => this.#renderBefore(session, settings, options),
    };
  }

  /** Rejects the waiting before request. A sent one is not sent again. */
  cancelBefore(): void {
    this.#newest += 1;
    this.#dropWaiting();
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** Cancels the before requests; later ones fail at once. `main` still works. */
  dispose(): void {
    this.#disposed = true;
    this.cancelBefore();
  }

  async #renderMain(session: number, settings: DevelopSettingsJson, options?: RenderOptions): Promise<ArrayBuffer> {
    // A before request of another session is out of date.
    if (this.#waiting !== null && this.#waiting.session !== session) {
      this.#dropWaiting();
    }
    this.#mainInFlight += 1;
    try {
      return await this.#base.render(session, settings, options);
    } finally {
      this.#mainInFlight -= 1;
      this.#schedule(0);
    }
  }

  #renderBefore(session: number, settings: DevelopSettingsJson, options?: RenderOptions): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      if (this.#disposed) {
        reject(replaced());
        return;
      }
      this.#dropWaiting();
      this.#newest += 1;
      this.#waiting = { id: this.#newest, session, settings, options, resolve, reject };
      this.#schedule(0);
    });
  }

  #dropWaiting(): void {
    const job = this.#waiting;
    this.#waiting = null;
    job?.reject(replaced());
  }

  #schedule(delayMs: number): void {
    // While a main request is in flight, its end calls this again.
    if (this.#waiting === null || this.#timer !== null || this.#mainInFlight > 0) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      const job = this.#waiting;
      if (job === null || this.#mainInFlight > 0) {
        return;
      }
      this.#waiting = null;
      void this.#send(job);
    }, delayMs);
  }

  async #send(job: Job): Promise<void> {
    try {
      job.resolve(await this.#base.render(job.session, job.settings, job.options));
    } catch (error: unknown) {
      if (isSuperseded(error) && job.id === this.#newest) {
        // `newest` also changes on cancel and dispose.
        this.#waiting = job;
        this.#schedule(BEFORE_RETRY_MS);
      } else {
        job.reject(error);
      }
    }
  }
}
