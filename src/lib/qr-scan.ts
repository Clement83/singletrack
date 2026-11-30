/** Camera QR scan loop (#1880): pure logic, camera and decoder injected so it can be tested without a browser. */
export interface ScanTrack { stop(): void }
export interface ScanStream { getTracks(): ScanTrack[] }

export interface ScanOptions {
  stream: ScanStream;
  /** Reads the current frame; null = nothing found yet. */
  decode: () => Promise<string | null>;
  onValue: (value: string) => void;
  signal: AbortSignal;
  /** Pause between two frames. */
  tick: () => Promise<void>;
}

export function stopStream(stream: ScanStream | null | undefined) {
  stream?.getTracks().forEach((t) => t.stop());
}

/** Decodes frames until a value is read or the signal aborts. The camera tracks are always stopped on exit. */
export async function runScan({ stream, decode, onValue, signal, tick }: ScanOptions): Promise<void> {
  try {
    while (!signal.aborted) {
      let value: string | null = null;
      try { value = await decode(); } catch { value = null; }
      if (signal.aborted) return;
      const v = value?.trim();
      if (v) {
        stopStream(stream);
        onValue(v);
        return;
      }
      await tick();
    }
  } finally {
    stopStream(stream);
  }
}

export const cameraSupported = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

/** `denied` = permission refused, `unavailable` = no camera / cannot start. */
export function cameraErrorKind(e: unknown): 'denied' | 'unavailable' {
  const name = (e as { name?: string } | null)?.name;
  return name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError' ? 'denied' : 'unavailable';
}
