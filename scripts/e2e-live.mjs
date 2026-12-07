#!/usr/bin/env node
// M2 "done means", in real browsers against the deployed site and the real Supabase project:
// log offline on the phone, reconnect, and the workout shows up on the laptop.
// Uses a throwaway account and deletes it at the end (needs SUPABASE_SECRET_KEY + .env).
// Usage: SUPABASE_SECRET_KEY=... node scripts/e2e-live.mjs [url]

import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright';

const SITE = process.argv[2] ?? 'https://saeedesparza.github.io/trailhead/';
const env = Object.fromEntries(
  readFileSync(new URL('../.env', import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const admin = createClient(env.VITE_SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });

let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
};

const email = `trailhead-e2e-${Date.now().toString(36)}@example.com`;
const password = 'e2e-password-123';
const browser = await chromium.launch();
const errors = [];

async function device(name) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(SITE);
  await page.waitForSelector('button[data-action="start"]');
  return { ctx, page };
}

async function signIn(page, mode) {
  await page.click('.tabs button[data-tab="data"]');
  await page.fill('form[data-action="auth"] input[name="email"]', email);
  await page.fill('form[data-action="auth"] input[name="password"]', password);
  await page.click(`form[data-action="auth"] button[value="${mode}"]`);
  await page.waitForSelector('button[data-action="sign-out"]', { timeout: 15000 });
  if (!(await page.locator('#view').innerText()).includes(email)) throw new Error('signed in, but not as the test account');
}

async function logWorkout(page, name, w) {
  await page.click('.tabs button[data-tab="today"]');
  await page.click('button[data-action="start"]');
  await page.fill('form[data-action="add-exercise"] input[name="name"]', name);
  await page.click('form[data-action="add-exercise"] button');
  await page.fill('form[data-action="add-set"] input[name="w"]', String(w));
  await page.fill('form[data-action="add-set"] input[name="r"]', '5');
  await page.click('form[data-action="add-set"] button');
  await page.click('button[data-action="finish"]');
  await page.waitForSelector('details.panel');
}

const pillText = (page) => page.locator('#sync-status').textContent();
const waitPill = (page, re, timeout = 15000) =>
  page.waitForFunction((src) => new RegExp(src).test(document.getElementById('sync-status')?.textContent ?? ''), re.source, { timeout });

try {
  const phone = await device('phone');
  check(await phone.page.locator('text=Accounts aren').count() === 0, 'deployed build has accounts turned on');

  // Local-only data from before signing up should be uploaded on first sign-in (M2.4).
  await logWorkout(phone.page, 'Squat', 225);
  await signIn(phone.page, 'sign-up');
  check(true, 'signed up on the phone (no email confirmation step)');
  await waitPill(phone.page, /^Synced$/);
  check(true, `phone uploads its pre-account workout: pill says "${await pillText(phone.page)}"`);

  const laptop = await device('laptop');
  await signIn(laptop.page, 'sign-in');
  await laptop.page.click('.tabs button[data-tab="history"]');
  await laptop.page.waitForSelector('details.panel', { timeout: 15000 });
  check((await laptop.page.locator('details.panel').count()) === 1, 'laptop signs in and sees the Squat workout');

  // ---- offline on the phone ----
  await phone.ctx.setOffline(true);
  await phone.page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await logWorkout(phone.page, 'Bench Press', 185);
  await waitPill(phone.page, /Offline/);
  check(true, `phone logs offline: pill says "${await pillText(phone.page)}"`);

  await phone.ctx.setOffline(false);
  await phone.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await waitPill(phone.page, /^Synced$/);
  check(true, 'phone reconnects and syncs');

  await laptop.page.click('.tabs button[data-tab="data"]');
  await laptop.page.click('button[data-action="sync-now"]');
  await laptop.page.click('.tabs button[data-tab="history"]');
  await laptop.page.waitForFunction(() => document.querySelectorAll('details.panel').length === 2, null, { timeout: 15000 });
  check(true, 'the offline Bench Press workout shows up on the laptop (M2 done-means)');

  // ---- delete on the laptop → gone on the phone ----
  await laptop.page.locator('details.panel').first().click();
  const del = laptop.page.locator('button[data-action="delete-workout"]').first();
  await del.click();
  await del.click(); // two-tap confirm
  await laptop.page.waitForFunction(() => document.querySelectorAll('details.panel').length === 1);
  await laptop.page.waitForTimeout(2500); // the sync after an edit is debounced 1.5s
  await phone.page.click('.tabs button[data-tab="data"]');
  await phone.page.click('button[data-action="sync-now"]');
  await phone.page.click('.tabs button[data-tab="history"]');
  await phone.page.waitForFunction(() => document.querySelectorAll('details.panel').length === 1, null, { timeout: 15000 });
  check(true, 'a delete on the laptop removes it on the phone (tombstone synced)');

  // ---- sign out wipes the device, data stays in the account ----
  await phone.page.click('.tabs button[data-tab="data"]');
  const out = phone.page.locator('button[data-action="sign-out"]');
  await out.click();
  await out.click();
  await phone.page.waitForSelector('text=Signed out', { timeout: 15000 });
  await phone.page.click('.tabs button[data-tab="history"]');
  check((await phone.page.locator('details.panel').count()) === 0, 'sign out removes the workouts from the phone');
  await signIn(phone.page, 'sign-in');
  await phone.page.click('.tabs button[data-tab="history"]');
  await phone.page.waitForSelector('details.panel', { timeout: 15000 });
  check((await phone.page.locator('details.panel').count()) === 1, 'signing back in brings them back from the account');

  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
} catch (err) {
  failures++;
  console.log('FAIL ', err.message.split('\n')[0]);
  for (const pg of browser.contexts().flatMap((c) => c.pages())) {
    console.log('--- screen:', (await pg.locator('#view').innerText().catch(() => '?')).slice(0, 300).replace(/\n+/g, ' | '));
  }
} finally {
  await browser.close();
  const { data } = await admin.auth.admin.listUsers();
  for (const u of data?.users ?? []) if (u.email === email || /^trailhead-(dbg|e2e|livecheck)-/.test(u.email ?? '')) await admin.auth.admin.deleteUser(u.id);
  console.log(`(throwaway account ${email} deleted)`);
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
