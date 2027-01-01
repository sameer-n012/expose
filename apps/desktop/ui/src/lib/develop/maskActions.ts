/**
 * The shortcut actions of the local masks (scope `develop`).
 *
 * - `M` and `Shift+M` start the draw modes. They are always registered while
 *   the shell lives. `G` is not used: it is the global key of the library
 *   grid, and a develop action with the same key would hide it.
 * - `O` (mask area), `Escape`, `Delete`, and `Backspace` are registered only
 *   while neither the crop tool nor the neutral picker is active, because these
 *   tools use `O` and `Escape`. The shell registers all these sets in one place.
 */
import type { ShortcutAction } from '../shortcuts/registry';
import type { GradientKind } from './masks';

/** Stable ids of the actions. */
export const MASK_ACTION = {
  linear: 'develop.mask.linear',
  radial: 'develop.mask.radial',
  area: 'develop.mask.area',
  cancel: 'develop.mask.cancel',
  deselect: 'develop.mask.deselect',
  delete: 'develop.mask.delete',
  deleteBackspace: 'develop.mask.deleteBackspace',
} as const;

/** The commands that the actions call (the develop store has them). */
export interface MaskCommands {
  toggleMaskTool(kind: GradientKind): void;
  cancelMaskTool(): void;
  toggleMaskArea(): void;
  selectMask(id: number | null): void;
  deleteSelectedMask(): void;
}

/** The actions that are always registered. */
export function maskToolActions(commands: MaskCommands): ShortcutAction[] {
  return [
    {
      id: MASK_ACTION.linear,
      label: 'Mask: draw a linear gradient',
      scope: 'develop',
      defaultBinding: 'M',
      run: () => commands.toggleMaskTool('linear'),
    },
    {
      id: MASK_ACTION.radial,
      label: 'Mask: draw a radial gradient',
      scope: 'develop',
      defaultBinding: 'Shift+M',
      run: () => commands.toggleMaskTool('radial'),
    },
  ];
}

/** The actions for the state without another tool. `Escape` ends the draw mode first, then the selection. */
export function maskModeActions(
  commands: MaskCommands,
  state: { readonly drawing: boolean; readonly selected: boolean },
): ShortcutAction[] {
  const actions: ShortcutAction[] = [
    {
      id: MASK_ACTION.area,
      label: 'Mask: show the mask area',
      scope: 'develop',
      defaultBinding: 'O',
      run: () => commands.toggleMaskArea(),
    },
  ];
  if (state.drawing) {
    actions.push({
      id: MASK_ACTION.cancel,
      label: 'Mask: cancel the drawing',
      scope: 'develop',
      defaultBinding: 'Escape',
      run: () => commands.cancelMaskTool(),
    });
  } else if (state.selected) {
    actions.push({
      id: MASK_ACTION.deselect,
      label: 'Mask: deselect',
      scope: 'develop',
      defaultBinding: 'Escape',
      run: () => commands.selectMask(null),
    });
  }
  if (state.selected) {
    for (const [id, key] of [
      [MASK_ACTION.delete, 'Delete'],
      [MASK_ACTION.deleteBackspace, 'Backspace'],
    ] as const) {
      actions.push({
        id,
        label: 'Mask: delete the selected mask',
        scope: 'develop',
        defaultBinding: key,
        run: () => commands.deleteSelectedMask(),
      });
    }
  }
  return actions;
}
