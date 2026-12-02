import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { getFormatter, getTranslations } from 'next-intl/server';
import { getDb } from '@/db';
import { AppNav } from '@/components/app-nav';
import { PageHeader } from '@/components/page-header';
import { requireUser } from '@/lib/current-user';
import { isAdmin } from '@/lib/admin';
import { duplicatesForAdmin } from '@/lib/federation/duplicates';

export const dynamic = 'force-dynamic';
export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('adminDuplicates'))('metaTitle'), robots: { index: false, follow: false } };
}

// Admin (#1969): accounts of this server with a probable duplicate elsewhere. Read only, `ADMIN_EMAILS` only (404 otherwise).
export default async function Page() {
  const me = await requireUser();
  if (!isAdmin(me)) notFound();
  const t = await getTranslations('adminDuplicates');
  const fmt = await getFormatter();
  const list = duplicatesForAdmin(getDb().db);
  return (
    <>
      <main className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-4 pt-[calc(0.75rem+env(safe-area-inset-top))] lg:pt-16 pb-[calc(var(--spacing-nav)+2rem+env(safe-area-inset-bottom))] lg:pl-[calc(var(--spacing-rail)+1rem)]">
        <PageHeader title={t('title')} />
        <Link href="/admin" className="flex min-h-touch items-center gap-2 text-body font-semibold text-primary underline-offset-4 hover:underline active:opacity-70">
          <ArrowLeft aria-hidden className="size-5" /> {t('back')}
        </Link>
        {list.length === 0 ? <p className="text-body text-muted-foreground">{t('none')}</p> : (
          <ul className="flex flex-col gap-3">
            {list.map((u) => (
              <li key={u.userId} className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 break-all text-body font-medium">{u.name} <span className="font-normal text-muted-foreground">· {u.email}</span></p>
                  <span className="rounded-md bg-muted px-2 py-0.5 text-small">{t('badge')}</span>
                </div>
                <p className="text-small text-muted-foreground">{t('servers', { servers: [...new Set(u.rows.map((r) => r.domain))].join(', ') })}</p>
                <ul className="flex flex-col gap-1">
                  {u.rows.map((r) => (
                    <li key={r.id} className={`text-small ${r.state === 'refused' ? 'opacity-60' : ''}`}>
                      <span className="break-all">{r.address}</span> · {fmt.dateTime(r.detectedAt, { dateStyle: 'medium', timeZone: 'Europe/Paris' })} · {t(`state.${r.state}`)}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </main>
      <AppNav />
    </>
  );
}
