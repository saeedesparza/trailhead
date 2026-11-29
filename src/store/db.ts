// IndexedDB store. The only place in the app that touches IndexedDB.
//
// Stores:
//   workouts  keyPath id         every workout, tombstones included
//   outbox    keyPath workoutId  "this workout changed locally and needs pushing" (M2 sync reads it)
//   meta      key/value          unit, and anything else small
//
// A workout and its outbox entry are written in ONE transaction, so a crash can't
// save an edit without queuing it for sync (or queue an edit that wasn't saved).

import { parseLogData, type LogData, type Unit, type Workout } from '../core/model';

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
    const tx = this.db.transaction('outbox', 'readwrite');
    const ob = tx.objectStore('outbox');
    for (const p of pushed) {
      const cur = await req<OutboxEntry | undefined>(ob.get(p.workoutId));
      if (cur && cur.updatedAt === p.updatedAt) ob.delete(p.workoutId);
    }
    await done(tx);
  }
}
