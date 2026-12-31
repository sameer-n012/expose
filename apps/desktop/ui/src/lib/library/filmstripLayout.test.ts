import { describe, expect, it } from 'vitest';
import {
  cellLeft,
  FILMSTRIP_CONFIG,
  scrollLeftToReveal,
  stripWidth,
  visibleCells,
  wheelScrollLeft,
} from './filmstripLayout';

// Stride 112, padding 8.

describe('cell positions', () => {
  it('uses 3:2 cells', () => {
    expect(FILMSTRIP_CONFIG.cellWidth / FILMSTRIP_CONFIG.cellHeight).toBe(1.5);
  });

  it('puts the cells in one row', () => {
    expect(cellLeft(0)).toBe(8);
    expect(cellLeft(2)).toBe(232);
    expect(stripWidth(1)).toBe(124);
    expect(stripWidth(3)).toBe(348);
    expect(stripWidth(0)).toBe(0);
  });
});

describe('visibleCells', () => {
  it('gives the positions in the viewport and the overscan', () => {
    expect(visibleCells(0, 1000, 50_000)).toEqual({ first: 0, last: 8 });
    expect(visibleCells(0, 1000, 50_000, 4)).toEqual({ first: 0, last: 12 });
    expect(visibleCells(11_200, 1000, 50_000, 4)).toEqual({ first: 95, last: 112 });
  });

  it('stays in the range at the end, also when the scroll position is past it', () => {
    expect(visibleCells(0, 1000, 3, 4)).toEqual({ first: 0, last: 2 });
    expect(visibleCells(1_000_000, 1000, 10)).toEqual({ first: 9, last: 9 });
  });

  it('gives null without photos or width', () => {
    expect(visibleCells(0, 1000, 0)).toBeNull();
    expect(visibleCells(0, 0, 100)).toBeNull();
  });
});

describe('scrollLeftToReveal', () => {
  it('does not move for a visible cell', () => {
    expect(scrollLeftToReveal(3, 0, 1000)).toBe(0);
    expect(scrollLeftToReveal(10, 1000, 1000)).toBe(1000);
  });

  it('moves the least distance to the right and to the left', () => {
    // Cell 20 ends at 2356.
    expect(scrollLeftToReveal(20, 0, 1000)).toBe(1364);
    // Cell 2 starts at 232.
    expect(scrollLeftToReveal(2, 1000, 1000)).toBe(224);
    expect(scrollLeftToReveal(0, 500, 1000)).toBe(0);
  });

  it('keeps the left edge visible in a narrow viewport', () => {
    expect(scrollLeftToReveal(5, 0, 50)).toBe(cellLeft(5));
  });
});

describe('wheelScrollLeft', () => {
  const wheel = (deltaY: number, deltaX = 0, deltaMode = 0) => ({ deltaX, deltaY, deltaMode });

  it('turns a vertical movement into a horizontal one, for each delta mode', () => {
    expect(wheelScrollLeft(wheel(30), 100, 1000, 100)).toBe(130);
    expect(wheelScrollLeft(wheel(3, 0, 1), 100, 1000, 100)).toBe(148);
    expect(wheelScrollLeft(wheel(1, 0, 2), 100, 1000, 100)).toBe(1100);
  });

  it('does nothing for a mostly horizontal movement or at an end', () => {
    expect(wheelScrollLeft(wheel(10, 10), 100, 1000, 100)).toBeNull();
    expect(wheelScrollLeft(wheel(-10), 0, 1000, 100)).toBeNull();
    expect(wheelScrollLeft(wheel(10), 0, 1000, 3)).toBeNull();
    expect(wheelScrollLeft(wheel(10), stripWidth(100) - 1000, 1000, 100)).toBeNull();
  });
});
