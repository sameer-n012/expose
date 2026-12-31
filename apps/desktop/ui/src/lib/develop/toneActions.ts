/**
 * The shortcut actions of the neutral picker and of automatic tone (scope
 * `develop`).
 *
 * - `W` starts or ends the neutral picker, and `Mod+U` runs automatic tone.
 *   They are always registered while the shell lives.
 * - `Escape` (cancel the picker) is registered only while the picker is
 *   active. The crop tool also uses `Escape`; the two tools exclude each
 *   other, and the shell registers both sets in one place.
 */
import type { ShortcutAction } from '../shortcuts/registry';

/** Stable ids of the actions. */
export const TONE_ACTION = {
  wbPicker: 'develop.wbPicker.toggle',
  wbPickerCancel: 'develop.wbPicker.cancel',
  autoTone: 'develop.autoTone',
} as const;

/** The commands that the actions call (the develop store has them). */
export interface ToneCommands {
  toggleWbPicker(): void;
  cancelWbPicker(): void;
  autoTone(): Promise<void>;
}

/** The actions that are always registered. */
export function toneActions(commands: ToneCommands): ShortcutAction[] {
  return [
    {
      id: TONE_ACTION.wbPicker,
      label: 'White balance picker',
      scope: 'develop',
      defaultBinding: 'W',
      run: () => commands.toggleWbPicker(),
    },
    {
      id: TONE_ACTION.autoTone,
      label: 'Automatic tone',
      scope: 'develop',
      defaultBinding: 'Mod+U',
      // The store does nothing while a request runs.
      run: () => void commands.autoTone(),
    },
  ];
}

/** The actions that exist only while the picker is active. */
export function wbPickerModeActions(commands: ToneCommands): ShortcutAction[] {
  return [
    {
      id: TONE_ACTION.wbPickerCancel,
      label: 'White balance picker: cancel',
      scope: 'develop',
      defaultBinding: 'Escape',
      run: () => commands.cancelWbPicker(),
    },
  ];
}
