import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { getDb } from '@/db';
import { JoinForm } from '@/components/outings/join-form';
import { OutingBadges } from '@/components/outings/outing-badges';
import { formatOutingDate } from '@/lib/format';
import { federationEnabled } from '@/lib/federation/config';
import { InviteWelcome } from '@/components/outings/invite-welcome';
import { shouldShowWelcome } from '@/lib/outings/invite-welcome';
import { signUpDisabled } from '@/lib/auth';
import { getCurrentUser } from '@/lib/current-user';
import { getOutingByOpenToken, isClosed } from '@/lib/outings';

export const dynamic = 'force-dynamic';
export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('join'))('metaTitle'), robots: { index: false, follow: false } };
}

// Group open link (disabled by default): type your first name, get your personal link /i/<token>.
export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const slug = (await params).slug;
  const o = getOutingByOpenToken(getDb().db, slug);
  if (!o) notFound();
  const t = await getTranslations('join');
  const locale = await getLocale();
  const viewer = await getCurrentUser();
  const showWelcome = shouldShowWelcome({ signedIn: !!viewer, closed: isClosed(o), cancelled: o.status === 'cancelled' });
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col gap-5 px-4 pt-8 pb-8">
      {showWelcome && <InviteWelcome storageToken={`s:${slug}`} source={{ openToken: slug }} nextPath={`/s/${slug}/join`} federated={federationEnabled()} canSignUp={!signUpDisabled()} />}
      <h1 className="text-title">{o.title}</h1>
      <p className="text-heading">{formatOutingDate(o.startsAt, locale)}</p>
      <OutingBadges level={o.level} ebike={o.ebike} cancelled={o.status === 'cancelled'} />
      {isClosed(o) ? <p className="text-muted-foreground">{t('closed')}</p> : <JoinForm openToken={slug} federated={federationEnabled()} />}
    </main>
  );
}
