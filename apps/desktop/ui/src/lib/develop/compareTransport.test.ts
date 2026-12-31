import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BEFORE_RETRY_MS, CompareTransport } from './compareTransport';
import { isSuperseded } from './previewClient';
import type { FrameTransport } from './transport';

interface Sent {
  readonly session: number;
  readonly tag: unknown;
  readonly resolve: (body: ArrayBuffer) => void;
  readonly reject: (error: unknown) => void;
}

function setup() {
  const sent: Sent[] = [];
  const base: FrameTransport = {
    name: 'ipc',
    render: (session, settings) =>
      new Promise((resolve, reject) => sent.push({ session, tag: settings['tag'], resolve, reject })),
  };
  return { sent, transport: new CompareTransport(base), tags: () => sent.map((s) => s.tag) };
}

/** The result of a promise, without unhandled rejections. */
function outcome(promise: Promise<ArrayBuffer>) {
  return promise.then(
    (body) => ({ body, error: undefined }),
    (error: unknown) => ({ body: undefined, error }),
  );
}

const SUPERSEDED = { kind: 'superseded', message: 'replaced' };
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe('CompareTransport', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends a main request at once and a before request after all main requests', async () => {
    const { sent, transport, tags } = setup();
    const before = outcome(transport.before.render(1, { tag: 'before' }));
    void transport.main.render(1, { tag: 'main1' });
    void transport.main.render(1, { tag: 'main2' });
    expect(tags()).toEqual(['main1', 'main2']);
    sent[0]?.resolve(new ArrayBuffer(1));
    await tick(1000);
    expect(tags()).toEqual(['main1', 'main2']);
    sent[1]?.resolve(new ArrayBuffer(1));
    await tick();
    expect(tags()).toEqual(['main1', 'main2', 'before']);
    const body = new ArrayBuffer(4);
    sent[2]?.resolve(body);
    expect((await before).body).toBe(body);
  });

  it('lets the next main request go first when one ends', async () => {
    const { sent, transport, tags } = setup();
    const first = transport.main.render(1, { tag: 'main1' }).then(() => {
      void transport.main.render(1, { tag: 'main2' });
    });
    void outcome(transport.before.render(1, { tag: 'before' }));
    sent[0]?.resolve(new ArrayBuffer(1));
    await first;
    await tick(1000);
    expect(tags()).toEqual(['main1', 'main2']);
  });

  it('sends a replaced before request again after a wait', async () => {
    const { sent, transport, tags } = setup();
    const before = outcome(transport.before.render(1, { tag: 'before' }));
    await tick();
    sent[0]?.reject(SUPERSEDED);
    await tick(BEFORE_RETRY_MS - 1);
    expect(sent).toHaveLength(1);
    await tick(1);
    expect(tags()).toEqual(['before', 'before']);
    sent[1]?.resolve(new ArrayBuffer(2));
    expect((await before).body?.byteLength).toBe(2);
  });

  it('replaces an older before request with a newer one', async () => {
    const { sent, transport, tags } = setup();
    void transport.main.render(1, { tag: 'main' });
    const old = outcome(transport.before.render(1, { tag: 'old' }));
    void outcome(transport.before.render(1, { tag: 'new' }));
    expect(isSuperseded((await old).error)).toBe(true);
    sent[0]?.resolve(new ArrayBuffer(1));
    await tick();
    expect(tags()).toEqual(['main', 'new']);
  });

  it('does not send a sent before request again when a newer one exists', async () => {
    const { sent, transport, tags } = setup();
    const old = outcome(transport.before.render(1, { tag: 'old' }));
    await tick();
    void outcome(transport.before.render(1, { tag: 'new' }));
    sent[0]?.reject(SUPERSEDED);
    expect(isSuperseded((await old).error)).toBe(true);
    await tick(1000);
    expect(tags()).toEqual(['old', 'new']);
  });

  it('passes other errors through', async () => {
    const { sent, transport } = setup();
    const failure = { kind: 'internal', message: 'lost' };
    const before = outcome(transport.before.render(1, { tag: 'before' }));
    await tick();
    sent[0]?.reject(failure);
    expect((await before).error).toBe(failure);
    const main = outcome(transport.main.render(1, { tag: 'main' }));
    sent[1]?.reject(SUPERSEDED);
    expect((await main).error).toBe(SUPERSEDED);
  });

  it('answers a waiting before request at a session change, a cancel, and a dispose', async () => {
    const { sent, transport, tags } = setup();
    void transport.main.render(1, { tag: 'main' });
    const otherSession = outcome(transport.before.render(1, { tag: 'a' }));
    void transport.main.render(2, { tag: 'main2' });
    expect(isSuperseded((await otherSession).error)).toBe(true);

    const cancelled = outcome(transport.before.render(2, { tag: 'b' }));
    transport.cancelBefore();
    expect(isSuperseded((await cancelled).error)).toBe(true);

    const disposed = outcome(transport.before.render(2, { tag: 'c' }));
    transport.dispose();
    expect(isSuperseded((await disposed).error)).toBe(true);
    expect(isSuperseded((await outcome(transport.before.render(2, { tag: 'd' }))).error)).toBe(true);
    for (const request of sent) {
      request.resolve(new ArrayBuffer(1));
    }
    await tick(1000);
    expect(tags()).toEqual(['main', 'main2']);
  });

  it('does not send a before request again after a cancel', async () => {
    const { sent, transport } = setup();
    const before = outcome(transport.before.render(1, { tag: 'before' }));
    await tick();
    transport.cancelBefore();
    sent[0]?.reject(SUPERSEDED);
    expect(isSuperseded((await before).error)).toBe(true);
    await tick(1000);
    expect(sent).toHaveLength(1);
  });
});
