import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb } from '@/db';
import { track, user } from '@/db/schema';
import { normalizeName, searchTracksByName, TRACK_SEARCH_MAX, upsertTrack } from '@/lib/tracks';
import type { Position } from '@/lib/geo';

// Panel name search (#1819): access rule, accents/case, order, cap.
const coords: Position[] = Array.from({ length: 30 }, (_, i) => [6.14 + i * 0.001, 43.22 + (i % 3) * 0.0005, 100 + i * 2] as Position);
const geometry = { type: 'LineString' as const, coordinates: coords };

function setup() {
  const { db } = openDb(':memory:');
  const now = new Date();
  for (const id of ['me', 'other']) db.insert(user).values({ id, name: id, email: `${id}@x.fr`, emailVerified: true, createdAt: now, updatedAt: now }).run();
  return db;
}
const add = (db: ReturnType<typeof setup>, name: string, createdBy: string, extra: Record<string, unknown> = {}) =>
  upsertTrack(db, { source: 'gpx', externalId: null, name, geometry, raw: null, createdBy, ...extra } as never, { enrich: false });

describe('recherche de traces par nom (#1819)', () => {
  it('normalise accents, casse et espaces', () => {
    expect(normalizeName('  Tour  du FÉNOUILLET ')).toBe('tour du fenouillet');
  });

  it('trouve sans tenir compte des accents ni de la casse', async () => {
    const db = setup();
    await add(db, 'Tour du Fénouillet', 'other');
    await add(db, 'Boucle des crêtes', 'other');
    expect(searchTracksByName(db, 'TOUR', 'me').tracks.map((t) => t.name)).toEqual(['Tour du Fénouillet']);
    expect(searchTracksByName(db, 'fenouillet', null).tracks).toHaveLength(1);
    expect(searchTracksByName(db, 'cretes', null).tracks).toHaveLength(1);
    expect(searchTracksByName(db, '   ', null).tracks).toHaveLength(0);
  });

  it('ne renvoie jamais une trace non visible ni un brouillon', async () => {
    const db = setup();
    await add(db, 'Tour privé', 'other', { visibility: 'private' });
    await add(db, 'Tour amis', 'other', { visibility: 'friends' });
    await add(db, 'Tour brouillon', 'other', { status: 'draft' });
    await add(db, 'Tour public', 'other');
    await add(db, 'Tour à moi privé', 'me', { visibility: 'private' });
    expect(searchTracksByName(db, 'tour', 'me').tracks.map((t) => t.name).sort()).toEqual(['Tour public', 'Tour à moi privé']);
    expect(searchTracksByName(db, 'tour', null).tracks.map((t) => t.name)).toEqual(['Tour public']);
  });

  it('mes traces d’abord, puis les plus récentes; bbox fournie', async () => {
    const db = setup();
    const a = await add(db, 'Tour A', 'other');
    const b = await add(db, 'Tour B', 'other');
    const c = await add(db, 'Tour C', 'me');
    for (const [slug, ms] of [[a.slug, 3000], [b.slug, 9000], [c.slug, 1000]] as const) db.update(track).set({ updatedAt: new Date(ms) }).where(eq(track.slug, slug)).run();
    const r = searchTracksByName(db, 'tour', 'me');
    expect(r.tracks.map((t) => t.name)).toEqual(['Tour C', 'Tour B', 'Tour A']);
    expect(r.tracks[0].mine).toBe(true);
    expect(r.tracks[0].bbox).toHaveLength(4);
  });

  it('plafonne à 20 résultats', async () => {
    const db = setup();
    for (let i = 0; i < TRACK_SEARCH_MAX + 5; i++) await add(db, `Tour ${i}`, 'other');
    const r = searchTracksByName(db, 'tour', null);
    expect(r.tracks).toHaveLength(TRACK_SEARCH_MAX);
    expect(r.total).toBe(TRACK_SEARCH_MAX + 5);
  });
});
