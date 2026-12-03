'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { useErrorText } from '@/lib/use-error-text';

/** "You also have an account on …" (#1973): closable for good, "It's not me" refuses the match; both stay listed in the options. */
export function DuplicateBanner({ id, address }: { id: string; address: string }) {
  const t = useTranslations('duplicateBanner');
  const errText = useErrorText();
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  if (!open) return null;

  async function send(body: Record<string, unknown>) {
    setBusy(true);
    try {
      const res = await fetch('/api/profile/duplicates', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...body }) });
      if (!res.ok) { toast.error(errText((await res.json().catch(() => ({}))).error)); return; }
      setOpen(false);
    } catch {
      toast.error(errText('network'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div role="status" className="flex items-start gap-3 border-b border-border bg-muted px-4 py-3 text-body">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="break-words">{t('text', { address })}</span>
        <Link href={`/compte/fusion?with=${id}`} className="min-h-touch content-center font-semibold text-primary underline-offset-4 hover:underline">{t('link')}</Link>
        <button type="button" disabled={busy} onClick={() => send({ state: 'refused' })} className="min-h-touch font-semibold text-muted-foreground underline-offset-4 hover:underline">{t('notMe')}</button>
      </div>
      <button type="button" aria-label={t('close')} disabled={busy} onClick={() => send({ close: true })} className="grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground press">
        <X aria-hidden className="size-[18px]" strokeWidth={1.75} />
      </button>
    </div>
  );
}
