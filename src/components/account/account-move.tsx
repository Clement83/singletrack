'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { useErrorText } from '@/lib/use-error-text';

const addressOf = (url: string) => { const u = new URL(url); return `${decodeURIComponent(u.pathname.split('/').pop() ?? '')}@${u.host}`; };

type State = { movedTo: string | null; pending: string | null; cooldownUntil: string | null };

/** Step 2 of the account merge (#1968), on the old account: main account address → fresh emailed code → move; cancel when moved. */
export function AccountMove({ state, initialAddress }: { state: State; initialAddress?: string }) {
  const t = useTranslations('accountMerge');
  const fmt = useFormatter();
  const errText = useErrorText();
  const router = useRouter();
  const [address, setAddress] = useState(initialAddress ?? '');
  const [code, setCode] = useState('');
  const [waiting, setWaiting] = useState<string | null>(state.pending);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(method: string, body?: unknown) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/profile/move', { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(errText(data.error)); return null; }
      return data as { address?: string };
    } catch {
      setError(errText('network'));
      return null;
    } finally {
      setBusy(false);
    }
  }
  async function send(e: React.FormEvent) {
    e.preventDefault();
    const r = await call('POST', { address });
    if (r) { setWaiting(r.address ?? address); setCode(''); toast.success(t('moveCodeSent')); }
  }
  async function confirm(e: React.FormEvent) {
    e.preventDefault();
    if (await call('PUT', { code })) { setWaiting(null); toast.success(t('moved')); router.refresh(); }
  }
  async function cancel() {
    if (await call('DELETE')) { toast.success(t('moveCancelled')); router.refresh(); }
  }

  return (
    <section className="flex flex-col gap-4" aria-labelledby="merge-step2">
      <h2 id="merge-step2" className="text-heading">{t('step2')}</h2>
      {state.movedTo ? (
        <>
          <p className="text-body">{t('movedTo', { address: addressOf(state.movedTo) })}</p>
          <Button type="button" size="lg" variant="outline" disabled={busy} onClick={() => void cancel()}>{t('cancelMove')}</Button>
          {error && <p role="alert" className="text-body text-destructive">{error}</p>}
        </>
      ) : (
        <>
          <p className="text-body text-muted-foreground">{t('moveIntro')}</p>
          {state.cooldownUntil && <p className="text-body text-muted-foreground">{t('cooldown', { date: fmt.dateTime(new Date(state.cooldownUntil), { dateStyle: 'long', timeZone: 'Europe/Paris' }) })}</p>}
          {waiting ? (
            <form onSubmit={confirm} className="flex flex-col gap-3">
              <Field label={t('code')} error={error ?? undefined}>
                {(p) => <Input {...p} type="text" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required />}
              </Field>
              <Button type="submit" size="lg" disabled={busy || code.length !== 6}>{t('moveConfirm')}</Button>
            </form>
          ) : (
            <form onSubmit={send} className="flex flex-col gap-3">
              <Field label={t('moveAddress')} error={error ?? undefined}>
                {(p) => <Input {...p} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={t('placeholder')} value={address} onChange={(e) => setAddress(e.target.value)} maxLength={300} required />}
              </Field>
              <Button type="submit" size="lg" disabled={busy}>{t('moveSend')}</Button>
            </form>
          )}
        </>
      )}
    </section>
  );
}
