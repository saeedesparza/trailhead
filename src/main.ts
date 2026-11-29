// App controller: holds the in-memory log, applies edits from src/core/log.ts,
// renders, and saves each changed workout to IndexedDB (which also queues it for sync).
import './styles.css';
import {
  activeWorkout,
  addExercise,
  addSet,
  deleteWorkout,
  exerciseNames,
  finishWorkout,
  finishedWorkouts,
  mergeImport,
  removeExercise,
  removeSet,
  setNotes,
  startWorkout,
  toExport,
  upsert,
} from './core/log';
import { parseLogData, type LogData, type Unit, type Workout } from './core/model';
import { Store } from './store/db';
import { esc } from './ui/format';
import { renderData, renderHistory, renderLifts, renderToday, TABS, type Tab } from './ui/views';

const LEGACY_KEY = 'trailhead.v1'; // the Artifact 2 app's localStorage key (same origin on GitHub Pages)

const view = document.getElementById('view')!;
const banner = document.getElementById('banner')!;

let data: LogData = { version: 2, unit: 'lb', workouts: [] };
let store: Store | null = null;
let tab: Tab = 'today';
let pending = 0;
let persisted: boolean | null = null;

// ---------- saving ----------

// Saves run one after another, in the order the edits happened.
let saveChain: Promise<void> = Promise.resolve();

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function showError(msg: string): void {
  banner.textContent = msg;
  banner.hidden = false;
}

function persist(changed: Workout[]): void {
  if (!store || !changed.length) return;
  const s = store;
  saveChain = saveChain
    .then(() => s.save(changed))
    .then(async () => {
      pending = (await s.outbox()).length;
    })
    .catch((err: unknown) => {
      console.error(err);
      showError(`Couldn't save to this device (${errText(err)}). Export a backup from the Data tab.`);
    });
}

/** Apply edited workouts: update memory, re-render, save. */
function apply(...changed: (Workout | null)[]): void {
  const ws = changed.filter((w): w is Workout => w !== null);
  if (!ws.length) return;
  flushNotes(); // so a pending notes save can't land after this edit
  for (const w of ws) data = upsert(data, w);
  render();
  persist(ws);
}

// ---------- rendering ----------

function legacyCount(): number | null {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    return parseLogData(JSON.parse(raw)).workouts.filter((w) => w.finished).length;
  } catch {
    return null;
  }
}

function render(): void {
  view.innerHTML =
    tab === 'today'
      ? renderToday(data)
      : tab === 'history'
        ? renderHistory(data)
        : tab === 'lifts'
          ? renderLifts(data)
          : renderData(data, { legacyCount: legacyCount(), persisted, pending });
  document.getElementById('exercise-names')!.innerHTML = exerciseNames(data)
    .map((n) => `<option value="${esc(n)}">`)
    .join('');
  document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
}

// ---------- notes ----------

// Notes save as you type with no re-render (so the cursor stays put). Debounced so
// typing a sentence is one outbox write, not forty.
let notesTimer: ReturnType<typeof setTimeout> | undefined;
let notesId: string | null = null;

function flushNotes(): void {
  if (notesTimer === undefined) return;
  clearTimeout(notesTimer);
  notesTimer = undefined;
  // Save the CURRENT copy of that workout (it may have been edited since).
  const w = data.workouts.find((x) => x.id === notesId);
  if (w) persist([w]);
}

view.addEventListener('input', (e) => {
  const t = e.target as HTMLTextAreaElement;
  if (t.dataset.field !== 'notes') return;
  const w = activeWorkout(data);
  if (!w) return;
  data = upsert(data, setNotes(w, t.value));
  notesId = w.id;
  clearTimeout(notesTimer);
  notesTimer = setTimeout(flushNotes, 400);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushNotes();
});

// ---------- actions ----------

// Destructive buttons need two taps: the first arms it, a second within 3s confirms.
function confirmed(btn: HTMLButtonElement): boolean {
  if (!btn.hasAttribute('data-confirm') || btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  btn.dataset.label = btn.textContent ?? '';
  btn.textContent = 'Tap again';
  btn.classList.add('armed');
  setTimeout(() => {
    if (!btn.isConnected) return;
    delete btn.dataset.armed;
    btn.textContent = btn.dataset.label ?? '';
    btn.classList.remove('armed');
  }, 3000);
  return false;
}

function importLog(incoming: LogData): number {
  flushNotes();
  const { data: merged, changed } = mergeImport(data, incoming);
  data = merged;
  render();
  persist(changed);
  return changed.length;
}

function exportData(): void {
  const blob = new Blob([JSON.stringify(toExport(data), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `trailhead-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const importMsg = (text: string): void => {
  const el = document.getElementById('import-msg');
  if (el) el.textContent = text;
};

view.addEventListener('click', (e) => {
  const btn = (e.target as Element).closest<HTMLButtonElement>('button[data-action]');
  if (!btn || !confirmed(btn)) return;
  const w = activeWorkout(data);
  const ex = Number(btn.dataset.ex);

  switch (btn.dataset.action) {
    case 'start':
      if (!w) apply(startWorkout());
      return;
    case 'finish': {
      if (!w) return;
      flushNotes();
      const done = finishWorkout(activeWorkout(data) ?? w);
      if (done.finished) tab = 'history';
      apply(done);
      return;
    }
    case 'discard':
      if (w) apply(deleteWorkout(w));
      return;
    case 'remove-exercise':
      if (w) apply(removeExercise(w, ex));
      return;
    case 'remove-set':
      if (w) apply(removeSet(w, ex, Number(btn.dataset.set)));
      return;
    case 'delete-workout': {
      const target = data.workouts.find((x) => x.id === btn.dataset.id);
      if (target) apply(deleteWorkout(target));
      return;
    }
    case 'unit': {
      const unit: Unit = btn.dataset.unit === 'kg' ? 'kg' : 'lb';
      data = { ...data, unit };
      render();
      store?.setUnit(unit).catch((err: unknown) => showError(`Couldn't save the unit: ${errText(err)}`));
      return;
    }
    case 'export':
      exportData();
      return;
    case 'import-legacy':
      try {
        const n = importLog(parseLogData(JSON.parse(localStorage.getItem(LEGACY_KEY) ?? 'null')));
        importMsg(`Brought over ${n} workout${n === 1 ? '' : 's'} from the old Gym Log.`);
      } catch (err) {
        showError(`Couldn't read the old Gym Log: ${errText(err)}`);
      }
      return;
  }
});

view.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const w = activeWorkout(data);
  if (!w) return;
  const fd = new FormData(form);
  if (form.dataset.action === 'add-set') {
    apply(addSet(w, Number(form.dataset.ex), Number(fd.get('w')), Number(fd.get('r'))));
  } else if (form.dataset.action === 'add-exercise') {
    apply(addExercise(data, w, String(fd.get('name') ?? '')));
  }
});

view.addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  if (input.dataset.action !== 'import') return;
  const file = input.files?.[0];
  if (!file) return;
  file
    .text()
    .then((text) => {
      const n = importLog(parseLogData(JSON.parse(text)));
      importMsg(`Imported ${n} new or newer workout${n === 1 ? '' : 's'}. ${finishedWorkouts(data).length} finished in total.`);
    })
    .catch((err: unknown) => {
      importMsg(`Import failed: ${errText(err)}. Your current data was not changed.`);
    });
});

document.querySelector('.tabs')!.addEventListener('click', (e) => {
  const b = (e.target as Element).closest<HTMLButtonElement>('button[data-tab]');
  const next = b?.dataset.tab as Tab | undefined;
  if (!next || !TABS.includes(next)) return;
  tab = next;
  render();
  window.scrollTo(0, 0);
});

// ---------- boot ----------

async function boot(): Promise<void> {
  try {
    store = await Store.open();
    data = await store.load();
    pending = (await store.outbox()).length;
  } catch (err) {
    console.error(err);
    store = null;
    showError("This browser won't let Trailhead save data (private mode?). You can log, but it's gone when you close the tab.");
  }
  render();
  // Ask the browser not to evict our data under storage pressure.
  try {
    if (navigator.storage?.persist) persisted = (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch {
    persisted = null;
  }
}

void boot();
