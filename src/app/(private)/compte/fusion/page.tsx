import Link from 'next/link';
import type { Metadata } from 'next';
import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { getDb } from '@/db';
import { AppNav } from '@/components/app-nav';
import { AccountMerge } from '@/components/account/account-merge';
import { PageHeader } from '@/components/page-header';
import { requireUser } from '@/lib/current-user';
import { federationEnabled } from '@/lib/federation/config';
import { listAliases, pendingAlias } from '@/lib/federation/alias';
import { moveState } from '@/lib/federation/move';
import { duplicateChoice } from '@/lib/federation/duplicates';
import { DuplicateChoice } from '@/components/account/duplicate-choice';
import { AccountMove } from '@/components/account/account-move';
import { AccountImport } from '@/components/account/account-import';
import { importState } from '@/lib/federation/import';
import { AccountCleanup } from '@/components/account/account-cleanup';
import { mainCleanupOffers, oldCleanupOffer } from '@/lib/federation/cleanup';

export const dynamic = 'force-dynamic';
export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('pages'))('merge'), robots: { index: false, follow: false } };
}

// Account merge (#1965, epic #1887): step 1, declare the old account on another server. Next steps are added by P3+.
export default async function Page({ searchParams }: { searchParams: Promise<{ with?: string; main?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const t = await getTranslations('accountMerge');
  const { db } = getDb();
  const ms = moveState(db, user.id);
  const choice = duplicateChoice(db, user.id, sp.with);
  const main = choice && (sp.main === 'local' || sp.main === 'remote') ? sp.main : null;
  return (
    <>
      <main className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-4 pt-[calc(0.75rem+env(safe-area-inset-top))] lg:pt-16 pb-[calc(var(--spacing-nav)+2rem+env(safe-area-inset-bottom))] lg:pl-[calc(var(--spacing-rail)+1rem)]">
        <PageHeader title={t('title')} />
        <Link href="/sorties" className="flex min-h-touch items-center gap-2 text-body font-semibold text-primary underline-offset-4 hover:underline active:opacity-70">
          <ArrowLeft aria-hidden className="size-5" /> {t('back')}
        </Link>
        {federationEnabled() ? (
          <>
            <AccountCleanup main={mainCleanupOffers(db, user.id)} old={oldCleanupOffer(db, user.id)} />
            {choice && <DuplicateChoice choice={choice} main={main} />}
            <AccountMerge aliases={listAliases(db, user.id)} pending={pendingAlias(db, user.id)?.address ?? null} initialAddress={main === 'local' ? choice?.match.address : undefined} />
            <AccountMove state={{ movedTo: ms.movedTo, pending: ms.pending?.address ?? null, cooldownUntil: ms.cooldownUntil?.toISOString() ?? null }} initialAddress={main === 'remote' ? choice?.match.address : undefined} />
            <AccountImport initial={importState(db, user.id)} />
          </>
        ) : <p className="text-body text-muted-foreground">{t('disabled')}</p>}
      </main>
      <AppNav />
    </>
  );
}
