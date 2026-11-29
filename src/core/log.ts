// Workout operations and queries. Pure: no DOM, no storage, no network.
// Every edit returns a NEW workout with a fresh `updatedAt`, so the caller can
// save it and put it in the outbox. Deletes are tombstones, never removals.

import type { Exercise, LogData, Workout } from './model';
import { bestSet, e1rm, keyOf } from './stats';

export type Clock = () => string;
export const systemClock: Clock = () => new Date().toISOString();

export const newId = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

const live = (data: LogData): Workout[] => data.workouts.filter((w) => !w.deleted);

/** The unfinished workout, if any. There is at most one. */
export const activeWorkout = (data: LogData): Workout | undefined => live(data).find((w) => !w.finished);

/** Finished, non-deleted workouts, newest first. */
export const finishedWorkouts = (data: LogData): Workout[] =>
  live(data)
    .filter((w) => w.finished)
    .sort((a, b) => b.date.localeCompare(a.date));

export interface Session {
  date: string;
  sets: Workout['exercises'][number]['sets'];
}

/** Every finished session for an exercise, newest first. */
export function historyFor(data: LogData, name: string): Session[] {
  const k = keyOf(name);
  const out: Session[] = [];
  for (const w of finishedWorkouts(data)) {
    for (const ex of w.exercises) if (keyOf(ex.name) === k && ex.sets.length) out.push({ date: w.date, sets: ex.sets });
  }
  return out;
}

/** Distinct exercise names (first spelling seen wins), A–Z. */
export function exerciseNames(data: LogData): string[] {
  const names = new Map<string, string>();
  for (const w of live(data)) for (const ex of w.exercises) if (!names.has(keyOf(ex.name))) names.set(keyOf(ex.name), ex.name);
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

/** Best est. 1RM across all finished sessions of an exercise (0 if none). */
export function allTimeBest(data: LogData, name: string): number {
  let best = 0;
  for (const h of historyFor(data, name)) {
    const s = bestSet(h.sets);
    if (s) best = Math.max(best, e1rm(s));
  }
  return best;
}

// ---------- edits: each returns the changed workout ----------

const touch = (w: Workout, patch: Partial<Workout>, clock: Clock): Workout => ({ ...w, ...patch, updatedAt: clock() });
const mapExercises = (w: Workout, fn: (exs: Exercise[]) => Exercise[]): Exercise[] =>
  fn(w.exercises.map((e) => ({ name: e.name, sets: e.sets.map((s) => ({ ...s })) })));

export function startWorkout(clock: Clock = systemClock, id: string = newId()): Workout {
  const now = clock();
  return { id, date: now, finished: false, notes: '', exercises: [], updatedAt: now, deleted: false };
}

/** Adds an exercise, reusing an existing spelling so history lines up. Returns null if it's already in the workout. */
export function addExercise(data: LogData, w: Workout, typed: string, clock: Clock = systemClock): Workout | null {
  const t = typed.trim();
  if (!t) return null;
  const name = exerciseNames(data).find((n) => keyOf(n) === keyOf(t)) ?? t;
  if (w.exercises.some((x) => keyOf(x.name) === keyOf(name))) return null;
  return touch(w, { exercises: mapExercises(w, (exs) => [...exs, { name, sets: [] }]) }, clock);
}

export function removeExercise(w: Workout, index: number, clock: Clock = systemClock): Workout {
  return touch(w, { exercises: mapExercises(w, (exs) => exs.filter((_, i) => i !== index)) }, clock);
}

/** Returns null for an invalid set (negative weight, reps < 1, bad index). */
export function addSet(w: Workout, index: number, weight: number, reps: number, clock: Clock = systemClock): Workout | null {
  const r = Math.round(reps);
  if (!(weight >= 0) || !(r > 0) || !w.exercises[index]) return null;
  return touch(w, { exercises: mapExercises(w, (exs) => exs.map((e, i) => (i === index ? { ...e, sets: [...e.sets, { w: weight, r }] } : e))) }, clock);
}

export function removeSet(w: Workout, exIndex: number, setIndex: number, clock: Clock = systemClock): Workout {
  return touch(w, { exercises: mapExercises(w, (exs) => exs.map((e, i) => (i === exIndex ? { ...e, sets: e.sets.filter((_, j) => j !== setIndex) } : e))) }, clock);
}

export const setNotes = (w: Workout, notes: string, clock: Clock = systemClock): Workout => touch(w, { notes }, clock);

/** Drops empty exercises. A workout with nothing logged becomes a tombstone instead of a finished workout. */
export function finishWorkout(w: Workout, clock: Clock = systemClock): Workout {
  const exercises = w.exercises.filter((x) => x.sets.length);
  return exercises.length ? touch(w, { exercises, finished: true }, clock) : deleteWorkout(w, clock);
}

/** Tombstone: keeps the row so sync can tell other devices it's gone. */
export const deleteWorkout = (w: Workout, clock: Clock = systemClock): Workout => touch(w, { deleted: true }, clock);

/** Put a changed workout into the in-memory log (replace by id, or append). */
export function upsert(data: LogData, w: Workout): LogData {
  const i = data.workouts.findIndex((x) => x.id === w.id);
  const workouts = i === -1 ? [...data.workouts, w] : data.workouts.map((x, j) => (j === i ? w : x));
  return { ...data, workouts };
}

/**
 * Merge an imported log into the current one. Nothing local is lost:
 * an imported workout only replaces a local one with the same id if it is newer (LWW).
 * Returns the workouts that changed, so the caller saves exactly those.
 */
export function mergeImport(current: LogData, incoming: LogData): { data: LogData; changed: Workout[] } {
  const byId = new Map(current.workouts.map((w) => [w.id, w] as const));
  const changed: Workout[] = [];
  const myActive = activeWorkout(current);
  for (const w of incoming.workouts) {
    // Never end up with two in-progress workouts.
    if (!w.finished && !w.deleted && myActive && myActive.id !== w.id) continue;
    const mine = byId.get(w.id);
    if (!mine || w.updatedAt > mine.updatedAt) {
      byId.set(w.id, w);
      changed.push(w);
    }
  }
  return { data: { ...current, workouts: [...byId.values()] }, changed };
}

/** Export shape: v2, tombstones left out (a backup is what you can see). */
export function toExport(data: LogData): LogData {
  return { version: 2, unit: data.unit, workouts: live(data) };
}
