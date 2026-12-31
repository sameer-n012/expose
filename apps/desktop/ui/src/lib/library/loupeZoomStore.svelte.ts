/**
 * The zoom state of the loupe. The toolbar, the `Z` shortcut, and the loupe
 * image share it. It stays while the user steps to other photos. `LibraryView`
 * resets it when the loupe closes.
 */
import { MIDDLE, type Point } from './loupeZoom';

export class LoupeZoomStore {
  /** True: 1:1. False: fit. */
  zoomed = $state(false);
  /** The center of the 1:1 view, `0..=1` of the develop result. */
  center = $state.raw<Point>(MIDDLE);

  /** Switches between fit and 1:1 at the last center. */
  toggle(): void {
    this.zoomed = !this.zoomed;
  }

  /** Goes to 1:1 at `center`, or at the last center. */
  zoom(center: Point = this.center): void {
    this.center = center;
    this.zoomed = true;
  }

  fit(): void {
    this.zoomed = false;
  }

  /** Back to the initial state: fit, center in the middle. */
  reset(): void {
    this.zoomed = false;
    this.center = MIDDLE;
  }
}
