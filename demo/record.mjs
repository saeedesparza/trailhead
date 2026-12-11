#!/usr/bin/env node
// Artifact 5 demo video, made from code (no hand editing).
// 1. Playwright drives two browsers against the LIVE site: a phone (left) and a laptop (right),
//    signed into the same throwaway account. Each records a video.
// 2. Every caption is time-stamped while the script runs and written to demo/trailhead-demo.srt.
// 3. ffmpeg puts the two recordings side by side on a 1920x1080 canvas and burns in the captions
//    (drawn as PNGs by the browser, since Homebrew's ffmpeg has no text filters).
// 4. ffprobe checks the result is 60-120 s (the assignment's hard limit).
//
// Usage: node demo/record.mjs [site-url]
//   Optional: SUPABASE_SECRET_KEY=... deletes the throwaway account afterwards.
// Needs: ffmpeg + ffprobe on PATH, `npx playwright install chromium`, and .env (Supabase URL + anon key).

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const SITE = process.argv[2] ?? 'https://saeedesparza.github.io/trailhead/';
const DIR = dirname(fileURLToPath(import.meta.url));
const RAW = join(DIR, 'raw');
const OUT = join(DIR, 'trailhead-demo.mp4');
const SRT = join(DIR, 'trailhead-demo.srt');
const H = 860; // recording height for both devices
const PHONE = { width: 414, height: H };
const LAPTOP = { width: 1100, height: H };

rmSync(RAW, { recursive: true, force: true });
mkdirSync(RAW, { recursive: true });

const email = `trailhead-demo-${Date.now().toString(36)}@example.com`;
const password = 'demo-password-123';

// ---------- captions ----------
let t0 = 0;
const captions = [];
const now = () => (Date.now() - t0) / 1000;
const pause = (s) => new Promise((r) => setTimeout(r, s * 1000));
function caption(text) {
  const t = now();
  if (captions.length) captions.at(-1).end = t;
  captions.push({ start: t, end: null, text });
  console.log(`[${t.toFixed(1).padStart(5)}s] ${text}`);
}

// ---------- devices ----------
const browser = await chromium.launch({ slowMo: 120 });
async function device(viewport, isMobile) {
  const ctx = await browser.newContext({
    viewport,
    isMobile,
    hasTouch: isMobile,
    recordVideo: { dir: RAW, size: viewport },
  });
  const page = await ctx.newPage();
  return { ctx, page };
}
const phone = await device(PHONE, true);
const laptop = await device(LAPTOP, false);
t0 = Date.now();

const tab = (page, name) => page.click(`.tabs button[data-tab="${name}"]`);
const pill = (page, re, timeout = 20000) =>
  page.waitForFunction((src) => new RegExp(src).test(document.getElementById('sync-status')?.textContent ?? ''), re.source, { timeout });
async function type(page, selector, text) {
  await page.click(selector);
  await page.fill(selector, '');
  await page.type(selector, text, { delay: 60 });
}
async function signIn(page, mode) {
  await tab(page, 'data');
  await pause(1);
  await type(page, 'form[data-action="auth"] input[name="email"]', email);
  await type(page, 'form[data-action="auth"] input[name="password"]', password);
  await page.click(`form[data-action="auth"] button[value="${mode}"]`);
  await page.waitForSelector('button[data-action="sign-out"]', { timeout: 20000 });
}
async function logSet(page, exercise, weight, reps, sets = 1) {
  await tab(page, 'today');
  await page.click('button[data-action="start"]');
  await type(page, 'form[data-action="add-exercise"] input[name="name"]', exercise);
  await page.click('form[data-action="add-exercise"] button');
  await type(page, 'form[data-action="add-set"] input[name="w"]', String(weight));
  await type(page, 'form[data-action="add-set"] input[name="r"]', String(reps));
  for (let i = 0; i < sets; i++) {
    await page.click('form[data-action="add-set"] button');
    await pause(0.6);
  }
}

let ok = false;
try {
  caption('Trailhead: my offline-first workout log (TCSS 490 Artifact 5). Phone on the left, laptop on the right, both on the live site.');
  await Promise.all([phone.page.goto(SITE), laptop.page.goto(SITE)]);
  await phone.page.waitForSelector('button[data-action="start"]');
  await laptop.page.waitForSelector('button[data-action="start"]');
  await pause(5);

  caption('No account needed to start. Log a workout on the phone: it saves to the phone first.');
  await logSet(phone.page, 'Squat', 225, 5, 2);
  caption('The second set is prefilled from the first. Finish, and it is in History.');
  await phone.page.click('button[data-action="finish"]');
  await phone.page.waitForSelector('details.panel');
  await pause(2.5);

  caption('Make an account on the phone (email + password). The workout from before uploads to it.');
  await signIn(phone.page, 'sign-up');
  await pill(phone.page, /^Synced$/);
  await pause(2);

  caption('Sign in with the same account on the laptop...');
  await signIn(laptop.page, 'sign-in');
  await tab(laptop.page, 'history');
  await laptop.page.waitForSelector('details.panel', { timeout: 20000 });
  caption('...and the Squat workout from the phone is there.');
  await laptop.page.locator('details.panel').first().click();
  await pause(4.5);

  caption('Now the gym basement: the phone loses signal.');
  await phone.ctx.setOffline(true);
  await phone.page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await pause(2);
  caption('Logging still works offline. Every edit is saved locally and queued for sync (see the header pill).');
  await logSet(phone.page, 'Bench Press', 185, 5, 3);
  await pill(phone.page, /Offline/);
  await pause(1.5);
  await phone.page.click('button[data-action="finish"]');
  await phone.page.waitForSelector('details.panel');
  await pause(2.5);

  caption('Back online: the queue drains and the pill goes to Synced.');
  await phone.ctx.setOffline(false);
  await phone.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await pill(phone.page, /^Synced$/);
  await pause(2.5);

  caption('On the laptop, Sync now: the Bench Press workout logged offline shows up.');
  await tab(laptop.page, 'data');
  await pause(0.8);
  await laptop.page.click('button[data-action="sync-now"]');
  await tab(laptop.page, 'history');
  await laptop.page.waitForFunction(() => document.querySelectorAll('details.panel').length === 2, null, { timeout: 20000 });
  await pause(3);

  caption('Lifts: best sets and estimated 1-rep max (Epley), computed from the log.');
  await tab(laptop.page, 'lifts');
  await tab(phone.page, 'lifts');
  await pause(5);

  caption('Deletes sync too. Delete the Squat workout on the laptop (tap twice to confirm)...');
  await tab(laptop.page, 'history');
  const panels = laptop.page.locator('details.panel');
  await panels.last().click();
  const del = laptop.page.locator('button[data-action="delete-workout"]').last();
  await del.click();
  await pause(0.8);
  await del.click();
  await laptop.page.waitForFunction(() => document.querySelectorAll('details.panel').length === 1);
  await pause(2.5); // the sync after an edit is debounced 1.5 s
  caption('...and it is gone from the phone. The server keeps a tombstone, so an old device cannot bring it back.');
  await tab(phone.page, 'data');
  await phone.page.click('button[data-action="sync-now"]');
  await tab(phone.page, 'history');
  await phone.page.waitForFunction(() => document.querySelectorAll('details.panel').length === 1, null, { timeout: 20000 });
  await pause(5);

  caption('Coach tab: the weekly AI review from Artifact 3 now runs in a server function. Code computes every number and checks the reply before saving it.');
  await tab(phone.page, 'coach');
  await tab(laptop.page, 'coach');
  await pause(7.5);

  caption('Built with Claude Code over 5 weeks from PLAN.md + LOG.md. Try it: saeedesparza.github.io/trailhead');
  await tab(phone.page, 'history');
  await tab(laptop.page, 'history');
  await pause(6);
  ok = true;
} catch (err) {
  console.error('Recording failed:', err.message.split('\n')[0]);
} finally {
  captions.at(-1).end = now();
  await phone.ctx.close();
  await laptop.ctx.close();
  await browser.close();
  await cleanupAccount();
}
if (!ok) process.exit(1);

// ---------- captions file ----------
const stamp = (s) => {
  const ms = Math.round(s * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
writeFileSync(SRT, captions.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`).join('\n'));

// ---------- compose with ffmpeg ----------
const phoneVideo = await phone.page.video().path();
const laptopVideo = await laptop.page.video().path();
renameSync(phoneVideo, join(RAW, 'phone.webm'));
renameSync(laptopVideo, join(RAW, 'laptop.webm'));

// Homebrew's ffmpeg has no drawtext/subtitles filters, so the browser draws the text:
// one background PNG (labels) and one transparent PNG per caption, placed with overlay.
const cardBrowser = await chromium.launch();
const card = await cardBrowser.newPage({ viewport: { width: 1920, height: 1080 } });
const phoneX = 160;
const laptopX = phoneX + PHONE.width + 120;
const top = 60;
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
await card.setContent(`<body style="margin:0;width:1920px;height:1080px;background:#16201b;font:600 26px -apple-system,Helvetica,Arial,sans-serif;color:#cfe3d6">
  <div style="position:absolute;left:${phoneX}px;top:18px;letter-spacing:.15em">PHONE</div>
  <div style="position:absolute;left:${laptopX}px;top:18px;letter-spacing:.15em">LAPTOP</div>
  <div style="position:absolute;right:40px;top:18px;opacity:.6">Trailhead · TCSS 490 Artifact 5</div></body>`);
const BG = join(RAW, 'bg.png');
await card.screenshot({ path: BG });
const capPngs = [];
for (const [i, c] of captions.entries()) {
  await card.setContent(`<body style="margin:0;background:transparent"><div id="c" style="width:1920px;height:${1080 - top - H}px;display:flex;align-items:center;justify-content:center;padding:0 80px;box-sizing:border-box">
    <div style="background:rgba(0,0,0,.78);color:#fff;font:500 30px/1.3 -apple-system,Helvetica,Arial,sans-serif;padding:14px 26px;border-radius:10px;text-align:center;max-width:1760px">${esc(c.text)}</div></div></body>`);
  const f = join(RAW, `cap-${i}.png`);
  await card.locator('#c').screenshot({ path: f, omitBackground: true });
  capPngs.push(f);
}
await cardBrowser.close();

const inputs = ['-loop', '1', '-i', BG, '-i', join(RAW, 'phone.webm'), '-i', join(RAW, 'laptop.webm')];
for (const f of capPngs) inputs.push('-i', f);
const chain = [`[0:v][1:v]overlay=${phoneX}:${top}:shortest=1[s1]`, `[s1][2:v]overlay=${laptopX}:${top}[s2]`];
captions.forEach((c, i) => {
  chain.push(`[s${i + 2}][${i + 3}:v]overlay=0:${top + H}:enable='between(t,${c.start.toFixed(2)},${c.end.toFixed(2)})'[s${i + 3}]`);
});
const last = `s${captions.length + 2}`;
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', chain.join(';'), '-map', `[${last}]`,
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '26', '-r', '30', '-movflags', '+faststart', OUT], { stdio: 'inherit' });

const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', OUT]).toString());
console.log(`\n${OUT}: ${seconds.toFixed(1)} s`);
if (seconds < 60 || seconds > 120) {
  console.error('FAIL: the video must be 60-120 seconds.');
  process.exit(1);
}
console.log('OK: within 60-120 s.');

// ---------- throwaway account ----------
async function cleanupAccount() {
  if (!process.env.SUPABASE_SECRET_KEY) {
    console.log(`(left throwaway account ${email}; set SUPABASE_SECRET_KEY to delete it automatically)`);
    return;
  }
  const { createClient } = await import('@supabase/supabase-js');
  const env = Object.fromEntries(
    readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n').filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  const admin = createClient(env.VITE_SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
  const { data } = await admin.auth.admin.listUsers();
  for (const u of data?.users ?? []) if (u.email === email) await admin.auth.admin.deleteUser(u.id);
  console.log(`(throwaway account ${email} deleted)`);
}
