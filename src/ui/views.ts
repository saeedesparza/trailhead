// Views: LogData in, HTML string out. No state, no side effects.
// Ported from the Artifact 2 app.js render functions.

import { activeWorkout, allTimeBest, exerciseNames, finishedWorkouts, historyFor } from '../core/log';
import type { LogData, SetEntry } from '../core/model';
import { bestSet, e1rm } from '../core/stats';
import { esc, fmtDate, fmtSet, num } from './format';

export type Tab = 'today' | 'history' | 'lifts' | 'data';
export const TABS: readonly Tab[] = ['today', 'history', 'lifts', 'data'];

export interface DataViewInfo {
  legacyCount: number | null; // workouts found in the old Gym Log on this device, or null if none
  persisted: boolean | null; // navigator.storage.persisted(), null if unknown
  pending: number; // outbox size
}

export function renderToday(data: LogData): string {
  const w = activeWorkout(data);
  if (!w) {
    const last = finishedWorkouts(data)[0];
    return `
      <section class="panel center">
        <p class="eyebrow">${esc(fmtDate(new Date().toISOString()))}</p>
        <button class="btn big" data-action="start">Start workout</button>
        ${
          last
            ? `<p class="muted">Last session: ${esc(fmtDate(last.date))} &middot; ${esc(last.exercises.map((e) => e.name).join(', ') || 'no exercises')}</p>`
            : `<p class="muted">No workouts yet. Let's go.</p>`
        }
      </section>`;
  }

  const exercises = w.exercises
    .map((ex, i) => {
      const prev = historyFor(data, ex.name)[0];
      const seed: SetEntry | undefined = ex.sets[ex.sets.length - 1] ?? prev?.sets[0];
      const best = allTimeBest(data, ex.name);
      return `
      <section class="panel exercise">
        <div class="ex-head">
          <h2>${esc(ex.name)}</h2>
          <button class="icon" data-action="remove-exercise" data-ex="${i}" data-confirm aria-label="Remove ${esc(ex.name)}">✕</button>
        </div>
        ${prev ? `<p class="muted small">Last time (${esc(fmtDate(prev.date))}): ${prev.sets.map(fmtSet).join(', ')}</p>` : ''}
        <ol class="sets">
          ${ex.sets
            .map(
              (s, j) => `
            <li>
              <span class="set-n">${j + 1}</span>
              <span class="set-v">${num(s.w)} ${data.unit} × ${s.r}</span>
              ${best && e1rm(s) > best ? '<span class="pr">PR</span>' : ''}
              <button class="icon" data-action="remove-set" data-ex="${i}" data-set="${j}" aria-label="Delete set ${j + 1}">✕</button>
            </li>`,
            )
            .join('')}
        </ol>
        <form class="add-set" data-action="add-set" data-ex="${i}">
          <label>${data.unit}<input name="w" type="number" inputmode="decimal" step="any" min="0" value="${seed ? num(seed.w) : ''}" required></label>
          <label>reps<input name="r" type="number" inputmode="numeric" step="1" min="1" value="${seed ? seed.r : ''}" required></label>
          <button class="btn">+ Set</button>
        </form>
      </section>`;
    })
    .join('');

  return `
    <p class="eyebrow">In progress &middot; ${esc(fmtDate(w.date))}</p>
    ${exercises}
    <form class="panel add-ex" data-action="add-exercise">
      <input name="name" list="exercise-names" placeholder="Add exercise (e.g. Bench Press)" autocomplete="off" required>
      <button class="btn">Add</button>
    </form>
    <section class="panel">
      <label class="stack">Notes<textarea data-field="notes" rows="2" placeholder="How'd it feel?">${esc(w.notes)}</textarea></label>
    </section>
    <div class="row">
      <button class="btn ghost" data-action="discard" data-confirm>Discard</button>
      <button class="btn big" data-action="finish">Finish workout</button>
    </div>`;
}

export function renderHistory(data: LogData): string {
  const list = finishedWorkouts(data);
  if (!list.length) return `<section class="panel center"><p class="muted">Finished workouts show up here.</p></section>`;
  return list
    .map((w) => {
      const totalSets = w.exercises.reduce((n, e) => n + e.sets.length, 0);
      return `
      <details class="panel">
        <summary>
          <strong>${esc(fmtDate(w.date))}</strong>
          <span class="muted small">${w.exercises.length} exercises &middot; ${totalSets} sets</span>
        </summary>
        ${w.exercises.map((e) => `<p><strong>${esc(e.name)}</strong> <span class="mono">${e.sets.map(fmtSet).join(', ') || '—'}</span></p>`).join('')}
        ${w.notes ? `<p class="muted">“${esc(w.notes)}”</p>` : ''}
        <button class="btn ghost small" data-action="delete-workout" data-id="${esc(w.id)}" data-confirm>Delete workout</button>
      </details>`;
    })
    .join('');
}

export function renderLifts(data: LogData): string {
  const rows = exerciseNames(data)
    .map((name) => ({ name, hist: historyFor(data, name) }))
    .filter((x) => x.hist.length);
  if (!rows.length) return `<section class="panel center"><p class="muted">Finish a workout to see your lifts.</p></section>`;

  return rows
    .map(({ name, hist }) => {
      const bests = hist.map((h) => bestSet(h.sets)).filter((s): s is SetEntry => s !== null);
      const top = bestSet(bests);
      if (!top) return '';
      const heaviest = Math.max(...hist.flatMap((h) => h.sets.map((s) => s.w)));
      let trend = '';
      if (bests.length > 1) {
        const diff = e1rm(bests[0]!) - e1rm(bests[1]!);
        trend =
          diff > 0 ? `<span class="up">▲ ${num(diff)}</span>` : diff < 0 ? `<span class="down">▼ ${num(-diff)}</span>` : '<span class="muted">= same</span>';
      }
      return `
      <section class="panel lift">
        <div class="ex-head"><h2>${esc(name)}</h2>${trend}</div>
        <dl class="stats">
          <div><dt>Est. 1RM</dt><dd>${num(e1rm(top))}</dd></div>
          <div><dt>Best set</dt><dd>${fmtSet(top)}</dd></div>
          <div><dt>Heaviest</dt><dd>${num(heaviest)}</dd></div>
          <div><dt>Sessions</dt><dd>${hist.length}</dd></div>
        </dl>
        <p class="muted small">Recent top sets: ${bests.slice(0, 5).map(fmtSet).join(' ← ')}</p>
      </section>`;
    })
    .join('');
}

export function renderData(data: LogData, info: DataViewInfo): string {
  const n = finishedWorkouts(data).length;
  const legacy =
    info.legacyCount === null
      ? ''
      : `
    <section class="panel">
      <h2>Old Gym Log found</h2>
      <p class="muted small">The Artifact 2 Gym Log on this device has ${info.legacyCount} workout${info.legacyCount === 1 ? '' : 's'}. Bring them over. Nothing here gets overwritten, and the old app keeps its copy.</p>
      <div class="row"><button class="btn" data-action="import-legacy">Bring over my old log</button></div>
    </section>`;
  return `
    ${legacy}
    <section class="panel">
      <h2>Units</h2>
      <div class="row">
        ${(['lb', 'kg'] as const).map((u) => `<button class="btn ${data.unit === u ? '' : 'ghost'}" data-action="unit" data-unit="${u}">${u}</button>`).join('')}
      </div>
      <p class="muted small">Changes the label only; numbers are not converted.</p>
    </section>
    <section class="panel">
      <h2>Backup</h2>
      <p class="muted small">${n} finished workout${n === 1 ? '' : 's'} saved on this device${
        info.persisted ? ' (storage marked persistent)' : ''
      }. ${info.pending} change${info.pending === 1 ? '' : 's'} waiting to sync once accounts arrive.</p>
      <div class="row">
        <button class="btn" data-action="export">Export JSON</button>
        <label class="btn ghost">Import JSON<input type="file" accept="application/json,.json" data-action="import" hidden></label>
      </div>
      <p class="muted small">Import merges: workouts already here stay, and the newer copy of a workout wins.</p>
      <p class="muted small" id="import-msg" role="status"></p>
    </section>`;
}
