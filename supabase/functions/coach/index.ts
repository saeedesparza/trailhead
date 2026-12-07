// Edge function `coach` (M3.2): the signed-in user's week → facts (code) → Claude → check (code)
// → retry once → save to coach_reviews. One review per user per COACH_COOLDOWN_HOURS (default 144).
//
// Secrets (supabase secrets set ...): ANTHROPIC_API_KEY. SUPABASE_URL, SUPABASE_ANON_KEY and
// SUPABASE_SERVICE_ROLE_KEY are provided by Supabase. The facts/check/run files are the same
// ones the app's tests run (src/core/coach/).

import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { reviewSchema } from '../../../src/core/coach/check.ts';
import { computeFacts, type CoachWorkout, type Unit } from '../../../src/core/coach/facts.ts';
import { runCoach, type Ask } from '../../../src/core/coach/run.ts';

const MODEL = 'claude-haiku-5-5';
const COOLDOWN_HOURS = Number(Deno.env.get('COACH_COOLDOWN_HOURS') ?? '144');
const ALLOWED_ORIGINS = (Deno.env.get('COACH_ALLOWED_ORIGINS') ?? 'https://saeedesparza.github.io,http://localhost:5173,http://localhost:4173')
  .split(',')
  .map((s) => s.trim());

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]!,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}

const json = (req: Request, status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });

const anthropic = new Anthropic({ apiKey: Deno.env.get('ANTHROPIC_API_KEY') });

/** One Claude call: JSON out (structured output), no tools. Unparseable text goes to the checker as-is. */
const ask: Ask = async (system, user) => {
  const res = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 8000,
    system,
    messages: [{ role: 'user', content: user }],
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: reviewSchema } },
  });
  if (res.stop_reason === 'refusal') throw new Error('The model declined to write this review.');
  if (res.stop_reason === 'max_tokens') throw new Error('The model ran out of room before finishing the review.');
  const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  try {
    return JSON.parse(text);
  } catch {
    return text; // checkReview rejects it ("not a JSON object") and the loop retries once
  }
};

function modelErrorMessage(err: unknown): string {
  if (err instanceof Anthropic.RateLimitError) return 'The coach is busy right now. Try again in a minute.';
  if (err instanceof Anthropic.AuthenticationError) return 'The coach is not set up (bad API key).';
  if (err instanceof Anthropic.BadRequestError && /credit balance/i.test(err.message)) {
    return "The coach's Claude API account is out of credits, so no review was made. (Owner: add credits in the Anthropic Console.)";
  }
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach the model. Try again.";
  if (err instanceof Anthropic.APIError) return `The model call failed (${err.status ?? 'error'}). Try again later.`;
  return err instanceof Error ? err.message : String(err);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'POST') return json(req, 405, { error: 'method', message: 'POST only' });

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return json(req, 401, { error: 'auth', message: 'Sign in to use the coach.' });

  const url = Deno.env.get('SUPABASE_URL')!;
  const asUser = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

  const { data: userData } = await asUser.auth.getUser();
  const user = userData?.user;
  if (!user) return json(req, 401, { error: 'auth', message: 'Your sign-in expired. Sign in again.' });

  // ---- input: the lifter's timezone and local date ----
  let body: { tzOffsetMinutes?: unknown; today?: unknown };
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const tz = body.tzOffsetMinutes;
  const today = body.today;
  if (typeof tz !== 'number' || !Number.isInteger(tz) || tz < -840 || tz > 720) {
    return json(req, 400, { error: 'input', message: 'tzOffsetMinutes must be minutes behind UTC (-840..720).' });
  }
  if (typeof today !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(today) || Math.abs(Date.parse(`${today}T12:00:00Z`) - Date.now()) > 2 * 86400e3) {
    return json(req, 400, { error: 'input', message: 'today must be your local date (YYYY-MM-DD).' });
  }

  // ---- cap: one review per cooldown window ----
  const since = new Date(Date.now() - COOLDOWN_HOURS * 3600e3).toISOString();
  const { data: recent, error: recentErr } = await admin
    .from('coach_reviews')
    .select('id, week_end, review, created_at')
    .eq('user_id', user.id)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(1);
  if (recentErr) return json(req, 500, { error: 'db', message: recentErr.message });
  if (recent?.length) {
    const next = new Date(Date.parse(recent[0]!.created_at) + COOLDOWN_HOURS * 3600e3).toISOString();
    return json(req, 429, { error: 'cooldown', message: 'You already have this week\'s review.', nextAt: next, review: recent[0] });
  }

  // ---- facts (code) ----
  const [{ data: rows, error: wErr }, { data: profile }] = await Promise.all([
    asUser.from('workouts').select('date, finished, notes, exercises, deleted').eq('finished', true).eq('deleted', false).order('date').limit(5000),
    asUser.from('profiles').select('unit').eq('id', user.id).maybeSingle(),
  ]);
  if (wErr) return json(req, 500, { error: 'db', message: wErr.message });
  const unit: Unit = profile?.unit === 'kg' ? 'kg' : 'lb';
  let facts;
  try {
    facts = computeFacts((rows ?? []) as CoachWorkout[], unit, { asOf: today, tzOffsetMinutes: tz });
  } catch (err) {
    return json(req, 422, { error: 'nodata', message: err instanceof Error ? err.message : String(err) });
  }
  if (!facts.lifts.length) {
    return json(req, 422, { error: 'nodata', message: 'No workouts in the last 7 days to review. Log one first.' });
  }

  // ---- model + check, retry once ----
  let result;
  try {
    result = await runCoach(facts, ask);
  } catch (err) {
    console.error('coach model call failed', err);
    return json(req, 502, { error: 'model', message: modelErrorMessage(err) });
  }
  if (!result.ok) {
    console.error('coach reply rejected twice', result.problems);
    return json(req, 502, { error: 'rejected', message: 'The coach\'s reply failed the safety checks twice, so nothing was saved. Try again later.', problems: result.problems });
  }

  // ---- save (service role; users can only read reviews) ----
  const saved = { facts, review: result.review, model: MODEL, attempts: result.attempts };
  const { data: row, error: saveErr } = await admin
    .from('coach_reviews')
    .upsert({ user_id: user.id, week_end: facts.weekEnd, review: saved }, { onConflict: 'user_id,week_end' })
    .select('id, week_end, review, created_at')
    .single();
  if (saveErr) return json(req, 500, { error: 'db', message: saveErr.message });
  return json(req, 200, { review: row });
});
