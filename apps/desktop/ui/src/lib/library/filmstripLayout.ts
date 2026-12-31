/**
 * Layout math of the virtualized filmstrip.
 *
 * All cells have the same width, and they are in one row. Thus the visible
 * positions follow from the scroll position, and the strip renders only
 * those cells.
 */

export interface FilmstripConfig {
  /** Cell width, in CSS pixels. */
  readonly cellWidth: number;
  /** Cell height, in CSS pixels. */
  readonly cellHeight: number;
  /** Space between two cells, in CSS pixels. */
  readonly gap: number;
  /** Space before the first cell and after the last cell, in CSS pixels. */
  readonly padding: number;
}

/** 3:2 cells. The height fits the filmstrip token `--filmstrip-height`. */
export const FILMSTRIP_CONFIG: FilmstripConfig = { cellWidth: 108, cellHeight: 72, gap: 4, padding: 8 };

/** The height of one "line" of a wheel event in line mode, in CSS pixels. */
export const WHEEL_LINE_PIXELS = 16;

/** Left edge of the cell at position `index`, in the content. */
export function cellLeft(index: number, config: FilmstripConfig = FILMSTRIP_CONFIG): number {
  return config.padding + index * (config.cellWidth + config.gap);
}

/** Total width of the scrollable content, in CSS pixels. 0 if there is no cell. */
export function stripWidth(total: number, config: FilmstripConfig = FILMSTRIP_CONFIG): number {
  return total <= 0 ? 0 : cellLeft(total - 1, config) + config.cellWidth + config.padding;
}

/**
 * The positions that intersect the viewport, plus `overscan` positions on
 * each side.
 * @returns first and last position (both included), or null if there is no
 *   cell or the viewport has no width.
 */
export function visibleCells(
  scrollLeft: number,
  viewportWidth: number,
  total: number,
  overscan = 0,
  config: FilmstripConfig = FILMSTRIP_CONFIG,
): { first: number; last: number } | null {
  if (total <= 0 || viewportWidth <= 0) {
    return null;
  }
  const stride = config.cellWidth + config.gap;
  // The scroll position can be past the end for a moment, after `total` decreases.
  const at = (x: number): number => Math.min(Math.floor(Math.max(x - config.padding, 0) / stride), total - 1);
  return {
    first: Math.max(at(scrollLeft) - overscan, 0),
    last: Math.min(at(scrollLeft + viewportWidth) + overscan, total - 1),
  };
}

/**
 * The scroll position that makes the cell at `index` fully visible with the
 * least movement. Returns `scrollLeft` if the cell is visible already.
 */
export function scrollLeftToReveal(
  index: number,
  scrollLeft: number,
  viewportWidth: number,
  config: FilmstripConfig = FILMSTRIP_CONFIG,
): number {
  const left = cellLeft(index, config);
  const right = left + config.cellWidth;
  if (left < scrollLeft) {
    return Math.max(left - config.padding, 0);
  }
  if (right > scrollLeft + viewportWidth) {
    // In a very narrow viewport, the left edge of the cell stays visible.
    return Math.min(right - viewportWidth + config.padding, left);
  }
  return scrollLeft;
}

/** The fields of a `WheelEvent` that `wheelScrollLeft` reads. */
export interface WheelInput {
  readonly deltaX: number;
  readonly deltaY: number;
  /** 0: pixels, 1: lines, 2: pages. */
  readonly deltaMode: number;
}

/**
 * The new scroll position for a vertical wheel movement over the strip.
 * @returns null if the strip must not scroll: the movement is mostly
 *   horizontal (the browser scrolls then), or the strip is at its end.
 */
export function wheelScrollLeft(
  wheel: WheelInput,
  scrollLeft: number,
  viewportWidth: number,
  total: number,
  config: FilmstripConfig = FILMSTRIP_CONFIG,
): number | null {
  if (Math.abs(wheel.deltaX) >= Math.abs(wheel.deltaY)) {
    return null;
  }
  const unit = wheel.deltaMode === 1 ? WHEEL_LINE_PIXELS : wheel.deltaMode === 2 ? viewportWidth : 1;
  const max = Math.max(stripWidth(total, config) - viewportWidth, 0);
  const next = Math.min(Math.max(scrollLeft + wheel.deltaY * unit, 0), max);
  return next === scrollLeft ? null : next;
}
