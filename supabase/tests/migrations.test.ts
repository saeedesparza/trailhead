// The schema and RLS policies, run on real Postgres. M2.5 repeats the RLS checks
// against the live Supabase API (scripts/rls-check.mjs).
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, freshDb } from './pg';

const ME = '11111111-1111-4111-8111-111111111111';
const THEM = '22222222-2222-4222-8222-222222222222';

const row = (id: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({
  id,
  date: '2026-12-01T17:00:00.000Z',
  finished: true,
  notes: '',
  exercises: [{ name: 'Squat', sets: [{ w: 225, r: 5 }] }],
  updated_at: updatedAt,
  deleted: false,
  ...extra,
});

interface Out {
  id: string;
  user_id: string;
  notes: string;
  updated_at: Date;
  synced_at: Date;
  deleted: boolean;
}

const push = (db: PGlite, rows: unknown[]) =>
  db.query<Out>('select * from public.push_workouts($1::jsonb)', [JSON.stringify(rows)]).then((r) => r.rows);
const mine = (db: PGlite) =>
  db.query<Out>('select * from public.workouts order by id').then((r) => r.rows);

let db: PGlite;
beforeEach(async () => {
  db = await freshDb();
  await addUser(db, ME);
  await addUser(db, THEM);
});

describe('migrations', () => {
  it('signing up creates a profile', async () => {
    const { rows } = await db.query('select id, unit from public.profiles order by id');
    expect(rows).toEqual([
      { id: ME, unit: 'lb' },
      { id: THEM, unit: 'lb' },
    ]);
  });

  it('push inserts new workouts as the caller and returns nothing rejected', async () => {
    const rejected = await as(db, ME, () => push(db, [row('a', '2026-12-01T18:00:00.000Z'), row('b', '2026-12-01T18:00:00.000Z')]));
    expect(rejected).toEqual([]);
    const all = await as(db, ME, () => mine(db));
    expect(all.map((r) => [r.id, r.user_id])).toEqual([
      ['a', ME],
      ['b', ME],
    ]);
  });

  it('last write wins on the server: an older push does not overwrite, and comes back as rejected', async () => {
    await as(db, ME, () => push(db, [row('a', '2026-12-01T18:00:00.000Z', { notes: 'newer' })]));
    const rejected = await as(db, ME, () => push(db, [row('a', '2026-12-01T17:30:00.000Z', { notes: 'stale' })]));
    expect(rejected.map((r) => r.notes)).toEqual(['newer']);
    const [a] = await as(db, ME, () => mine(db));
    expect(a!.notes).toBe('newer');

    const accepted = await as(db, ME, () => push(db, [row('a', '2026-12-01T19:00:00.000Z', { notes: 'newest' })]));
    expect(accepted).toEqual([]);
    expect((await as(db, ME, () => mine(db)))[0]!.notes).toBe('newest');
  });

  it('tombstones sync like any edit and there is no way to hard-delete', async () => {
    await as(db, ME, () => push(db, [row('a', '2026-12-01T18:00:00.000Z')]));
    await as(db, ME, () => push(db, [row('a', '2026-12-01T18:05:00.000Z', { deleted: true })]));
    expect((await as(db, ME, () => mine(db)))[0]!.deleted).toBe(true);
    // No DELETE grant at all (and no delete policy), so even the owner is refused.
    await expect(as(db, ME, () => db.query(`delete from public.workouts where id = 'a'`))).rejects.toThrow(/permission denied/);
    expect(await as(db, ME, () => mine(db))).toHaveLength(1);
  });

  it('synced_at is set by the server on every write and moves forward', async () => {
    await as(db, ME, () => push(db, [row('a', '2026-12-01T18:00:00.000Z')]));
    const first = (await as(db, ME, () => mine(db)))[0]!.synced_at;
    // An old-clock edit pushed later still gets a later synced_at, so other devices pull it.
    await as(db, ME, () => push(db, [row('b', '2020-01-01T00:00:00.000Z')]));
    const b = (await as(db, ME, () => mine(db))).find((r) => r.id === 'b')!;
    expect(b.synced_at.getTime()).toBeGreaterThanOrEqual(first.getTime());
    // A client can't pick its own synced_at.
    await as(db, ME, () => db.query(`update public.workouts set synced_at = '2000-01-01' where id = 'a'`));
    expect((await as(db, ME, () => mine(db))).find((r) => r.id === 'a')!.synced_at.getFullYear()).toBeGreaterThan(2000);
  });

  it('two people can use the same workout id (old Gym Log ids are short timestamps)', async () => {
    await as(db, ME, () => push(db, [row('lq3x9', '2026-12-01T18:00:00.000Z', { notes: 'mine' })]));
    const rejected = await as(db, THEM, () => push(db, [row('lq3x9', '2026-12-01T17:00:00.000Z', { notes: 'theirs' })]));
    expect(rejected).toEqual([]);
    expect((await as(db, ME, () => mine(db))).map((r) => r.notes)).toEqual(['mine']);
    expect((await as(db, THEM, () => mine(db))).map((r) => r.notes)).toEqual(['theirs']);
  });
});

describe('RLS: another account cannot touch my workouts', () => {
  beforeEach(async () => {
    await as(db, ME, () => push(db, [row('a', '2026-12-01T18:00:00.000Z', { notes: 'private' })]));
  });

  it('cannot read them', async () => {
    expect(await as(db, THEM, () => mine(db))).toEqual([]); // RLS hides the rows
    await expect(as(db, null, () => mine(db))).rejects.toThrow(/permission denied/); // anon has no grant at all
  });

  it('cannot update them, even with a newer timestamp', async () => {
    await as(db, THEM, () => db.query(`update public.workouts set notes = 'hacked', updated_at = '2030-01-01'`));
    expect((await as(db, ME, () => mine(db)))[0]!.notes).toBe('private');
  });

  it('cannot insert a row owned by me', async () => {
    await expect(
      as(db, THEM, () =>
        db.query(
          `insert into public.workouts (id, user_id, date, updated_at) values ('x', $1, now(), now())`,
          [ME],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('push_workouts always writes as the caller, never as someone else', async () => {
    await as(db, THEM, () => push(db, [{ ...row('a', '2030-01-01T00:00:00.000Z', { notes: 'hacked' }), user_id: ME }]));
    expect((await as(db, ME, () => mine(db)))[0]!.notes).toBe('private');
    expect((await as(db, THEM, () => mine(db)))[0]!.notes).toBe('hacked'); // landed in THEIR account
  });

  it('anon cannot push at all', async () => {
    await expect(as(db, null, () => push(db, [row('z', '2026-12-01T18:00:00.000Z')]))).rejects.toThrow(/permission denied/);
  });

  it('cannot read my profile or coach reviews, and cannot write reviews', async () => {
    await db.query(`insert into public.coach_reviews (user_id, week_end, review) values ($1, '2026-12-06', '{}')`, [ME]);
    expect((await as(db, THEM, () => db.query('select * from public.profiles where id = $1', [ME]))).rows).toEqual([]);
    expect((await as(db, THEM, () => db.query('select * from public.coach_reviews'))).rows).toEqual([]);
    expect((await as(db, ME, () => db.query('select * from public.coach_reviews'))).rows).toHaveLength(1);
    await expect(
      as(db, ME, () => db.query(`insert into public.coach_reviews (user_id, week_end, review) values ($1, '2026-12-07', '{}')`, [ME])),
    ).rejects.toThrow(/permission denied/); // users only have SELECT on reviews
  });
});
