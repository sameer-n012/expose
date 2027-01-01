/** DOM tests of the import dialog: modes, warning, disabled start, and keys. */
import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { defaultForm, type ImportForm } from '../../lib/import/options';
import { ImportStore, type ImportApi } from '../../lib/stores/import.svelte';
import { ToastStore } from '../../lib/stores/toasts.svelte';
import ImportDialog from './ImportDialog.svelte';

function setup(over: Partial<ImportForm> = {}) {
  // The calls never answer: the tests only check what starts.
  const add = vi.fn(() => new Promise<never>(() => undefined));
  const start = vi.fn(() => new Promise<number>(() => undefined));
  const store = new ImportStore({
    toasts: new ToastStore(),
    onDone: async () => undefined,
    api: { add, start, cancel: async () => undefined } as ImportApi,
    loadForm: () => ({ ...defaultForm(), source: '/card', destination: '/pictures', ...over }),
    saveForm: () => undefined,
  });
  store.openDialog();
  render(ImportDialog, { store });
  return { store, add, start };
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;

/** Presses Enter. Returns false if the dialog stopped the default action. */
const enter = (target: Element, init: KeyboardEventInit = {}) => fireEvent.keyDown(target, { key: 'Enter', ...init });

describe('ImportDialog', () => {
  it('is a modal dialog with the focus inside, and starts with Add', () => {
    setup();
    const dialog = screen.getByRole('dialog', { name: 'Import' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(button('Choose source folder…'));
    expect(radio('Add').checked).toBe(true);
    expect((screen.getByLabelText('Include subfolders') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole('button', { name: 'Choose destination folder…' })).toBeNull();
    expect(screen.queryByLabelText('Folder structure')).toBeNull();
    expect(screen.queryByTestId('import-move-warning')).toBeNull();
    expect(button('Add photos').disabled).toBe(false);
  });

  it('shows the destination, the structure examples, and the Move warning', async () => {
    setup();
    await fireEvent.click(radio('Copy'));
    expect(button('Choose destination folder…')).toBeTruthy();
    const options = [...(screen.getByLabelText('Folder structure') as HTMLSelectElement).options];
    expect(options.map((o) => o.textContent?.trim())).toEqual([
      'Year and day (2024/2024-05-01)',
      'Year and month (2024/2024-05)',
      'Day (2024-05-01)',
      'One folder',
    ]);
    expect(button('Copy photos')).toBeTruthy();
    expect(screen.queryByTestId('import-move-warning')).toBeNull();

    await fireEvent.click(radio('Move'));
    expect(screen.getByTestId('import-move-warning').textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'The original files are removed from the source folder after each copy is checked. They do not go to the Trash.',
    );
    expect(button('Move photos')).toBeTruthy();
  });

  it('disables the start until the folders are set and valid', async () => {
    const { store } = setup({ source: '', destination: '' });
    expect(button('Add photos').disabled).toBe(true);
    store.form.source = '/card';
    await fireEvent.click(radio('Copy'));
    expect(button('Copy photos').disabled).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();

    store.form.destination = '/card/sub';
    await vi.waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'The destination must not be the source folder or a folder in it.',
      ),
    );
    expect(button('Copy photos').disabled).toBe(true);

    store.form.destination = '/pictures';
    await vi.waitFor(() => expect(button('Copy photos').disabled).toBe(false));
  });

  it('starts Add and Copy with Enter', async () => {
    const added = setup();
    expect(await enter(screen.getByLabelText('Include subfolders'))).toBe(false);
    expect(added.add).toHaveBeenCalledOnce();
    // The focus stays in the dialog while the controls are disabled.
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole('dialog')));
    expect(button('Close')).toBeTruthy();
  });

  it('starts Copy with Enter', async () => {
    const { start } = setup({ mode: 'copy' });
    await enter(radio('Copy'));
    expect(start).toHaveBeenCalledOnce();
  });

  it('does not start a Move with Enter, only with the button', async () => {
    const { add, start } = setup();
    await fireEvent.click(radio('Move'));
    for (const target of [radio('Move'), screen.getByLabelText('Folder structure'), screen.getByRole('dialog')]) {
      // False: the implicit submit of the form is stopped.
      expect(await enter(target)).toBe(false);
    }
    // A held key does not press the button again and again.
    expect(await enter(button('Move photos'), { repeat: true })).toBe(false);
    // A submit that the start button did not make does nothing.
    const form = button('Move photos').closest('form');
    expect(form).not.toBeNull();
    await fireEvent.submit(form as HTMLFormElement);
    expect(start).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();

    await fireEvent.click(button('Move photos'));
    expect(start).toHaveBeenCalledOnce();
  });

  it('closes with Escape and keeps the keys away from the window', async () => {
    const { store } = setup();
    const outside = vi.fn();
    window.addEventListener('keydown', outside);
    await fireEvent.keyDown(radio('Add'), { key: '3' });
    await fireEvent.keyDown(radio('Add'), { key: 'Escape' });
    window.removeEventListener('keydown', outside);
    expect(outside).not.toHaveBeenCalled();
    expect(store.isOpen).toBe(false);
  });

  it('keeps Tab inside the dialog', async () => {
    setup();
    button('Add photos').focus();
    await fireEvent.keyDown(button('Add photos'), { key: 'Tab' });
    expect(document.activeElement).toBe(button('Choose source folder…'));
    await fireEvent.keyDown(button('Choose source folder…'), { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(button('Add photos'));
  });
});
