import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import QRCode from 'qrcode';
import en from '../messages/en.json';
import fr from '../messages/fr.json';
import { groupCode, isWebUrl, resolveShareUrl } from '@/lib/share-code';
import { qrSvg } from '@/lib/outings/qr';
import { ShareCard } from '@/components/share/share-card';

describe('share code helpers (#1885)', () => {
  it('groups long tokens by 4 and leaves addresses and short codes whole', () => {
    expect(groupCode('AbCdEfGhIjKl').join('')).toBe('AbCdEfGhIjKl');
    expect(groupCode('AbCdEfGhIjKl')).toEqual(['AbCd', 'EfGh', 'IjKl']);
    expect(groupCode('paul@example.org')).toEqual(['paul@example.org']);
    expect(groupCode('K7M2QX')).toEqual(['K7M2QX']);
  });
  it('resolves paths, keeps absolute and app links', () => {
    expect(resolveShareUrl('/i/abc', 'https://x.org')).toBe('https://x.org/i/abc');
    expect(resolveShareUrl('singletrack://pair?server=a&code=B', 'https://x.org')).toBe('singletrack://pair?server=a&code=B');
    expect(isWebUrl('https://x.org/i/a')).toBe(true);
    expect(isWebUrl('singletrack://pair')).toBe(false);
  });
  it('the QR encodes exactly the link of the Link tab', async () => {
    const url = resolveShareUrl('/s/tok/join', 'https://x.org');
    expect(await qrSvg(url)).toBe(await QRCode.toString(url, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }));
  });
});

describe('ShareCard', () => {
  for (const [locale, messages] of [['en', en], ['fr', fr]] as const) {
    it(`renders the three tabs and the personal mention (${locale})`, () => {
      const html = renderToString(
        createElement(NextIntlClientProvider, { locale, messages, timeZone: 'Europe/Paris' } as never,
          createElement(ShareCard, { url: '/i/abc', code: 'abc', codeLabel: 'Code', title: 'T', personal: true })),
      );
      expect(html.match(/role="tab"/g)).toHaveLength(3);
      expect(html).toContain(messages.share.card.tabs.qr);
      expect(html).toContain(messages.share.card.personal);
    });
  }
  it('has the same share.card keys in FR and EN', () => {
    expect(Object.keys(fr.share.card).sort()).toEqual(Object.keys(en.share.card).sort());
  });
});
