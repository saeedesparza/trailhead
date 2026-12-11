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

## 2026-12-06 · Week 9 push: M1.5, M2 (accounts + sync), M3.1–M3.3 (coach)

Nothing had landed since Nov 28, and M1.5 (Dec 2) and M2 (Dec 6) hadn't started. Built them in one long session with Claude Code, plus the coach, so there's something real to show on Dec 7.

**Built**
- **M1.5 PWA.** `public/manifest.webmanifest`, icons drawn by `scripts/make-icons.mjs` (no image libraries), and a service worker generated at build time (`src/sw/template.js` + a Vite plugin) that precaches every built file under one content-hashed version. Same-origin requests are cache-first, so the app opens with no network. A new version waits for a "Reload" tap so an open workout is never swapped out mid-set.
- **M2 server** (`0002_sync.sql`): the key became `(user_id, id)` (old Gym Log ids are short timestamps and could collide between people); a server-set `synced_at` that devices pull by; `push_workouts()` does last-write-wins **on the server** and returns rows where the server copy won.
- **M2 client:** `src/core/sync.ts` (pure rules), `Store.applyRemote` (never overwrites an edit made during a sync), `src/sync/engine.ts` (push → ack exact versions → pull pages), `src/sync/account.ts` (session, which account owns the device's data, when to sync, status), `src/sync/supabase.ts` (the only file that talks to Supabase, lazy-loaded). Header sync pill; Account panel on the Data tab.
- **M3.1** `src/core/coach/{facts,check,run}.ts`, ported from Artifact 3. **M3.2** `supabase/functions/coach` (Claude Haiku 5.5, structured JSON output, checked, retry once, 1 per week, saved by the service role). **M3.3** Coach tab, with the last review cached for offline.
- **M3.6** `DEMO.md`.

**Changed from the plan, and why**
- **Email + password instead of email links.** Supabase's built-in email only delivers to project members, so gym friends would never get a link. Email confirmation is off for the same reason.
- **Pull by server time, not `updated_at`.** Pulling "rows with updated_at after my cursor" misses an edit made offline yesterday and pushed today (its updated_at is older than the cursor). `synced_at` is set by a trigger on every write.
- **The server enforces LWW.** A plain upsert would let a stale device overwrite a newer edit.
- **Facts take a timezone.** Artifact 3 ran on my laptop; the edge function runs in UTC, so a 9pm Seattle workout would have landed on the next day.
- **Sign out wipes the device.** Otherwise the next person to sign in on that browser would upload my workouts into their account.

**Bugs caught before they shipped**
1. Pull paging by `synced_at > last` dropped rows when many share a timestamp (a big upload): 1054 of 1203 arrived. Fixed with a `(synced_at, id)` keyset.
2. The service worker missed its own JS offline: module scripts are fetched in CORS mode and the `Vary` header made `cache.match` fail. Fixed with `ignoreVary` (safe: the cache is versioned).
3. The live project doesn't auto-grant new tables to the API roles, so everything was "permission denied". My PGlite stand-in had assumed the old default. Added `0003_grants.sql` (minimal: no DELETE on workouts, nothing for anon, reviews read-only for users) and made the stand-in match, so 19 local tests now fail without it.
4. First-time visitors were reloaded about a second in: the service worker's first `clients.claim()` fires `controllerchange`, which the update handler treated as "new version". Now it reloads only after a Reload tap.

**Verified**
- `npm test`: 69 pass. Migrations and RLS run on real Postgres (PGlite) with a Supabase auth stand-in; the sync engine runs two "devices" (fake-indexeddb) through those real migrations: offline then reconnect, both devices editing the same workout, an edit typed during a push, a laptop with a slow clock, 1203-workout paging, two accounts never mixing. The coach port gives the same facts/statuses as Artifact 3 on the sample export, plus timezone and retry-loop tests with fake model replies.
- `scripts/e2e-offline.mjs` (Chromium, phone viewport): 14/14. Chrome reports it installable; with the network cut **and the server stopped** it opens, logs a workout, survives reloads, and queues it for sync.
- **Live** (`src/sync/live.test.ts`, LIVE=1): 8/8 against the real project. Sign-up, the real sync engine phone → server → laptop, **M2.5**: a second account can't read, overwrite, insert as me, or delete; signed-out requests are refused; the coach function rejects signed-out calls and reaches the model step with a real workout.
- **Live browsers** (`scripts/e2e-live.mjs` against https://saeedesparza.github.io/trailhead/): 11/11. Sign up on the "phone" (pre-account workout uploads), sign in on the "laptop" and see it, go offline and log, reconnect, it appears on the laptop, a delete on the laptop disappears from the phone, sign out wipes the phone, signing back in restores it. Throwaway accounts are deleted after every run.
- **Not verified yet:** the coach end to end (waiting on the Anthropic API key), on my actual phone in airplane mode (M1.6), and real friends using it (M3.5).

**Known trade-off:** each sync re-reads the last 2 minutes before its cursor, to cover writes that commit out of order. After a big import that re-reads the import until the next workout moves the cursor past it. It's harmless and costs a few hundred KB at most.

## 2026-12-11 · M4.2–M4.4: banner bug, demo video, wrap-up

**Built**
- **M4.4 demo video.** `demo/record.mjs` uses Playwright to record a phone and a laptop against the live site with one throwaway account. It time-stamps each caption as it goes (`demo/trailhead-demo.srt`), uses ffmpeg to compose a 1920×1080 side-by-side video with the captions burned in, and fails if ffprobe says the result isn't 60–120 s. Result: `demo/trailhead-demo.mp4`, 84 s, about 1 MB.
- **M4.3** final portfolio card (in the portfolio repo).

**Bug caught by making the video (M4.2)**
- Every visitor, including first-timers, saw "A new version of Trailhead is ready. Reload" at the top of the app, and tapping Reload did nothing. Cause: `.update { display: flex }` beat the `hidden` attribute, because an author `display` rule overrides the browser's `[hidden]` style. The service worker logic was fine; the banner was never actually hidden. The Dec 6 e2e only checked that the page wasn't *reloaded*, not what was on screen. Fix: a global `[hidden] { display: none !important; }`. `scripts/e2e-offline.mjs` now checks the banner isn't visible on a first visit. That check fails without the fix and passes with it.
- Lesson: the recording showed me what the screen really looked like, which the assertions didn't. Watching the video caught a bug that 69 unit tests and two e2e scripts missed.

**Verified**
- `npm test` 69 pass (8 live tests skipped without LIVE=1), `npm run build` passes, `scripts/e2e-offline.mjs` 15/15 including the new check. Deploy run succeeded and the live CSS has the fix.
- The demo recording is itself a live end-to-end run. Sign up, phone → laptop sync, offline logging with a queued edit, reconnect and sync, and the delete tombstone reaching the other device all ran against the real Supabase project.

**Not done / not verified**
- M1.6 (a week of real gym use on my phone) and M3.5 (friends using it): nothing recorded in this log.
- The coach's model call end to end. The Coach tab and the function are deployed, but this session didn't confirm the Anthropic account has credits, so the video shows the tab and doesn't ask for a review.
- The demo's throwaway account (`trailhead-demo-…@example.com`) is left in Supabase unless the script is run with `SUPABASE_SECRET_KEY`.
