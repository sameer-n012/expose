/**
 * State of the Develop module: the active photo, its settings, the preview
 * session, and the saving of the settings.
 *
 * - The active photo is the focused photo of the library, or else the first
 *   selected photo. It is active only while the Develop module is shown
 *   (`target`). `activate` switches the photo.
 * - An edit changes `settings` at once. The preview shows it at once (the
 *   canvas sends each new value to the preview client). The catalog gets it
 *   after a quiet time (`SAVE_DELAY_MS`), and at once on `flush`.
 * - `flush` runs when the photo changes, when the module changes, and when
 *   the view is destroyed. Saves run one after the other.
 * - A late answer for an old photo is dropped (generation counter).
 * - The neutral picker and automatic tone ask the shell for values. An answer
 *   is applied to the settings of its arrival time, in one edit. It is dropped
 *   when the session was closed (a request counter for each).
 */
import type { PhotoId } from '../catalog';
import { getDevelopSettings, isCommandError, setDevelopSettings } from '../catalog';
import {
  cropOf,
  flipCrop,
  resetCrop,
  setCropAngle,
  setCropAspect,
  setCropLock,
  setCropRect,
  swapCropOrientation,
  withCrop,
  type CropAspect,
  type CropSettings,
  type FrameSize,
} from '../develop/crop';
import type { NormalizedRect } from '../develop/cropGeometry';
import { nextOverlay, type CropOverlayKind } from '../develop/cropView';
import { identityCurve, type CurveChannel, type CurvePoint } from '../develop/curve';
import type { Histogram } from '../develop/histogram';
import { isAtDefaults, resetEverything } from '../develop/resetAll';
import {
  effectiveWhiteBalance,
  RANGES,
  SHARPEN_RANGES,
  withAutoTone,
  withCustomValues,
  withCurve,
  resetBasic,
  resetSharpenKey,
  resetSharpening,
  resetSlider,
  sameDocument,
  withSharpening,
  withSlider,
  withWhiteBalanceMode,
  type AutoToneValues,
  type DevelopDocument,
  type PresetName,
  type SharpenKey,
  type SliderKey,
  type WhiteBalanceValues,
} from '../develop/settings';
import {
  autoTonePreview,
  closePreview,
  openPreview,
  sampleWhiteBalance,
  type SessionInfo,
  type WhiteBalanceSample,
} from '../develop/transport';
import { bumpThumbnailRevision } from '../library/thumbnailRevisions.svelte';
import type { LibraryStore } from './library.svelte';
import type { ModuleStore } from './modules.svelte';
import { describeError, type ToastStore } from './toasts.svelte';

/** The quiet time after the last edit before the settings are saved. */
export const SAVE_DELAY_MS = 300;

/** The time the fine grid stays after the last keyboard change of the angle. */
export const ANGLE_KEY_HIDE_MS = 600;

/** The backend calls of the store. Tests replace them. */
export interface DevelopApi {
  getSettings(photoId: PhotoId): Promise<DevelopDocument>;
  setSettings(photoId: PhotoId, settings: DevelopDocument): Promise<DevelopDocument>;
  openPreview(photoId: PhotoId): Promise<SessionInfo>;
  closePreview(session: number): Promise<void>;
  sampleWhiteBalance(session: number, settings: DevelopDocument, x: number, y: number): Promise<WhiteBalanceSample>;
  autoTone(session: number, settings: DevelopDocument): Promise<AutoToneValues>;
}

const REAL_API: DevelopApi = {
  getSettings: getDevelopSettings,
  setSettings: setDevelopSettings,
  openPreview: (photoId) => openPreview(photoId),
  closePreview,
  sampleWhiteBalance,
  autoTone: autoTonePreview,
};

export interface DevelopStoreOptions {
  readonly library: Pick<LibraryStore, 'focusIndex' | 'photoAt' | 'selectedIds'>;
  readonly modules: Pick<ModuleStore, 'active'>;
  readonly toasts: ToastStore;
  readonly api?: DevelopApi;
  readonly saveDelayMs?: number;
}

/** What the Develop view shows. */
export type DevelopStatus = 'empty' | 'loading' | 'ready' | 'error';

export class DevelopStore {
  /** The photo that the view shows, or null. */
  photoId = $state<PhotoId | null>(null);
  /** The settings of the photo, or null while they load. */
  settings = $state.raw<DevelopDocument | null>(null);
  /** The preview session of the photo, or null. */
  session = $state.raw<SessionInfo | null>(null);
  /** The histogram of the newest displayed frame, or null (no frame yet). */
  histogram = $state.raw<Histogram | null>(null);
  status = $state<DevelopStatus>('empty');
  /** The reason of the `error` status. */
  loadError = $state<string | null>(null);
  /**
   * True while the crop tool is active. The preview then shows the full
   * image without geometry, and CSS shows the flip and the rotation.
   */
  cropActive = $state(false);
  /** The guide overlay of the crop tool. */
  cropOverlay = $state<CropOverlayKind>('thirds');
  /** True while the user drags the angle slider (the overlay shows a fine grid). */
  straightening = $state(false);
  /** True for a short time after the angle changed by keyboard (see `noteAngleKey`). */
  angleKeying = $state(false);
  #angleKeyTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while the neutral picker waits for a click on the preview. */
  wbPicking = $state(false);
  /** True while an automatic tone request runs. */
  autoToneBusy = $state(false);
  /** The number of the newest pick request. An older answer is dropped. */
  #pickRequest = 0;
  /** The number of the newest automatic tone request. */
  #autoRequest = 0;

  readonly #library: DevelopStoreOptions['library'];
  readonly #modules: DevelopStoreOptions['modules'];
  readonly #toasts: ToastStore;
  readonly #api: DevelopApi;
  readonly #delay: number;

  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** The settings that wait for a save. */
  #dirty: { photoId: PhotoId; settings: DevelopDocument } | null = null;
  /** The last save; the next save waits for it. */
  #saving: Promise<void> = Promise.resolve();
  /**
   * The `crop` field when the crop tool started (for Cancel). `present` is
   * false when the document had no `crop` field.
   */
  #cropOnEnter: { readonly present: boolean; readonly value: unknown } | null = null;

  constructor(options: DevelopStoreOptions) {
    this.#library = options.library;
    this.#modules = options.modules;
    this.#toasts = options.toasts;
    this.#api = options.api ?? REAL_API;
    this.#delay = options.saveDelayMs ?? SAVE_DELAY_MS;
  }

  /**
   * The photo that Develop must show: the focused or first selected photo
   * of the library while the Develop module is active, else null.
   */
  get target(): PhotoId | null {
    if (this.#modules.active !== 'develop') {
      return null;
    }
    const focus = this.#library.focusIndex;
    const focused = focus === null ? undefined : this.#library.photoAt(focus);
    return focused?.id ?? this.#library.selectedIds[0] ?? null;
  }

  /**
   * Shows another photo (or none). It saves the edits of the old photo,
   * closes its session, then loads the settings and opens the session of
   * the new photo.
   */
  async activate(photoId: PhotoId | null): Promise<void> {
    if (photoId === this.photoId) {
      return;
    }
    const generation = ++this.#generation;
    // A photo change (or leaving the module) keeps the crop of the old photo.
    this.commitCrop();
    const flushed = this.flush();
    this.#closeSession();
    this.photoId = photoId;
    this.settings = null;
    this.loadError = null;
    if (photoId === null) {
      this.status = 'empty';
      await flushed;
      return;
    }
    this.status = 'loading';
    const [settings, session] = await Promise.allSettled([
      // `async` wrappers: a synchronous throw of an API call becomes a rejection.
      (async () => this.#api.getSettings(photoId))(),
      (async () => this.#api.openPreview(photoId))(),
    ]);
    if (generation !== this.#generation) {
      // The user chose another photo. Free the session of this one.
      if (session.status === 'fulfilled') {
        void this.#closeQuietly(session.value.session);
      }
      return;
    }
    if (settings.status === 'rejected') {
      if (session.status === 'fulfilled') {
        void this.#closeQuietly(session.value.session);
      }
      this.#fail(settings.reason);
      return;
    }
    this.settings = settings.value;
    if (session.status === 'fulfilled') {
      this.session = session.value;
    } else {
      // The preview is not available (for example the file does not decode).
      // The settings still load, so the sliders work; the user sees the reason.
      this.#toasts.error('The preview could not be opened.', session.reason);
    }
    this.status = 'ready';
    await flushed;
  }

  /** Sets one slider. A white balance slider switches the mode to custom. */
  setSlider(key: SliderKey, value: number): void {
    const current = this.settings;
    if (current === null || !Number.isFinite(value)) {
      return;
    }
    const range = key === 'temperature' || key === 'tint' || key === 'exposure' ? RANGES[key] : RANGES.tone;
    const clamped = Math.min(range.max, Math.max(range.min, value));
    this.#edit(withSlider(current, key, clamped, this.#asShot));
  }

  /** The white balance that applies to the image, or null without settings. */
  get whiteBalance(): WhiteBalanceValues | null {
    return this.settings === null ? null : effectiveWhiteBalance(this.settings, this.#asShot);
  }

  get #asShot(): WhiteBalanceValues | null {
    return this.session?.asShot ?? null;
  }

  /** Sets the white balance mode: as shot, custom, or a preset. */
  setWhiteBalanceMode(mode: 'as_shot' | 'custom' | PresetName): void {
    if (this.settings !== null) {
      this.#edit(withWhiteBalanceMode(this.settings, mode, this.#asShot));
    }
  }

  /** Sets one slider to its identity value (white balance: as shot). */
  resetSlider(key: SliderKey): void {
    if (this.settings !== null) {
      this.#edit(resetSlider(this.settings, key, this.#asShot));
    }
  }

  /**
   * Starts the neutral picker. It needs the settings and a preview session.
   * It ends the crop tool and keeps the crop. Returns false when it cannot
   * start.
   */
  startWbPicker(): boolean {
    if (this.settings === null || this.session === null) {
      return false;
    }
    this.commitCrop();
    this.wbPicking = true;
    return true;
  }

  /** Ends the neutral picker. The answer of a waiting request is dropped. */
  cancelWbPicker(): void {
    this.wbPicking = false;
    this.#pickRequest++;
  }

  /** Starts or ends the neutral picker (the `W` key). */
  toggleWbPicker(): void {
    if (this.wbPicking) {
      this.cancelWbPicker();
    } else {
      this.startWbPicker();
    }
  }

  /**
   * Makes the point `(x, y)` of the displayed frame (`0..1`) neutral. On
   * success the picker ends; on an error it stays, so the user can click
   * again.
   */
  async pickWhiteBalance(x: number, y: number): Promise<void> {
    const session = this.session;
    const settings = this.settings;
    const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    if (!this.wbPicking || session === null || settings === null || !inside) {
      return;
    }
    const request = ++this.#pickRequest;
    let sample: WhiteBalanceSample;
    try {
      sample = await this.#api.sampleWhiteBalance(session.session, settings, x, y);
    } catch (error: unknown) {
      if (request === this.#pickRequest) {
        this.#toasts.error('The white balance could not be picked.', error);
      }
      return;
    }
    const current = this.settings;
    if (request !== this.#pickRequest || current === null) {
      return;
    }
    this.#edit(withCustomValues(current, sample));
    this.cancelWbPicker();
    if (sample.clamped) {
      this.#toasts.info('The picked color is not near neutral.');
    }
  }

  /** Sets the six tone values from the image. No effect while a request runs. */
  async autoTone(): Promise<void> {
    const session = this.session;
    const settings = this.settings;
    if (this.autoToneBusy || session === null || settings === null) {
      return;
    }
    const request = ++this.#autoRequest;
    this.autoToneBusy = true;
    try {
      const auto = await this.#api.autoTone(session.session, settings);
      if (request === this.#autoRequest && this.settings !== null) {
        this.#edit(withAutoTone(this.settings, auto));
      }
    } catch (error: unknown) {
      if (request === this.#autoRequest) {
        this.#toasts.error('The automatic tone failed.', error);
      }
    } finally {
      // A newer request (of another session) owns the flag.
      if (request === this.#autoRequest) {
        this.autoToneBusy = false;
      }
    }
  }

  /** Sets the points of one tone curve channel. */
  setCurve(channel: CurveChannel, points: readonly CurvePoint[]): void {
    if (this.settings !== null) {
      this.#edit(withCurve(this.settings, channel, points));
    }
  }

  /** Sets one tone curve channel to the identity curve. */
  resetCurve(channel: CurveChannel): void {
    this.setCurve(channel, identityCurve());
  }

  /** Sets one sharpening value (clamped to its range). */
  setSharpening(key: SharpenKey, value: number): void {
    if (this.settings === null || !Number.isFinite(value)) {
      return;
    }
    const range = SHARPEN_RANGES[key];
    this.#edit(withSharpening(this.settings, key, Math.min(range.max, Math.max(range.min, value))));
  }

  /** Sets one sharpening value to its default. */
  resetSharpenKey(key: SharpenKey): void {
    if (this.settings !== null) {
      this.#edit(resetSharpenKey(this.settings, key));
    }
  }

  /** Sets all four sharpening values to their defaults. */
  resetSharpening(): void {
    if (this.settings !== null) {
      this.#edit(resetSharpening(this.settings));
    }
  }

  /** Sets all Basic panel values to identity. */
  resetBasic(): void {
    if (this.settings !== null) {
      this.#edit(resetBasic(this.settings));
    }
  }

  /**
   * Sets every section (white balance, tone, curves, sharpening, crop) to
   * its default in one edit: one save and one preview render. The crop tool
   * stays active, with the full frame. Cancel still restores the crop of
   * the tool start.
   */
  resetAll(): void {
    if (this.settings !== null) {
      this.#edit(resetEverything(this.settings));
    }
  }

  /** True when all sections equal their defaults (or there are no settings). */
  get atDefaults(): boolean {
    return this.settings === null || isAtDefaults(this.settings);
  }

  /** The crop of the settings, or null while they load. */
  get crop(): CropSettings | null {
    return this.settings === null ? null : cropOf(this.settings);
  }

  /** The session size (display-oriented original), or null without a session. */
  get frameSize(): FrameSize | null {
    const session = this.session;
    return session === null || session.width <= 0 || session.height <= 0
      ? null
      : { width: session.width, height: session.height };
  }

  /**
   * Starts the crop tool. It needs the settings and a preview session (the
   * session size gives the aspect). Returns false when it cannot start.
   */
  enterCrop(): boolean {
    if (this.cropActive) {
      return true;
    }
    if (this.settings === null || this.frameSize === null) {
      return false;
    }
    const present = 'crop' in this.settings;
    this.#cropOnEnter = { present, value: this.settings['crop'] };
    this.cancelWbPicker();
    this.cropActive = true;
    return true;
  }

  /** Ends the crop tool and keeps the crop (Done, Enter). The edits save as usual. */
  commitCrop(): void {
    this.cropActive = false;
    this.straightening = false;
    this.#clearAngleKey();
    this.#cropOnEnter = null;
  }

  /** True while the overlay shows the fine grid (pointer drag or recent key change of the angle). */
  get fineGrid(): boolean {
    return this.straightening || this.angleKeying;
  }

  /**
   * Shows the fine grid after a keyboard change of the angle. The grid
   * hides `ANGLE_KEY_HIDE_MS` after the last call. It has no effect
   * while the crop tool is not active.
   */
  noteAngleKey(): void {
    if (!this.cropActive) {
      return;
    }
    this.angleKeying = true;
    if (this.#angleKeyTimer !== null) {
      clearTimeout(this.#angleKeyTimer);
    }
    this.#angleKeyTimer = setTimeout(() => this.#clearAngleKey(), ANGLE_KEY_HIDE_MS);
  }

  #clearAngleKey(): void {
    if (this.#angleKeyTimer !== null) {
      clearTimeout(this.#angleKeyTimer);
      this.#angleKeyTimer = null;
    }
    this.angleKeying = false;
  }

  /** Ends the crop tool and restores the crop of the start (Cancel, Escape). */
  cancelCrop(): void {
    const saved = this.#cropOnEnter;
    const current = this.settings;
    this.commitCrop();
    if (saved === null || current === null) {
      return;
    }
    if (saved.present) {
      this.#edit({ ...current, crop: saved.value });
    } else {
      // The document had no `crop` field: remove it again, so the saved
      // document is equal to the old one.
      const { crop: _removed, ...rest } = current;
      this.#edit(rest as DevelopDocument);
    }
  }

  /** Starts the crop tool, or ends it and keeps the crop (the `R` key). */
  toggleCrop(): void {
    if (this.cropActive) {
      this.commitCrop();
    } else {
      this.enterCrop();
    }
  }

  /** Sets the straighten angle. The crop rect follows (see `setCropAngle` in `crop.ts`). */
  setCropAngle(angle: number): void {
    this.#editCrop((crop, size) => setCropAngle(crop, size, angle));
  }

  /** Sets the aspect constraint. */
  setCropAspect(aspect: CropAspect): void {
    this.#editCrop((crop, size) => setCropAspect(crop, size, aspect));
  }

  /** Locks the aspect to the current shape, or unlocks it. */
  setCropLock(locked: boolean): void {
    this.#editCrop((crop, size) => setCropLock(crop, size, locked));
  }

  /** Mirrors the image. */
  flipCrop(axis: 'horizontal' | 'vertical'): void {
    this.#editCrop((crop) => flipCrop(crop, axis));
  }

  /** Swaps portrait and landscape (the `X` key). */
  swapCropOrientation(): void {
    this.#editCrop((crop, size) => swapCropOrientation(crop, size));
  }

  /** Sets the crop rect. It is fitted into the rotated image. */
  setCropRect(rect: NormalizedRect): void {
    this.#editCrop((crop, size) => setCropRect(crop, size, rect));
  }

  /** Sets the crop to its defaults. */
  resetCrop(): void {
    this.#editCrop(() => resetCrop());
  }

  /** Shows the next guide overlay (the `O` key). */
  cycleCropOverlay(): void {
    this.cropOverlay = nextOverlay(this.cropOverlay);
  }

  #editCrop(change: (crop: CropSettings, size: FrameSize) => CropSettings): void {
    const settings = this.settings;
    const size = this.frameSize;
    if (settings === null || size === null) {
      return;
    }
    this.#edit(withCrop(settings, change(cropOf(settings), size)));
  }

  /** Saves the waiting edits now. Resolves when all saves are done. */
  flush(): Promise<void> {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const dirty = this.#dirty;
    this.#dirty = null;
    if (dirty !== null) {
      this.#saving = this.#saving.then(() => this.#save(dirty.photoId, dirty.settings));
    }
    return this.#saving;
  }

  /** Saves the edits and frees the session. Call when the view is destroyed. */
  async dispose(): Promise<void> {
    this.#generation++;
    this.commitCrop();
    const flushed = this.flush();
    this.#closeSession();
    this.photoId = null;
    this.settings = null;
    this.status = 'empty';
    await flushed;
  }

  #edit(next: DevelopDocument): void {
    const photoId = this.photoId;
    if (photoId === null || this.settings === null || sameDocument(this.settings, next)) {
      return;
    }
    this.settings = next;
    this.#dirty = { photoId, settings: next };
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, this.#delay);
  }

  async #save(photoId: PhotoId, settings: DevelopDocument): Promise<void> {
    try {
      await this.#api.setSettings(photoId, settings);
      bumpThumbnailRevision(photoId);
    } catch (error: unknown) {
      this.#toasts.error('The develop settings could not be saved.', error);
    }
  }

  #closeSession(): void {
    // Requests of this session are no longer valid.
    this.cancelWbPicker();
    this.#autoRequest++;
    this.autoToneBusy = false;
    const session = this.session;
    this.session = null;
    this.histogram = null;
    if (session !== null) {
      void this.#closeQuietly(session.session);
    }
  }

  async #closeQuietly(session: number): Promise<void> {
    try {
      await this.#api.closePreview(session);
    } catch (error: unknown) {
      this.#toasts.error('The preview could not be closed.', error);
    }
  }

  #fail(reason: unknown): void {
    this.status = 'error';
    this.loadError = isCommandError(reason) ? reason.message : describeError(reason);
  }
}
