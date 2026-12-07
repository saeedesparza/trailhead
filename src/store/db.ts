// IndexedDB store. The only place in the app that touches IndexedDB.
//
// Stores:
//   workouts  keyPath id         every workout, tombstones included
//   outbox    keyPath workoutId  "this workout changed locally and needs pushing" (M2 sync reads it)
//   meta      key/value          unit, sync cursor, account owner, cached coach review
//
// A workout and its outbox entry are written in ONE transaction, so a crash can't
// save an edit without queuing it for sync (or queue an edit that wasn't saved).

import { parseLogData, type LogData, type Unit, type Workout } from '../core/model';
import { isNewer } from '../core/sync';

export const DB_NAME = 'trailhead';
const DB_VERSION = 1;

export interface OutboxEntry {
  workoutId: string;
  updatedAt: string;
}

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });

export class Store {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(name: string = DB_NAME, factory: IDBFactory = indexedDB): Promise<Store> {
    const open = factory.open(name, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      // v1. Future versions add `if (event.oldVersion < 2) {...}` steps; never change these.
      if (!db.objectStoreNames.contains('workouts')) db.createObjectStore('workouts', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'workoutId' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    const db = await req(open);
    // Another tab upgrading the schema: close so it isn't blocked; the next load reopens.
    db.onversionchange = () => db.close();
    return new Store(db);
  }

  close(): void {
    this.db.close();
  }

  /** Everything, validated through the same parser as import. */
  async load(): Promise<LogData> {
    const tx = this.db.transaction(['workouts', 'meta'], 'readonly');
    const [workouts, unit] = await Promise.all([
      req(tx.objectStore('workouts').getAll()),
      req(tx.objectStore('meta').get('unit')),
    ]);
    return parseLogData({ unit, workouts });
  }

  /** Save changed workouts and queue each one for sync, atomically. */
  async save(workouts: readonly Workout[]): Promise<void> {
    if (!workouts.length) return;
    const tx = this.db.transaction(['workouts', 'outbox'], 'readwrite');
    const ws = tx.objectStore('workouts');
    const ob = tx.objectStore('outbox');
    for (const w of workouts) {
      ws.put(w);
      ob.put({ workoutId: w.id, updatedAt: w.updatedAt } satisfies OutboxEntry);
    }
    await done(tx);
  }

  async setUnit(unit: Unit): Promise<void> {
    const tx = this.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(unit, 'unit');
    await done(tx);
  }

  async outbox(): Promise<OutboxEntry[]> {
    return req(this.db.transaction('outbox', 'readonly').objectStore('outbox').getAll());
  }

  /**
   * After a successful push (M2): clear entries that were pushed, but only if the
   * workout hasn't been edited again since. A newer edit stays queued.
   */
  async ack(pushed: readonly OutboxEntry[]): Promise<void> {
    if (!pushed.length) return;
    const tx = this.db.transaction('outbox', 'readwrite');
    const ob = tx.objectStore('outbox');
    for (const p of pushed) {
      const cur = await req<OutboxEntry | undefined>(ob.get(p.workoutId));
      if (cur && cur.updatedAt === p.updatedAt) ob.delete(p.workoutId);
    }
    await done(tx);
  }

  /** The stored copies of these workouts (missing ids are skipped). */
  async getWorkouts(ids: readonly string[]): Promise<Workout[]> {
    const tx = this.db.transaction('workouts', 'readonly');
    const ws = tx.objectStore('workouts');
    const found = await Promise.all(ids.map((id) => req<Workout | undefined>(ws.get(id))));
    return found.filter((w): w is Workout => w !== undefined);
  }

  /**
   * Save workouts that came FROM the server. Not queued for push. Each one is written only if
   * it's newer than what's stored, checked inside the transaction so an edit made while the
   * sync was in flight is never overwritten. If a pulled copy beats a queued local edit, that
   * queued edit is dropped (the server already has something newer).
   * Returns the workouts that were actually written.
   */
  async applyRemote(incoming: readonly Workout[]): Promise<Workout[]> {
    if (!incoming.length) return [];
    const tx = this.db.transaction(['workouts', 'outbox'], 'readwrite');
    const ws = tx.objectStore('workouts');
    const ob = tx.objectStore('outbox');
    const applied: Workout[] = [];
    for (const w of incoming) {
      const cur = await req<Workout | undefined>(ws.get(w.id));
      if (!isNewer(w, cur)) continue;
      ws.put(w);
      const queued = await req<OutboxEntry | undefined>(ob.get(w.id));
      if (queued && queued.updatedAt <= w.updatedAt) ob.delete(w.id);
      applied.push(w);
    }
    await done(tx);
    return applied;
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return req<T | undefined>(this.db.transaction('meta', 'readonly').objectStore('meta').get(key));
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    const tx = this.db.transaction('meta', 'readwrite');
    if (value === undefined) tx.objectStore('meta').delete(key);
    else tx.objectStore('meta').put(value, key);
    await done(tx);
  }

  /** Remove everything on this device (sign out). */
  async clearAll(): Promise<void> {
    const tx = this.db.transaction(['workouts', 'outbox', 'meta'], 'readwrite');
    for (const name of ['workouts', 'outbox', 'meta']) tx.objectStore(name).clear();
    await done(tx);
  }
}
