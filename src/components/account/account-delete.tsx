'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { useErrorText } from '@/lib/use-error-text';
import type { UpcomingOuting } from '@/lib/federation/cleanup';

/**
 * Delete my account (#1967): a first tap emails a code, the code confirms. Irreversible. The upcoming outings it would cancel
 * are listed first, co-organised ones flagged (#1978); `initialOpen` = reached from the post-merge offer (`/compte?supprimer=1`).
 */
export function AccountDelete({ upcoming = [], initialOpen = false }: { upcoming?: UpcomingOuting[]; initialOpen?: boolean }) {
  const t = useTranslations('accountDelete');
  const fmt = useFormatter();
  const errText = useErrorText();
  const router = useRouter();
  const [open, setOpen] = useState(initialOpen);
  const [waiting, setWaiting] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(method: 'POST' | 'DELETE', body?: unknown) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/profile/delete', { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(errText(data.error)); return false; }
      return true;
    } catch {
      setError(errText('network'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-3" aria-labelledby="account-delete">
      <h2 id="account-delete" className="text-label uppercase text-muted-foreground">{t('title')}</h2>
      {!open ? (
        <Button type="button" variant="outline" className="w-full justify-start text-destructive" onClick={() => setOpen(true)}>{t('open')}</Button>
      ) : (
        <div className="flex flex-col gap-3 rounded-2xl border border-destructive/40 p-4">
          <p className="text-body">{t('what')}</p>
          {upcoming.length > 0 && (
            <div role="alert" className="flex flex-col gap-1">
              <p className="text-body font-medium text-destructive">{t('upcoming', { n: upcoming.length })}</p>
              <ul className="flex flex-col gap-1">
                {upcoming.map((o) => (
                  <li key={o.slug} className="text-body">
                    {o.title} · {fmt.dateTime(new Date(o.startsAt), { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' })}
                    {o.coorganized && <span className="text-muted-foreground"> · {t('coorganized')}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!waiting ? (
            <>
              <Button type="button" size="lg" variant="destructive" disabled={busy} onClick={async () => { if (await call('POST')) { setWaiting(true); toast.success(t('codeSent')); } }}>{t('sendCode')}</Button>
              {error && <p role="alert" className="text-body text-destructive">{error}</p>}
            </>
          ) : (
            <form className="flex flex-col gap-3" onSubmit={async (e) => { e.preventDefault(); if (await call('DELETE', { code })) { router.push('/login'); router.refresh(); }; }}>
              <Field label={t('code')} error={error ?? undefined}>
                {(p) => <Input {...p} type="text" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required />}
              </Field>
              <Button type="submit" size="lg" variant="destructive" disabled={busy || code.length !== 6}>{t('confirm')}</Button>
            </form>
          )}
          <Button type="button" variant="ghost" disabled={busy} onClick={() => { setOpen(false); setWaiting(false); setCode(''); setError(null); }}>{t('cancel')}</Button>
        </div>
      )}
    </section>
  );
}
