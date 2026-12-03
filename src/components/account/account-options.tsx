'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Code, Shield } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ThemeSwitcher } from '@/components/theme-switcher';
import { CharteSwitcher } from '@/components/charte-switcher';
import { CHARTES } from '@/lib/design/themes';
import { LocaleSwitcher } from '@/components/locale-switcher';
import { DefaultOutingVisibility } from '@/components/default-outing-visibility';
import type { OutingVisibilityValue } from '@/components/outing-visibility-switcher';
import { AccountDelete } from '@/components/account/account-delete';
import { AccountDuplicates } from '@/components/account/account-duplicates';
import type { DuplicateRow } from '@/lib/federation/duplicates';
import type { UpcomingOuting } from '@/lib/federation/cleanup';
import { DefaultTrackVisibility, type TrackVisibilityValue } from '@/components/tracks/track-visibility';

/** Settings moved out of the user menu (#1992): appearance, language, default visibilities, admin and source links. */
export function AccountOptions({ charte, outingVisibility, drawnTrackVisibility, importedTrackVisibility, isAdmin, sourceUrl, duplicates, upcoming, deleteOpen = false }: {
  charte: string;
  outingVisibility: OutingVisibilityValue;
  drawnTrackVisibility: TrackVisibilityValue;
  importedTrackVisibility: TrackVisibilityValue;
  isAdmin: boolean;
  sourceUrl: string;
  duplicates: DuplicateRow[];
  /** #1978: upcoming outings a deletion would cancel, and the deletion opened from the post-merge offer. */
  upcoming: UpcomingOuting[];
  deleteOpen?: boolean;
}) {
  const t = useTranslations('userMenu');
  const tTheme = useTranslations('theme');
  const tCharte = useTranslations('charte');
  const tOutingVis = useTranslations('outingVisibility');
  const tTrackVis = useTranslations('trackVisibility');
  return (
    <div className="flex flex-col gap-block">
      <section className="flex flex-col gap-2">
        <h2 className="text-label uppercase text-muted-foreground">{tTheme('label')}</h2>
        <ThemeSwitcher />
      </section>
      {CHARTES.length > 1 && (
        <section className="flex flex-col gap-2">
          <h2 className="text-label uppercase text-muted-foreground">{tCharte('label')}</h2>
          <CharteSwitcher account={charte} />
        </section>
      )}
      <section className="flex flex-col gap-2">
        <h2 className="text-label uppercase text-muted-foreground">{t('language')}</h2>
        <LocaleSwitcher />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-label uppercase text-muted-foreground">{tOutingVis('menuTitle')}</h2>
        <DefaultOutingVisibility initial={outingVisibility} />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-label uppercase text-muted-foreground">{tTrackVis('menuTitle')}</h2>
        <DefaultTrackVisibility origin="drawn" initial={drawnTrackVisibility} />
        <DefaultTrackVisibility origin="imported" initial={importedTrackVisibility} />
      </section>
      <AccountDuplicates initial={duplicates} />
      <AccountDelete upcoming={upcoming} initialOpen={deleteOpen} />
      {isAdmin && (
        <Button asChild variant="ghost" className="w-full justify-start">
          <Link href="/admin"><Shield aria-hidden />{t('admin')}</Link>
        </Button>
      )}
      <Button asChild variant="ghost" className="w-full justify-start">
        <a href={sourceUrl} target="_blank" rel="noopener noreferrer"><Code aria-hidden />{t('sourceCode')}</a>
      </Button>
    </div>
  );
}
