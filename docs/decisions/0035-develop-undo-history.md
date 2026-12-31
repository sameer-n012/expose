# 0035 — Develop: undo, redo, and history panel

- **Status:** Accepted
- **Date:** 2026-12-31
- **Decided by:** Claude

## Context

The P1 item "Undo/redo history with named steps" of section 2.9 is open. The Develop module saves each edit, but the user cannot go back. The editor has its own history for pixel documents (ADR 0026). The develop settings are one small document, and each edit makes a new copy of it.

## Decisions

### Storage

- The history is in the UI: a list of steps, each with a name and the full settings document after the step. The documents share all unchanged parts, so the memory use is small.
- Each photo has its own history. It stays when the user goes to another photo or module and comes back. It ends when the application closes.
- Limits: 100 steps for each photo (the oldest step merges into the start state), and 50 photos (the least recently used history is removed).
- When the loaded settings of a photo are not equal to the current state of its history (another part of the application changed them), a new history starts. The comparison rounds the numbers to 32 bits and ignores the key order, because the shell stores the settings in that form.
- The load of the settings waits for a running save. Before, a quick return to a photo could load the settings from before its last save.

### Steps

- Each edit has a name for the user, for example "Exposure +0.35", "White balance: Daylight", "Auto tone", "Reset all".
- Edits of the same control merge into one step when less than 1 second is between them. Thus one slider drag is one step. The name shows the last value.
- All changes in the crop tool are one step, "Crop". Cancel leaves no step. Edits in other panels while the crop tool is active keep their own steps, without the crop change; "Reset all" is also its own step. Undo, redo, and a jump first end the crop tool and keep the crop.
- An edit after an undo removes the steps that could be redone.
- Undo, redo, and a jump change the settings in the same way as an edit: the preview changes at once, and the catalog gets the new settings after the usual delay.

### UI

- `Mod+Z` and `Mod+Shift+Z` in Develop.
- A History panel on the left side of Develop, with the same look and behavior as the panel of the editor. Both use one list component.

## Consequences

- No change of the catalog or the shell.
- After a restart, the settings are there but the steps are not.

## Open

- Store the steps in the catalog, so that they stay after a restart. This needs a schema change and a size limit. It can use the same step format.
