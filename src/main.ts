// App controller: holds the in-memory log, applies edits from src/core/log.ts,
// renders, and saves each changed workout to IndexedDB (which also queues it for sync).
// Accounts/sync (src/sync/account.ts) run beside it; nothing here waits on the network.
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
import { isNewer } from './core/sync';
import { Store } from './store/db';
import { Account, type AccountStatus, type SavedReview } from './sync/account';
import { backendConfigured } from './sync/supabase';
import { esc } from './ui/format';
import { renderCoach, renderData, renderHistory, renderLifts, renderToday, syncLabel, TABS, type Tab } from './ui/views';

const LEGACY_KEY = 'trailhead.v1'; // the Artifact 2 app's localStorage key (same origin on GitHub Pages)

const view = document.getElementById('view')!;
const banner = document.getElementById('banner')!;
const pill = document.getElementById('sync-status') as HTMLButtonElement;

const EMPTY: LogData = { version: 2, unit: 'lb', workouts: [] };
let data: LogData = EMPTY;
let store: Store | null = null;
let account: Account | null = null;
let tab: Tab = 'today';
let persisted: boolean | null = null;

const signedOutStatus: AccountStatus = {
  configured: backendConfigured,
  email: null,
  state: backendConfigured ? 'signed-out' : 'off',
  pending: 0,
  lastSync: null,
  error: null,
};
const accountStatus = (): AccountStatus => account?.current ?? signedOutStatus;
let authMsg: string | null = null;
let confirmSignOut = false; // second tap on Sign out with unsynced changes
const coach: { review: SavedReview | null; busy: boolean; message: string | null } = { review: null, busy: false, message: null };

// ---------- saving ----------

// Each save opens its IndexedDB transaction right away, in the same tick as the edit.
// IndexedDB runs readwrite transactions on the same stores in the order they were created,
// so saves still land in edit order, and nothing waits behind earlier bookkeeping.
// `saveChain` settles when every save so far has finished (used before a reload).
let saveChain: Promise<void> = Promise.resolve();

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function showError(msg: string): void {
  banner.textContent = msg;
  banner.hidden = false;
}

function persist(changed: Workout[]): void {
  if (!store || !changed.length) return;
  const s = store;
  const saved = s
    .save(changed)
    .then(async () => {
      account?.noteLocalEdit((await s.outbox()).length);
    })
    .catch((err: unknown) => {
      console.error(err);
      showError(`Couldn't save to this device (${errText(err)}). Export a backup from the Data tab.`);
    });
  saveChain = Promise.all([saveChain, saved]).then(() => undefined);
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

// While someone is typing in a field, background updates (sync, status) wait until they
// leave it, so a re-render never eats their cursor or half-typed password.
let renderDeferred = false;
const typing = (): boolean => {
  const el = document.activeElement;
  return !!el && view.contains(el) && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
};
function renderSoon(): void {
  if (typing()) renderDeferred = true;
  else render();
}
view.addEventListener('focusout', () => {
  setTimeout(() => {
    if (renderDeferred && !typing()) {
      renderDeferred = false;
      render();
    }
  }, 0);
});

function renderPill(): void {
  const label = syncLabel(accountStatus());
  pill.hidden = !label;
  if (label) {
    pill.textContent = label.text;
    pill.dataset.tone = label.tone;
  }
}

function render(): void {
  renderDeferred = false;
  view.innerHTML =
    tab === 'today'
      ? renderToday(data)
      : tab === 'history'
        ? renderHistory(data)
        : tab === 'lifts'
          ? renderLifts(data)
          : tab === 'coach'
            ? renderCoach({ account: accountStatus(), ...coach })
            : renderData(data, { legacyCount: legacyCount(), persisted, account: accountStatus(), authMsg });
  renderPill();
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
      store
        ?.setUnit(unit)
        .then(() => account?.noteUnitChange())
        .catch((err: unknown) => showError(`Couldn't save the unit: ${errText(err)}`));
      return;
    }
    case 'sync-now':
      void account?.requestSync();
      return;
    case 'sign-out':
      if (!account) return;
      void account.signOut(confirmSignOut).then(({ unsynced }) => {
        if (unsynced) {
          confirmSignOut = true;
          authMsg = `${unsynced} change${unsynced === 1 ? " hasn't" : "s haven't"} synced yet. Signing out now deletes ${unsynced === 1 ? 'it' : 'them'}. Tap Sign out twice more to do it anyway, or reconnect and sync first.`;
        } else {
          confirmSignOut = false;
          authMsg = 'Signed out. Your workouts are safe in your account.';
        }
        render();
      });
      return;
    case 'ask-coach':
      if (!account || coach.busy) return;
      coach.busy = true;
      coach.message = null;
      render();
      void account.askCoach().then((out) => {
        coach.busy = false;
        if (out.review) coach.review = out.review;
        coach.message = out.message;
        if (tab === 'coach') render();
      });
      return;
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
  if (form.dataset.action === 'auth') {
    if (!account) return;
    const fd = new FormData(form);
    const mode = (e as SubmitEvent).submitter?.getAttribute('value') === 'sign-up' ? 'sign-up' : 'sign-in';
    const email = String(fd.get('email') ?? '');
    const password = String(fd.get('password') ?? '');
    form.querySelectorAll('button').forEach((b) => (b.disabled = true));
    void (mode === 'sign-up' ? account.signUp(email, password) : account.signIn(email, password)).then((err) => {
      authMsg = err;
      (document.activeElement as HTMLElement | null)?.blur();
      render();
    });
    return;
  }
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
  if (tab !== 'data') authMsg = null;
  render();
  window.scrollTo(0, 0);
  if (tab === 'coach' && account) {
    void account.latestReview().then((r) => {
      if (r && r.id !== coach.review?.id) {
        coach.review = r;
        if (tab === 'coach') renderSoon();
      }
    });
  }
});

pill.addEventListener('click', () => {
  tab = 'data';
  render();
  window.scrollTo(0, 0);
});

// ---------- boot ----------

function startAccount(s: Store): void {
  account = new Account(s, {
    applied(ws) {
      // Synced from another device. Only take what's newer than memory (an unsaved edit here wins).
      let changed = false;
      for (const w of ws) {
        if (isNewer(w, data.workouts.find((x) => x.id === w.id))) {
          data = upsert(data, w);
          changed = true;
        }
      }
      if (changed) renderSoon();
    },
    unit(u) {
      data = { ...data, unit: u };
      renderSoon();
    },
    status() {
      renderPill();
      if (tab === 'data' || tab === 'coach') renderSoon();
    },
    cleared() {
      data = EMPTY;
      coach.review = null;
      coach.message = null;
      render();
    },
  });
  void account.init().then(async () => {
    coach.review = await account!.cachedReview();
  });
}

// ---------- installable / offline (M1.5) ----------

function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const prompt = document.getElementById('update')!;
  // Reload only when the person tapped "Reload". The first install also fires controllerchange
  // (clients.claim), and reloading then would yank a first-time visitor mid-sign-up.
  let updateRequested = false;
  document.getElementById('update-reload')!.addEventListener('click', () => {
    updateRequested = true;
    flushNotes();
    void navigator.serviceWorker.getRegistration().then((reg) => reg?.waiting?.postMessage('SKIP_WAITING'));
  });
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!updateRequested || reloading) return;
    reloading = true;
    // Let any pending save finish before the page goes away.
    void saveChain.finally(() => window.location.reload());
  });
  navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL })
    .then((reg) => {
      const offer = (): void => {
        if (reg.waiting && navigator.serviceWorker.controller) prompt.hidden = false;
      };
      offer();
      reg.addEventListener('updatefound', () => reg.installing?.addEventListener('statechange', offer));
      // Check for a new version whenever the app comes back to the foreground.
      document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void reg.update().catch(() => {}));
    })
    .catch((err: unknown) => console.warn('service worker registration failed', err));
}

async function boot(): Promise<void> {
  registerServiceWorker();
  try {
    store = await Store.open();
    data = await store.load();
  } catch (err) {
    console.error(err);
    store = null;
    showError("This browser won't let Trailhead save data (private mode?). You can log, but it's gone when you close the tab.");
  }
  render();
  if (store) startAccount(store);
  // Ask the browser not to evict our data under storage pressure.
  try {
    if (navigator.storage?.persist) persisted = (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch {
    persisted = null;
  }
}

void boot();
