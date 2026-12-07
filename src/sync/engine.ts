// One sync round: push the outbox, then pull what changed on the server.
// Talks to the server only through `Remote`, so tests can use a fake one.

import type { Workout } from '../core/model';
import { advanceCursor, chunk, fromRows, pullFrom, toRow, type PullCursor, type PushRow, type WorkoutRow } from '../core/sync';
import type { Store } from '../store/db';

export interface Remote {
  /** push_workouts(): returns rows the server kept because its copy is newer or equal. */
  push(rows: PushRow[]): Promise<WorkoutRow[]>;
  /**
   * Rows after `after` in (synced_at, id) order, at most `limit`. null = from the start.
   * after.id null: synced_at > after.t. Otherwise: (synced_at, id) > (after.t, after.id).
   */
  pull(after: PullCursor | null, limit: number): Promise<WorkoutRow[]>;
}

export interface SyncResult {
  pushed: number;
  /** Workouts written locally from the server. The UI merges these into memory. */
  applied: Workout[];
}

const PUSH_BATCH = 200;
const PULL_PAGE = 500;
export const CURSOR_KEY = 'syncCursor';

export async function syncOnce(store: Store, remote: Remote): Promise<SyncResult> {
  const applied: Workout[] = [];
  let pushed = 0;

  // ---- push ----
  const queue = await store.outbox();
  for (const entries of chunk(queue, PUSH_BATCH)) {
    // Push what's stored NOW (it may be newer than the outbox entry; ack() handles that).
    const workouts = await store.getWorkouts(entries.map((e) => e.workoutId));
    const sent = new Map(workouts.map((w) => [w.id, w.updatedAt] as const));
    const kept = await remote.push(workouts.map(toRow));
    pushed += workouts.length;
    // Clear exactly the versions we sent; anything edited mid-push stays queued.
    await store.ack(entries.flatMap((e) => (sent.has(e.workoutId) ? [{ workoutId: e.workoutId, updatedAt: sent.get(e.workoutId)! }] : [e])));
    // Where the server had something newer, take it.
    applied.push(...(await store.applyRemote(fromRows(kept))));
  }

  // ---- pull ----
  // The first page starts a little before the saved cursor (see PULL_OVERLAP_MS); later pages
  // continue from exactly the last row seen, so a big first download can't loop or skip.
  let cursor = (await store.getMeta<PullCursor>(CURSOR_KEY)) ?? null;
  let after = pullFrom(cursor);
  for (;;) {
    const rows = await remote.pull(after, PULL_PAGE);
    applied.push(...(await store.applyRemote(fromRows(rows))));
    cursor = advanceCursor(cursor, rows);
    if (rows.length) await store.setMeta(CURSOR_KEY, cursor);
    if (rows.length < PULL_PAGE) break;
    after = cursor;
  }

  return { pushed, applied };
}
