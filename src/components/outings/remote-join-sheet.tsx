'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';

const STORAGE_KEY = 'singletrack:remote-join-server';

/** Exactly one of the three entries of `POST /api/federation/remote-join` (#1824). */
export type RemoteJoinSource = { token: string } | { openToken: string } | { outingId: string };

function remembered(): string {
  try { return localStorage.getItem(STORAGE_KEY) ?? ''; } catch { return ''; }
}
function remember(v: string) {
  try { localStorage.setItem(STORAGE_KEY, v); } catch { /* private window */ }
}

const KNOWN = ['invalidAddress', 'serverIncompatible', 'sameServer', 'alreadyClaimed', 'not_found', 'revoked', 'closed', 'tooManyRequests'] as const;
type Known = (typeof KNOWN)[number];

/**
 * "Join with my account" (#1824): discreet secondary link under the no-account path, opening a sheet (bottom on mobile,
 * floating card on desktop) with a single address field. On success the browser goes to the page of the person's server.
 * `label` = the trigger's text ("Join with my account" / "Add to my singletrack account").
 */
export function RemoteJoinSheet({ source, label, loginHref, controlled }: {
  source: RemoteJoinSource;
  label?: string;
  loginHref?: string | (() => string);
  /** Opened from outside (#1881, welcome window): no trigger button; `onClose` is called when the sheet closes. */
  controlled?: { open: boolean; onClose: () => void };
}) {
  const t = useTranslations('remoteJoin');
  const ref = useRef<HTMLDialogElement>(null);
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlled ? controlled.open : ownOpen;
  const setOpen = (v: boolean) => { if (controlled) { if (!v) controlled.onClose(); } else setOwnOpen(v); };
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Known | 'generic' | 'network' | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setTarget(remembered());
      setError(null);
      d.showModal();
    }
    if (!open && d.open) d.close();
  }, [open]);

  function show() {
    setTarget(remembered());
    setError(null);
    setOpen(true);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/federation/remote-join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...source, target }) });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.url === 'string') {
        remember(target.trim());
        location.assign(data.url);
        return;
      }
      setError((KNOWN as readonly string[]).includes(data.error) ? (data.error as Known) : 'generic');
    } catch {
      setError('network');
      toast.error(t('errors.network'));
    } finally {
      setBusy(false);
    }
  }

  const errorKey = error === 'serverIncompatible' ? 'remoteServerUnsupported' : error;
  return (
    <>
      {!controlled && <Button type="button" variant="ghost" className="self-start text-small text-muted-foreground" onClick={show} data-testid="remote-join-trigger">{label}</Button>}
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
          <Field label={t('field')} error={errorKey ? t(`errors.${errorKey}`) : undefined}>
            {(p) => (
              <Input
                {...p} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                placeholder={t('placeholder')} value={target} onChange={(e) => setTarget(e.target.value)} maxLength={300} required
              />
            )}
          </Field>
          {error === 'sameServer' && loginHref && <Button asChild variant="secondary"><a href={typeof loginHref === 'function' ? loginHref() : loginHref}>{t('signIn')}</a></Button>}
          <Button type="submit" size="lg" disabled={busy || !target.trim()}>{t('submit')}</Button>
        </form>
      </dialog>
    </>
  );
}
