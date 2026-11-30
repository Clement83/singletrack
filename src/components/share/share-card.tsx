'use client';

import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { Copy, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { qrSvg } from '@/lib/outings/qr';
import { groupCode, isWebUrl, resolveShareUrl } from '@/lib/share-code';
import { cn } from '@/lib/utils';

type Tab = 'link' | 'qr' | 'code';
const noopSubscribe = () => () => undefined;
const TABS: Tab[] = ['link', 'qr', 'code'];

type Props = {
  /** Link to share: absolute URL (`singletrack://…` accepted) or path resolved against the current origin. */
  url: string;
  /** Raw value to copy or dictate (invitation token, `handle@server`, pairing code). */
  code: string;
  /** Name of the code, shown above it ("Invitation code", "Address"…). */
  codeLabel: string;
  title: string;
  /** The link/QR belongs to one person: shows the "don't share" mention. */
  personal?: boolean;
  /** Message sent with the link by Web Share and copied before it. */
  shareText?: string;
};

/**
 * Single sharing card (#1885): Link (copy + Web Share), QR (shortcut of that very link, white background in every
 * theme) and Code (raw value, grouped for reading). Used for every invitation / address / pairing.
 */
export function ShareCard({ url, code, codeLabel, title, personal = false, shareText }: Props) {
  const t = useTranslations('share.card');
  const [tab, setTab] = useState<Tab>('link');
  // Absolute URL: needs window.location, so null during SSR/hydration.
  const full = useSyncExternalStore(noopSubscribe, () => resolveShareUrl(url, window.location.origin), () => null);
  const [svg, setSvg] = useState<string | null>(null);
  const id = useId();

  useEffect(() => {
    if (!full || tab !== 'qr') return;
    let cancelled = false;
    qrSvg(full).then((s) => { if (!cancelled) setSvg(s); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [full, tab]);

  async function copy(text: string, ok: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(ok);
    } catch {
      toast.error(t('copyFailed'));
    }
  }
  async function share() {
    if (!full) return;
    try {
      await navigator.share({ title, text: shareText, url: full });
    } catch { /* cancelled */ }
  }
  const canShare = full != null && isWebUrl(full) && typeof navigator !== 'undefined' && !!navigator.share;

  function onKey(e: React.KeyboardEvent, i: number) {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = TABS[(i + d + TABS.length) % TABS.length];
    setTab(next);
    document.getElementById(`${id}-${next}`)?.focus();
  }

  return (
    <div className="flex flex-col gap-3" data-testid="share-card">
      <div role="tablist" aria-label={title} className="grid grid-cols-3 gap-1 rounded-md bg-muted p-1">
        {TABS.map((k, i) => (
          <button
            key={k}
            id={`${id}-${k}`}
            role="tab"
            type="button"
            aria-selected={tab === k}
            aria-controls={`${id}-panel`}
            tabIndex={tab === k ? 0 : -1}
            onClick={() => setTab(k)}
            onKeyDown={(e) => onKey(e, i)}
            className={cn('min-h-touch rounded-md px-2 text-small font-medium transition-colors active:opacity-70', tab === k ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}
          >
            {t(`tabs.${k}`)}
          </button>
        ))}
      </div>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${tab}`} className="flex flex-col gap-3">
        {tab === 'link' && (
          <>
            <p className="w-full break-all rounded-md bg-muted p-2 text-small select-all" data-testid="share-link">{full ?? ''}</p>
            <div className="flex gap-2">
              {canShare && (
                <Button variant="secondary" className="flex-1" onClick={() => void share()}>
                  <Share2 aria-hidden /> {t('share')}
                </Button>
              )}
              <Button variant="outline" className="flex-1" disabled={!full} onClick={() => void copy(shareText ? `${shareText}\n${full}` : full!, t('linkCopied'))}>
                <Copy aria-hidden /> {t('copyLink')}
              </Button>
            </div>
          </>
        )}
        {tab === 'qr' && (
          <>
            {svg ? (
              <div role="img" aria-label={t('qrAlt')} data-testid="share-qr" className="mx-auto size-52 max-w-full overflow-hidden rounded-md [&>svg]:size-full" dangerouslySetInnerHTML={{ __html: svg }} />
            ) : (
              <div className="mx-auto size-52 max-w-full rounded-md bg-muted" aria-hidden />
            )}
            <p className="text-center text-small text-muted-foreground text-pretty">{t('scan')}</p>
          </>
        )}
        {tab === 'code' && (
          <>
            <p className="text-label uppercase text-muted-foreground">{codeLabel}</p>
            <p className="flex flex-wrap gap-x-2 rounded-md bg-muted p-3 font-mono text-base break-all select-all" data-testid="share-code" aria-label={code}>
              {groupCode(code).map((g, i) => <span key={i} aria-hidden>{g}</span>)}
            </p>
            <Button variant="outline" onClick={() => void copy(code, t('codeCopied'))}>
              <Copy aria-hidden /> {t('copyCode')}
            </Button>
          </>
        )}
      </div>
      {personal && <p className="text-small font-medium text-destructive text-pretty">{t('personal')}</p>}
    </div>
  );
}
