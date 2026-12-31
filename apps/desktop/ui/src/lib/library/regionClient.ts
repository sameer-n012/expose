/**
 * Sends the region requests of the loupe: at most one in flight, and only the
 * newest waiting one (latest wins). Answers for an old source (session or
 * settings) are dropped. No DOM use.
 *
 * The callbacks run while the request still counts as in flight. Thus a
 * `request` or `cancel` from a callback replaces the waiting request before the
 * client sends it.
 */
import { isCommandError } from '../catalog';
import { parseRegionFrame, type RegionFrame } from '../develop/regionFrame';
import type { DevelopSettingsJson, RegionRequest } from '../develop/transport';

export type RegionFetch = (
  session: number,
  settings: DevelopSettingsJson,
  request: RegionRequest,
) => Promise<ArrayBuffer>;

export interface RegionClientOptions {
  readonly fetch: RegionFetch;
  readonly onRegion: (region: RegionFrame, session: number) => void;
  /** Not called for `superseded`. */
  readonly onError: (error: unknown) => void;
}

interface Source {
  readonly session: number;
  readonly settings: DevelopSettingsJson;
}

function keyOf(request: RegionRequest): string {
  return `${request.centerX}:${request.centerY}:${request.width}:${request.height}`;
}

export class RegionClient {
  readonly #options: RegionClientOptions;
  #source: Source | null = null;
  #generation = 0;
  #busy: { readonly generation: number; readonly key: string } | null = null;
  #waiting: RegionRequest | null = null;
  /** The last request of this source that has an answer (region or error). */
  #answered: string | null = null;

  constructor(options: RegionClientOptions) {
    this.#options = options;
  }

  /** Sets the session and settings of the next requests. A change drops the old answers. */
  setSource(session: number | null, settings: DevelopSettingsJson | null): void {
    const current = this.#source;
    if (session === null || settings === null) {
      if (current === null) {
        return;
      }
      this.#source = null;
    } else if (current?.session === session && current.settings === settings) {
      return;
    } else {
      this.#source = { session, settings };
    }
    this.#generation++;
    this.#waiting = null;
    this.#answered = null;
  }

  request(request: RegionRequest): void {
    if (this.#source === null) {
      return;
    }
    const key = keyOf(request);
    if (this.#busy !== null) {
      const same = this.#busy.generation === this.#generation && this.#busy.key === key;
      this.#waiting = same ? null : request;
      return;
    }
    if (key !== this.#answered) {
      this.#send(this.#source, request);
    }
  }

  /** Drops the waiting request. */
  cancel(): void {
    this.#waiting = null;
  }

  /** Allows the last answered request again (for a retry after an error). */
  forget(): void {
    this.#answered = null;
  }

  dispose(): void {
    this.setSource(null, null);
  }

  #send(source: Source, request: RegionRequest): void {
    const generation = this.#generation;
    const key = keyOf(request);
    this.#busy = { generation, key };
    void this.#run(source, request, generation, key);
  }

  async #run(source: Source, request: RegionRequest, generation: number, key: string): Promise<void> {
    try {
      const body = await this.#options.fetch(source.session, source.settings, request);
      if (generation === this.#generation) {
        const region = parseRegionFrame(body);
        this.#answered = key;
        this.#options.onRegion(region, source.session);
      }
    } catch (error: unknown) {
      if (generation === this.#generation && !(isCommandError(error) && error.kind === 'superseded')) {
        this.#answered = key;
        this.#options.onError(error);
      }
    } finally {
      this.#busy = null;
      const next = this.#waiting;
      this.#waiting = null;
      if (next !== null && this.#source !== null && keyOf(next) !== this.#answered) {
        this.#send(this.#source, next);
      }
    }
  }
}
