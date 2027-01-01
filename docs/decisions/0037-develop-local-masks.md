# 0037 — Develop: local masks

- **Status:** Accepted
- **Date:** 2026-12-31 (accepted 2027-01-01)
- **Decided by:** Operator (saved format, first adjustments), Claude (details)

## Context

Section 2.7 of `FEATURES.md` has three open P1 items: brush mask, linear gradient mask, and radial gradient mask. A mask limits a set of adjustments to a part of the photo. The design changes the saved develop settings, so it is difficult to change later. No code exists yet.

## Decisions

### Saved data

- `DevelopSettings` gets a list `masks` (default: empty). Each mask has an ID, a name, an on/off switch, a list of shapes, and its own adjustments.
- A shape is a brush, a linear gradient, or a radial gradient. The first version makes one shape per mask. The list lets the P2 item "Combine masks" use the same format later.
- A brush is saved as strokes (points, size, feather, flow, density, erase), not as pixels. Thus the data is independent of the resolution, and the preview and the export use the same data.
- Positions are relative to the full photo before the crop, straighten, and flip. Thus a mask stays on its subject when the crop changes.
- The settings version becomes 2. Settings of version 1 load without a change. An older Expose version refuses version 2, so it cannot remove masks silently.

### Brush shape

- JSON: `{"kind":"brush","strokes":[{"points":[[x,y],...],"radius":r,"feather":0..100,"flow":1..100,"density":0..100,"erase":false}],"invert":false}`. The points use the same frame as the gradients. The radius is a part of the source long edge.
- A stroke is a line with a width, not a row of dabs. The profile `p` of a pixel depends only on its distance to the nearest part of the stroke: 1 in the core, and a smooth fall to 0 at the radius. Feather is the part of the radius that falls. Thus the result does not depend on the resolution or on the speed of the pointer.
- The strokes change the mask value `m` in list order, with `a = flow * p`. Paint: `m = m + a * (density - m)` when `m < density`, else no change. Erase: `m = m * (1 - a)`; an erase stroke ignores the density. Thus strokes with a low flow build up, but one stroke does not build up on itself.
- The settings version stays 2. A build without the brush refuses the unknown shape kind, so it does not remove the brush silently.

### Adjustments of a mask

- First version: exposure, contrast, highlights, shadows, whites, blacks, and a relative temperature and tint. Other sliders (tone curve, detail, effects) stay in the P2 item "Per-mask adjustments".

### Render

- The masks run after the global tone stages and before sharpening, in list order. Each one mixes the input and the adjusted result with the mask value of the pixel.
- The GPU calculates gradients per pixel. Brush strokes are drawn into a mask image, which stays in a cache until a stroke or the geometry changes.
- The CPU path is the reference, and tests compare the GPU with it.

- The weight uses the position in units of the source long edge, so a preview and the full size agree. A linear gradient with two equal points selects nothing.
- One GPU pass applies as many masks as its 64 KiB parameter block holds: 7 masks with tone sliders, or 32 with only exposure, temperature, and tint.
- A region render (1:1 zoom) gives the position of the region to the masks (`develop_gpu_region`).

### Use of the gradients

- The Masks panel is in the right column. `M` draws a linear gradient and `Shift+M` a radial gradient. `G` is the global key of the library grid, so it is not used. `O` shows the area of the selected mask in red.
- A new mask starts with an exposure of -1 EV (linear) or +1 EV (radial), because a mask without an adjustment is not visible.
- One drag is one undo step, also when the pointer rests during the drag.
- The crop tool, the neutral picker, the before/after views, and the draw mode exclude each other.

### Order of the work

1. Settings types, and linear and radial gradients (render, then UI).
2. Brush.
3. Edge detection for the brush ("auto-mask edges").

## Reasons

- Strokes are much smaller than mask images, and they stay sharp at the export size.
- Gradients first: they test the full path (data, render, overlay, history) without the brush cache.

## Consequences

- Each active mask adds time to each frame. Measured at 2560 × 1600: about 1 ms for 1 to 4 masks, and 5 to 7 ms for 32 masks.
- A photo with many strokes has larger settings in the catalog.

## Open

- None.
