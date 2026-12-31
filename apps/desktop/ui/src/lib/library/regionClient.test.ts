import { describe, expect, it, vi } from 'vitest';
import { FrameFormatError } from '../develop/frame';
import { parseRegionFrame } from '../develop/regionFrame';
import type { RegionRequest } from '../develop/transport';
import { makeRegionBody } from '../../test/regions';
import { LoupeZoomStore } from './loupeZoomStore.svelte';
import { RegionClient } from './regionClient';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const HEADER = { x: 1, y: 2, width: 3, height: 2, outputWidth: 10, outputHeight: 8 };
const request = (centerX: number): RegionRequest => ({ centerX, centerY: 0.5, width: 3, height: 2 });
const SETTINGS = {};

function setup() {
  const pending: Array<{ session: number; centerX: number; resolve: (b: ArrayBuffer) => void; reject: (e: unknown) => void }> = [];
  const onRegion = vi.fn();
  const onError = vi.fn();
  const client = new RegionClient({
    fetch: (session, _settings, r) =>
      new Promise((resolve, reject) => pending.push({ session, centerX: r.centerX, resolve, reject })),
    onRegion,
    onError,
  });
  client.setSource(1, SETTINGS);
  return { client, pending, onRegion, onError };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

describe('parseRegionFrame', () => {
  it('reads the header and the pixels', () => {
    const frame = parseRegionFrame(makeRegionBody(HEADER));
    expect(frame).toMatchObject(HEADER);
    expect(frame.pixels).toHaveLength(24);
  });

  it('rejects a wrong length, an empty region, and a region outside the result', () => {
    for (const body of [
      makeRegionBody(HEADER, 1),
      makeRegionBody(HEADER, -1),
      new ArrayBuffer(20),
      makeRegionBody({ ...HEADER, width: 0 }),
      makeRegionBody({ ...HEADER, x: 8 }),
    ]) {
      expect(() => parseRegionFrame(body)).toThrow(FrameFormatError);
    }
  });
});

describe('RegionClient', () => {
  it('has one request in flight and sends only the newest waiting one', async () => {
    const { client, pending, onRegion } = setup();
    client.request(request(0.1));
    client.request(request(0.2));
    client.request(request(0.3));
    expect(pending.map((p) => p.centerX)).toEqual([0.1]);
    pending[0]?.resolve(makeRegionBody(HEADER));
    await settle();
    expect(pending.map((p) => p.centerX)).toEqual([0.1, 0.3]);
    expect(onRegion).toHaveBeenCalledTimes(1);
  });

  it('does not repeat the request in flight or the answered one', async () => {
    const { client, pending } = setup();
    client.request(request(0.1));
    client.request(request(0.2));
    client.request(request(0.1));
    pending[0]?.resolve(makeRegionBody(HEADER));
    await settle();
    client.request(request(0.1));
    expect(pending).toHaveLength(1);
  });

  it('lets a callback replace the waiting request', async () => {
    const { client, pending, onRegion } = setup();
    onRegion.mockImplementation(() => client.cancel());
    client.request(request(0.1));
    client.request(request(0.2));
    pending[0]?.resolve(makeRegionBody(HEADER));
    await settle();
    expect(pending).toHaveLength(1);
  });

  it('drops the late answer of an old session', async () => {
    const { client, pending, onRegion, onError } = setup();
    client.request(request(0.1));
    client.setSource(2, SETTINGS);
    client.request(request(0.1));
    expect(pending).toHaveLength(1);
    pending[0]?.resolve(makeRegionBody(HEADER));
    await settle();
    expect(onRegion).not.toHaveBeenCalled();
    expect(pending.map((p) => p.session)).toEqual([1, 2]);
    client.setSource(null, null);
    pending[1]?.reject(new Error('gone'));
    await settle();
    expect(onError).not.toHaveBeenCalled();
  });

  it('drops superseded silently and reports other errors and bad bodies', async () => {
    const { client, pending, onError } = setup();
    client.request(request(0.1));
    pending[0]?.reject({ kind: 'superseded', message: 'newer' });
    await settle();
    expect(onError).not.toHaveBeenCalled();
    client.request(request(0.1));
    pending[1]?.reject({ kind: 'internal', message: 'broken' });
    await settle();
    expect(onError).toHaveBeenCalledTimes(1);
    client.request(request(0.2));
    pending[2]?.resolve(new ArrayBuffer(3));
    await settle();
    expect(onError.mock.calls[1]?.[0]).toBeInstanceOf(FrameFormatError);
    client.request(request(0.2));
    expect(pending).toHaveLength(3);
    client.forget();
    client.request(request(0.2));
    expect(pending).toHaveLength(4);
  });
});

describe('LoupeZoomStore', () => {
  it('keeps the center through fit and toggle, until a reset', () => {
    const store = new LoupeZoomStore();
    expect([store.zoomed, store.center]).toEqual([false, { x: 0.5, y: 0.5 }]);
    store.zoom({ x: 0.2, y: 0.3 });
    store.fit();
    store.toggle();
    expect([store.zoomed, store.center]).toEqual([true, { x: 0.2, y: 0.3 }]);
    store.reset();
    expect([store.zoomed, store.center]).toEqual([false, { x: 0.5, y: 0.5 }]);
  });
});
