/** Tests of the import choices: validation and storage. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultForm, loadForm, openingMode, saveForm, STORAGE_KEY, type ImportForm } from './options';
import { isSameOrInside, validateForm } from './validate';

const form = (over: Partial<ImportForm>): ImportForm => ({ ...defaultForm(), ...over });

/** A storage in memory with one stored text. */
function storageWith(text: string | null = null) {
  let stored = text;
  return {
    getItem: (key: string) => (key === STORAGE_KEY ? stored : null),
    setItem: (_key: string, value: string) => {
      stored = value;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('validateForm', () => {
  it('needs only the source for Add', () => {
    expect(validateForm(form({}))).toEqual({ source: 'Choose a source folder.' });
    expect(validateForm(form({ source: '/card' }))).toEqual({});
    // A destination that stays from Copy does not matter for Add.
    expect(validateForm(form({ source: '/card', destination: '/card/in' }))).toEqual({});
  });

  it.each(['copy', 'move'] as const)('needs a destination outside the source for %s', (mode) => {
    const check = (destination: string) => validateForm(form({ mode, source: '/card', destination })).destination;
    expect(check('')).toBe('Choose a destination folder.');
    expect(check('pictures')).toBe('The destination must be an absolute path.');
    for (const bad of ['/card', '/card/', '/card/sub', '/card//sub/', '/card/./sub']) {
      expect(check(bad), bad).toBe('The destination must not be the source folder or a folder in it.');
    }
    expect(check('/card-2')).toBeUndefined();
    expect(check('/pictures')).toBeUndefined();
    // The source can be in the destination.
    expect(check('/')).toBeUndefined();
  });

  it('compares drive paths and root folders', () => {
    expect(isSameOrInside('D:\\card\\sub', 'D:\\card\\')).toBe(true);
    expect(isSameOrInside('D:\\cards', 'D:\\card')).toBe(false);
    expect(isSameOrInside('/anything', '/')).toBe(true);
  });
});

describe('stored choices', () => {
  it('keeps the choices', () => {
    const storage = storageWith();
    const chosen = form({ source: '/card', destination: '/pictures', mode: 'copy', layout: 'flat', recursive: false });
    saveForm(chosen, storage);
    expect(loadForm(storage)).toEqual(chosen);
  });

  it('opens with Add after a Move and keeps the other choices', () => {
    const storage = storageWith();
    const chosen = form({ source: '/card', destination: '/pictures', mode: 'move', layout: 'day' });
    saveForm(chosen, storage);
    expect(loadForm(storage)).toEqual({ ...chosen, mode: 'add' });
    expect(openingMode('move')).toBe('add');
    expect(openingMode('copy')).toBe('copy');
  });

  it.each(['not json', 'null', '[1]', '"copy"'])('gives the defaults for the broken data %s', (text) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(loadForm(storageWith(text))).toEqual(defaultForm());
    expect(warn).toHaveBeenCalled();
  });

  it('gives the default for each field that is not valid', () => {
    const text = JSON.stringify({ source: 3, destination: '/p', mode: 'erase', layout: 'week', recursive: 'no' });
    expect(loadForm(storageWith(text))).toEqual(form({ destination: '/p' }));
  });

  it('gives the defaults without stored data, and survives a storage error', () => {
    expect(loadForm(storageWith())).toEqual(defaultForm());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = {
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(() => saveForm(defaultForm(), broken)).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });
});
