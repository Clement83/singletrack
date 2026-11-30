'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';

const KNOWN = ['linkUnknown', 'remoteServerUnsupported', 'alreadyClaimed', 'notFound', 'revoked', 'expired', 'closed', 'blocked', 'federationOff', 'unreadable', 'invalid', 'tooManyRequests'] as const;
type ErrorKey = (typeof KNOWN)[number] | 'generic' | 'network';

/** "Missing an outing? Add its link" (#1825): paste a link followed without an account; goes to the attached outing. */
export function PasteLinkSheet() {
  const t = useTranslations('pasteLink');
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorKey | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/remote-outings/from-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link: link.trim() }) });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.redirect === 'string' && data.redirect.startsWith('/')) {
        setOpen(false);
        router.push(data.redirect);
        return;
      }
      setError((KNOWN as readonly string[]).includes(data.error) ? (data.error as ErrorKey) : 'generic');
    } catch {
      setError('network');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button type="button" variant="ghost" className="self-start text-small text-muted-foreground" onClick={() => { setLink(''); setError(null); setOpen(true); }} data-testid="paste-link-trigger">{t('trigger')}</Button>
      <dialog
        ref={ref}
        aria-label={t('title')}
        onClose={() => setOpen(false)}
        onClick={(e) => e.target === ref.current && setOpen(false)}
        className="m-0 mt-auto w-full max-w-none rounded-t-2xl border border-border bg-card p-4 text-card-foreground shadow-sheet backdrop:bg-scrim md:m-auto md:w-96 md:rounded-2xl md:floating"
      >
        <form onSubmit={submit} className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-heading">{t('title')}</h2>
            <Button type="button" variant="ghost" size="icon" aria-label={t('close')} onClick={() => setOpen(false)}><X /></Button>
          </div>
          <Field label={t('field')} error={error ? t(`errors.${error}`) : undefined}>
            {(p) => (
              <Input {...p} type="url" inputMode="url" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                placeholder={t('placeholder')} value={link} onChange={(e) => setLink(e.target.value)} maxLength={400} required />
            )}
          </Field>
          <Button type="submit" size="lg" disabled={busy || !link.trim()}>{t('submit')}</Button>
        </form>
      </dialog>
    </>
  );
}
