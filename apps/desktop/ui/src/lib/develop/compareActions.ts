/**
 * The shortcut actions of the before and after view (scope `develop`). They
 * are always registered while the shell lives. The store ignores them in
 * crop mode and without a loaded photo.
 */
import type { ShortcutAction } from '../shortcuts/registry';
import type { CompareMode } from './compare';

/** Stable ids of the actions. */
export const COMPARE_ACTION = {
  before: 'develop.compare.before',
  side: 'develop.compare.side',
  split: 'develop.compare.split',
} as const;

/** The commands that the actions call (the develop store has them). */
export interface CompareCommands {
  toggleCompare(mode: Exclude<CompareMode, 'after'>): void;
}

export function compareActions(commands: CompareCommands): ShortcutAction[] {
  return [
    {
      id: COMPARE_ACTION.before,
      label: 'Develop: show before or after',
      scope: 'develop',
      defaultBinding: '\\',
      run: () => commands.toggleCompare('before'),
    },
    {
      id: COMPARE_ACTION.side,
      label: 'Develop: before and after side by side',
      scope: 'develop',
      defaultBinding: 'Y',
      run: () => commands.toggleCompare('side'),
    },
    {
      id: COMPARE_ACTION.split,
      label: 'Develop: before and after split',
      scope: 'develop',
      defaultBinding: 'Shift+Y',
      run: () => commands.toggleCompare('split'),
    },
  ];
}
