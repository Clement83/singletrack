import { getDb } from '@/db';
import { federationEnabled } from '@/lib/federation/config';
import { bannerDuplicate } from '@/lib/federation/duplicates';
import { DuplicateBanner } from './duplicate-banner';

/** Banner of the private layout (#1973): shown only while a match is `new` and its banner is not closed. */
export function DuplicateBannerServer({ userId }: { userId: string }) {
  if (!federationEnabled()) return null;
  const d = bannerDuplicate(getDb().db, userId);
  return d ? <DuplicateBanner id={d.id} address={d.address} /> : null;
}
