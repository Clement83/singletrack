'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { useErrorText } from '@/lib/use-error-text';
import type { MainCleanupOffer, OldCleanupOffer } from '@/lib/federation/cleanup';

/**
 * After the merge (#1978): "Everything is recovered. Delete the old account?" — an offer, never forced. On the main account,
 * one card per complete import ("Delete" = the old server's deletion); on the old account, a single card ("Delete" = the
 * deletion on this server, upcoming outings listed there). "Keep the redirect" hides the offer for good.
 */
export function AccountCleanup({ main = [], old = null }: { main?: MainCleanupOffer[]; old?: OldCleanupOffer | null }) {
  const t = useTranslations('accountMerge');
  const errText = useErrorText();
  const router = useRouter();
  const [kept, setKept] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function keep(key: string, importId?: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/profile/cleanup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(importId ? { importId } : {}) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(errText(data.error)); return; }
      setKept((k) => [...k, key]);
      router.refresh();
    } catch {
      setError(errText('network'));
    } finally {
      setBusy(false);
    }
  }

  const cards = [
    ...main.map((o) => ({ key: o.importId, title: t('cleanupMain', { address: o.source }), href: o.deleteUrl, external: true, importId: o.importId as string | undefined })),
    ...(old ? [{ key: 'old', title: t('cleanupOld', { address: old.address }), href: '/compte?supprimer=1#account-delete', external: false, importId: undefined }] : []),
  ].filter((c) => !kept.includes(c.key));
  if (!cards.length) return null;
  return (
    <section className="flex flex-col gap-3" aria-label={t('cleanupLabel')}>
      {cards.map((c) => (
        <div key={c.key} className="flex flex-col gap-3 rounded-2xl border border-border p-4">
          <p className="text-body font-medium">{c.title}</p>
          {c.key === 'old' && old && old.upcoming.length > 0 && (
            <p className="text-body text-destructive">{t('cleanupUpcoming', { n: old.upcoming.length })}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline" className="text-destructive">
              {c.external ? <a href={c.href} rel="noopener noreferrer">{t('cleanupDelete')}</a> : <Link href={c.href}>{t('cleanupDelete')}</Link>}
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void keep(c.key, c.importId)}>{t('cleanupKeep')}</Button>
          </div>
        </div>
      ))}
      {error && <p role="alert" className="text-body text-destructive">{error}</p>}
    </section>
  );
}
