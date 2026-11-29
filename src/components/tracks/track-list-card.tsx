'use client';

import Link from 'next/link';
import { CalendarPlus, Mountain, PencilLine, Repeat, Route } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { Badge, DifficultyBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { LoginLink } from '@/components/login-link';
import { TrackVisibilityBadge, type TrackVisibilityValue } from '@/components/tracks/track-visibility';
import type { Difficulty } from '@/lib/design/scales';
import { formatElevation, formatKm } from '@/lib/format';

type Props = {
  slug: string;
  title: string;
  distanceKm: number;
  elevationM: number | null;
  difficulty?: Difficulty;
  loop?: boolean;
  draft?: boolean;
  visibility?: TrackVisibilityValue;
  mine?: boolean;
  signedIn: boolean;
  /** "See more" and a tap on the card body: opens the sheet in the panel (#1586). */
  onSelect: () => void;
};

/** Track of the map panel list (#1817): summary + direct "Plan" (outing form) and "See more" (sheet). */
export function TrackListCard({ slug, title, distanceKm, elevationM, difficulty, loop, draft, visibility, mine, signedIn, onSelect }: Props) {
  const t = useTranslations('trackCard');
  const tp = useTranslations('explorer.panel');
  const locale = useLocale();
  return (
    <div className="flex flex-col gap-1 rounded-2xl border border-border bg-card p-3 text-card-foreground">
      <button type="button" onClick={onSelect} className="flex min-h-touch flex-col gap-2 rounded-md text-left" data-testid="track-card-body">
        <p className="truncate text-heading text-balance">{title || t('untitled')}</p>
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-body tabular-nums">
          <span className="flex items-center gap-1.5"><Route aria-hidden className="size-4 text-muted-foreground" />{formatKm(distanceKm, locale)}</span>
          <span className="flex items-center gap-1.5"><Mountain aria-hidden className="size-4 text-muted-foreground" />{elevationM == null ? t('gainUnknown') : formatElevation(elevationM, locale)}</span>
        </p>
        <span className="flex flex-wrap items-center gap-2">
          {mine && <Badge variant="outline">{tp('mineBadge')}</Badge>}
          {draft && <Badge variant="outline"><PencilLine aria-hidden />{t('draft')}</Badge>}
          {visibility && <TrackVisibilityBadge value={visibility} />}
          {difficulty && <DifficultyBadge level={difficulty} />}
          {loop && <Badge><Repeat aria-hidden />{t('loop')}</Badge>}
        </span>
      </button>
      <div className="flex gap-2">
        <Button asChild size="lg" className="min-w-0 flex-1">
          {signedIn ? <Link href={`/sorties/nouvelle?trace=${slug}`}><CalendarPlus aria-hidden /> {tp('plan')}</Link> : <LoginLink><CalendarPlus aria-hidden /> {tp('plan')}</LoginLink>}
        </Button>
        <Button type="button" size="lg" variant="outline" className="min-w-0 flex-1" onClick={onSelect}>{tp('seeMore')}</Button>
      </div>
    </div>
  );
}
