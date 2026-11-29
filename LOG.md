# Log

What I planned and what changed. Newest at the bottom. Task IDs match `PLAN.md`.

## 2026-11-15 · M0: Scaffold (Week 6 checkpoint)

**Decision:** Artifact 5 is the Artifact 2 gym log + Artifact 3 coach grown into a real full-stack app: accounts, offline-first sync, coach in the app, and gym friends. Solo.

**Why a new repo:** the Artifact 2 app is live and I use it, and its portfolio links should keep working. The new app imports its JSON export, so no data is lost moving over.

**Built:**
- PLAN.md (milestones M0–M4 in single-session tasks, with checkpoint dates), CLAUDE.md (session routine, layout, data-safety rules), this log, README.
- Vite + TypeScript skeleton, Vitest.
- `src/core/model.ts`: the Artifact 2 `validate()` ported to TypeScript, plus a v1 → v2 upgrade (adds `updatedAt` and `deleted` to each workout, for sync). `src/core/stats.ts`: Epley est. 1RM and best set.
- `supabase/migrations/0001_init.sql`: profiles, workouts, friendships, coach_reviews, all with RLS.
- GitHub Actions workflow that builds and deploys to Pages.

**Choices made:**
- Exercises stay as JSON inside each workout row instead of separate tables. Import stays a straight copy and sync is per-workout. The friends PR feed will need a SQL function to dig into the JSON, which is acceptable.
- Coach moves from `claude -p` to the Claude API (Haiku) in an edge function, since other users can't run my CLI. This costs real money, so it's capped at 1 review/user/week plus a console spend limit.

**Verification (M0):**
- `npm test`: 11/11 pass (v1 → v2 upgrade, bad-data rejection, the Artifact 3 sample export importing cleanly, Epley/best-set).
- `npm run build`: typecheck + build pass. `vite preview` serves the page with asset paths under `/trailhead/`.
- **Not verified yet:** the SQL migration. There's no Postgres or Supabase CLI on this machine, so it first runs for real in M2.1, and M2.5 tests the RLS policies as a second user.

**Next:** M0.6 (push + confirm Pages), then M1.1 IndexedDB store.

## 2026-11-15 · M0.6: Pushed and deployed

- Created the public repo `saeedesparza/trailhead`, turned on Pages (source: GitHub Actions), pushed.
- The first push was rejected: my `gh` token didn't have the `workflow` scope, which GitHub requires to push `.github/workflows/`. Fixed it with `gh auth refresh -s workflow`.
- **Verified:** Deploy run 43766872291 passed (build ran tests + typecheck; deploy succeeded). https://saeedesparza.github.io/trailhead/ returns 200 and serves the built assets. Portfolio card 05 links (repo, plan, log) all return 200.
- **Later:** GitHub warns that `actions/checkout@v4`, `setup-node@v4`, and `upload-artifact@v4` target the deprecated Node 20. They still run, but bump them when newer majors are out.

**M0 done.** Next: M1.1 IndexedDB store.

## 2026-11-28 · Schedule slip

No commits Nov 16–27. M1 was due Nov 22 and hadn't started. Re-dated M1–M3 in PLAN.md ("Schedule change") and cut the friends feed (M3.4) to Later, following the cut order already in Risks. Offline + sync stays the core.

## 2026-11-28 · M1.1: IndexedDB store

**Built:**
- `src/store/db.ts`: a `Store` class over three object stores: `workouts` (key `id`, tombstones included), `outbox` (key `workoutId`, holds the latest `updatedAt` waiting to sync), `meta` (unit). `save()` writes the workouts and their outbox entries in **one transaction**, so an edit can't be saved without being queued for sync. `ack()` (for M2) clears pushed entries, but only if the workout wasn't edited again mid-push.
- `src/core/log.ts`: pure edits (start, add/remove exercise, add/remove set, notes, finish, delete) that each return a new workout with a fresh `updatedAt`, plus the Artifact 2 queries (active, finished, history, names, all-time best) that skip tombstones.

**Changed from the plan:** the outbox is one row per *workout*, not one row per *edit*. Sync pushes whole workouts (LWW per workout), so ten edits to one workout only need one push. "Finish" on an empty workout now tombstones it (the old app removed it from the array).

**Verified:** `npm test` 33/33. New tests: edit chain with rising `updatedAt`, no mutation of inputs, bad-set rejection, spelling reuse, tombstones skipped by queries but kept in the store, reopen-and-reload, outbox coalescing, ack keeping a mid-push edit, the full sample export round-tripping through IndexedDB (`fake-indexeddb`).

## 2026-11-28 · M1.2–M1.4: Today, History, Lifts, import/export

**Built:**
- `src/ui/views.ts`: Today, History, Lifts, Data views ported from the Artifact 2 `app.js` as pure `LogData → HTML` functions. `src/main.ts` is the controller: edit in memory → render → save to IndexedDB through one ordered save queue. The UI never waits on storage, and a failed save shows a red banner instead of failing silently.
- Notes save as you type (debounced 400 ms, flushed before any other edit and when the tab is hidden).
- Asks for persistent storage (`navigator.storage.persist()`) so the browser is less likely to evict the log.
- **Import merges instead of replacing** (the old app replaced everything): workouts already here stay, and per id the newer `updatedAt` wins. It never creates a second in-progress workout. Export is v2 without tombstones.
- **"Bring over my old log":** the Artifact 2 app is on the same origin (`saeedesparza.github.io`), so its `trailhead.v1` localStorage is readable here. The Data tab offers a one-tap import when it finds it. This should make M1.6 one tap on my phone.

**Bug caught in review before commit:** the first draft's notes debounce could save a stale, unfinished copy of the workout *after* Finish was tapped, which would have un-finished it. Fixed by flushing pending notes before every edit and always saving the current copy by id.

**Verified:**
- `npm test` 33/33, `npm run build` passes (strict TS).
- **Real browser:** a Playwright script (Chromium, 390×844 phone viewport) against `vite preview`, 19/19 checks, 0 console errors: start → add exercise (lowercase name matched to "Bench Press") → sets with prefill → notes → **reload mid-workout, everything comes back** → remove set → finish → History; old Gym Log detected and brought over (9 workouts); two-tap delete; Lifts stats; "Last time" line and PR badge; IndexedDB has the tombstone and an outbox entry for every workout; export → import into a fresh browser profile gives the same history.
- `src/core/fixtures/v1-sample-export.json` is byte-identical to `trailhead-gym-log/coach/sample-export.json` (`cmp`), so the M1.4 import test runs against the old repo's file.
- **Not verified yet:** on my actual phone. That's M1.5/M1.6.

**Next:** M1.5 PWA (manifest, icons, service worker, airplane-mode test on my phone), then M1.6.
