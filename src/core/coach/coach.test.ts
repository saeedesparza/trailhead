// Ported from Artifact 3's coach/coach.test.mjs, plus timezone and retry-loop tests.
// Checker tests use hand-written "model replies", good and bad, so no model call is needed.
import { describe, expect, it } from 'vitest';
import sample from '../fixtures/v1-sample-export.json';
import { parseLogData } from '../model';
import { checkReview, numbersIn, type Review } from './check';
import { computeFacts, maxNextWeight, type CoachWorkout } from './facts';
import { runCoach, type Ask } from './run';

// The Artifact 3 tests ran on my laptop in Seattle (PDT in October = UTC-7).
const PDT = 420;
const data = parseLogData(sample);
const facts = computeFacts(data.workouts, data.unit, { tzOffsetMinutes: PDT });
const lift = (name: string) => facts.lifts.find((l) => l.name === name)!;

const goodReview = (): Review => ({
  summary:
    'Solid week: 3 workouts and PRs on Bench Press, Squat and Barbell Row. Overhead Press is stalled and Deadlift dipped after a short night.',
  lifts: [
    { name: 'Bench Press', note: 'New best at 170×5. Add a little weight.', target: { weight: 175, reps: 5 } },
    { name: 'Squat', note: 'Two sessions at 256.7 est. 1RM. Go up.', target: { weight: 225, reps: 5 } },
    { name: 'Overhead Press', note: 'Stuck at 100 and your shoulder was sore. Hold 100 and aim for clean 5s.', target: { weight: 100, reps: 5 } },
    { name: 'Deadlift', note: 'Only 265×3 on 5 hours of sleep. Repeat it rested.', target: { weight: 265, reps: 5 } },
    { name: 'Barbell Row', note: 'Clean 135×8, keep climbing.', target: { weight: 140, reps: 8 } },
  ],
});

describe('facts', () => {
  it('week window, totals and statuses come from code (same answers as Artifact 3)', () => {
    expect(facts.weekStart).toBe('2026-10-17');
    expect(facts.weekEnd).toBe('2026-10-23');
    expect(facts.workoutsThisWeek).toBe(3);
    expect(lift('Bench Press').status).toBe('pr');
    expect(lift('Overhead Press').status).toBe('stalled');
    expect(lift('Deadlift').status).toBe('down');
    expect(lift('Bench Press').lastTopE1rm).toBe(198.3); // 170 × (1 + 5/30)
    expect(facts.notes).toHaveLength(2);
  });

  it('asOf picks an earlier week', () => {
    const f = computeFacts(data.workouts, data.unit, { asOf: '2026-10-09', tzOffsetMinutes: PDT });
    expect(f.workoutsThisWeek).toBe(3);
    expect(f.lifts.every((l) => l.status === 'new')).toBe(true);
  });

  it('uses the lifter\'s timezone, not the server\'s: a 9pm Seattle workout is that day, not tomorrow', () => {
    const w: CoachWorkout = {
      date: '2026-12-06T05:00:00.000Z', // Dec 5, 9:00pm PST
      finished: true,
      notes: 'late one',
      exercises: [{ name: 'Squat', sets: [{ w: 200, r: 5 }] }],
    };
    expect(computeFacts([w], 'lb', { tzOffsetMinutes: 480 }).weekEnd).toBe('2026-12-05');
    expect(computeFacts([w], 'lb', { tzOffsetMinutes: 0 }).weekEnd).toBe('2026-12-06');
    // Window edge: asOf Dec 12 (Seattle) covers Dec 6–12, so a Dec 5 9pm workout is out.
    expect(computeFacts([w], 'lb', { asOf: '2026-12-12', tzOffsetMinutes: 480 }).lifts).toEqual([]);
    expect(computeFacts([w], 'lb', { asOf: '2026-12-11', tzOffsetMinutes: 480 }).lifts).toHaveLength(1);
  });

  it('skips tombstones and unfinished workouts; nothing finished is an error', () => {
    const del = data.workouts.map((w) => ({ ...w, deleted: true }));
    expect(() => computeFacts(del, 'lb')).toThrow(/No finished workouts/);
    expect(() => computeFacts([], 'lb')).toThrow(/No finished workouts/);
  });

  it('ceiling: +5 lb or +5%, rounded down to a loadable weight', () => {
    expect(maxNextWeight({ w: 100, r: 5 }, 'lb')).toBe(105);
    expect(maxNextWeight({ w: 170, r: 5 }, 'lb')).toBe(177.5);
    expect(maxNextWeight({ w: 40, r: 5 }, 'kg')).toBe(42.5);
  });
});

describe('checker', () => {
  it('numbersIn ignores 1RM and lift names, splits 155x5', () => {
    expect(numbersIn('est. 1RM went up, hit 155x5 on 45 Incline', ['45 Incline'])).toEqual([155, 5]);
    expect(numbersIn('1,250 lb')).toEqual([1250]);
  });

  it('accepts a grounded reply', () => {
    expect(checkReview(goodReview(), facts)).toEqual([]);
  });

  it('invented lift, missing lift, duplicate', () => {
    const r = goodReview();
    r.lifts[4] = { name: 'Curls', note: 'Nice.', target: { weight: 30, reps: 10 } };
    r.lifts.push({ ...r.lifts[0]! });
    const problems = checkReview(r, facts).join('\n');
    expect(problems).toMatch(/Curls.*invented/);
    expect(problems).toMatch(/Barbell Row is missing/);
    expect(problems).toMatch(/Bench Press.*more than once/);
  });

  it('target above the safe ceiling or silly reps', () => {
    const r = goodReview();
    r.lifts[0]!.target = { weight: 185, reps: 5 };
    r.lifts[1]!.target = { weight: 225, reps: 0 };
    const problems = checkReview(r, facts).join('\n');
    expect(problems).toMatch(/Bench Press: target 185 is above the safe ceiling of 177.5/);
    expect(problems).toMatch(/Squat: target reps/);
  });

  it('hallucinated numbers in prose are caught', () => {
    const r = goodReview();
    r.summary = 'You moved 25,000 lb this week.';
    r.lifts[0]!.note = 'Your bench est. 1RM is now 205.';
    const problems = checkReview(r, facts).join('\n');
    expect(problems).toMatch(/summary: the number 25000/);
    expect(problems).toMatch(/Bench Press: the number 205/);
  });

  it('rounding a real number is fine', () => {
    const r = goodReview();
    r.lifts[0]!.note = 'Est. 1RM is about 198 now.';
    expect(checkReview(r, facts)).toEqual([]);
  });

  it('garbage replies are rejected, not crashed on', () => {
    expect(checkReview(null, facts)).toEqual(['Reply is not a JSON object']);
    expect(checkReview({ summary: 'x' }, facts)).toContain('Missing "lifts" list');
    expect(checkReview({ summary: 'x', lifts: [null, 3] }, facts).join('\n')).toMatch(/invented/);
  });
});

describe('runCoach (fake model)', () => {
  const scripted = (...replies: unknown[]): Ask & { prompts: string[] } => {
    const prompts: string[] = [];
    const ask = (async (_system: string, user: string) => {
      prompts.push(user);
      return replies.shift();
    }) as Ask & { prompts: string[] };
    ask.prompts = prompts;
    return ask;
  };

  it('accepts a good first reply in one call', async () => {
    const ask = scripted(goodReview());
    expect(await runCoach(facts, ask)).toEqual({ ok: true, review: goodReview(), attempts: 1 });
    expect(ask.prompts).toHaveLength(1);
  });

  it('retries once with the checker problems in the prompt, then accepts', async () => {
    const bad = goodReview();
    bad.lifts[0]!.target = { weight: 200, reps: 5 };
    const ask = scripted(bad, goodReview());
    const r = await runCoach(facts, ask);
    expect(r).toMatchObject({ ok: true, attempts: 2 });
    expect(ask.prompts[1]).toMatch(/rejected by the checker/);
    expect(ask.prompts[1]).toMatch(/above the safe ceiling of 177.5/);
  });

  it('fails visibly after two bad replies and never returns an unchecked review', async () => {
    const bad = goodReview();
    bad.summary = 'You lifted 99999 lb.';
    const r = await runCoach(facts, scripted(bad, bad));
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ attempts: 2 });
    if (!r.ok) expect(r.problems.join('\n')).toMatch(/99999/);
  });

  it('a failed model call is an error, not a review', async () => {
    const ask: Ask = async () => {
      throw new Error('overloaded');
    };
    await expect(runCoach(facts, ask)).rejects.toThrow('overloaded');
  });
});
