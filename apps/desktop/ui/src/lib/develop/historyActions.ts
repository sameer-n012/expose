/**
 * The shortcut actions of undo and redo (scope `develop`). They are always
 * registered while the shell lives. In a text or number field the keys keep
 * their text function (see the shortcut registry).
 */
import type { ShortcutAction } from '../shortcuts/registry';

/** Stable ids of the actions. */
export const HISTORY_ACTION = {
  undo: 'develop.undo',
  redo: 'develop.redo',
} as const;

/** The commands that the actions call (the develop store has them). */
export interface HistoryCommands {
  undo(): void;
  redo(): void;
}

export function historyActions(commands: HistoryCommands): ShortcutAction[] {
  return [
    {
      id: HISTORY_ACTION.undo,
      label: 'Develop: undo',
      scope: 'develop',
      defaultBinding: 'Mod+Z',
      allowRepeat: true,
      run: () => commands.undo(),
    },
    {
      id: HISTORY_ACTION.redo,
      label: 'Develop: redo',
      scope: 'develop',
      defaultBinding: 'Mod+Shift+Z',
      allowRepeat: true,
      run: () => commands.redo(),
    },
  ];
}
