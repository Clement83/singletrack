'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Pencil, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field, Input } from '@/components/ui/field';
import { ShareCard } from '@/components/share/share-card';
import { useErrorText } from '@/lib/use-error-text';
import { parisToUtc } from '@/lib/outings/time';

type Props = {
  id: string;
  title: string;
  /** Paris-time inputs of the current start. */
  date: string;
  time: string;
  label: string | null;
  maxParticipants: number | null;
  /** Link opening the outing on its own server (`/?o=<id>`), null when it is invitation only (nothing to share). */
  shareUrl: string | null;
  shareCode: string;
  domain: string;
};

/**
 * Organiser actions of an outing from another server that I co-organise (#1976, epic #1887): edit, cancel, share.
 * Every action goes signed to the organiser's server, which decides; an error code is shown translated.
 */
export function RemoteCoorganizer({ id, title, date, time, label, maxParticipants, shareUrl, shareCode, domain }: Props) {
  const t = useTranslations('remoteOutings.coorg');
  const errText = useErrorText();
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({ title, date, time, label: label ?? '', max: maxParticipants == null ? '' : String(maxParticipants) });

  async function call(url: string, init: RequestInit, ok: string) {
    setBusy(true);
    try {
      const res = await fetch(url, init);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(errText(data.error === 'forbidden' ? 'coorgForbidden' : data.error === 'closed' ? 'closed' : 'unknown')); return false; }
      toast.success(ok);
      router.refresh();
      return true;
    } catch {
      toast.error(t('unreachable', { domain }));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const at = parisToUtc(f.date, f.time);
    if (!at || !f.title.trim()) { toast.error(errText('unknown')); return; }
    const max = f.max.trim() === '' ? null : Number(f.max);
    if (await call(`/api/remote-outings/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: f.title, startsAt: at.toISOString(), label: f.label, maxParticipants: max }) }, t('saved', { domain }))) setEditing(false);
  }

  return (
    <section aria-label={t('title')} className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
      <h2 className="text-heading">{t('title')}</h2>
      {editing ? (
        <form onSubmit={save} className="flex flex-col gap-3">
          <Field label={t('fieldTitle')}>{(p) => <Input {...p} value={f.title} maxLength={120} onChange={(e) => setF({ ...f, title: e.target.value })} />}</Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('fieldDate')}>{(p) => <Input {...p} type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />}</Field>
            <Field label={t('fieldTime')}>{(p) => <Input {...p} type="time" value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} />}</Field>
          </div>
          <Field label={t('fieldPlace')}>{(p) => <Input {...p} value={f.label} maxLength={120} onChange={(e) => setF({ ...f, label: e.target.value })} />}</Field>
          <Field label={t('fieldSeats')}>{(p) => <Input {...p} type="number" inputMode="numeric" min={1} max={500} value={f.max} onChange={(e) => setF({ ...f, max: e.target.value })} />}</Field>
          <div className="flex gap-2">
            <Button type="submit" size="lg" className="flex-1" disabled={busy}>{busy && <Loader2 aria-hidden className="animate-spin" />}{t('save')}</Button>
            <Button type="button" size="lg" variant="outline" disabled={busy} onClick={() => setEditing(false)}>{t('close')}</Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button size="lg" variant="outline" className="flex-1" onClick={() => setEditing(true)}><Pencil aria-hidden /> {t('edit')}</Button>
          <Button size="lg" variant="outline" className="flex-1" onClick={() => setConfirming(true)}><X aria-hidden /> {t('cancel')}</Button>
        </div>
      )}
      {shareUrl && <ShareCard url={shareUrl} code={shareCode} codeLabel={t('code')} title={t('share')} />}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('cancel')}
        description={t('cancelConfirm', { domain })}
        confirmLabel={t('cancelGo')}
        cancelLabel={t('close')}
        busy={busy}
        onConfirm={async () => { if (await call(`/api/remote-outings/${id}/cancel`, { method: 'POST' }, t('cancelled', { domain }))) setConfirming(false); }}
      />
    </section>
  );
}
