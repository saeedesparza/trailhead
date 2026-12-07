# Show and tell: Trailhead (Mon Dec 7), about 4 minutes

**Setup before class:** phone signed in with the app installed (Add to Home Screen), laptop signed in at https://saeedesparza.github.io/trailhead/ on the projector, both showing History. Get this week's coach review the night before (one per week), so it's already on the Coach tab.

1. **What it is (20s).** My Artifact 2 gym log and Artifact 3 coach, rebuilt as a real app: accounts, works with no signal, syncs, and the coach runs on the server instead of my terminal.
2. **The gym basement (60s).** Put the phone in airplane mode. Open the app from the home screen: it opens with no network. Log a set. The header says **Offline · 1 queued**. Reload: the set is still there.
3. **Sync (40s).** Airplane mode off. The pill goes **Syncing… → Synced**. On the laptop, tap the pill → Sync now: the set is there.
4. **Conflicts (30s).** "If both devices edit the same workout offline, the newer edit wins, and the *server* enforces it, so a phone with old data can't overwrite a newer edit." Delete a workout on the laptop and it disappears from the phone.
5. **Coach (50s).** Coach tab: this week's review. "Code computes every number and status. Claude only writes the words and picks targets, and code checks the reply before it's saved: no invented lifts, no target above a safe ceiling, no number that isn't in my data. If it fails twice, nothing is saved."
6. **What I learned (40s).**
   - Planning in single-session tasks is what got me unstuck after two dead weeks: each one could be finished and checked in one sitting.
   - Testing against a real Postgres caught a paging bug that would have silently lost workouts.
   - The live project still found a bug the local tests couldn't (table grants), so "works on my machine" really isn't done.
   - Cut early: the friends feed was first on my cut list, and cutting it is why the core works.

**If something breaks:** the app works fully offline and signed out, so steps 2 and 5 (cached review) still demo without Wi-Fi.
