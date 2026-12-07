// Sync rules. Pure: no network, no IndexedDB. See PLAN.md "Sync rule".
//
// - Last write wins per workout, by `updatedAt`. Strictly newer wins; a tie keeps what's here.
// - Deletes are tombstones and travel like any other edit.
// - Rows are pulled by the server's `synced_at`, with an overlap, so a row committed a moment
//   late is still seen. Applying the same row twice is harmless (it isn't newer the second time).

import { parseLogData, type Workout } from './model';

/** A `workouts` row as Postgres/PostgREST returns it. */
export interface WorkoutRow {
  id: string;
  user_id?: string;
  date: string;
  finished: boolean;
  notes: string;
  exercises: unknown;
  updated_at: string;
  deleted: boolean;
  synced_at?: string;
}

/** What a device sends to push_workouts(). user_id is never sent: the server uses auth.uid(). */
export type PushRow = Omit<WorkoutRow, 'user_id' | 'synced_at'>;

export function toRow(w: Workout): PushRow {
  return {
    id: w.id,
    date: w.date,
    finished: w.finished,
    notes: w.notes,
    exercises: w.exercises,
    updated_at: w.updatedAt,
    deleted: w.deleted,
  };
}

/** Postgres timestamps come back as "2026-12-01 18:00:00.123+00" or with "+00:00"; the app uses toISOString(). */
export function normalizeTime(t: string): string {
  const ms = Date.parse(t.includes('T') ? t : t.replace(' ', 'T'));
  if (Number.isNaN(ms)) throw new Error(`Bad timestamp from server: ${t}`);
  return new Date(ms).toISOString();
}

/** Server rows → validated workouts, through the same parser as import and local load. */
export function fromRows(rows: readonly WorkoutRow[]): Workout[] {
  return parseLogData({
    workouts: rows.map((r) => ({
      id: r.id,
      date: normalizeTime(r.date),
      finished: r.finished,
      notes: r.notes ?? '',
      exercises: r.exercises,
      updatedAt: normalizeTime(r.updated_at),
      deleted: r.deleted,
    })),
  }).workouts;
}

/** Should `incoming` replace `current`? Only if it's strictly newer. */
export const isNewer = (incoming: Workout, current: Workout | undefined): boolean =>
  !current || incoming.updatedAt > current.updatedAt;

/**
 * The incoming workouts that should replace what we have (by id).
 * If the same id appears twice in `incoming`, the newest copy is the one considered.
 */
export function newerThan(current: ReadonlyMap<string, Workout>, incoming: readonly Workout[]): Workout[] {
  const best = new Map<string, Workout>();
  for (const w of incoming) if (isNewer(w, best.get(w.id))) best.set(w.id, w);
  return [...best.values()].filter((w) => isNewer(w, current.get(w.id)));
}

/** How far back from the cursor to re-pull, to cover transactions that committed out of order. */
export const PULL_OVERLAP_MS = 2 * 60 * 1000;

/**
 * Where a pull continues from. Rows are ordered by (synced_at, id). Many rows can share one
 * synced_at (a big upload), so the id breaks ties; `id: null` means "everything after t".
 */
export interface PullCursor {
  t: string; // synced_at exactly as the server wrote it (microseconds kept)
  id: string | null;
}

/** Where a sync round starts pulling, given the saved cursor (null = pull everything). */
export function pullFrom(saved: PullCursor | null): PullCursor | null {
  if (!saved) return null;
  return { t: new Date(Date.parse(saved.t) - PULL_OVERLAP_MS).toISOString(), id: null };
}

/** The cursor after a page of rows (pulled in (synced_at, id) order): the last row, or unchanged. */
export function advanceCursor(cursor: PullCursor | null, rows: readonly WorkoutRow[]): PullCursor | null {
  const last = rows[rows.length - 1];
  return last?.synced_at ? { t: last.synced_at, id: last.id } : cursor;
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
