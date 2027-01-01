/**
 * The `masks` field of the develop settings: local masks with linear and
 * radial gradients, and the edits of the Masks panel.
 *
 * The types mirror `expose_core::develop::Mask` (serde, snake_case names).
 * Points are `0..1` per axis of the full source frame (before flip,
 * straighten, and crop). Radii are parts of the source long edge.
 *
 * This version makes one shape per mask and edits only the first shape. Other
 * shapes, unknown shape kinds, and unknown fields stay as they are.
 */
import type { DevelopDocument } from './settings';

/** Keep these limits equal to `crates/expose-core/src/develop.rs`. `lib/rustConstants.test.ts` checks them. */
export const MAX_MASKS = 32;
export const MAX_MASK_SHAPES = 16;
export const MAX_MASK_NAME_CHARS = 100;

/** The lowest document version that can hold masks. */
const MASKS_VERSION = 2;
/** The largest mask id (`u32` in the shell). */
const MAX_MASK_ID = 2 ** 32 - 1;

/** Keep min and max equal to `ranges::MASK_*`. `lib/rustConstants.test.ts` checks them. */
export const MASK_SHAPE_RANGES = {
  position: { min: -1, max: 2 },
  radius: { min: 0.001, max: 2 },
  angle: { min: -180, max: 180 },
  feather: { min: 0, max: 100, step: 1 },
} as const;

export const MASK_ADJUSTMENT_KEYS = [
  'temperature',
  'tint',
  'exposure',
  'contrast',
  'highlights',
  'shadows',
  'whites',
  'blacks',
] as const;
export type MaskAdjustmentKey = (typeof MASK_ADJUSTMENT_KEYS)[number];
export type MaskAdjustments = Readonly<Record<MaskAdjustmentKey, number>>;

const TONE_RANGE = { min: -100, max: 100, step: 1 } as const;

/** The slider ranges. Temperature and tint are relative: positive is warmer and more magenta. */
export const MASK_ADJUSTMENT_RANGES: Readonly<
  Record<MaskAdjustmentKey, { readonly min: number; readonly max: number; readonly step: number }>
> = {
  temperature: TONE_RANGE,
  tint: TONE_RANGE,
  exposure: { min: -5, max: 5, step: 0.01 },
  contrast: TONE_RANGE,
  highlights: TONE_RANGE,
  shadows: TONE_RANGE,
  whites: TONE_RANGE,
  blacks: TONE_RANGE,
};

/** Every adjustment at 0: the mask has no effect. */
export const MASK_ADJUSTMENT_DEFAULTS: MaskAdjustments = {
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  temperature: 0,
  tint: 0,
};

export const DEFAULT_MASK_FEATHER = 50;

export type MaskPoint = readonly [number, number];

/** Weight 1 at `start` and behind it, 0 at `end` and after it. */
export interface LinearShape {
  readonly kind: 'linear';
  readonly start: MaskPoint;
  readonly end: MaskPoint;
  readonly invert: boolean;
}

/** Weight 1 in the ellipse, 0 at its edge. */
export interface RadialShape {
  readonly kind: 'radial';
  readonly center: MaskPoint;
  /** `[x, y]` before the rotation, as parts of the source long edge. */
  readonly radius: MaskPoint;
  /** Degrees, clockwise in the source frame. */
  readonly angle: number;
  readonly feather: number;
  readonly invert: boolean;
}

/** A shape that this version can show and edit. */
export type GradientShape = LinearShape | RadialShape;
export type GradientKind = GradientShape['kind'];

/** A shape in the document. Its kind can be unknown (made by a later version). */
export interface StoredShape {
  readonly kind: string;
  readonly [key: string]: unknown;
}

export interface Mask {
  readonly id: number;
  readonly name: string;
  readonly enabled: boolean;
  readonly shapes: readonly (GradientShape | StoredShape)[];
  readonly adjustments: Partial<MaskAdjustments>;
  readonly [key: string]: unknown;
}

const NO_MASKS: readonly Mask[] = [];

/** The masks of a document. A document without the field has none. */
export function masksOf(doc: DevelopDocument): readonly Mask[] {
  return doc.masks ?? NO_MASKS;
}

export function maskById(doc: DevelopDocument, id: number): Mask | null {
  return masksOf(doc).find((mask) => mask.id === id) ?? null;
}

/** The adjustments of a mask (0 for missing values). */
export function adjustmentsOf(mask: Mask): MaskAdjustments {
  return { ...MASK_ADJUSTMENT_DEFAULTS, ...mask.adjustments };
}

/** The shape as a gradient, or null for a kind that this version does not know. */
export function asGradient(shape: GradientShape | StoredShape | undefined): GradientShape | null {
  return shape !== undefined && (shape.kind === 'linear' || shape.kind === 'radial') ? (shape as GradientShape) : null;
}

/** The shape that the UI edits: the first one. Null when its kind is unknown or there is no shape. */
export function editableShape(mask: Mask): GradientShape | null {
  return asGradient(mask.shapes[0]);
}

/**
 * All shapes of a mask as gradients, for the mask area. Null when one kind is
 * unknown or there is no shape: the area is then not known.
 */
export function gradientsOf(mask: Mask): readonly GradientShape[] | null {
  const shapes = mask.shapes.map(asGradient).filter((shape) => shape !== null);
  return shapes.length > 0 && shapes.length === mask.shapes.length ? shapes : null;
}

export function clampTo(range: { readonly min: number; readonly max: number }, value: number): number {
  return Math.min(range.max, Math.max(range.min, value));
}

function clampPoint(range: { readonly min: number; readonly max: number }, point: MaskPoint): MaskPoint {
  return [clampTo(range, point[0]), clampTo(range, point[1])];
}

/** An angle in degrees as the equal angle in `-180..=180`. */
export function wrapAngle(angle: number): number {
  return angle - 360 * Math.round(angle / 360);
}

/**
 * The shape with all values in their ranges, as the shell stores it. A value
 * out of range would load back different from the value in the undo history.
 */
export function clampShape(shape: GradientShape): GradientShape {
  if (shape.kind === 'linear') {
    const { position } = MASK_SHAPE_RANGES;
    return { ...shape, start: clampPoint(position, shape.start), end: clampPoint(position, shape.end) };
  }
  return {
    ...shape,
    center: clampPoint(MASK_SHAPE_RANGES.position, shape.center),
    radius: clampPoint(MASK_SHAPE_RANGES.radius, shape.radius),
    angle: wrapAngle(shape.angle),
    feather: clampTo(MASK_SHAPE_RANGES.feather, shape.feather),
  };
}

function isFiniteShape(shape: GradientShape): boolean {
  const values =
    shape.kind === 'linear'
      ? [...shape.start, ...shape.end]
      : [...shape.center, ...shape.radius, shape.angle, shape.feather];
  return values.every(Number.isFinite);
}

/**
 * Returns a copy of `doc` with another mask list. A document with a mask gets
 * at least version 2, as the shell does on a save: else the loaded document
 * would differ from the one in the undo history. The version never goes down.
 */
function withMasks(doc: DevelopDocument, masks: readonly Mask[]): DevelopDocument {
  return { ...doc, version: masks.length > 0 ? Math.max(doc.version, MASKS_VERSION) : doc.version, masks };
}

/** Changes one mask. An unknown id gives `doc` itself. */
function withMask(doc: DevelopDocument, id: number, change: (mask: Mask) => Mask): DevelopDocument {
  if (maskById(doc, id) === null) {
    return doc;
  }
  return withMasks(
    doc,
    masksOf(doc).map((mask) => (mask.id === id ? change(mask) : mask)),
  );
}

/** The id for a new mask: one more than the largest id, or else the lowest free id. */
export function nextMaskId(doc: DevelopDocument): number {
  const used = new Set(masksOf(doc).map((mask) => mask.id));
  const next = Math.max(0, ...used) + 1;
  if (next <= MAX_MASK_ID) {
    return next;
  }
  let free = 1;
  while (used.has(free)) {
    free++;
  }
  return free;
}

/**
 * The start adjustments of a new mask. A mask with all adjustments at 0 has no
 * visible effect, so the user could not see where the new mask is. A linear
 * gradient often darkens a sky, and a radial gradient often brightens a
 * subject.
 */
function startAdjustments(kind: GradientKind): MaskAdjustments {
  return { ...MASK_ADJUSTMENT_DEFAULTS, exposure: kind === 'linear' ? -1 : 1 };
}

/** Adds a mask with one shape at the end of the list. A full list gives `doc` itself and the id null. */
export function addMask(doc: DevelopDocument, shape: GradientShape): { doc: DevelopDocument; id: number | null } {
  if (masksOf(doc).length >= MAX_MASKS || !isFiniteShape(shape)) {
    return { doc, id: null };
  }
  const id = nextMaskId(doc);
  const mask: Mask = {
    id,
    name: `Mask ${id}`,
    enabled: true,
    shapes: [clampShape(shape)],
    adjustments: startAdjustments(shape.kind),
  };
  return { doc: withMasks(doc, [...masksOf(doc), mask]), id };
}

/** Removes a mask. The version stays, also without masks. */
export function deleteMask(doc: DevelopDocument, id: number): DevelopDocument {
  if (maskById(doc, id) === null) {
    return doc;
  }
  return withMasks(
    doc,
    masksOf(doc).filter((mask) => mask.id !== id),
  );
}

/** Renames a mask. Spaces at the ends go away, a long name is cut, and an empty name changes nothing. */
export function renameMask(doc: DevelopDocument, id: number, name: string): DevelopDocument {
  // The spread gives code points, the unit of the limit in the shell.
  const text = [...name.trim()].slice(0, MAX_MASK_NAME_CHARS).join('');
  return text === '' ? doc : withMask(doc, id, (mask) => ({ ...mask, name: text }));
}

export function setMaskEnabled(doc: DevelopDocument, id: number, enabled: boolean): DevelopDocument {
  return withMask(doc, id, (mask) => ({ ...mask, enabled }));
}

/** Replaces the first shape. No effect when the kind of the first shape is unknown. */
export function setMaskShape(doc: DevelopDocument, id: number, shape: GradientShape): DevelopDocument {
  const mask = maskById(doc, id);
  if (mask === null || editableShape(mask) === null || !isFiniteShape(shape)) {
    return doc;
  }
  return withMask(doc, id, (old) => ({ ...old, shapes: [clampShape(shape), ...old.shapes.slice(1)] }));
}

/** Swaps the inside and the outside of the first shape. */
export function invertMask(doc: DevelopDocument, id: number): DevelopDocument {
  const mask = maskById(doc, id);
  const shape = mask === null ? null : editableShape(mask);
  return shape === null ? doc : setMaskShape(doc, id, { ...shape, invert: !shape.invert });
}

/** Sets the feather of a radial mask. */
export function setMaskFeather(doc: DevelopDocument, id: number, feather: number): DevelopDocument {
  const mask = maskById(doc, id);
  const shape = mask === null ? null : editableShape(mask);
  return shape?.kind === 'radial' ? setMaskShape(doc, id, { ...shape, feather }) : doc;
}

export function setMaskAdjustment(
  doc: DevelopDocument,
  id: number,
  key: MaskAdjustmentKey,
  value: number,
): DevelopDocument {
  if (!Number.isFinite(value)) {
    return doc;
  }
  const clamped = clampTo(MASK_ADJUSTMENT_RANGES[key], value);
  return withMask(doc, id, (mask) => ({ ...mask, adjustments: { ...adjustmentsOf(mask), [key]: clamped } }));
}

/** Sets all adjustments of a mask to 0. */
export function resetMaskAdjustments(doc: DevelopDocument, id: number): DevelopDocument {
  return withMask(doc, id, (mask) => ({
    ...mask,
    adjustments: { ...adjustmentsOf(mask), ...MASK_ADJUSTMENT_DEFAULTS },
  }));
}
