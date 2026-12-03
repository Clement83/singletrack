'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useErrorText } from '@/lib/use-error-text';

type Counters = { total: number; done: number; skipped: number; failed: number; finished: boolean };
type Imp = { id: string; source: string; status: 'pending' | 'running' | 'done' | 'failed'; error: string | null; collections: Record<string, Counters> };
type State = { canStart: boolean; imports: Imp[] };

const LABEL = { tracks: 'importTracks', rides: 'importRides', outings: 'importOutings', media: 'importMedia', responses: 'importResponses' } as const;

const active = (s: State) => s.imports.some((i) => i.status === 'pending' || i.status === 'running');

/** Step 3 of the account merge (#1974), on the main account: starts / resumes the import and shows its progress (polled while it runs). */
export function AccountImport({ initial }: { initial: State }) {
  const t = useTranslations('accountMerge');
  const errText = useErrorText();
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = active(state);
  const router = useRouter();
  const wasRunning = useRef(running);

  // #1978: the end of an import may bring the offer to delete the old account (server-rendered on the page).
  useEffect(() => {
    if (wasRunning.current && !running) router.refresh();
    wasRunning.current = running;
  }, [running, router]);

  useEffect(() => {
    if (!running) return;
    const id = setInterval(async () => {
      const res = await fetch('/api/profile/import').catch(() => null);
      if (res?.ok) setState(await res.json());
    }, 3000);
    return () => clearInterval(id);
  }, [running]);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/profile/import', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(errText(data.error)); return; }
      toast.success(t('importStarted'));
      const st = await fetch('/api/profile/import').catch(() => null);
      if (st?.ok) setState(await st.json());
    } catch {
      setError(errText('network'));
    } finally {
      setBusy(false);
    }
  }

  if (!state.canStart && !state.imports.length) return null;
  const last = state.imports[state.imports.length - 1];
  return (
    <section className="flex flex-col gap-4" aria-labelledby="merge-step3">
      <h2 id="merge-step3" className="text-heading">{t('step3')}</h2>
      <p className="text-body text-muted-foreground">{t('importIntro')}</p>
      {state.imports.map((i) => (
        <div key={i.id} className="flex flex-col gap-2 rounded-2xl border border-border p-4" aria-live="polite">
          <p className="text-body font-medium">{t('importFrom', { address: i.source })}</p>
          {(['tracks', 'rides', 'outings', 'media', 'responses'] as const).map((c) => {
            const k = i.collections[c];
            if (!k) return null;
            const handled = k.done + k.skipped + k.failed;
            return (
              <div key={c} className="flex flex-col gap-1">
                <div className="flex justify-between text-body">
                  <span>{t(LABEL[c])}</span>
                  <span>{t('importCount', { done: handled, total: k.total })}</span>
                </div>
                <progress className="h-2 w-full" max={Math.max(k.total, 1)} value={handled} aria-label={t(LABEL[c])} />
                {(k.skipped > 0 || k.failed > 0) && (
                  <p className="text-caption text-muted-foreground">
                    {[k.skipped > 0 && t('importSkipped', { n: k.skipped }), k.failed > 0 && t('importFailedCount', { n: k.failed })].filter(Boolean).join(' · ')}
                  </p>
                )}
              </div>
            );
          })}
          {i.status === 'done' && <p className="text-body text-success">{t('importDone')}</p>}
          {(i.status === 'pending' || i.status === 'running') && <p className="text-body text-muted-foreground">{t('importRunning')}</p>}
          {i.status === 'failed' && i.error && <p role="alert" className="text-body text-destructive">{errText(i.error)}</p>}
        </div>
      ))}
      {!running && state.canStart && (
        <Button type="button" size="lg" variant={last?.status === 'done' ? 'outline' : 'primary'} disabled={busy} onClick={() => void start()}>
          {!last ? t('importStart') : last.status === 'failed' ? t('importResume') : t('importAgain')}
        </Button>
      )}
      {error && <p role="alert" className="text-body text-destructive">{error}</p>}
    </section>
  );
}
