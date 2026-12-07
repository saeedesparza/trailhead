// Views: LogData in, HTML string out. No state, no side effects.
// Ported from the Artifact 2 app.js render functions.

import { activeWorkout, allTimeBest, exerciseNames, finishedWorkouts, historyFor } from '../core/log';
import type { Status } from '../core/coach/facts';
import type { LogData, SetEntry } from '../core/model';
import { bestSet, e1rm } from '../core/stats';
import type { AccountStatus, SavedReview } from '../sync/account';
import { esc, fmtDate, fmtSet, num } from './format';

export type Tab = 'today' | 'history' | 'lifts' | 'coach' | 'data';
export const TABS: readonly Tab[] = ['today', 'history', 'lifts', 'coach', 'data'];

export interface DataViewInfo {
  legacyCount: number | null; // workouts found in the old Gym Log on this device, or null if none
  persisted: boolean | null; // navigator.storage.persisted(), null if unknown
  account: AccountStatus;
  authMsg: string | null; // last sign-in / sign-up / sign-out message
}

export interface CoachViewInfo {
  account: AccountStatus;
  review: SavedReview | null;
  busy: boolean;
  message: string | null;
}

const ago = (iso: string | null): string => {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return fmtDate(iso);
};

/** Header pill text, or null to hide it. */
export function syncLabel(a: AccountStatus): { text: string; tone: 'ok' | 'wait' | 'bad' } | null {
  switch (a.state) {
    case 'off':
    case 'signed-out':
      return null;
    case 'syncing':
      return { text: 'Syncing…', tone: 'wait' };
    case 'offline':
      return { text: a.pending ? `Offline · ${a.pending} queued` : 'Offline', tone: 'wait' };
    case 'error':
      return { text: 'Sync problem', tone: 'bad' };
    case 'idle':
      return a.pending ? { text: `${a.pending} to sync`, tone: 'wait' } : { text: 'Synced', tone: 'ok' };
  }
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

function renderAccount(a: AccountStatus, msg: string | null): string {
  const note = msg ? `<p class="muted small" role="status">${esc(msg)}</p>` : '';
  if (!a.configured) {
    return `
    <section class="panel">
      <h2>Account</h2>
      <p class="muted small">Accounts aren't set up in this build. Everything stays on this device.</p>
    </section>`;
  }
  if (a.email && a.state !== 'signed-out') {
    const state =
      a.state === 'error'
        ? `<span class="down">Sync problem:</span> ${esc(a.error ?? 'unknown')}`
        : a.state === 'offline'
          ? 'Offline. Changes are saved here and sync when you reconnect.'
          : a.state === 'syncing'
            ? 'Syncing…'
            : `Last synced ${esc(ago(a.lastSync))}.`;
    return `
    <section class="panel">
      <h2>Account</h2>
      <p class="small">Signed in as <strong>${esc(a.email)}</strong></p>
      <p class="muted small">${state} ${a.pending} change${a.pending === 1 ? '' : 's'} waiting.</p>
      <div class="row">
        <button class="btn" data-action="sync-now">Sync now</button>
        <button class="btn ghost" data-action="sign-out" data-confirm>Sign out</button>
      </div>
      <p class="muted small">Signing out removes your workouts from this device. They stay in your account.</p>
      ${note}
    </section>`;
  }
  return `
    <section class="panel">
      <h2>Account</h2>
      <p class="muted small">Optional. Sign in to back up your log, use it on more than one device, and get the weekly coach. Without an account everything stays on this device.</p>
      <form class="auth" data-action="auth">
        <input name="email" type="email" autocomplete="email" placeholder="Email" required>
        <input name="password" type="password" autocomplete="current-password" placeholder="Password (8+ characters)" minlength="8" required>
        <div class="row">
          <button class="btn" name="mode" value="sign-in">Sign in</button>
          <button class="btn ghost" name="mode" value="sign-up">Create account</button>
        </div>
      </form>
      <p class="muted small">Workouts already on this device are added to your account when you sign in.</p>
      ${note}
    </section>`;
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
    ${renderAccount(info.account, info.authMsg)}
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
      <p class="muted small">${n} finished workout${n === 1 ? '' : 's'} saved on this device${info.persisted ? ' (storage marked persistent)' : ''}.</p>
      <div class="row">
        <button class="btn" data-action="export">Export JSON</button>
        <label class="btn ghost">Import JSON<input type="file" accept="application/json,.json" data-action="import" hidden></label>
      </div>
      <p class="muted small">Import merges: workouts already here stay, and the newer copy of a workout wins.</p>
      <p class="muted small" id="import-msg" role="status"></p>
    </section>`;
}

const STATUS_LABEL: Record<Status, string> = {
  new: 'new',
  pr: 'PR this week',
  progressing: 'progressing',
  stalled: 'stalled',
  down: 'down',
};

export function renderCoach(info: CoachViewInfo): string {
  const { account: a, review: saved, busy, message } = info;
  const msg = message ? `<p class="panel small" role="status">${esc(message)}</p>` : '';

  if (!a.configured || a.state === 'signed-out' || !a.email) {
    return `
    <section class="panel center">
      <h2>Weekly coach</h2>
      <p class="muted">Once a week, the coach reads your last 7 days and sets a target for the next session of each lift.</p>
      <p class="muted small">${a.configured ? 'It runs on the server, so it needs an account. Sign in on the Data tab.' : "Accounts aren't set up in this build."}</p>
    </section>`;
  }

  const button = `<button class="btn big" data-action="ask-coach" ${busy ? 'disabled' : ''}>${busy ? 'Coach is reading your week…' : "Get this week's review"}</button>`;
  if (!saved) {
    return `
    <section class="panel center">
      <h2>Weekly coach</h2>
      <p class="muted">Reads your last 7 days and sets a target for the next session of each lift. One review a week.</p>
      <div class="row">${button}</div>
    </section>
    ${msg}`;
  }

  const { facts, review, model, attempts } = saved.review;
  const u = facts.unit;
  const notes = new Map(review.lifts.map((l) => [l.name.trim().toLowerCase(), l] as const));
  const lifts = facts.lifts
    .map((f) => {
      const r = notes.get(f.name.trim().toLowerCase());
      return `
      <section class="panel lift">
        <div class="ex-head"><h2>${esc(f.name)}</h2><span class="tag tag--${f.status}">${STATUS_LABEL[f.status]}</span></div>
        <dl class="stats">
          <div><dt>Sessions</dt><dd>${f.sessionsThisWeek}</dd></div>
          <div><dt>Top set</dt><dd>${num(f.lastTopSet.weight)}×${f.lastTopSet.reps}</dd></div>
          <div><dt>Est. 1RM</dt><dd>${num(f.lastTopE1rm)}</dd></div>
          <div><dt>Best ever</dt><dd>${num(f.bestEverE1rm)}</dd></div>
        </dl>
        ${r ? `<p class="target"><span class="eyebrow">Next time</span> <strong>${num(r.target.weight)} ${u} × ${r.target.reps}</strong></p><p class="muted">${esc(r.note)}</p>` : ''}
      </section>`;
    })
    .join('');

  return `
    <p class="eyebrow">Week of ${esc(fmtDate(facts.weekStart + 'T12:00:00'))} – ${esc(fmtDate(facts.weekEnd + 'T12:00:00'))}</p>
    <section class="panel">
      <p class="muted small">${facts.workoutsThisWeek} workout${facts.workoutsThisWeek === 1 ? '' : 's'} · ${facts.setsThisWeek} sets · ${num(facts.volumeThisWeek)} ${u} volume</p>
      <p class="summary">${esc(review.summary)}</p>
    </section>
    ${lifts}
    <p class="muted small fineprint">Numbers and statuses are computed by code. The summary, notes and targets are written by Claude (${esc(model)}, ${attempts} attempt${attempts === 1 ? '' : 's'}) and checked by code: no invented lifts, no target above the safe ceiling, no number that isn't in your data.</p>
    ${msg}
    <div class="row">${button}</div>`;
}
