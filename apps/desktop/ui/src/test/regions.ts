/** Test helpers: region bodies in the format of `preview_render_region`. */
import { REGION_HEADER_BYTES } from '../lib/develop/regionFrame';

/** Makes a region body; `extra` adds (or removes) bytes to make a wrong length. */
export function makeRegionBody(
  region: { x: number; y: number; width: number; height: number; outputWidth: number; outputHeight: number },
  extra = 0,
): ArrayBuffer {
  const buffer = new ArrayBuffer(REGION_HEADER_BYTES + region.width * region.height * 4 + extra);
  const view = new DataView(buffer);
  [region.x, region.y, region.width, region.height, region.outputWidth, region.outputHeight].forEach(
    (value, index) => view.setUint32(index * 4, value, true),
  );
  return buffer;
}
