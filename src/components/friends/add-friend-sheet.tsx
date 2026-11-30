'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ScanLine, UserPlus, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { QrScanner } from '@/components/outings/qr-scanner';
import { cameraSupported } from '@/lib/qr-scan';
import { useErrorText } from '@/lib/use-error-text';

/**
 * "Add a friend" (#1886): address `paul@server`, profile link or QR scan of the `ShareCard` (#1885).
 * Same camera scanner as the outing Join sheet (#1880); the server (`POST /api/friends {address}`) parses every shape.
 */
export function AddFriendSheet({ onAdded }: { onAdded?: () => void }) {
  const t = useTranslations('friends.addFriend');
  const tf = useTranslations('friends');
  const errText = useErrorText();
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const canScan = useSyncExternalStore(() => () => {}, cameraSupported, () => false);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  async function send(raw: string) {
    setScanning(false);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/friends', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: raw }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(errText(data.error)); return; }
      setOpen(false);
      toast.success(tf('requestSent'));
      router.refresh();
      onAdded?.();
    } catch {
      setError(errText('network'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="lg" onClick={() => { setValue(''); setError(null); setScanning(false); setOpen(true); }} data-testid="add-friend-trigger"><UserPlus aria-hidden /> {t('trigger')}</Button>
      <dialog
        ref={ref}
        aria-label={t('title')}
        onClose={() => { setOpen(false); setScanning(false); }}
        onClick={(e) => e.target === ref.current && setOpen(false)}
        className="m-0 mt-auto w-full max-w-none rounded-t-2xl border border-border bg-card p-4 text-card-foreground shadow-sheet backdrop:bg-scrim md:m-auto md:w-96 md:rounded-2xl md:floating"
      >
        <form onSubmit={(e) => { e.preventDefault(); void send(value); }} className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-heading">{t('title')}</h2>
            <Button type="button" variant="ghost" size="icon" aria-label={t('close')} onClick={() => setOpen(false)}><X /></Button>
          </div>
          <Field label={t('field')} error={error ?? undefined}>
            {(p) => (
              <Input {...p} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                placeholder={t('placeholder')} value={value} onChange={(e) => setValue(e.target.value)} maxLength={300} required />
            )}
          </Field>
          {scanning && (
            <QrScanner
              onValue={(v) => { setValue(v); void send(v); }}
              onError={(k) => { setScanning(false); setError(t(k === 'denied' ? 'cameraDenied' : 'cameraUnavailable')); }}
              onStop={() => setScanning(false)}
            />
          )}
          {canScan && (
            <Button type="button" variant="outline" size="lg" onClick={() => { setError(null); setScanning((s) => !s); }} data-testid="add-friend-scan"><ScanLine aria-hidden /> {scanning ? t('scanStop') : t('scan')}</Button>
          )}
          <Button type="submit" size="lg" disabled={busy || !value.trim()}>{t('submit')}</Button>
        </form>
      </dialog>
    </>
  );
}
