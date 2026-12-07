// Sync end to end without a network: two "devices" (separate IndexedDB stores) syncing through
// the real migrations on PGlite, called the same way the Supabase client calls them.
import 'fake-indexeddb/auto';
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addUser, as, freshDb } from '../../supabase/tests/pg';
import sample from '../core/fixtures/v1-sample-export.json';
import { addExercise, addSet, deleteWorkout, finishWorkout, setNotes, startWorkout, type Clock } from '../core/log';
import { parseLogData, type Workout } from '../core/model';
import type { PullCursor, PushRow, WorkoutRow } from '../core/sync';
import { Store } from '../store/db';
import { CURSOR_KEY, syncOnce, type Remote } from './engine';

const ME = '11111111-1111-4111-8111-111111111111';
const THEM = '22222222-2222-4222-8222-222222222222';

// Timestamps as PostgREST returns them: ISO strings with microseconds and +00:00.
const COLS = `id, user_id, to_json(date)#>>'{}' as date, finished, notes, exercises,
  to_json(updated_at)#>>'{}' as updated_at, deleted, to_json(synced_at)#>>'{}' as synced_at`;

class PgRemote implements Remote {
  calls = { push: 0, pull: 0 };
  offline = false;
  constructor(
    private readonly db: PGlite,
    private readonly uid: string,
  ) {}
  async push(rows: PushRow[]): Promise<WorkoutRow[]> {
    if (this.offline) throw new TypeError('Failed to fetch');
    this.calls.push++;
    return as(this.db, this.uid, async () =>
      (await this.db.query<WorkoutRow>(`select ${COLS} from public.push_workouts($1::jsonb)`, [JSON.stringify(rows)])).rows,
    );
  }
  async pull(after: PullCursor | null, limit: number): Promise<WorkoutRow[]> {
    if (this.offline) throw new TypeError('Failed to fetch');
    this.calls.pull++;
    // Same filter src/sync/supabase.ts builds with PostgREST's or=(...).
    return as(this.db, this.uid, async () =>
      (
        await this.db.query<WorkoutRow>(
          `select ${COLS} from public.workouts
           where $1::timestamptz is null
              or synced_at > $1::timestamptz
              or ($2::text is not null and synced_at = $1::timestamptz and id > $2::text)
           order by synced_at, id limit $3`,
          [after?.t ?? null, after?.id ?? null, limit],
        )
      ).rows,
    );
  }
}

// A clock per device, so tests control which edit is "newer".
const clockAt = (iso: string): Clock & { tick: (ms?: number) => void } => {
  let t = Date.parse(iso);
  const c = (() => new Date(t).toISOString()) as Clock & { tick: (ms?: number) => void };
  c.tick = (ms = 1000) => {
    t += ms;
  };
  return c;
};

let n = 0;
const opened: Store[] = [];
const device = async () => {
  const s = await Store.open(`sync-${++n}`);
  opened.push(s);
  return s;
};
afterEach(() => {
  while (opened.length) opened.pop()!.close();
});

let db: PGlite;
beforeEach(async () => {
  db = await freshDb();
  await addUser(db, ME);
  await addUser(db, THEM);
});

const live = async (s: Store) => (await s.load()).workouts.filter((w) => !w.deleted);
const logWorkout = (clock: Clock, name: string, w: number, r: number): Workout => {
  const empty = { version: 2 as const, unit: 'lb' as const, workouts: [] };
  let x = startWorkout(clock);
  x = addExercise(empty, x, name, clock)!;
  x = addSet(x, 0, w, r, clock)!;
  return finishWorkout(x, clock);
};

describe('syncOnce', () => {
  it('first sign-in uploads everything already on the device (M2.4), then the queue is empty', async () => {
    const phone = await device();
    const data = parseLogData(sample, '2026-12-01T00:00:00.000Z');
    await phone.save(data.workouts);
    const r = await syncOnce(phone, new PgRemote(db, ME));
    expect(r.pushed).toBe(data.workouts.length);
    expect(await phone.outbox()).toEqual([]);
    const server = await as(db, ME, () => db.query('select count(*)::int as n from public.workouts'));
    expect(server.rows[0]).toEqual({ n: data.workouts.length });
  });

  it('log offline on the phone, reconnect, and it shows up on the laptop (M2 done-means)', async () => {
    const phone = await device();
    const laptop = await device();
    const phoneRemote = new PgRemote(db, ME);
    const clock = clockAt('2026-12-05T17:00:00.000Z');

    phoneRemote.offline = true;
    await phone.save([logWorkout(clock, 'Bench Press', 185, 5)]);
    await expect(syncOnce(phone, phoneRemote)).rejects.toThrow(/fetch/);
    expect(await phone.outbox()).toHaveLength(1); // still queued, nothing lost

    phoneRemote.offline = false;
    await syncOnce(phone, phoneRemote);
    const r = await syncOnce(laptop, new PgRemote(db, ME));
    expect(r.applied.map((w) => w.exercises[0]!.name)).toEqual(['Bench Press']);
    expect((await live(laptop))[0]!.exercises[0]!.sets).toEqual([{ w: 185, r: 5 }]);
    expect(await laptop.outbox()).toEqual([]); // pulled rows are not re-pushed
  });

  it('both devices edit the same workout offline: the newer edit wins everywhere', async () => {
    const phone = await device();
    const laptop = await device();
    const pr = new PgRemote(db, ME);
    const lr = new PgRemote(db, ME);
    const clock = clockAt('2026-12-05T17:00:00.000Z');
    const w = logWorkout(clock, 'Squat', 225, 5);
    await phone.save([w]);
    await syncOnce(phone, pr);
    await syncOnce(laptop, lr);

    clock.tick();
    await laptop.save([setNotes(w, 'laptop edit (older)', clock)]);
    clock.tick();
    await phone.save([setNotes(w, 'phone edit (newer)', clock)]);

    // The NEWER edit reaches the server first; the older one arrives later and must lose.
    await syncOnce(phone, pr);
    const r = await syncOnce(laptop, lr);
    expect(r.applied.map((x) => x.notes)).toContain('phone edit (newer)');
    expect((await live(laptop))[0]!.notes).toBe('phone edit (newer)');
    expect(await laptop.outbox()).toEqual([]);
    await syncOnce(phone, pr);
    expect((await live(phone))[0]!.notes).toBe('phone edit (newer)');
  });

  it('an edit made while a sync is in flight is not lost or cleared from the queue', async () => {
    const phone = await device();
    const clock = clockAt('2026-12-05T17:00:00.000Z');
    const w = logWorkout(clock, 'Deadlift', 315, 3);
    await phone.save([w]);
    const remote = new PgRemote(db, ME);
    const realPush = remote.push.bind(remote);
    remote.push = async (rows) => {
      const out = await realPush(rows);
      clock.tick();
      await phone.save([setNotes(w, 'typed during the push', clock)]); // user keeps typing
      return out;
    };
    await syncOnce(phone, remote);
    expect((await live(phone))[0]!.notes).toBe('typed during the push');
    expect(await phone.outbox()).toHaveLength(1); // the newer edit is still queued
    remote.push = realPush;
    await syncOnce(phone, remote);
    expect(await phone.outbox()).toEqual([]);
    const server = await as(db, ME, () => db.query<{ notes: string }>('select notes from public.workouts'));
    expect(server.rows[0]!.notes).toBe('typed during the push');
  });

  it('a delete on one device removes the workout on the other (tombstone)', async () => {
    const phone = await device();
    const laptop = await device();
    const clock = clockAt('2026-12-05T17:00:00.000Z');
    const w = logWorkout(clock, 'Row', 135, 8);
    await phone.save([w]);
    await syncOnce(phone, new PgRemote(db, ME));
    await syncOnce(laptop, new PgRemote(db, ME));
    expect(await live(laptop)).toHaveLength(1);
    clock.tick();
    await phone.save([deleteWorkout(w, clock)]);
    await syncOnce(phone, new PgRemote(db, ME));
    await syncOnce(laptop, new PgRemote(db, ME));
    expect(await live(laptop)).toEqual([]);
  });

  it('a device with a slow clock still converges (server copy wins and comes back from the push)', async () => {
    const phone = await device();
    const laptop = await device();
    const good = clockAt('2026-12-05T17:00:00.000Z');
    const w = logWorkout(good, 'Curl', 30, 10);
    await phone.save([w]);
    await syncOnce(phone, new PgRemote(db, ME));
    await syncOnce(laptop, new PgRemote(db, ME));
    good.tick();
    await phone.save([setNotes(w, 'real latest', good)]);
    await syncOnce(phone, new PgRemote(db, ME));
    // Laptop clock is an hour behind, so its edit looks older than the server's copy.
    const slow = clockAt('2026-12-05T16:00:00.000Z');
    await laptop.save([setNotes(w, 'slow clock', slow)]);
    await syncOnce(laptop, new PgRemote(db, ME));
    expect((await live(laptop))[0]!.notes).toBe('real latest');
    expect(await laptop.outbox()).toEqual([]);
  });

  it('pages through a big first download without looping, then later syncs pull only what changed', async () => {
    const big = await device();
    const clock = clockAt('2026-01-01T00:00:00.000Z');
    const many: Workout[] = [];
    for (let i = 0; i < 1203; i++) {
      clock.tick(60_000);
      many.push(logWorkout(clock, 'Squat', 100 + (i % 50), 5));
    }
    await big.save(many);
    await syncOnce(big, new PgRemote(db, ME));
    // Pretend the upload happened an hour ago (otherwise every row is inside the 2-minute
    // overlap and is re-read, correctly but uselessly, on the next sync).
    await db.exec(`alter table public.workouts disable trigger workouts_set_synced_at;
      update public.workouts set synced_at = synced_at - interval '1 hour';
      alter table public.workouts enable trigger workouts_set_synced_at;`);

    const fresh = await device();
    const remote = new PgRemote(db, ME);
    const r = await syncOnce(fresh, remote);
    expect(r.applied).toHaveLength(1203);
    expect(remote.calls.pull).toBe(3); // 500 + 500 + 203
    expect((await fresh.getMeta<PullCursor>(CURSOR_KEY))!.t).toMatch(/\+00:00$/); // the server's own string, not re-formatted

    // Right after a burst, the overlap re-reads the burst (harmless: nothing is newer).
    // Once a newer workout lands, the cursor moves past it and syncs only pull what changed.
    clock.tick(60_000);
    await big.save([logWorkout(clock, 'Bench Press', 185, 5)]);
    await syncOnce(big, new PgRemote(db, ME));
    const r2 = await syncOnce(fresh, new PgRemote(db, ME));
    expect(r2.applied.map((w) => w.exercises[0]!.name)).toEqual(['Bench Press']);
    const again = new PgRemote(db, ME);
    const r3 = await syncOnce(fresh, again);
    expect(r3.applied).toEqual([]);
    expect(again.calls.pull).toBe(1);
  });

  it("never mixes accounts: another user's sync sees none of my workouts", async () => {
    const mine = await device();
    await mine.save([logWorkout(clockAt('2026-12-05T17:00:00.000Z'), 'Bench Press', 185, 5)]);
    await syncOnce(mine, new PgRemote(db, ME));
    const theirs = await device();
    const r = await syncOnce(theirs, new PgRemote(db, THEM));
    expect(r.applied).toEqual([]);
    expect(await live(theirs)).toEqual([]);
  });
});
