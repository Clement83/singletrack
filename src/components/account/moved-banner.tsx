import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { user } from '@/db/schema';

/** "This account has moved to …" (#1968): shown on every private page of a moved account (read-only). */
export async function MovedBanner({ userId }: { userId: string }) {
  const row = getDb().db.select({ movedTo: user.movedTo }).from(user).where(eq(user.id, userId)).get();
  if (!row?.movedTo) return null;
  const t = await getTranslations('accountMerge');
  const u = new URL(row.movedTo);
  const address = `${decodeURIComponent(u.pathname.split('/').pop() ?? '')}@${u.host}`;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-muted px-4 py-3 text-body">
      <span>{t('banner', { address })}</span>
      <Link href="/compte/fusion" className="min-h-touch content-center font-semibold text-primary underline-offset-4 hover:underline">{t('bannerAction')}</Link>
    </div>
  );
}
