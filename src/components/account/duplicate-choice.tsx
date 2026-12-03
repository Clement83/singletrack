import Link from 'next/link';
import { getFormatter, getTranslations } from 'next-intl/server';
import type { DuplicateChoice as Choice } from '@/lib/federation/duplicates';

export type MainSide = 'local' | 'remote';

/** "Which one becomes your real account?" (#1973): the two accounts, then the guidance for the chosen direction. Links only: the choice lives in `?main=`. */
export async function DuplicateChoice({ choice, main }: { choice: Choice; main: MainSide | null }) {
  const t = await getTranslations('duplicateChoice');
  const fmt = await getFormatter();
  const { match, local } = choice;
  const remoteUrl = `https://${match.domain}/compte/fusion`;
  const base = `/compte/fusion?with=${match.id}`;
  const date = (ms: number) => fmt.dateTime(ms, { dateStyle: 'medium', timeZone: 'Europe/Paris' });

  const card = (side: MainSide, address: string, server: string, lines: string[]) => (
    <li key={side} className={`flex flex-col gap-2 rounded-2xl border p-4 ${main === side ? 'border-primary' : 'border-border'}`}>
      <p className="break-all text-body font-medium">{address}</p>
      <p className="text-small text-muted-foreground">{[t('server', { server }), ...lines].join(' · ')}</p>
      <Link href={`${base}&main=${side}`} className="min-h-touch content-center self-start font-semibold text-primary underline-offset-4 hover:underline" aria-current={main === side}>
        {main === side ? t('chosen') : t('keep')}
      </Link>
    </li>
  );

  return (
    <section className="flex flex-col gap-3" aria-labelledby="duplicate-choice">
      <h2 id="duplicate-choice" className="text-heading">{t('title')}</h2>
      <p className="text-body text-muted-foreground">{t('intro')}</p>
      <ul className="flex flex-col gap-2">
        {card('local', local.address, t('thisServer'), [t('created', { date: date(local.createdAt) }), t('counts', { tracks: local.tracks, outings: local.outings })])}
        {card('remote', match.address, match.domain, [t('detected', { date: date(match.detectedAt) })])}
      </ul>
      {main && (
        <ol className="flex list-decimal flex-col gap-2 pl-5 text-body">
          {main === 'local' ? (
            <>
              <li>{t('aliasHere', { address: match.address })}</li>
              <li>{t('moveThere', { address: local.address })} <a className="font-semibold text-primary underline-offset-4 hover:underline" href={remoteUrl}>{t('openThere', { server: match.domain })}</a></li>
            </>
          ) : (
            <>
              <li>{t('aliasThere', { address: local.address })} <a className="font-semibold text-primary underline-offset-4 hover:underline" href={remoteUrl}>{t('openThere', { server: match.domain })}</a></li>
              <li>{t('moveHere', { address: match.address })}</li>
            </>
          )}
        </ol>
      )}
      <p className="text-small text-muted-foreground">{t('codes')}</p>
    </section>
  );
}
