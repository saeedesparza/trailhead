import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import sample from '../core/fixtures/v1-sample-export.json';
import { addExercise, addSet, deleteWorkout, startWorkout } from '../core/log';
import { parseLogData, type LogData } from '../core/model';
import { Store } from './db';

let n = 0;
const opened: Store[] = [];
async function fresh(name = `test-${++n}`): Promise<Store> {
  const s = await Store.open(name);
  opened.push(s);
  return s;
}
afterEach(() => {
  while (opened.length) opened.pop()!.close();
});

const empty: LogData = { version: 2, unit: 'lb', workouts: [] };

describe('Store', () => {
  it('starts empty, in lb', async () => {
    const s = await fresh();
    expect(await s.load()).toEqual(empty);
    expect(await s.outbox()).toEqual([]);
  });

  it('saves workouts and reloads them after reopening (survives a page reload)', async () => {
    const name = `test-${++n}`;
    const s1 = await Store.open(name);
    const w = addSet(addExercise(empty, startWorkout(), 'Squat')!, 0, 225, 5)!;
    await s1.save([w]);
    await s1.setUnit('kg');
    s1.close();

    const s2 = await fresh(name);
    const data = await s2.load();
    expect(data.unit).toBe('kg');
    expect(data.workouts).toEqual([w]);
  });

  it('queues every save in the outbox, one entry per workout holding the latest edit', async () => {
    const s = await fresh();
    let w = addExercise(empty, startWorkout(undefined, 'w1'), 'Row')!;
    await s.save([w]);
    w = { ...addSet(w, 0, 100, 10)!, updatedAt: '2099-01-01T00:00:00.000Z' };
    await s.save([w]);
    expect(await s.outbox()).toEqual([{ workoutId: 'w1', updatedAt: '2099-01-01T00:00:00.000Z' }]);
  });

  it('keeps tombstones in the store and the outbox', async () => {
    const s = await fresh();
    const w = startWorkout(undefined, 'w1');
    await s.save([w]);
    const gone = { ...deleteWorkout(w), updatedAt: '2099-01-01T00:00:00.000Z' };
    await s.save([gone]);
    const data = await s.load();
    expect(data.workouts).toHaveLength(1);
    expect(data.workouts[0]!.deleted).toBe(true);
    expect((await s.outbox())[0]!.updatedAt).toBe(gone.updatedAt);
  });

  it('ack clears pushed entries but keeps one edited again after the push started', async () => {
    const s = await fresh();
    const a = { ...startWorkout(undefined, 'a'), updatedAt: '2026-11-20T00:00:01.000Z' };
    const b = { ...startWorkout(undefined, 'b'), updatedAt: '2026-11-20T00:00:01.000Z' };
    await s.save([a, b]);
    const pushed = await s.outbox();
    await s.save([{ ...b, notes: 'edited mid-push', updatedAt: '2026-11-20T00:00:09.000Z' }]);
    await s.ack(pushed);
    expect(await s.outbox()).toEqual([{ workoutId: 'b', updatedAt: '2026-11-20T00:00:09.000Z' }]);
  });

  it('stores the full Artifact 2 sample export and loads it back identical', async () => {
    const s = await fresh();
    const data = parseLogData(sample, '2026-11-01T00:00:00.000Z');
    await s.save(data.workouts);
    const back = await s.load();
    const byId = (x: LogData) => [...x.workouts].sort((p, q) => p.id.localeCompare(q.id));
    expect(byId(back)).toEqual(byId(data));
    expect(await s.outbox()).toHaveLength(data.workouts.length);
  });

  it('save of nothing is a no-op', async () => {
    const s = await fresh();
    await s.save([]);
    expect(await s.outbox()).toEqual([]);
  });
});
