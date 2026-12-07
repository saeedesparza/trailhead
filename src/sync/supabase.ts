// The only file that talks to Supabase. Loaded lazily, so the app opens and logs
// offline (and in builds with no backend configured) without it.

import type { Session, SupabaseClient } from '@supabase/supabase-js';
import type { PullCursor, PushRow, WorkoutRow } from '../core/sync';
import type { Remote } from './engine';

const URL_ = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

/** False in builds without Supabase keys: the app is local-only and hides accounts. */
export const backendConfigured = Boolean(URL_ && KEY);

let clientP: Promise<SupabaseClient> | null = null;

export function supabase(): Promise<SupabaseClient> {
  if (!backendConfigured) return Promise.reject(new Error('Accounts are not set up in this build'));
  clientP ??= import('@supabase/supabase-js').then(({ createClient }) =>
    createClient(URL_!, KEY!, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'trailhead-auth' },
    }),
  );
  return clientP;
}

/** PostgREST or=() values: quote, and escape quotes/backslashes, so ':' '.' ',' '+' are safe. */
const q = (v: string): string => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const COLS = 'id,date,finished,notes,exercises,updated_at,deleted,synced_at';

export function remoteFor(sb: SupabaseClient, userId: string): Remote {
  return {
    async push(rows: PushRow[]): Promise<WorkoutRow[]> {
      const { data, error } = await sb.rpc('push_workouts', { rows });
      if (error) throw new Error(`push failed: ${error.message}`);
      return (data ?? []) as WorkoutRow[];
    },
    async pull(after: PullCursor | null, limit: number): Promise<WorkoutRow[]> {
      let query = sb.from('workouts').select(COLS).eq('user_id', userId);
      if (after && after.id === null) query = query.gt('synced_at', after.t);
      else if (after) query = query.or(`synced_at.gt.${q(after.t)},and(synced_at.eq.${q(after.t)},id.gt.${q(after.id!)})`);
      const { data, error } = await query.order('synced_at').order('id').limit(limit);
      if (error) throw new Error(`pull failed: ${error.message}`);
      return (data ?? []) as WorkoutRow[];
    },
  };
}

export type { Session };

/** Supabase error text → something a person can act on. */
export function friendlyAuthError(message: string): string {
  if (/invalid login credentials/i.test(message)) return 'Wrong email or password.';
  if (/already registered/i.test(message)) return 'That email already has an account. Sign in instead.';
  if (/password should be at least/i.test(message)) return 'Password needs at least 8 characters.';
  if (/email not confirmed/i.test(message)) return 'Confirm your email first (check your inbox), then sign in.';
  if (/failed to fetch|network/i.test(message)) return "Can't reach the server. Check your connection.";
  return message;
}
