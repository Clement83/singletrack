'use client';

import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { Copy, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { qrSvg } from '@/lib/outings/qr';
import { compactValue, groupCode, isWebUrl, nextCompactView, resolveShareUrl, type CompactView } from '@/lib/share-code';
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
  /** `compact` (#1993): one line (the code), discreet "QR · Lien" text links below and a copy icon; for the menu only. */
  variant?: 'full' | 'compact';
};

/**
 * Single sharing card (#1885): Link (copy + Web Share), QR (shortcut of that very link, white background in every
 * theme) and Code (raw value, grouped for reading). Used for every invitation / address / pairing.
 * The `compact` variant (#1993) shows the value on one line and reveals the QR or the link on demand.
 */
export function ShareCard({ url, code, codeLabel, title, personal = false, shareText, variant = 'full' }: Props) {
  const t = useTranslations('share.card');
  const [tab, setTab] = useState<Tab>('link');
  const [compactView, setCompactView] = useState<CompactView>('code');
  const compact = variant === 'compact';
  const view = compact ? compactView : tab;
  // Absolute URL: needs window.location, so null during SSR/hydration.
  const full = useSyncExternalStore(noopSubscribe, () => resolveShareUrl(url, window.location.origin), () => null);
  const [svg, setSvg] = useState<string | null>(null);
  const id = useId();

  useEffect(() => {
    if (!full || view !== 'qr') return;
    let cancelled = false;
    qrSvg(full).then((s) => { if (!cancelled) setSvg(s); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [full, view]);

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
  const compactCopy = () => void copy(compactValue(compactView, code, full ?? ''), compactView === 'code' ? t('codeCopied') : t('linkCopied'));
  const canShare = full != null && isWebUrl(full) && typeof navigator !== 'undefined' && !!navigator.share;

  function onKey(e: React.KeyboardEvent, i: number) {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = TABS[(i + d + TABS.length) % TABS.length];
    setTab(next);
    document.getElementById(`${id}-${next}`)?.focus();
  }

  if (compact)
    return (
      <div className="flex flex-col gap-1" data-testid="share-card">
        <div className="flex items-center gap-2">
          <p
            className={cn('min-w-0 flex-1 select-all truncate', compactView === 'code' ? 'font-medium' : 'text-small text-muted-foreground')}
            data-testid="share-value"
          >
            {compactValue(compactView, code, full ?? '')}
          </p>
          <Button variant="ghost" size="icon" aria-label={t('copyValue')} title={t('copyValue')} disabled={compactView !== 'code' && !full} onClick={compactCopy}>
            <Copy aria-hidden />
          </Button>
        </div>
        <div className="flex items-center gap-1 text-small text-muted-foreground">
          {(['qr', 'link'] as const).map((k, i) => (
            <span key={k} className="flex items-center">
              {i > 0 && <span aria-hidden className="px-1">·</span>}
              <button
                type="button"
                aria-pressed={compactView === k}
                onClick={() => setCompactView((c) => nextCompactView(c, k))}
                className="min-h-touch rounded-md px-2 underline-offset-4 hover:text-foreground hover:underline aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:underline"
              >
                {t(k === 'qr' ? 'viewQr' : 'viewLink')}
              </button>
            </span>
          ))}
        </div>
        {compactView === 'qr' && (
          svg ? (
            <div role="img" aria-label={t('qrAlt')} data-testid="share-qr" className="mx-auto mt-2 size-40 max-w-full overflow-hidden rounded-md [&>svg]:size-full" dangerouslySetInnerHTML={{ __html: svg }} />
          ) : (
            <div className="mx-auto mt-2 size-40 max-w-full rounded-md bg-muted" aria-hidden />
          )
        )}
      </div>
    );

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
