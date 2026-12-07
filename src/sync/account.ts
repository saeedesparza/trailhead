// Accounts and sync scheduling. Owns: the Supabase session, which account this device's data
// belongs to, when to sync, the sync status shown in the header, and coach calls.
// The UI never waits on any of this: logging works the same signed in, signed out, or offline.

import type { Unit, Workout } from '../core/model';
import type { Store } from '../store/db';
import { syncOnce } from './engine';
import { backendConfigured, friendlyAuthError, remoteFor, supabase } from './supabase';

export type SyncState = 'off' | 'signed-out' | 'idle' | 'syncing' | 'offline' | 'error';

export interface AccountStatus {
  configured: boolean;
  email: string | null;
  state: SyncState;
  pending: number;
  lastSync: string | null; // ISO
  error: string | null;
}

export interface SavedReview {
  id: number;
  week_end: string;
  created_at: string;
  review: {
    facts: import('../core/coach/facts').Facts;
    review: import('../core/coach/check').Review;
    model: string;
    attempts: number;
  };
}

export interface CoachOutcome {
  review: SavedReview | null;
  message: string | null; // shown to the user when there's no new review
}

interface Hooks {
  /** Workouts that came from the server and were saved locally. Merge them into memory. */
  applied(ws: Workout[]): void;
  /** The unit was changed on another device. */
  unit(u: Unit): void;
  status(s: AccountStatus): void;
  /** Local data was wiped (sign out). Reload from the (now empty) store. */
  cleared(): void;
}

const OWNER_KEY = 'owner'; // the account id this device's data belongs to
const UNIT_DIRTY_KEY = 'unitDirty'; // unit changed here and not yet saved to the profile
const LAST_SYNC_KEY = 'lastSync';
const REVIEW_KEY = 'coachReview'; // latest review, cached for offline
const SYNC_EVERY_MS = 60_000;
const AFTER_EDIT_MS = 1500;

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class Account {
  private userId: string | null = null;
  private status: AccountStatus = {
    configured: backendConfigured,
    email: null,
    state: backendConfigured ? 'signed-out' : 'off',
    pending: 0,
    lastSync: null,
    error: null,
  };
  private running: Promise<void> | null = null;
  private again = false;
  private editTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly store: Store,
    private readonly hooks: Hooks,
  ) {}

  get current(): AccountStatus {
    return this.status;
  }
  get signedIn(): boolean {
    return this.userId !== null;
  }

  private set(patch: Partial<AccountStatus>): void {
    this.status = { ...this.status, ...patch };
    this.hooks.status(this.status);
  }

  /** Restore a saved session (works offline) and start syncing. */
  async init(): Promise<void> {
    this.status.pending = (await this.store.outbox()).length;
    this.status.lastSync = (await this.store.getMeta<string>(LAST_SYNC_KEY)) ?? null;
    this.hooks.status(this.status);
    if (!backendConfigured) return;

    window.addEventListener('online', () => this.requestSync());
    window.addEventListener('offline', () => this.signedIn && this.set({ state: 'offline' }));
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && this.requestSync());
    setInterval(() => document.visibilityState === 'visible' && this.requestSync(), SYNC_EVERY_MS);

    try {
      const sb = await supabase();
      const { data } = await sb.auth.getSession();
      if (data.session) await this.adopt(data.session.user.id, data.session.user.email ?? null);
      sb.auth.onAuthStateChange((event, session) => {
        // Defer: calling Supabase from inside this callback can deadlock on its auth lock.
        setTimeout(() => {
          if (event === 'SIGNED_OUT' && this.userId) void this.afterSignOut();
          else if (session && session.user.id !== this.userId && (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED')) {
            void this.adopt(session.user.id, session.user.email ?? null);
          }
        }, 0);
      });
    } catch (err) {
      // The Supabase library couldn't load (offline on a first visit before it was cached).
      console.warn('accounts unavailable', err);
    }
  }

  /** A signed-in account takes over this device's data. */
  private async adopt(userId: string, email: string | null): Promise<void> {
    const owner = await this.store.getMeta<string>(OWNER_KEY);
    if (owner && owner !== userId) {
      // Can't happen through the UI (sign out wipes the device), but never mix two people's logs.
      this.userId = null;
      this.set({ email, state: 'error', error: 'This device holds another account\'s workouts. Sign out and sign in again.' });
      return;
    }
    // No owner yet = local-only data from before signing in. It's all in the outbox,
    // so the first sync uploads it to this account (M2.4).
    if (!owner) await this.store.setMeta(OWNER_KEY, userId);
    this.userId = userId;
    this.set({ email, state: 'idle', error: null });
    this.requestSync();
  }

  // ---------- sync ----------

  /** Call after every local save. Batches a burst of taps into one sync. */
  noteLocalEdit(pending: number): void {
    this.set({ pending });
    if (!this.signedIn) return;
    clearTimeout(this.editTimer);
    this.editTimer = setTimeout(() => this.requestSync(), AFTER_EDIT_MS);
  }

  noteUnitChange(): void {
    void this.store.setMeta(UNIT_DIRTY_KEY, true).then(() => this.requestSync());
  }

  /** Sync now, or right after the current sync if one is running. */
  requestSync(): Promise<void> {
    if (!this.signedIn) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.syncNow();
      } while (this.again && this.signedIn);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async syncNow(): Promise<void> {
    const userId = this.userId;
    if (!userId) return;
    if (!navigator.onLine) {
      this.set({ state: 'offline', pending: (await this.store.outbox()).length });
      return;
    }
    this.set({ state: 'syncing' });
    try {
      const sb = await supabase();
      const result = await syncOnce(this.store, remoteFor(sb, userId));
      if (this.userId !== userId) return; // signed out mid-sync
      if (result.applied.length) this.hooks.applied(result.applied);
      await this.syncUnit(userId);
      const now = new Date().toISOString();
      await this.store.setMeta(LAST_SYNC_KEY, now);
      this.set({ state: 'idle', error: null, lastSync: now, pending: (await this.store.outbox()).length });
    } catch (err) {
      console.warn('sync failed', err);
      const offline = !navigator.onLine || /fetch|network/i.test(errText(err));
      this.set({
        state: offline ? 'offline' : 'error',
        error: offline ? null : errText(err),
        pending: (await this.store.outbox()).length,
      });
    }
  }

  /** The unit lives in the profile. A change made here wins; otherwise take the profile's. */
  private async syncUnit(userId: string): Promise<void> {
    const sb = await supabase();
    const local = (await this.store.getMeta<Unit>('unit')) ?? 'lb';
    if (await this.store.getMeta<boolean>(UNIT_DIRTY_KEY)) {
      const { error } = await sb.from('profiles').update({ unit: local }).eq('id', userId);
      if (error) throw new Error(`unit: ${error.message}`);
      await this.store.setMeta(UNIT_DIRTY_KEY, undefined);
      return;
    }
    const { data, error } = await sb.from('profiles').select('unit').eq('id', userId).maybeSingle();
    if (error) throw new Error(`unit: ${error.message}`);
    const remote: Unit = data?.unit === 'kg' ? 'kg' : 'lb';
    if (data && remote !== local) {
      await this.store.setUnit(remote);
      this.hooks.unit(remote);
    }
  }

  // ---------- sign in / up / out ----------

  /** Returns an error message to show, or null on success. */
  async signIn(email: string, password: string): Promise<string | null> {
    try {
      const sb = await supabase();
      const { data, error } = await sb.auth.signInWithPassword({ email: email.trim(), password });
      if (error) return friendlyAuthError(error.message);
      if (data.session) await this.adopt(data.session.user.id, data.session.user.email ?? null);
      return null;
    } catch (err) {
      return friendlyAuthError(errText(err));
    }
  }

  async signUp(email: string, password: string): Promise<string | null> {
    if (password.length < 8) return 'Password needs at least 8 characters.';
    try {
      const sb = await supabase();
      const { data, error } = await sb.auth.signUp({ email: email.trim(), password });
      if (error) return friendlyAuthError(error.message);
      if (data.session) {
        await this.adopt(data.session.user.id, data.session.user.email ?? null);
        return null;
      }
      return 'Account created. Check your email to confirm it, then sign in.';
    } catch (err) {
      return friendlyAuthError(errText(err));
    }
  }

  /**
   * Sign out and remove this account's workouts from the device (they stay in the account).
   * If changes haven't synced yet, tries once; returns how many would be lost so the UI can confirm.
   */
  async signOut(force = false): Promise<{ unsynced: number }> {
    if (!force) {
      await this.requestSync();
      const unsynced = (await this.store.outbox()).length;
      if (unsynced) return { unsynced };
    }
    this.userId = null;
    try {
      const sb = await supabase();
      await sb.auth.signOut({ scope: 'local' });
    } catch (err) {
      console.warn('sign out (server) failed; clearing locally', err);
      localStorage.removeItem('trailhead-auth');
    }
    await this.afterSignOut();
    return { unsynced: 0 };
  }

  private async afterSignOut(): Promise<void> {
    this.userId = null;
    await this.store.clearAll();
    this.set({ email: null, state: 'signed-out', pending: 0, lastSync: null, error: null });
    this.hooks.cleared();
  }

  // ---------- coach ----------

  async cachedReview(): Promise<SavedReview | null> {
    return (await this.store.getMeta<SavedReview>(REVIEW_KEY)) ?? null;
  }

  /** Latest saved review from the server (falls back to the cached one offline). */
  async latestReview(): Promise<SavedReview | null> {
    const cached = await this.cachedReview();
    if (!this.signedIn || !navigator.onLine) return cached;
    try {
      const sb = await supabase();
      const { data, error } = await sb
        .from('coach_reviews')
        .select('id, week_end, review, created_at')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (data) await this.store.setMeta(REVIEW_KEY, data);
      return (data as SavedReview | null) ?? cached;
    } catch {
      return cached;
    }
  }

  /** Sync first (so the coach sees today's workout), then ask for this week's review. */
  async askCoach(): Promise<CoachOutcome> {
    if (!this.signedIn) return { review: null, message: 'Sign in (Data tab) to use the coach.' };
    if (!navigator.onLine) return { review: null, message: 'The coach needs a connection. Your log still works offline.' };
    await this.requestSync();
    if (this.status.pending) return { review: null, message: "Some workouts haven't synced yet, so the coach can't see them. Try again in a moment." };
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    try {
      const sb = await supabase();
      const { data, error } = await sb.functions.invoke('coach', { body: { tzOffsetMinutes: now.getTimezoneOffset(), today } });
      if (error) {
        // FunctionsHttpError carries the Response; our function always answers JSON.
        const res = (error as { context?: Response }).context;
        const body = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
        if (body?.review) await this.store.setMeta(REVIEW_KEY, body.review);
        const when = body?.nextAt ? ` Next one after ${new Date(body.nextAt).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}.` : '';
        return { review: (body?.review as SavedReview | undefined) ?? null, message: `${body?.message ?? errText(error)}${when}` };
      }
      const review = (data as { review: SavedReview }).review;
      await this.store.setMeta(REVIEW_KEY, review);
      return { review, message: null };
    } catch (err) {
      return { review: null, message: `Couldn't reach the coach: ${errText(err)}` };
    }
  }
}
