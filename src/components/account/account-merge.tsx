'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { useErrorText } from '@/lib/use-error-text';

type Alias = { id: string; address: string };

/** Step 1 of the account merge (#1965): declare the old account (address → code received by email → alias). */
export function AccountMerge({ aliases, pending, initialAddress }: { aliases: Alias[]; pending: string | null; initialAddress?: string }) {
  const t = useTranslations('accountMerge');
  const errText = useErrorText();
  const router = useRouter();
  const [address, setAddress] = useState(initialAddress ?? '');
  const [code, setCode] = useState('');
  const [waiting, setWaiting] = useState<string | null>(pending);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(url: string, method: string, body?: unknown) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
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
    const r = await call('/api/profile/aliases', 'POST', { address });
    if (r) { setWaiting(r.address ?? address); setCode(''); toast.success(t('codeSent')); }
  }
  async function confirm(e: React.FormEvent) {
    e.preventDefault();
    if (await call('/api/profile/aliases', 'PUT', { code })) {
      setWaiting(null); setAddress(''); setCode('');
      toast.success(t('added'));
      router.refresh();
    }
  }
  async function remove(id: string) {
    if (await call(`/api/profile/aliases/${id}`, 'DELETE')) { toast.success(t('removed')); router.refresh(); }
  }

  return (
    <section className="flex flex-col gap-4" aria-labelledby="merge-step1">
      <h2 id="merge-step1" className="text-heading">{t('step1')}</h2>
      <p className="text-body text-muted-foreground">{t('intro')}</p>
      {waiting ? (
        <form onSubmit={confirm} className="flex flex-col gap-3">
          <Field label={t('code')} error={error ?? undefined}>
            {(p) => <Input {...p} type="text" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required />}
          </Field>
          <Button type="submit" size="lg" disabled={busy || code.length !== 6}>{t('confirm')}</Button>
        </form>
      ) : (
        <form onSubmit={send} className="flex flex-col gap-3">
          <Field label={t('address')} error={error ?? undefined}>
            {(p) => <Input {...p} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={t('placeholder')} value={address} onChange={(e) => setAddress(e.target.value)} maxLength={300} required />}
          </Field>
          <Button type="submit" size="lg" disabled={busy}>{t('send')}</Button>
        </form>
      )}
      <h3 className="text-body font-semibold">{t('list')}</h3>
      {aliases.length === 0 ? <p className="text-body text-muted-foreground">{t('none')}</p> : (
        <ul className="flex flex-col gap-2">
          {aliases.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-2 rounded-2xl border border-border bg-card px-4 py-2">
              <span className="min-w-0 truncate text-body">{a.address}</span>
              <Button type="button" variant="ghost" size="icon" aria-label={t('remove', { address: a.address })} disabled={busy} onClick={() => void remove(a.id)}><Trash2 /></Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
