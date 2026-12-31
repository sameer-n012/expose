# 0034 — Library loupe: 1:1 zoom with a region render

- **Status:** Accepted
- **Date:** 2026-12-31
- **Decided by:** Claude (the operator accepted the region render)

## Context

The P1 item "Loupe view (single photo, fit and 1:1 zoom)" has no 1:1 zoom. A preview session keeps a base of at most 4096 px, so it cannot show the real pixels of most camera files. A full-resolution GPU view of a 24 MP photo needs about 800 MB of GPU memory or more.

## Decisions

### Meaning of 1:1

- One pixel of the full-resolution develop result (after crop and straighten) is one device pixel of the display.

### Source

- `preview_open` gets the optional argument `keepOriginal` (default `false`). When it is `true`, the session also keeps the decoded full-size image in CPU memory (about 380 MB for 24 MP). Only the loupe uses it.
- At most one session keeps an original. A new open with `keepOriginal` first drops the original of the older session.
- "New" means the order of the calls, not the order in which the decodes end. `preview_open` takes a ticket before the decode. An open with an older ticket does not keep its original. Without this rule, a slow RAW decode of the previous photo could remove the original of the photo that shows.
- The decode already makes this image, so the open does no more work. A second decode at the first zoom would save memory, but it would make the zoom of a RAW file slow.

### Region render

- Command `preview_render_region(session, settings, centerX, centerY, width, height)`. The center is in `0..=1` of the develop result. The size is in device pixels. The shell limits the size to the result, and moves the region so that it is inside the result.
- The response is binary, little-endian: six `u32` values (`x`, `y`, `width`, `height`, `outputWidth`, `outputHeight`), then RGBA8 rows, top first.
- Steps: the CPU applies the geometry (crop, straighten, flip) only for the pixels of the region and a margin. The GPU then runs the tone stages, the sharpening, and the display encoder on that small image. The shell cuts the margin off.
- The margin is 16 px: the largest blur half-width (15) and 1 px for the gradient of the edge mask. At an edge of the result, the enlarged region moves inside and keeps its size, so a pan uses the same GPU objects. The full develop also clamps at that edge. Thus the region is equal to the same area of a full develop, within float tolerance.
- Region requests have their own waiting slot with "latest wins", the same as frame requests.

### UI

- A click on the loupe photo zooms to 1:1 at the clicked point. A second click goes back to fit. A drag moves the photo. `Z` toggles the zoom at the last center. A toolbar control shows and changes the state.
- During a drag, the last region frame moves at once with CSS. The enlarged fit frame is visible behind it until the new region arrives.
- The zoom state and the center stay when the user steps to another photo, so that the sharpness of similar photos is easy to compare. When the loupe closes, the zoom goes back to fit.

## Consequences

- No new shaders, and the GPU memory depends on the window size, not on the photo size.
- The loupe uses more CPU memory while it is open.
- The session keeps the GPU objects of the last region size: about 150 MB for 2560 x 1600, or about 420 MB with sharpening.
- Time for a 2560 x 1600 region of a 24 MP photo (release build, median): 22 ms, 31 ms with sharpening, 94 ms with a straighten angle and sharpening. The first region with sharpening took 670 ms in one measurement (probably the shader compilation).

## Open

- The CPU resample of a straightened photo uses one thread (69 ms of the 94 ms). Strips on several threads would make the pan smoother.
- 1:1 zoom in the Develop module can use the same command later.
- Other zoom levels (for example 1:2 or 2:1) are not included.
