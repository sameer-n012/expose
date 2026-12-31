# 0037 — Develop: local masks

- **Status:** Proposed (waits for the operator)
- **Date:** 2026-12-31
- **Decided by:** Operator (open)

## Context

Section 2.7 of `FEATURES.md` has three open P1 items: brush mask, linear gradient mask, and radial gradient mask. A mask limits a set of adjustments to a part of the photo. The design changes the saved develop settings, so it is difficult to change later. No code exists yet.

## Proposed decisions

### Saved data

- `DevelopSettings` gets a list `masks` (default: empty). Each mask has an ID, a name, an on/off switch, a list of shapes, and its own adjustments.
- A shape is a brush, a linear gradient, or a radial gradient. The first version makes one shape per mask. The list lets the P2 item "Combine masks" use the same format later.
- A brush is saved as strokes (points, size, feather, flow, density, erase), not as pixels. Thus the data is independent of the resolution, and the preview and the export use the same data.
- Positions are relative to the full photo before the crop, straighten, and flip. Thus a mask stays on its subject when the crop changes.
- The settings version becomes 2. Settings of version 1 load without a change. An older Expose version refuses version 2, so it cannot remove masks silently.

### Adjustments of a mask

- First version: exposure, contrast, highlights, shadows, whites, blacks, and a relative temperature and tint. Other sliders (tone curve, detail, effects) stay in the P2 item "Per-mask adjustments".

### Render

- The masks run after the global tone stages and before sharpening, in list order. Each one mixes the input and the adjusted result with the mask value of the pixel.
- The GPU calculates gradients per pixel. Brush strokes are drawn into a mask image, which stays in a cache until a stroke or the geometry changes.
- The CPU path is the reference, and tests compare the GPU with it.

### Order of the work

1. Settings types, and linear and radial gradients (render, then UI).
2. Brush.
3. Edge detection for the brush ("auto-mask edges").

## Reasons

- Strokes are much smaller than mask images, and they stay sharp at the export size.
- Gradients first: they test the full path (data, render, overlay, history) without the brush cache.

## Consequences

- Each active mask adds time to each frame. Measure this in step 1.
- A photo with many strokes has larger settings in the catalog.

## Open (operator)

- Are strokes as data, and settings version 2, acceptable?
- Is the first set of adjustments sufficient?
