# 0036 — Develop: before/after view

- **Status:** Accepted
- **Date:** 2026-12-31
- **Decided by:** Claude

## Context

The P1 item "Before/after view (split, side by side, toggle)" of section 2.9 is open. The preview engine has one waiting slot for frame requests ("latest wins", ADR 0008). Two views that request frames independently could replace the requests of each other, and the last frame of a view could be lost.

## Decisions

### The "before" state

- "Before" is the photo with the default settings and the current crop (crop, straighten, flip). Thus the two images have the same size and position, and the user compares only color, tone, and detail.

### Modes

- **After** (normal), **Before** (toggle), **Split** (one image with a vertical divider that the user can drag; before is on the left), and **Side by side** (before is on the left).
- Keys in Develop: `\` toggles Before, `Y` toggles Side by side, `Shift+Y` toggles Split. A small control at the bottom of the view shows and changes the mode.
- The mode stays when the user goes to another photo. An edit in the Before mode goes back to After, because the user could not see the effect of the edit.
- The crop tool always shows the normal view. The mode comes back when the crop tool ends.
- The histogram shows the "after" image, except in the Before mode, where it shows the visible image.
- The neutral picker works on the "after" image in all modes, and in Split on the full image. To start the picker in the Before mode goes back to After.

### Frames

- Both images use the same preview session, so there is no second decode and no more CPU memory.
- A coordinator in the UI sits between the two preview clients and the transport. A "before" request goes out only when no "after" request is in flight. If the shell still replaces it, the coordinator sends it again, but only if no newer "before" request exists.
- The coordinator waits 30 ms before it sends a replaced "before" request again. This prevents a busy loop.
- The "before" canvas uses the target size of the "after" canvas, so both frames have the same size.
- Thus a slider drag has the same speed as before, and "before" frames never replace "after" frames. The "before" image changes only with the crop, the size of the view, or the photo.

## Consequences

- No change of the shell or the catalog.
- The control is in a 32 px bar below the image, so it does not cover the photo. The preview is 32 px less high. The bar stays (empty) in the crop tool, so the image does not change size.
- After a change of the crop, the "before" image can be a moment late.

## Open

- A selectable "before" state (for example a step of the history or a snapshot).
- A horizontal split.
