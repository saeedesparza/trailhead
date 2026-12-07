// Live checks against the real Supabase project (M2.5 + sync + coach plumbing).
// Skipped unless LIVE=1. Needs .env (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY) and, for
// creating/deleting throwaway users, SUPABASE_SECRET_KEY in the environment (never committed).
//   LIVE=1 SUPABASE_SECRET_KEY=... npx vitest run src/sync/live.test.ts
import 'fake-indexeddb/auto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addExercise, addSet, finishWorkout, setNotes, startWorkout } from '../core/log';
import type { Workout } from '../core/model';
import { Store } from '../store/db';
import { syncOnce } from './engine';
import { remoteFor } from './supabase';

const URL_ = import.meta.env.VITE_SUPABASE_URL as string;
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
const SECRET = process.env.SUPABASE_SECRET_KEY ?? '';
const LIVE = process.env.LIVE === '1' && !!URL_ && !!KEY && !!SECRET;

const tag = Date.now().toString(36);
const users: { id: string; client: SupabaseClient }[] = [];
let admin: SupabaseClient;

async function newUser(n: number): Promise<{ id: string; client: SupabaseClient }> {
  const client = createClient(URL_, KEY, { auth: { persistSession: false } });
  const email = `trailhead-livecheck-${tag}-${n}@example.com`;
  const { data, error } = await client.auth.signUp({ email, password: `pw-${tag}-${n}-long` });
  if (error) throw error;
  expect(data.session, 'sign-up returns a session (email confirmation is off)').toBeTruthy();
  const u = { id: data.user!.id, client };
  users.push(u);
  return u;
}

const workout = (name: string, w: number, notes = ''): Workout => {
  const empty = { version: 2 as const, unit: 'lb' as const, workouts: [] };
  let x = startWorkout();
  x = addExercise(empty, x, name)!;
  x = addSet(x, 0, w, 5)!;
  if (notes) x = setNotes(x, notes);
  return finishWorkout(x);
};

describe.skipIf(!LIVE)('live Supabase', () => {
  let a: { id: string; client: SupabaseClient };
  let b: { id: string; client: SupabaseClient };
  let mine: Workout;

  beforeAll(async () => {
    admin = createClient(URL_, SECRET, { auth: { persistSession: false } });
    a = await newUser(1);
    b = await newUser(2);
  });

  afterAll(async () => {
    for (const u of users) await admin.auth.admin.deleteUser(u.id); // cascades to profile + workouts
  });

  it('sign-up creates a profile row (trigger ran on the real auth.users)', async () => {
    const { data } = await a.client.from('profiles').select('id, unit').eq('id', a.id).single();
    expect(data).toEqual({ id: a.id, unit: 'lb' });
  });

  it('phone → server → laptop with the real sync engine', async () => {
    const phone = await Store.open(`live-phone-${tag}`);
    const laptop = await Store.open(`live-laptop-${tag}`);
    mine = workout('Bench Press', 185, 'private note');
    await phone.save([mine]);
    const pushed = await syncOnce(phone, remoteFor(a.client, a.id));
    expect(pushed.pushed).toBe(1);
    expect(await phone.outbox()).toEqual([]);
    const pulled = await syncOnce(laptop, remoteFor(a.client, a.id));
    expect(pulled.applied.map((w) => w.id)).toEqual([mine.id]);
    expect(pulled.applied[0]).toEqual(mine); // identical after the round trip (timestamps normalized)
    // A second sync pulls nothing new.
    expect((await syncOnce(laptop, remoteFor(a.client, a.id))).applied).toEqual([]);
    phone.close();
    laptop.close();
  });

  it('M2.5 RLS: the second account cannot read my workouts', async () => {
    const { data, error } = await b.client.from('workouts').select('*');
    expect(error).toBeNull();
    expect(data).toEqual([]);
    const fresh = await Store.open(`live-b-${tag}`);
    expect((await syncOnce(fresh, remoteFor(b.client, b.id))).applied).toEqual([]);
    fresh.close();
  });

  it('M2.5 RLS: the second account cannot overwrite them, even with a newer timestamp', async () => {
    await b.client.from('workouts').update({ notes: 'hacked', updated_at: '2030-01-01T00:00:00Z' }).eq('id', mine.id);
    const { error } = await b.client.rpc('push_workouts', {
      rows: [{ id: mine.id, user_id: a.id, date: mine.date, finished: true, notes: 'hacked', exercises: [], updated_at: '2030-01-01T00:00:00Z', deleted: false }],
    });
    expect(error).toBeNull(); // accepted, but written to B's OWN account
    const { data: aRows } = await a.client.from('workouts').select('notes');
    expect(aRows).toEqual([{ notes: 'private note' }]);
    const { data: bRows } = await b.client.from('workouts').select('notes');
    expect(bRows).toEqual([{ notes: 'hacked' }]);
  });

  it('M2.5 RLS: the second account cannot insert a row owned by me, or delete mine', async () => {
    const { error } = await b.client.from('workouts').insert({ id: 'x', user_id: a.id, date: new Date().toISOString(), updated_at: new Date().toISOString() });
    expect(error?.message).toMatch(/row-level security/);
    expect((await b.client.from('workouts').delete().eq('id', mine.id)).error?.message).toMatch(/permission denied/);
    // Even the owner can't hard-delete: deletes are tombstones.
    expect((await a.client.from('workouts').delete().eq('id', mine.id)).error?.message).toMatch(/permission denied/);
    const { data } = await a.client.from('workouts').select('id');
    expect(data).toHaveLength(1);
  });

  it('M2.5 RLS: signed-out requests see nothing and cannot push', async () => {
    const anon = createClient(URL_, KEY, { auth: { persistSession: false } });
    expect((await anon.from('workouts').select('*')).error?.message).toMatch(/permission denied/);
    expect((await anon.from('profiles').select('*')).error?.message).toMatch(/permission denied/);
    const { error } = await anon.rpc('push_workouts', { rows: [] });
    expect(error).toBeTruthy();
  });

  it('coach function: rejects signed-out calls, and answers a user with no recent workouts', async () => {
    const anon = createClient(URL_, KEY, { auth: { persistSession: false } });
    const noAuth = await anon.functions.invoke('coach', { body: {} });
    expect(noAuth.error).toBeTruthy();

    const fresh = await newUser(3);
    const today = new Date().toISOString().slice(0, 10);
    const r = await fresh.client.functions.invoke('coach', { body: { tzOffsetMinutes: 0, today } });
    const body = await (r.error as { context?: Response } | null)?.context?.json();
    expect(body).toMatchObject({ error: 'nodata' });
  });

  it('coach function: a real review for this week, checked by code and saved', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const r = await a.client.functions.invoke('coach', { body: { tzOffsetMinutes: 0, today } });
    const errBody = r.error ? await (r.error as { context?: Response }).context?.json() : null;
    expect(errBody, `coach failed: ${JSON.stringify(errBody)}`).toBeNull();
    const saved = r.data.review;
    console.log('coach review:', JSON.stringify(saved.review.review, null, 2));
    expect(saved.review.model).toBe('claude-haiku-5-5');
    expect(saved.review.review.lifts.map((l: { name: string }) => l.name)).toEqual(['Bench Press']);
    expect(saved.review.review.lifts[0].target.weight).toBeLessThanOrEqual(saved.review.facts.lifts[0].maxNextWeight);
    // Saved, readable by the owner only.
    expect((await a.client.from('coach_reviews').select('id')).data).toHaveLength(1);
    expect((await b.client.from('coach_reviews').select('id')).data).toEqual([]);
    // One per week: asking again returns the existing review with 429.
    const again = await a.client.functions.invoke('coach', { body: { tzOffsetMinutes: 0, today } });
    const againBody = await (again.error as { context?: Response }).context?.json();
    expect(againBody).toMatchObject({ error: 'cooldown' });
    expect(againBody.review.id).toBe(saved.id);
  });
});
