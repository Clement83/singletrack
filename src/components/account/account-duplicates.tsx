'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useErrorText } from '@/lib/use-error-text';
import type { DuplicateRow } from '@/lib/federation/duplicates';

/** Duplicate accounts (#1969): one line per server, still visible after the banner is closed. */
export function AccountDuplicates({ initial }: { initial: DuplicateRow[] }) {
  const t = useTranslations('accountDuplicates');
  const errText = useErrorText();
  const fmt = useFormatter();
  const [rows, setRows] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  if (rows.length === 0) return null;

  async function set(id: string, state: 'refused' | 'new') {
    setBusy(id);
    try {
      const res = await fetch('/api/profile/duplicates', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, state }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(errText(data.error)); return; }
      setRows((r) => r.map((x) => (x.id === id ? { ...x, state } : x)));
    } catch {
      toast.error(errText('network'));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="flex flex-col gap-2" aria-labelledby="account-duplicates">
      <h2 id="account-duplicates" className="text-label uppercase text-muted-foreground">{t('title')}</h2>
      <p className="text-body">{t('summary', { servers: [...new Set(rows.map((r) => r.domain))].join(', ') })}</p>
      <ul className="flex flex-col gap-2">
        {rows.map((r) => (
          <li key={r.id} className={`flex flex-col gap-2 rounded-2xl border border-border p-4 ${r.state === 'refused' ? 'opacity-60' : ''}`}>
            <div className="min-w-0">
              <p className="break-all text-body font-medium">{r.address}</p>
              <p className="text-small text-muted-foreground">{t('detected', { date: fmt.dateTime(r.detectedAt, { dateStyle: 'medium', timeZone: 'Europe/Paris' }) })} · {t(`state.${r.state}`)}</p>
            </div>
            {r.state === 'new' && (
              <div className="flex flex-wrap gap-2">
                <Button asChild size="lg"><Link href="/compte/fusion">{t('link')}</Link></Button>
                <Button type="button" size="lg" variant="outline" disabled={busy === r.id} onClick={() => set(r.id, 'refused')}>{t('notMe')}</Button>
              </div>
            )}
            {r.state === 'refused' && (
              <Button type="button" size="lg" variant="ghost" className="self-start" disabled={busy === r.id} onClick={() => set(r.id, 'new')}>{t('undo')}</Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
