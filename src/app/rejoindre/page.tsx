import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { getDb } from '@/db';
import { Button } from '@/components/ui/button';
import { getCurrentUser } from '@/lib/current-user';
import { safeNext } from '@/lib/safe-next';
import { safeLoginHint } from '@/lib/login-identifier';
import { instanceDomain } from '@/lib/federation/config';
import { resolveJoinTarget } from '@/lib/federation/join-link';

export const dynamic = 'force-dynamic';
export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('pages'))('outings'), robots: { index: false, follow: false } };
}

type Params = { uri?: string; claim?: string; answer?: string; login_hint?: string };

// Join an outing of another server from a link (#1823): reads the Event with the claim, then opens it in "Rides from other servers".
export default async function Page({ searchParams }: { searchParams: Promise<Params> }) {
  const p = await searchParams;
  const here = new URLSearchParams();
  for (const k of ['uri', 'claim', 'answer'] as const) if (typeof p[k] === 'string') here.set(k, p[k]);
  const next = safeNext(`/rejoindre?${here.toString()}`);
  const user = await getCurrentUser();
  if (!user) {
    const hint = safeLoginHint(p.login_hint, instanceDomain());
    const q = new URLSearchParams();
    if (next) q.set('next', next);
    if (hint) q.set('login_hint', hint);
    redirect(q.size ? `/login?${q.toString()}` : '/login');
  }
  const t = await getTranslations('joinLink');
  const r = next ? await resolveJoinTarget(getDb().db, user.id, p.uri, p.claim, p.answer) : { ok: false as const, error: 'invalid' as const };
  if (r.ok) redirect(`/sorties/distante/${r.id}`);
  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-4 px-4 pt-[calc(1.5rem+env(safe-area-inset-top))] pb-[calc(var(--spacing-nav)+2rem+env(safe-area-inset-bottom))]">
      <h1 className="text-title font-semibold">{t('title')}</h1>
      <p role="alert" className="text-body">{t(`error.${r.error}`)}</p>
      <Button asChild><Link href="/sorties">{t('back')}</Link></Button>
    </main>
  );
}
