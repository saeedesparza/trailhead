#!/usr/bin/env node
// M1.5 check in a real browser: the built app is installable, and after one online visit it
// opens and logs a whole workout with NO network and NO server.
// Usage: npm run build && node scripts/e2e-offline.mjs

import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const PORT = 4179;
const URL = `http://localhost:${PORT}/trailhead/`;
let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
};

function startServer() {
  const proc = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve) => {
    proc.stdout.on('data', (d) => String(d).includes(String(PORT)) && resolve(proc));
  });
}

// Wait for a save to land in IndexedDB (a few ms). These tests are about surviving an
// offline reload, not about racing IndexedDB's commit. `test` is a JS expression over `w`.
async function saved(test) {
  await page.waitForFunction(
    (src) =>
      new Promise((resolve) => {
        const pred = new Function('w', `return ${src}`);
        const r = indexedDB.open('trailhead');
        r.onsuccess = () => {
          const g = r.result.transaction('workouts').objectStore('workouts').getAll();
          g.onsuccess = () => resolve(g.result.some((w) => pred(w)));
        };
      }),
    test,
  );
}

const server = await startServer();
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

try {
  // ---- first visit, online ----
  await page.goto(URL);
  await page.waitForSelector('button[data-action="start"]');
  await page.evaluate(() => navigator.serviceWorker.ready);
  // The first install claims the page (controllerchange). That must NOT reload it.
  await page.evaluate(() => (window.__marker = 'still-here'));
  await page.waitForTimeout(1500);
  check((await page.evaluate(() => window.__marker)) === 'still-here', 'first visit is not reloaded when the service worker takes over');
  check(await page.evaluate(() => !!navigator.serviceWorker.controller), 'service worker controls the page');
  check(!(await page.locator('#update').isVisible()), 'first visit does not show the "new version" prompt');

  const cdp = await context.newCDPSession(page);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  check(installabilityErrors.length === 0, `Chrome says it's installable${installabilityErrors.length ? ': ' + JSON.stringify(installabilityErrors) : ''}`);
  const manifest = await cdp.send('Page.getAppManifest');
  check(manifest.errors.length === 0 && /"display":\s*"standalone"/.test(manifest.data ?? ''), 'manifest parses, display: standalone');

  const cached = await page.evaluate(async () => {
    const keys = await caches.keys();
    const c = await caches.open(keys.find((k) => k.startsWith('trailhead-app-')));
    return (await c.keys()).map((r) => new URL(r.url).pathname);
  });
  check(cached.includes('/trailhead/') && cached.some((p) => p.endsWith('.js')) && cached.includes('/trailhead/manifest.webmanifest'), `precached ${cached.length} files incl. shell, JS, manifest`);

  // ---- no network, no server ----
  server.kill();
  await context.setOffline(true);
  await page.reload();
  await page.waitForSelector('button[data-action="start"]', { timeout: 5000 });
  check(true, 'opens offline with the server stopped');

  await page.click('button[data-action="start"]');
  await page.fill('form[data-action="add-exercise"] input[name="name"]', 'Squat');
  await page.click('form[data-action="add-exercise"] button');
  await page.fill('form[data-action="add-set"] input[name="w"]', '225');
  await page.fill('form[data-action="add-set"] input[name="r"]', '5');
  await page.click('form[data-action="add-set"] button');
  await page.click('form[data-action="add-set"] button'); // second set, prefilled
  check((await page.locator('.sets li').count()) === 2, 'logged 2 sets offline');
  await saved('w.exercises[0]?.sets.length === 2');

  await page.reload(); // mid-workout, offline
  await page.waitForSelector('.sets li');
  const afterReload = await page.locator('.sets li').count();
  check(afterReload === 2, `reload mid-workout offline: sets still there (${afterReload})`);

  await page.click('button[data-action="finish"]');
  await page.waitForSelector('details.panel');
  await saved('w.finished === true');
  await page.reload();
  await page.click('.tabs button[data-tab="history"]');
  check((await page.locator('details.panel').count()) === 1, 'finished workout is in History after an offline reload');

  await page.click('.tabs button[data-tab="lifts"]');
  check((await page.locator('.lift h2').first().textContent()) === 'Squat', 'Lifts tab works offline');

  await page.click('.tabs button[data-tab="coach"]');
  check(await page.locator('text=Weekly coach').isVisible(), 'Coach tab renders (explains it needs an account)');

  await page.click('.tabs button[data-tab="data"]');
  check(await page.locator('h2', { hasText: 'Account' }).isVisible(), 'Data tab shows the Account panel');

  const queued = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const r = indexedDB.open('trailhead');
        r.onsuccess = () => {
          const g = r.result.transaction('outbox').objectStore('outbox').getAll();
          g.onsuccess = () => resolve(g.result.length);
        };
      }),
  );
  check(queued === 1, 'the offline workout is queued in the outbox for sync');

  const real = errors.filter((e) => !/fonts\.(googleapis|gstatic)|ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(e));
  check(real.length === 0, `no app errors in the console${real.length ? ': ' + real.join(' | ') : ''}`);
} finally {
  await browser.close();
  server.kill();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
