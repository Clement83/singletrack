'use client';

import { useEffect, useRef } from 'react';
import { cameraErrorKind, runScan, stopStream } from '@/lib/qr-scan';

type Detector = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };

/** Camera view reading one QR code (#1880). Mounted only while scanning: unmounting stops the camera. */
export function QrScanner({ onValue, onError, onStop }: { onValue: (value: string) => void; onError: (kind: 'denied' | 'unavailable') => void; onStop: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const cb = useRef({ onValue, onError, onStop });
  useEffect(() => { cb.current = { onValue, onError, onStop }; });

  useEffect(() => {
    const ctl = new AbortController();
    let stream: MediaStream | null = null;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        if (ctl.signal.aborted) { stopStream(stream); return; }
        const video = videoRef.current;
        if (!video) { stopStream(stream); return; }
        video.srcObject = stream;
        await video.play();

        const BD = (globalThis as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
        let decode: () => Promise<string | null>;
        if (BD) {
          const det = new BD({ formats: ['qr_code'] });
          decode = async () => (await det.detect(video))[0]?.rawValue ?? null;
        } else {
          const { default: jsQR } = await import('jsqr'); // loaded on click only
          const canvas = document.createElement('canvas');
          const g = canvas.getContext('2d', { willReadFrequently: true });
          decode = async () => {
            if (!g || !video.videoWidth) return null;
            const scale = Math.min(1, 640 / video.videoWidth);
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            g.drawImage(video, 0, 0, canvas.width, canvas.height);
            const img = g.getImageData(0, 0, canvas.width, canvas.height);
            return jsQR(img.data, img.width, img.height)?.data ?? null;
          };
        }
        if (ctl.signal.aborted) { stopStream(stream); return; }
        await runScan({
          stream, decode, signal: ctl.signal,
          onValue: (v) => cb.current.onValue(v),
          tick: () => new Promise((r) => setTimeout(r, 200)),
        });
      } catch (e) {
        stopStream(stream);
        if (!ctl.signal.aborted) cb.current.onError(cameraErrorKind(e));
      }
    })();
    const hide = () => { if (document.hidden) { ctl.abort(); stopStream(stream); cb.current.onStop(); } };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      ctl.abort();
      stopStream(stream);
    };
  }, []);

  return <video ref={videoRef} muted playsInline className="aspect-square w-full rounded-xl bg-media-surface object-cover" data-testid="qr-video" />;
}
