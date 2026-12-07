// Coach, code half: every number the model may use. Ported from Artifact 3's coach/facts.mjs.
// Pure, and imports nothing outside src/core/coach/ (with explicit .ts paths) so the
// Supabase edge function (Deno) runs this exact file.
//
// Change from Artifact 3: it ran on my laptop and used the laptop's timezone. The edge function
// runs in UTC, so the caller passes the lifter's UTC offset and dates are worked out in it.

export type Unit = 'lb' | 'kg';
export interface CoachSet {
  w: number;
  r: number;
}
export interface CoachWorkout {
  date: string; // ISO timestamp
  finished: boolean;
  deleted?: boolean;
  notes: string;
  exercises: { name: string; sets: CoachSet[] }[];
}

export type Status = 'new' | 'pr' | 'progressing' | 'stalled' | 'down';

export interface LiftFacts {
  name: string;
  status: Status;
  sessionsThisWeek: number;
  setsThisWeek: number;
  volumeThisWeek: number;
  lastTopSet: { weight: number; reps: number };
  lastTopE1rm: number;
  bestEverE1rm: number;
  recentTopE1rms: number[];
  totalSessions: number;
  maxNextWeight: number;
}

export interface Facts {
  unit: Unit;
  weekStart: string; // YYYY-MM-DD, lifter's local date
  weekEnd: string;
  workoutsThisWeek: number;
  setsThisWeek: number;
  volumeThisWeek: number;
  notes: { date: string; text: string }[];
  lifts: LiftFacts[];
}

export interface FactsOptions {
  /** Last day of the week, YYYY-MM-DD in the lifter's timezone. Default: day of the latest workout. */
  asOf?: string;
  /** Like Date#getTimezoneOffset(): minutes BEHIND UTC (Seattle in winter = 480). Default 0. */
  tzOffsetMinutes?: number;
}

const DAY = 24 * 60 * 60 * 1000;

export const e1rm = (s: CoachSet): number => (s.r <= 0 ? 0 : s.r === 1 ? s.w : s.w * (1 + s.r / 30));
export const round1 = (n: number): number => Math.round(n * 10) / 10;
const keyOf = (name: string): string => name.trim().toLowerCase();
const bestSet = (sets: readonly CoachSet[]): CoachSet | null =>
  sets.reduce<CoachSet | null>((best, s) => (!best || e1rm(s) > e1rm(best) ? s : best), null);

// Status rules live here, not in the model, so they're testable and never "creative".
function statusOf(tops: number[], prThisWeek: boolean, hadHistory: boolean): Status {
  if (!hadHistory) return 'new';
  if (prThisWeek) return 'pr';
  if (tops[0]! < tops[1]!) return 'down';
  if (tops.length >= 3 && tops[0]! <= Math.max(tops[1]!, tops[2]!)) return 'stalled';
  return 'progressing';
}

/**
 * The biggest weight the model may suggest next time: +5 lb / +2.5 kg or +5%, whichever is
 * bigger, rounded down to something you can load (2.5 lb / 1.25 kg steps).
 */
export function maxNextWeight(lastTop: CoachSet, unit: Unit): number {
  const [minStep, plate] = unit === 'kg' ? [2.5, 1.25] : [5, 2.5];
  const raw = lastTop.w + Math.max(minStep, lastTop.w * 0.05);
  return round1(Math.floor(raw / plate + 1e-9) * plate);
}

/** Facts for the 7 local days ending on `asOf`. Throws if there's nothing finished at all. */
export function computeFacts(workouts: readonly CoachWorkout[], unit: Unit, opts: FactsOptions = {}): Facts {
  const off = (opts.tzOffsetMinutes ?? 0) * 60 * 1000;
  // "Local ms": a UTC-based number whose UTC fields read as the lifter's wall clock.
  const local = (iso: string): number => Date.parse(iso) - off;
  const ymd = (localMs: number): string => new Date(localMs).toISOString().slice(0, 10);

  const done = workouts
    .filter((w) => w.finished && !w.deleted && w.exercises.some((e) => e.sets.length))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!done.length) throw new Error('No finished workouts yet');

  let endDay: number;
  if (opts.asOf) {
    endDay = Date.parse(`${opts.asOf}T00:00:00.000Z`);
    if (Number.isNaN(endDay)) throw new Error(`Bad asOf date: ${opts.asOf}`);
  } else {
    endDay = Math.floor(local(done[done.length - 1]!.date) / DAY) * DAY;
  }
  const end = endDay + DAY - 1; // the window is 7 whole local days
  const start = end - 7 * DAY;
  const inWeek = (w: CoachWorkout): boolean => local(w.date) > start && local(w.date) <= end;
  const upToEnd = done.filter((w) => local(w.date) <= end);
  const week = upToEnd.filter(inWeek);

  // Sessions per lift (oldest → newest), keyed case-insensitively like the app.
  const byLift = new Map<string, { name: string; sessions: { sets: CoachSet[]; thisWeek: boolean }[] }>();
  for (const w of upToEnd) {
    for (const ex of w.exercises) {
      if (!ex.sets.length) continue;
      const k = keyOf(ex.name);
      if (!byLift.has(k)) byLift.set(k, { name: ex.name, sessions: [] });
      byLift.get(k)!.sessions.push({ sets: ex.sets, thisWeek: inWeek(w) });
    }
  }

  const lifts: LiftFacts[] = [];
  for (const { name, sessions } of byLift.values()) {
    const weekSessions = sessions.filter((s) => s.thisWeek);
    if (!weekSessions.length) continue;
    const before = sessions.filter((s) => !s.thisWeek);
    const top = (s: { sets: CoachSet[] }): number => e1rm(bestSet(s.sets)!);
    const tops = sessions.map(top).reverse(); // newest first
    const bestBefore = Math.max(0, ...before.map(top));
    const bestThisWeek = Math.max(...weekSessions.map(top));
    const prThisWeek = before.length > 0 && bestThisWeek > bestBefore;
    const lastTopSet = bestSet(sessions[sessions.length - 1]!.sets)!;
    const weekSets = weekSessions.flatMap((s) => s.sets);
    lifts.push({
      name,
      status: statusOf(tops, prThisWeek, before.length > 0),
      sessionsThisWeek: weekSessions.length,
      setsThisWeek: weekSets.length,
      volumeThisWeek: round1(weekSets.reduce((n, s) => n + s.w * s.r, 0)),
      lastTopSet: { weight: round1(lastTopSet.w), reps: lastTopSet.r },
      lastTopE1rm: round1(tops[0]!),
      bestEverE1rm: round1(Math.max(bestBefore, bestThisWeek)),
      recentTopE1rms: tops.slice(0, 4).map(round1),
      totalSessions: sessions.length,
      maxNextWeight: maxNextWeight(lastTopSet, unit),
    });
  }

  return {
    unit,
    weekStart: ymd(start + 1),
    weekEnd: ymd(end),
    workoutsThisWeek: week.length,
    setsThisWeek: lifts.reduce((n, l) => n + l.setsThisWeek, 0),
    volumeThisWeek: round1(lifts.reduce((n, l) => n + l.volumeThisWeek, 0)),
    notes: week.filter((w) => w.notes.trim()).map((w) => ({ date: ymd(local(w.date)), text: w.notes.trim().slice(0, 500) })),
    lifts,
  };
}
