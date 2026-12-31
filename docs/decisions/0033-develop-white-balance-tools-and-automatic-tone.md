# 0033 — Develop: white balance presets, neutral picker, and automatic tone

- **Status:** Accepted
- **Date:** 2026-12-31
- **Decided by:** Claude

## Context

Two P1 items of section 2.2 are open. The develop pipeline already has white balance presets (`WhiteBalancePreset`) and `auto_tone`, but the shell and the UI do not use them. There is no neutral picker (eyedropper).

There is also a defect in the white balance controls. For a rendered source, "as shot" is the identity (about 6500 K, tint about -10). A change to "custom" uses the stored values (5500 K, tint 0), so the image color jumps.

## Decisions

### As-shot values

- `SessionInfo` gets `asShot: { temperature, tint }`, from `SourceInfo::as_shot_temperature_tint`, clamped to the slider ranges.
- The sliders show the effective values of the mode: the as-shot values, the preset values, or the custom values.
- The sliders are enabled in all modes. When the mode is not custom, a slider change (or the selection of "Custom") first copies the effective values to the settings. Thus only the changed value moves, and there is no color jump.

### Presets

- The select has: As shot, Daylight, Cloudy, Shade, Tungsten, Fluorescent, Flash, Custom. A preset is stored as `{ "preset": "<name>" }`.
- The TS copy of the preset values is checked against Rust by `lib/rustConstants.test.ts`.

### Neutral picker

- Command `preview_sample_white_balance(session, settings, x, y)` gives `{ temperature, tint, clamped }`.
- `x` and `y` are in `0..=1`, relative to the displayed frame (after flip, straighten, and crop). The shell uses the crop of `settings` to find the source position.
- The sample is the mean of 5 × 5 pixels of the session base, before all develop stages. Thus the result does not depend on the current white balance or tone.
- The command refuses a sample that is clipped (a channel at or above 0.99) or too dark (all channels below 0.001), because its color is not reliable. The UI shows the reason.
- `clamped` is true when the result was outside the slider ranges. The UI then tells the user that the picked color is not near neutral.
- UI: a picker button and the `W` key in Develop. One click sets the values and ends the tool. `Escape` cancels. The picker and the crop tool are not active at the same time.

### Automatic tone

- Command `preview_auto_tone(session, settings)` gives the six basic tone values.
- The input is the session base at a long edge of at most 1024 px, with only the white balance and the crop of `settings`. Thus the result does not depend on the current tone values, and pixels outside the crop have no effect.
- UI: an "Auto" button in the Basic panel and the `Mod+U` key. The result replaces the six values in one edit.

### Threads

- Both commands are ordered jobs on the preview render thread, which owns the session base. They do not coalesce with frame requests and do not use the GPU.
- The UI drops a result when the photo or the session changed.

## Consequences

- No change to the settings format, so saved documents stay valid.
- RAW files are still decoded with the camera white balance applied, so their "as shot" values are the same as for a rendered source (about 6500 K). The real camera values need the change in the `develop-tuning` item of `TODO.md`.

## Open

- The sample size is fixed at 5 × 5 base pixels. A larger size could help for noisy photos.
