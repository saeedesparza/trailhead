// Coach, checker half: plain code that accepts or rejects the model's reply.
// Ported from Artifact 3's coach/check.mjs. Returns a list of problems; empty means accepted.
// Deterministic, so a rejection always points at the model, not at this file.

import type { Facts } from './facts.ts';

export interface LiftReview {
  name: string;
  note: string;
  target: { weight: number; reps: number };
}
export interface Review {
  summary: string;
  lifts: LiftReview[];
}

/** JSON schema for structured output. Also documents the reply shape for the model. */
export const reviewSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'lifts'],
  properties: {
    summary: { type: 'string', description: '2-4 sentences on the week as a whole' },
    lifts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'note', 'target'],
        properties: {
          name: { type: 'string' },
          note: { type: 'string', description: '1-2 sentences: how it went and why this target' },
          target: {
            type: 'object',
            additionalProperties: false,
            required: ['weight', 'reps'],
            properties: { weight: { type: 'number' }, reps: { type: 'integer' } },
          },
        },
      },
    },
  },
} as const;

const keyOf = (name: unknown): string => String(name).trim().toLowerCase();
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const matches = (n: number, a: number): boolean => Math.abs(n - a) < 0.05 || n === Math.round(a);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Numbers that appear in prose, ignoring "1RM"/"e1RM" and digits inside lift names. */
export function numbersIn(text: string, liftNames: readonly string[] = []): number[] {
  let t = String(text);
  for (const name of liftNames) t = t.split(new RegExp(escapeRe(name), 'i')).join(' ');
  t = t
    .replace(/\be?1RMs?\b/gi, ' ')
    .replace(/(\d),(\d{3})/g, '$1$2') // 1,250 → 1250
    .replace(/(\d)\s*[x×]\s*(\d)/gi, '$1 × $2'); // 155x5 → 155 × 5
  return (t.match(/(?<![\w.])\d+(?:\.\d+)?/g) ?? []).map(Number);
}

// Every number the model may say: anything in the facts, its own targets, numbers the lifter
// wrote in their notes, and the day-of-month of dates.
function allowedNumbers(facts: Facts, review: Review): number[] {
  const out: number[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'number') out.push(v);
    else if (typeof v === 'string') {
      const d = v.match(/^\d{4}-\d{2}-(\d{2})/);
      if (d) out.push(Number(d[1]));
      else out.push(...numbersIn(v));
    } else if (isObj(v)) Object.values(v).forEach(walk);
  };
  walk(facts);
  for (const l of review.lifts) if (isObj(l) && l.target) walk(l.target);
  return out;
}

export function checkReview(reply: unknown, facts: Facts): string[] {
  const problems: string[] = [];
  if (!isObj(reply)) return ['Reply is not a JSON object'];
  const review = reply as unknown as Review;
  if (typeof review.summary !== 'string' || !review.summary.trim()) problems.push('Missing summary');
  else if (review.summary.length > 600) problems.push('Summary is longer than 600 characters');
  if (!Array.isArray(review.lifts)) return [...problems, 'Missing "lifts" list'];

  const factsByKey = new Map(facts.lifts.map((l) => [keyOf(l.name), l] as const));
  const seen = new Set<string>();
  for (const l of review.lifts) {
    const fact = factsByKey.get(keyOf(l?.name));
    if (!fact) {
      problems.push(`"${l?.name}" was not trained this week (invented lift)`);
      continue;
    }
    if (seen.has(keyOf(l.name))) problems.push(`"${fact.name}" appears more than once`);
    seen.add(keyOf(l.name));

    if (typeof l.note !== 'string' || !l.note.trim()) problems.push(`${fact.name}: missing note`);
    else if (l.note.length > 300) problems.push(`${fact.name}: note is longer than 300 characters`);

    const { weight, reps } = (l.target ?? {}) as { weight?: unknown; reps?: unknown };
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) problems.push(`${fact.name}: target weight is not a valid number`);
    else if (weight > fact.maxNextWeight) problems.push(`${fact.name}: target ${weight} is above the safe ceiling of ${fact.maxNextWeight}`);
    if (typeof reps !== 'number' || !Number.isInteger(reps) || reps < 1 || reps > 20) problems.push(`${fact.name}: target reps must be 1-20`);
  }
  for (const [k, fact] of factsByKey) if (!seen.has(k)) problems.push(`${fact.name} is missing from the review`);

  // Grounding: every number in the prose has to come from somewhere real.
  const allowed = allowedNumbers(facts, review);
  const names = facts.lifts.map((l) => l.name).sort((a, b) => b.length - a.length);
  const prose: [string, unknown][] = [['summary', review.summary], ...review.lifts.map((l): [string, unknown] => [String(l?.name), l?.note])];
  for (const [where, text] of prose) {
    if (typeof text !== 'string') continue;
    for (const n of numbersIn(text, names)) {
      if (!allowed.some((a) => matches(n, a))) problems.push(`${where}: the number ${n} isn't in the data`);
    }
  }
  return problems;
}
