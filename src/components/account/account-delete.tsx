'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { useErrorText } from '@/lib/use-error-text';

/** Delete my account (#1967): a first tap emails a code, the code confirms. Irreversible. */
export function AccountDelete() {
  const t = useTranslations('accountDelete');
  const errText = useErrorText();
  const router = useRouter();
  const [open, setOpen] = useState(false);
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
