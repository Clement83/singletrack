import { describe, expect, it, vi } from 'vitest';
import { cameraErrorKind, runScan } from '@/lib/qr-scan';

const mkStream = () => { const stop = vi.fn(); return { stop, stream: { getTracks: () => [{ stop }, { stop }] } }; };

describe('runScan (#1880)', () => {
  it('submits the first value read and stops the camera tracks', async () => {
    const { stop, stream } = mkStream();
    const frames = [null, null, '  https://x.example/i/abc  '];
    const onValue = vi.fn();
    await runScan({ stream, decode: async () => frames.shift() ?? null, onValue, signal: new AbortController().signal, tick: async () => {} });
    expect(onValue).toHaveBeenCalledExactlyOnceWith('https://x.example/i/abc');
    expect(stop).toHaveBeenCalled();
  });
  it('stops the tracks without a value when aborted', async () => {
    const { stop, stream } = mkStream();
    const ctl = new AbortController();
    const onValue = vi.fn();
    await runScan({ stream, decode: async () => null, onValue, signal: ctl.signal, tick: async () => ctl.abort() });
    expect(onValue).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
  });
  it('survives a decoder error', async () => {
    const { stream } = mkStream();
    let n = 0;
    const onValue = vi.fn();
    await runScan({ stream, decode: async () => { if (n++ === 0) throw new Error('x'); return 'ok'; }, onValue, signal: new AbortController().signal, tick: async () => {} });
    expect(onValue).toHaveBeenCalledWith('ok');
  });
  it('classifies camera errors', () => {
    expect(cameraErrorKind({ name: 'NotAllowedError' })).toBe('denied');
    expect(cameraErrorKind({ name: 'NotFoundError' })).toBe('unavailable');
  });
});
