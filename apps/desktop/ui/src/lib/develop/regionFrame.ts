/**
 * Parser of the binary region frame of `preview_render_region`.
 *
 * Layout (little-endian u32 values, then pixels):
 *
 * | Offset | Content                                          |
 * | ------ | ------------------------------------------------ |
 * | 0      | x of the region in the develop result            |
 * | 4      | y of the region                                  |
 * | 8      | Width of the region                              |
 * | 12     | Height of the region                             |
 * | 16     | Width of the full-resolution develop result      |
 * | 20     | Height of the full-resolution develop result     |
 * | 24     | RGBA8 pixels, top row first, no padding          |
 */
import { FrameFormatError } from './frame';

/** The size of the region header in bytes. */
export const REGION_HEADER_BYTES = 24;

/** A parsed region. `pixels` is a view into the received buffer (no copy). */
export interface RegionFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly pixels: Uint8ClampedArray<ArrayBuffer>;
}

/** Parses a region body. Throws `FrameFormatError` if it is not valid. */
export function parseRegionFrame(buffer: ArrayBuffer): RegionFrame {
  if (buffer.byteLength < REGION_HEADER_BYTES) {
    throw new FrameFormatError(`The region has ${buffer.byteLength} bytes; the header needs ${REGION_HEADER_BYTES}.`);
  }
  const view = new DataView(buffer, 0, REGION_HEADER_BYTES);
  const [x, y, width, height, outputWidth, outputHeight] = [0, 4, 8, 12, 16, 20].map((at) =>
    view.getUint32(at, true),
  ) as [number, number, number, number, number, number];
  const expected = REGION_HEADER_BYTES + width * height * 4;
  if (width === 0 || height === 0 || buffer.byteLength !== expected) {
    throw new FrameFormatError(
      `The region is ${width}x${height} with ${buffer.byteLength} bytes; expected ${expected} bytes.`,
    );
  }
  if (x + width > outputWidth || y + height > outputHeight) {
    throw new FrameFormatError(
      `The region ${width}x${height} at ${x},${y} is outside the result ${outputWidth}x${outputHeight}.`,
    );
  }
  return {
    x,
    y,
    width,
    height,
    outputWidth,
    outputHeight,
    pixels: new Uint8ClampedArray(buffer, REGION_HEADER_BYTES, width * height * 4),
  };
}
