import { describe, expect, it } from 'vitest';
import sample from './fixtures/v1-sample-export.json';
import {
  activeWorkout,
  addExercise,
  addSet,
  allTimeBest,
  deleteWorkout,
  exerciseNames,
  finishWorkout,
  finishedWorkouts,
  historyFor,
  mergeImport,
  removeExercise,
  removeSet,
  setNotes,
  startWorkout,
  toExport,
  upsert,
} from './log';
import { parseLogData, type LogData, type Workout } from './model';

// A clock that ticks one second per call, so every edit gets a later updatedAt.
function tickingClock(start = '2026-11-20T10:00:00.000Z') {
  let t = Date.parse(start);
  return () => new Date((t += 1000)).toISOString();
}

const empty = (): LogData => ({ version: 2, unit: 'lb', workouts: [] });
const imported = () => parseLogData(sample, '2026-11-01T00:00:00.000Z');

describe('editing a workout', () => {
  it('start → add exercise → sets → finish, with updatedAt rising each step', () => {
    const clock = tickingClock();
    let data = empty();
    let w = startWorkout(clock, 'w1');
    const stamps = [w.updatedAt];
    data = upsert(data, w);
    expect(activeWorkout(data)?.id).toBe('w1');

    w = addExercise(data, w, 'Bench Press', clock)!;
    stamps.push(w.updatedAt);
    w = addSet(w, 0, 135, 8, clock)!;
    stamps.push(w.updatedAt);
    w = addSet(w, 0, 155, 5.4, clock)!; // reps round
    stamps.push(w.updatedAt);
    w = finishWorkout(w, clock);
    stamps.push(w.updatedAt);
    data = upsert(data, w);

    expect(w.exercises[0]!.sets).toEqual([{ w: 135, r: 8 }, { w: 155, r: 5 }]);
    expect(w.finished).toBe(true);
    expect(activeWorkout(data)).toBeUndefined();
    expect(finishedWorkouts(data)).toHaveLength(1);
    expect([...stamps].sort()).toEqual(stamps);
    expect(new Set(stamps).size).toBe(stamps.length);
  });

  it('does not mutate the original workout', () => {
    const clock = tickingClock();
    const w0 = addExercise(empty(), startWorkout(clock, 'w1'), 'Squat', clock)!;
    const snapshot = JSON.stringify(w0);
    addSet(w0, 0, 225, 5, clock);
    removeExercise(w0, 0, clock);
    setNotes(w0, 'x', clock);
    expect(JSON.stringify(w0)).toBe(snapshot);
  });

  it('rejects bad sets', () => {
    const w = addExercise(empty(), startWorkout(), 'Row')!;
    expect(addSet(w, 0, -5, 5)).toBeNull();
    expect(addSet(w, 0, 100, 0)).toBeNull();
    expect(addSet(w, 0, Number.NaN, 5)).toBeNull();
    expect(addSet(w, 3, 100, 5)).toBeNull();
    expect(addSet(w, 0, 0, 10)).not.toBeNull(); // bodyweight is fine
  });

  it('reuses an existing exercise spelling and refuses duplicates', () => {
    const data = imported();
    let w = addExercise(data, startWorkout(), '  bench press ')!;
    expect(w.exercises[0]!.name).toBe('Bench Press');
    expect(addExercise(data, w, 'BENCH PRESS')).toBeNull();
    expect(addExercise(data, w, '   ')).toBeNull();
    w = addExercise(data, w, 'Dips')!;
    expect(w.exercises.map((e) => e.name)).toEqual(['Bench Press', 'Dips']);
  });

  it('removes a set and an exercise by index', () => {
    let w = addExercise(empty(), startWorkout(), 'Row')!;
    w = addSet(addSet(w, 0, 100, 10)!, 0, 110, 8)!;
    expect(removeSet(w, 0, 0).exercises[0]!.sets).toEqual([{ w: 110, r: 8 }]);
    expect(removeExercise(w, 0).exercises).toEqual([]);
  });

  it('finishing an empty workout tombstones it instead of saving it', () => {
    let w = addExercise(empty(), startWorkout(), 'Row')!; // exercise with no sets
    w = finishWorkout(w);
    expect(w.deleted).toBe(true);
    expect(w.finished).toBe(false);
    const data = upsert(empty(), w);
    expect(activeWorkout(data)).toBeUndefined();
    expect(finishedWorkouts(data)).toEqual([]);
  });

  it('delete is a tombstone: the row stays, but queries skip it', () => {
    const data = imported();
    const target = finishedWorkouts(data)[0]!;
    const gone = deleteWorkout(target, tickingClock('2026-12-01T00:00:00.000Z'));
    const after = upsert(data, gone);
    expect(after.workouts).toHaveLength(data.workouts.length);
    expect(after.workouts.find((w) => w.id === target.id)?.deleted).toBe(true);
    expect(finishedWorkouts(after).map((w) => w.id)).not.toContain(target.id);
    expect(gone.updatedAt > target.updatedAt).toBe(true);
  });
});

describe('queries on the Artifact 2 sample export', () => {
  const data = imported();

  it('history is newest first and only includes finished sessions', () => {
    const h = historyFor(data, 'bench press');
    expect(h.length).toBeGreaterThan(1);
    expect(h.map((s) => s.date)).toEqual([...h.map((s) => s.date)].sort().reverse());
  });

  it('exercise names are distinct and sorted', () => {
    const names = exerciseNames(data);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
    expect(names).toContain('Bench Press');
  });

  it('all-time best ignores the in-progress workout', () => {
    const best = allTimeBest(data, 'Bench Press');
    expect(best).toBeGreaterThan(0);
    let w = addExercise(data, startWorkout(), 'Bench Press')!;
    w = addSet(w, 0, 1000, 10)!; // unfinished: must not count
    expect(allTimeBest(upsert(data, w), 'Bench Press')).toBe(best);
  });
});

describe('import merge', () => {
  it('importing into an empty log keeps every workout', () => {
    const { data, changed } = mergeImport(empty(), imported());
    expect(changed).toHaveLength(imported().workouts.length);
    expect(data.workouts).toHaveLength(imported().workouts.length);
  });

  it('never drops local workouts the file does not have', () => {
    const mine = upsert(empty(), finishWorkout(addSet(addExercise(empty(), startWorkout(tickingClock(), 'mine'), 'Curl')!, 0, 30, 12)!));
    const { data } = mergeImport(mine, imported());
    expect(data.workouts.map((w) => w.id)).toContain('mine');
  });

  it('last write wins by id: an older copy does not overwrite a newer local edit', () => {
    const base = imported();
    const first = base.workouts[0]!;
    const newer: Workout = { ...first, notes: 'edited locally', updatedAt: '2026-11-25T00:00:00.000Z' };
    const local = upsert(base, newer);
    const { data, changed } = mergeImport(local, base); // file is from Nov 1
    expect(changed).toEqual([]);
    expect(data.workouts.find((w) => w.id === first.id)?.notes).toBe('edited locally');
  });

  it('does not create a second in-progress workout', () => {
    const local = upsert(empty(), startWorkout(tickingClock(), 'here'));
    const file: LogData = { version: 2, unit: 'lb', workouts: [startWorkout(tickingClock('2026-12-01T00:00:00.000Z'), 'there')] };
    const { data } = mergeImport(local, file);
    expect(data.workouts.filter((w) => !w.finished && !w.deleted).map((w) => w.id)).toEqual(['here']);
  });

  it('export round-trips through parseLogData and leaves tombstones out', () => {
    const base = imported();
    const withTomb = upsert(base, deleteWorkout(base.workouts[0]!));
    const out = toExport(withTomb);
    expect(out.workouts).toHaveLength(base.workouts.length - 1);
    expect(parseLogData(JSON.parse(JSON.stringify(out)))).toEqual(out);
  });
});
