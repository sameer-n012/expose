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
 * - Each edit adds a named step to the history of the photo (see
 *   `develop/history.svelte.ts`). The changes of one crop tool session are one
 *   step, which `commitCrop` adds. Undo, redo, and jump save like an edit, but
 *   they add no step.
 * - The before and after view (`compareMode`, `compareSplit`) stays for the
 *   next photo. An edit, undo, redo, or jump leaves the `before` mode.
 * - Local masks: `maskTool` is the draw mode and `selectedMaskId` the mask that
 *   the panel and the overlay edit. The draw mode, the crop tool, the neutral
 *   picker, and the comparison exclude each other. A selection goes away with
 *   its mask (delete, undo, redo) and at a photo change.
 * - A late answer for an old photo is dropped (generation counter).
 * - The neutral picker and automatic tone ask the shell for values. An answer
 *   is applied to the settings of its arrival time, in one edit. It is dropped
 *   when the session was closed (a request counter for each).
 */
import type { PhotoId } from '../catalog';
import { getDevelopSettings, isCommandError, setDevelopSettings } from '../catalog';
import { clampSplit, SPLIT_START, toggledMode, type CompareMode } from '../develop/compare';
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
import {
  cropFieldOf,
  DevelopHistories,
  withCropField,
  type Clock,
  type CropField,
  type DevelopHistory,
} from '../develop/history.svelte';
import {
  curveLabel,
  GRADIENT_LABELS,
  MASK_HANDLE_LABELS,
  maskAdjustmentLabel,
  resetCurveLabel,
  sharpenLabel,
  SLIDER_LABELS,
  sliderLabel,
  whiteBalanceLabel,
} from '../develop/historyLabels';
import type { MaskHandle } from '../develop/maskGeometry';
import {
  addMask,
  DEFAULT_MASK_FEATHER,
  deleteMask,
  invertMask,
  MASK_ADJUSTMENT_DEFAULTS,
  maskById,
  masksOf,
  MAX_MASKS,
  renameMask,
  resetMaskAdjustments,
  setMaskAdjustment,
  setMaskEnabled,
  setMaskFeather,
  setMaskShape,
  type GradientKind,
  type GradientShape,
  type Mask,
  type MaskAdjustmentKey,
} from '../develop/masks';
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
  sharpeningOf,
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
  /** The clock of the history merge (milliseconds). Tests replace it. */
  readonly now?: Clock;
}

/** What the History panel shows. */
export interface HistoryView {
  /** The labels of the steps. */
  readonly steps: readonly string[];
  /** 0 is the start state; `n` is the state after step `n`. */
  readonly cursor: number;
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
  /** The before and after view. Crop mode shows `after` and keeps this value. */
  compareMode = $state<CompareMode>('after');
  /** The position of the split divider, `0..1` of the image width. */
  compareSplit = $state(SPLIT_START);
  /** True while the neutral picker waits for a click on the preview. */
  wbPicking = $state(false);
  /** True while an automatic tone request runs. */
  autoToneBusy = $state(false);
  /** The draw mode of the local masks, or null. */
  maskTool = $state<GradientKind | null>(null);
  /** The selected mask. It is not saved, and a selection is not a history step. */
  selectedMaskId = $state<number | null>(null);
  /** True when the overlay tints the area of the selected mask. It stays for the next photo. */
  maskAreaShown = $state(false);
  /** The draw gesture: the document before it, and the id of the new mask (null: no mask yet). */
  #maskDraw: { readonly base: DevelopDocument; readonly id: number | null } | null = null;
  /** The history that a pointer gesture on a mask holds, or null. */
  #maskGesture: DevelopHistory | null = null;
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
  #cropOnEnter: CropField | null = null;
  /** The history mark of the crop tool start (see `cancelCrop`). */
  #cropMark = 0;
  readonly #histories: DevelopHistories;
  /** The history of the photo, or null without loaded settings. */
  #history = $state.raw<DevelopHistory | null>(null);

  constructor(options: DevelopStoreOptions) {
    this.#histories = new DevelopHistories(options.now ?? (() => performance.now()));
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
    this.#clearMaskTools();
    // A photo change (or leaving the module) keeps the crop of the old photo.
    this.commitCrop();
    const flushed = this.flush();
    this.#closeSession();
    this.photoId = photoId;
    this.settings = null;
    this.#history = null;
    this.loadError = null;
    if (photoId === null) {
      this.status = 'empty';
      await flushed;
      return;
    }
    this.status = 'loading';
    const [settings, session] = await Promise.allSettled([
      // `async` wrappers: a synchronous throw of an API call becomes a rejection.
      (async () => {
        // A quick return to a photo must not load the settings from before
        // its last save. `flushed` never rejects (`#save` shows the error).
        await flushed;
        return this.#api.getSettings(photoId);
      })(),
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
    this.#history = this.#histories.open(photoId, settings.value);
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
    this.#edit(withSlider(current, key, clamped, this.#asShot), sliderLabel(key, clamped), `slider:${key}`);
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
      this.#edit(withWhiteBalanceMode(this.settings, mode, this.#asShot), whiteBalanceLabel(mode), null);
    }
  }

  /** Sets one slider to its identity value (white balance: as shot). */
  resetSlider(key: SliderKey): void {
    if (this.settings !== null) {
      this.#edit(resetSlider(this.settings, key, this.#asShot), `Reset ${SLIDER_LABELS[key]}`, null);
    }
  }

  /**
   * Sets the before and after view. No effect in crop mode or without loaded
   * settings. The `before` mode ends the neutral picker, which works on the
   * after image.
   */
  setCompareMode(mode: CompareMode): void {
    if (this.settings === null || this.cropActive) {
      return;
    }
    if (mode === 'before') {
      this.cancelWbPicker();
    }
    if (mode !== 'after') {
      this.#endMaskTool();
    }
    this.compareMode = mode;
  }

  /** Turns a view on, or back to `after` (the `\`, `Y`, and `Shift+Y` keys). */
  toggleCompare(mode: Exclude<CompareMode, 'after'>): void {
    this.setCompareMode(toggledMode(this.compareMode, mode));
  }

  setCompareSplit(value: number): void {
    this.compareSplit = clampSplit(value);
  }

  /** An edit must show its result: the `before` view goes back to `after`. */
  #leaveBefore(): void {
    if (this.compareMode === 'before') {
      this.compareMode = 'after';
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
    this.#endMaskTool();
    this.#leaveBefore();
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
    this.#edit(withCustomValues(current, sample), 'White balance: picked', null);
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
        this.#edit(withAutoTone(this.settings, auto), 'Auto tone', null);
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
      this.#edit(withCurve(this.settings, channel, points), curveLabel(channel), `curve:${channel}`);
    }
  }

  /** Sets one tone curve channel to the identity curve. */
  resetCurve(channel: CurveChannel): void {
    if (this.settings !== null) {
      this.#edit(withCurve(this.settings, channel, identityCurve()), resetCurveLabel(channel), null);
    }
  }

  /** Sets one sharpening value (clamped to its range). */
  setSharpening(key: SharpenKey, value: number): void {
    if (this.settings === null || !Number.isFinite(value)) {
      return;
    }
    const range = SHARPEN_RANGES[key];
    const next = withSharpening(this.settings, key, Math.min(range.max, Math.max(range.min, value)));
    this.#edit(next, sharpenLabel(key, sharpeningOf(next)[key]), `sharpen:${key}`);
  }

  /** Sets one sharpening value to its default. */
  resetSharpenKey(key: SharpenKey): void {
    if (this.settings !== null) {
      this.#edit(resetSharpenKey(this.settings, key), `Reset sharpening ${key}`, null);
    }
  }

  /** Sets all four sharpening values to their defaults. */
  resetSharpening(): void {
    if (this.settings !== null) {
      this.#edit(resetSharpening(this.settings), 'Reset sharpening', null);
    }
  }

  /** The local masks of the settings, in render order. */
  get masks(): readonly Mask[] {
    return this.settings === null ? [] : masksOf(this.settings);
  }

  /** The mask that the panel and the overlay show, or null. */
  get selectedMask(): Mask | null {
    const id = this.selectedMaskId;
    return id === null || this.settings === null ? null : maskById(this.settings, id);
  }

  /**
   * True when the preview shows the mask overlay: a mask is selected or a draw
   * mode is on, and the preview shows the normal edited photo.
   */
  get maskOverlayVisible(): boolean {
    return (
      (this.maskTool !== null || this.selectedMask !== null) &&
      this.frameSize !== null &&
      !this.cropActive &&
      !this.wbPicking &&
      this.compareMode === 'after'
    );
  }

  /** The handles need the normal edited photo: ends the other tools and views. */
  #showMasks(): void {
    this.commitCrop();
    this.cancelWbPicker();
    this.compareMode = 'after';
  }

  /** Selects a mask (null: none). It ends the draw mode, the crop tool, the picker, and the comparison. */
  selectMask(id: number | null): void {
    if (id !== null && (this.settings === null || maskById(this.settings, id) === null)) {
      return;
    }
    this.#endMaskTool();
    if (id !== null) {
      this.#showMasks();
    }
    this.selectedMaskId = id;
  }

  /**
   * Starts a draw mode. It needs the settings, a preview session, and a free
   * place in the mask list. Returns false when it cannot start.
   */
  startMaskTool(kind: GradientKind): boolean {
    if (this.settings === null || this.frameSize === null) {
      return false;
    }
    if (this.masks.length >= MAX_MASKS) {
      // The panel shows this reason too, but the keys also work without the panel.
      this.#toasts.info(`A photo can have at most ${MAX_MASKS} masks.`);
      return false;
    }
    this.selectMask(null);
    this.#showMasks();
    this.maskTool = kind;
    return true;
  }

  /** Starts a draw mode, or ends it when it is active (the `M` and `Shift+M` keys). */
  toggleMaskTool(kind: GradientKind): void {
    if (this.maskTool === kind) {
      this.cancelMaskTool();
    } else {
      this.startMaskTool(kind);
    }
  }

  /** Ends the draw mode without a new mask (Escape). A mask that the pointer draws now goes away. */
  cancelMaskTool(): void {
    this.cancelMaskDraw();
    this.maskTool = null;
  }

  /** Ends the draw mode and keeps a mask that the pointer draws now. */
  #endMaskTool(): void {
    this.finishMaskDraw();
    this.maskTool = null;
  }

  /** The pointer went down in the draw mode. `drawMask` then gives the shapes. */
  beginMaskDraw(): void {
    if (this.maskTool === null || this.settings === null) {
      return;
    }
    this.beginMaskGesture();
    this.#maskDraw = { base: this.settings, id: null };
  }

  /** The shape of the drag. The first call adds the mask, and the next ones change it: one history step. */
  drawMask(shape: GradientShape): void {
    const draw = this.#maskDraw;
    const current = this.settings;
    if (draw === null || current === null) {
      return;
    }
    const label = GRADIENT_LABELS[shape.kind];
    if (draw.id !== null) {
      this.#edit(setMaskShape(current, draw.id, shape), label, 'mask:draw');
      return;
    }
    const added = addMask(current, shape);
    if (added.id !== null) {
      this.#maskDraw = { base: draw.base, id: added.id };
      this.#edit(added.doc, label, 'mask:draw');
      this.selectedMaskId = added.id;
    }
  }

  /** The pointer went up. With a new mask, the draw mode ends; after a click it stays. */
  finishMaskDraw(): void {
    const draw = this.#maskDraw;
    this.#maskDraw = null;
    this.endMaskGesture();
    if (draw !== null && draw.id !== null) {
      this.maskTool = null;
    }
  }

  /** The pointer gesture was cancelled: removes the mask that it made, with its history step. */
  cancelMaskDraw(): void {
    const draw = this.#maskDraw;
    const current = this.settings;
    this.#maskDraw = null;
    if (draw !== null && draw.id !== null && current !== null) {
      const removed = deleteMask(current, draw.id);
      // With the old version too, the document equals the one before the
      // gesture, so the history removes the step.
      this.#edit({ ...removed, version: draw.base.version }, 'Delete mask', 'mask:draw');
    }
    this.endMaskGesture();
  }

  /** A pointer gesture on a mask starts: its edits are one history step until `endMaskGesture`. */
  beginMaskGesture(): void {
    this.endMaskGesture();
    this.#maskGesture = this.#history;
    this.#maskGesture?.hold();
  }

  endMaskGesture(): void {
    this.#maskGesture?.release();
    this.#maskGesture = null;
  }

  /** Sets the shape of a mask after a move of one handle. */
  setMaskShape(id: number, shape: GradientShape, handle: MaskHandle): void {
    this.#editMasks((doc) => setMaskShape(doc, id, shape), MASK_HANDLE_LABELS[handle], `mask:${id}:${handle}`);
  }

  renameMask(id: number, name: string): void {
    this.#editMasks((doc) => renameMask(doc, id, name), 'Rename mask');
  }

  setMaskEnabled(id: number, enabled: boolean): void {
    this.#editMasks((doc) => setMaskEnabled(doc, id, enabled), enabled ? 'Enable mask' : 'Disable mask');
  }

  invertMask(id: number): void {
    this.#editMasks((doc) => invertMask(doc, id), 'Invert mask');
  }

  setMaskFeather(id: number, feather: number): void {
    this.#editMasks((doc) => setMaskFeather(doc, id, feather), 'Mask feather', `mask:${id}:feather`);
  }

  resetMaskFeather(id: number): void {
    this.#editMasks((doc) => setMaskFeather(doc, id, DEFAULT_MASK_FEATHER), 'Reset mask feather');
  }

  setMaskAdjustment(id: number, key: MaskAdjustmentKey, value: number): void {
    this.#editMasks((doc) => setMaskAdjustment(doc, id, key, value), maskAdjustmentLabel(key), `mask:${id}:${key}`);
  }

  resetMaskAdjustment(id: number, key: MaskAdjustmentKey): void {
    this.#editMasks(
      (doc) => setMaskAdjustment(doc, id, key, MASK_ADJUSTMENT_DEFAULTS[key]),
      `Reset ${maskAdjustmentLabel(key).toLowerCase()}`,
    );
  }

  resetMaskAdjustments(id: number): void {
    this.#editMasks((doc) => resetMaskAdjustments(doc, id), 'Reset mask adjustments');
  }

  deleteMask(id: number): void {
    this.finishMaskDraw();
    this.#editMasks((doc) => deleteMask(doc, id), 'Delete mask');
  }

  /** Deletes the selected mask (the `Delete` and `Backspace` keys). */
  deleteSelectedMask(): void {
    if (this.selectedMaskId !== null) {
      this.deleteMask(this.selectedMaskId);
    }
  }

  /** Shows or hides the red tint on the area of the selected mask (the `O` key). */
  toggleMaskArea(): void {
    this.maskAreaShown = !this.maskAreaShown;
  }

  #editMasks(change: (doc: DevelopDocument) => DevelopDocument, label: string, mergeKey: string | null = null): void {
    if (this.settings !== null) {
      this.#edit(change(this.settings), label, mergeKey);
    }
  }

  /** Ends all mask tools for a photo change. Another photo can have a mask with the same id. */
  #clearMaskTools(): void {
    this.#endMaskTool();
    this.selectedMaskId = null;
  }

  /** Sets all Basic panel values to identity. */
  resetBasic(): void {
    if (this.settings !== null) {
      this.#edit(resetBasic(this.settings), 'Reset Basic', null);
    }
  }

  /**
   * Sets every section (white balance, tone, curves, sharpening, crop, masks)
   * to its default in one edit: one save and one preview render. The crop tool
   * stays active, with the full frame. Cancel still restores the crop of
   * the tool start.
   */
  resetAll(): void {
    if (this.settings !== null) {
      // In the crop tool too, this is its own step, with the reset crop.
      this.#edit(resetEverything(this.settings), 'Reset all', null, true);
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
    this.#endMaskTool();
    this.#cropOnEnter = cropFieldOf(this.settings);
    this.#cropMark = this.#history?.mark() ?? 0;
    this.cancelWbPicker();
    this.cropActive = true;
    return true;
  }

  /**
   * Ends the crop tool and keeps the crop (Done, Enter). The edits save as
   * usual. The crop changes of the session become one history step.
   */
  commitCrop(): void {
    const history = this.#history;
    if (history !== null && this.#cropPending) {
      // `#cropPending` is true only with settings.
      history.record(this.settings as DevelopDocument, 'Crop', null);
    }
    if (this.cropActive) {
      history?.endMerge();
    }
    this.#closeCrop();
  }

  /** True when the crop tool has a crop change that the history does not have yet. */
  get #cropPending(): boolean {
    if (!this.cropActive || this.settings === null || this.#history === null) {
      return false;
    }
    return JSON.stringify(cropOf(this.settings)) !== JSON.stringify(cropOf(this.#history.current));
  }

  #closeCrop(): void {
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

  /**
   * Ends the crop tool and restores the crop of the start (Cancel, Escape).
   * It adds no history step. Other edits of the session stay, with their
   * steps; only the crop change goes out of them.
   */
  cancelCrop(): void {
    const saved = this.#cropOnEnter;
    const current = this.settings;
    this.#closeCrop();
    if (saved === null || current === null) {
      return;
    }
    this.#history?.replaceCrop(this.#cropMark, saved);
    // A document without a `crop` field gets none again, so the saved
    // document is equal to the old one.
    this.#apply(withCropField(current, saved));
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
    // Outside the crop tool, the moves of the angle slider merge into one step.
    this.#editCrop((crop, size) => setCropAngle(crop, size, angle), 'crop:angle');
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
    this.#editCrop((crop, size) => setCropRect(crop, size, rect), 'crop:rect');
  }

  /** Sets the crop to its defaults. */
  resetCrop(): void {
    this.#editCrop(() => resetCrop());
  }

  /** Shows the next guide overlay (the `O` key). */
  cycleCropOverlay(): void {
    this.cropOverlay = nextOverlay(this.cropOverlay);
  }

  #editCrop(change: (crop: CropSettings, size: FrameSize) => CropSettings, mergeKey: string | null = null): void {
    const settings = this.settings;
    const size = this.frameSize;
    if (settings === null || size === null) {
      return;
    }
    const next = withCrop(settings, change(cropOf(settings), size));
    if (this.cropActive) {
      // `commitCrop` adds the step for the whole session.
      this.#apply(next);
    } else {
      this.#edit(next, 'Crop', mergeKey, true);
    }
  }

  /** The steps and the cursor of the photo, or null without loaded settings. */
  get history(): HistoryView | null {
    const history = this.#history;
    return history === null ? null : { steps: history.steps.map((step) => step.label), cursor: history.cursor };
  }

  get canUndo(): boolean {
    return this.#history !== null && (this.#history.canUndo || this.#cropPending);
  }

  get canRedo(): boolean {
    // A pending crop change becomes a new step, which removes the redo steps.
    return this.#history !== null && this.#history.canRedo && !this.#cropPending;
  }

  undo(): void {
    this.#travel((history) => history.undo());
  }

  redo(): void {
    this.#travel((history) => history.redo());
  }

  /** Goes to the state at `index` (0 = start, `n` = after step `n`). */
  historyJump(index: number): void {
    this.#travel((history) => history.jump(index));
  }

  /** Ends the crop tool (the crop stays) and the picker, then moves in the history. */
  #travel(move: (history: DevelopHistory) => DevelopDocument | null): void {
    const history = this.#history;
    if (history === null || this.settings === null) {
      return;
    }
    this.commitCrop();
    this.cancelWbPicker();
    // A draw gesture ends here. A draw mode that waits for a drag stays.
    this.finishMaskDraw();
    const document = move(history);
    if (document !== null) {
      this.#leaveBefore();
      this.#apply(document);
    }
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
    this.#clearMaskTools();
    this.commitCrop();
    const flushed = this.flush();
    this.#closeSession();
    this.photoId = null;
    this.settings = null;
    this.#history = null;
    this.status = 'empty';
    await flushed;
  }

  /**
   * One user edit: applies `next` and records the step. While the crop tool is
   * active, the step gets the crop that the history has, because the crop
   * change is not a step yet. `ownCrop` records the crop of `next`.
   */
  #edit(next: DevelopDocument, label: string, mergeKey: string | null, ownCrop = false): void {
    const history = this.#history;
    this.#leaveBefore();
    if (!this.#apply(next) || history === null) {
      return;
    }
    const recorded = this.cropActive && !ownCrop ? withCropField(next, cropFieldOf(history.current)) : next;
    history.record(recorded, label, mergeKey);
  }

  /** Sets the settings and starts the save timer. Returns false when nothing changes. */
  #apply(next: DevelopDocument): boolean {
    const photoId = this.photoId;
    if (photoId === null || this.settings === null || sameDocument(this.settings, next)) {
      return false;
    }
    this.settings = next;
    if (this.selectedMaskId !== null && maskById(next, this.selectedMaskId) === null) {
      this.selectedMaskId = null;
    }
    this.#dirty = { photoId, settings: next };
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, this.#delay);
    return true;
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
