import Link from 'next/link';
import type { Metadata } from 'next';
import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { getDb } from '@/db';
import { AppNav } from '@/components/app-nav';
import { AccountOptions } from '@/components/account/account-options';
import { PageHeader } from '@/components/page-header';
import { requireUser } from '@/lib/current-user';
import { getDefaultOutingVisibility, getDefaultTrackVisibility, getCharte } from '@/lib/user-profile';
import { config } from '@/lib/config';
import { isAdmin } from '@/lib/admin';
import { duplicatesOf } from '@/lib/federation/duplicates';
import { upcomingOwnedOutings } from '@/lib/federation/cleanup';

export const dynamic = 'force-dynamic';
export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('pages'))('options'), robots: { index: false, follow: false } };
}

// Options page (#1992): settings that used to crowd the user menu.
export default async function Page({ searchParams }: { searchParams: Promise<{ supprimer?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const t = await getTranslations('accountOptions');
  const { db } = getDb();
  return (
    <>
      <main className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-4 pt-[calc(0.75rem+env(safe-area-inset-top))] lg:pt-16 pb-[calc(var(--spacing-nav)+2rem+env(safe-area-inset-bottom))] lg:pl-[calc(var(--spacing-rail)+1rem)]">
        <PageHeader title={t('title')} />
        <Link href="/sorties" className="flex min-h-touch items-center gap-2 text-body font-semibold text-primary underline-offset-4 hover:underline active:opacity-70">
          <ArrowLeft aria-hidden className="size-5" /> {t('back')}
        </Link>
        <AccountOptions
          charte={getCharte(db, user.id)}
          outingVisibility={getDefaultOutingVisibility(db, user.id)}
          drawnTrackVisibility={getDefaultTrackVisibility(db, user.id, 'drawn')}
          importedTrackVisibility={getDefaultTrackVisibility(db, user.id, 'imported')}
          isAdmin={isAdmin(user)}
          sourceUrl={config.sourceUrl}
          duplicates={duplicatesOf(db, user.id)}
          upcoming={upcomingOwnedOutings(db, user.id)}
          deleteOpen={sp.supprimer === '1'}
        />
      </main>
      <AppNav />
    </>
  );
}
