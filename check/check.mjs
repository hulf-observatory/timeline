#!/usr/bin/env node
// Headless check for City Timeline. No npm deps: drives Google Chrome over the DevTools
// protocol with Node's built-in WebSocket (Node 22+).
//
//   node check/check.mjs                 # test catalogue (test/) through a local server
//   node check/check.mjs --live          # the real catalogue at DATA_BASE (GitHub Pages)
//   node check/check.mjs --url http://127.0.0.1:8130/   # use an already running server
//   node check/check.mjs --no-phone      # skip the 375x548 pass
//
// Fails (exit 1) on: console errors, uncaught exceptions, failed or >=400 requests, requests
// to hosts other than own origin, the data site, the tile Worker, *.arcgisonline.com,
// photon.komoot.io, api.urbanobservatory.in (visit counter), or github.com /
// objects.githubusercontent.com (download redirects); a load error when the catalogue is
// fine; or no load error when it is missing. Rewritten 31 Dec 2026 for the simple page:
// one map and a timeline bar, Compare (divider, then windows side by side), Landmarks, Source.
// Screenshots go to screenshots/ (gitignored).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const argv = process.argv.slice(2);
const LIVE = argv.includes('--live');
const PHONE = !argv.includes('--no-phone');
const urlArg = argv.includes('--url') ? argv[argv.indexOf('--url') + 1] : null;
const PORT = 8131;
const BASE = urlArg || `http://127.0.0.1:${PORT}/`;
const DATA = LIVE ? null : BASE + 'test/';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
process.on('exit', () => procs.forEach((p) => { try { p.kill(); } catch { /* */ } }));

async function waitHttp(url, ms = 15000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { const r = await fetch(url); if (r.ok) return; } catch { /* */ } await sleep(200); }
  throw new Error('timeout waiting for ' + url);
}
if (!urlArg) {
  const p = spawn('python3', ['dev-server.py', '--port', String(PORT), '--quiet'], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
  procs.push(p);
  await waitHttp(BASE + 'index.html');
}
if (!existsSync(CHROME)) { console.error('Chrome not found at', CHROME); process.exit(2); }
const dbgPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'tl-chrome-'))}`,
  '--no-first-run', '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--window-size=1440,900', 'about:blank'],
{ stdio: 'ignore' });
procs.push(chrome);
await waitHttp(`http://127.0.0.1:${dbgPort}/json/version`);
const targets = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let seq = 0; const pending = new Map(); const handlers = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
  else if (m.method) handlers.forEach((h) => h(m));
});
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
};

const problems = [];
const origin = new URL(BASE).origin;
const HOSTS = ['hyderabad.urbanobservatory.in', 'hulf-observatory.github.io', 'hyd-tiles.hulf-observatory.workers.dev',
  'tiles.urbanobservatory.in', 'data.source.coop', 'photon.komoot.io', 'api.urbanobservatory.in', 'github.com', 'objects.githubusercontent.com'];
const allowed = (u) => {
  if (u.startsWith('data:') || u.startsWith('blob:') || u === 'about:blank') return true;
  const x = new URL(u);
  return x.origin === origin || HOSTS.includes(x.hostname) || x.hostname.endsWith('.arcgisonline.com');
};
let expectMissing = null;   // a URL prefix whose 404s are the point of the test
const reqs = new Map();
handlers.push((m) => {
  const p = m.params;
  const ignore = (u) => expectMissing && typeof u === 'string' && u.startsWith(expectMissing);
  if (m.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert')) problems.push('console.' + p.type + ': ' + p.args.map((a) => a.value ?? a.description).join(' '));
  if (m.method === 'Runtime.consoleAPICalled' && p.type === 'warning') console.log('  (warn)', p.args.map((a) => a.value ?? a.description).join(' ').slice(0, 200));
  if (m.method === 'Runtime.exceptionThrown') problems.push('exception: ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text));
  if (m.method === 'Log.entryAdded' && p.entry.level === 'error' && !ignore(p.entry.url)) problems.push('log: ' + p.entry.text + ' ' + (p.entry.url || ''));
  if (m.method === 'Network.requestWillBeSent') { reqs.set(p.requestId, p.request.url); if (!allowed(p.request.url)) problems.push('foreign host: ' + p.request.url); }
  if (m.method === 'Network.responseReceived' && p.response.status >= 400 && !ignore(p.response.url)) problems.push(`HTTP ${p.response.status}: ${p.response.url}`);
  if (m.method === 'Network.loadingFailed' && !p.canceled && !ignore(reqs.get(p.requestId))) problems.push(`failed: ${reqs.get(p.requestId)} ${p.errorText}`);
});
await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

async function waitFor(expr, ms = 25000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (await evaluate(expr).catch(() => false)) return true; await sleep(200); }
  console.error('problems so far:', problems);
  throw new Error('timeout: ' + expr);
}
// every map on screen has its style and tiles in (bounded: tile servers can be slow)
const idle = () => evaluate(`new Promise(r => { const ms = window.__tl.V.wins.map(w => w.map); let n = ms.length; if (!n) return r();
  const done = () => { if (--n <= 0) setTimeout(r, 400); }; ms.forEach(m => m.loaded() && m.areTilesLoaded() ? done() : m.once('idle', done)); setTimeout(r, 20000); })`);
mkdirSync(join(ROOT, 'screenshots'), { recursive: true });
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(ROOT, 'screenshots', name + '.png'), Buffer.from(r.data, 'base64'));
  console.log('  shot', 'screenshots/' + name + '.png');
}
async function clickAt(x, y) { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); }
async function clickSel(sel) {
  const r = await evaluate(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
  await clickAt(r[0], r[1]);
}
const nav = async (url) => { await send('Page.navigate', { url }); await waitFor(`document.readyState === 'complete' && !!window.__tl`); };
const pageUrl = (data) => BASE + (data ? '?data=' + encodeURIComponent(data) : '');
const ready = () => waitFor(`window.__tl.V.wins.length >= 1 && window.__tl.V.wins.every(w => w.ready)`);
const state = async () => JSON.parse(await evaluate(`JSON.stringify({ cls: document.getElementById('stage').className, wins: window.__tl.V.wins.length,
  stops: window.__tl.V.wins.map(w => w.stop), ey: document.getElementById('nowEy').textContent, title: document.getElementById('nowT').textContent,
  loading: document.getElementById('load').classList.contains('on'), add: getComputedStyle(document.getElementById('add')).display !== 'none',
  scroll: document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth })`));

// ---------------------------------------------------------------- one map and the bar
console.log('open', pageUrl(DATA));
await nav(pageUrl(DATA));
await ready(); await sleep(500); await idle();
const first = JSON.parse(await evaluate(`JSON.stringify({ data: window.__tl.DATA_BASE, years: Object.keys(window.__tl.YEARS), bar: [...document.querySelectorAll('#stops button')].map(b => b.textContent),
  tiles: Object.values(window.__tl.V.wins[0].map.getStyle().sources).filter(s => s.type === 'raster').map(s => s.tiles[0]), note: !document.querySelector('.note').hidden })`));
let st = await state();
console.log('one map:', JSON.stringify({ ...first, tiles: first.tiles.length, ...st }));
if (!first.years.length) problems.push('no years from the catalogue');
if (first.bar.length !== first.years.length + 2) problems.push(`the bar has ${first.bar.length} stops for ${first.years.length} years (expected years + 2 for today)`);
if (first.tiles.some((t) => !/^https:\/\//.test(t))) problems.push('a tile URL is not absolute');
if (st.cls !== 'n1' || st.wins !== 1) problems.push('the page did not open on one map');
if (/Loading|Could not/.test(st.title + st.ey)) problems.push('the title still says: ' + st.ey + ' / ' + st.title);
if (first.note && !LIVE) problems.push('"does not cover this area" shows over the test raster');
if (st.loading) problems.push('"Loading…" still on after idle');
if (st.scroll) problems.push('the page scrolls at 1440 x 900');
await shot('one-map');

// the bar: › moves the first map one stop on, a click on the last stop goes to today's satellite image
await clickSel('#next'); await sleep(300);
if ((await state()).stops[0] !== st.stops[0] + 1) problems.push('› did not move the first map one stop on');
await evaluate(`document.querySelector('#stops button:last-child').click(); true`); await sleep(300); await idle();
st = await state();
if (st.stops[0] !== first.bar.length - 1 || !/Satellite/.test(st.title)) problems.push('the last stop did not show today\'s satellite image');
await evaluate(`document.querySelector('#stops button').click(); true`); await sleep(300); await idle();

// "Loading…" shows while tiles come in: slow the network, move to a new area, catch the tag on
await send('Network.emulateNetworkConditions', { offline: false, latency: 1500, downloadThroughput: 40 * 1024, uploadThroughput: 40 * 1024 });
await evaluate(`window.__tl.V.wins[0].map.jumpTo({ center: [78.56, 17.32], zoom: 11.3 }); true`);
let sawLoading = false;
for (let i = 0; i < 60 && !sawLoading; i++) { sawLoading = await evaluate(`document.getElementById('load').classList.contains('on')`); if (!sawLoading) await sleep(50); }
if (!sawLoading) problems.push('no "Loading…" appeared while tiles were loading');
await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
await idle();
if ((await state()).loading) problems.push('"Loading…" still on after idle');
await evaluate(`window.__tl.V.wins[0].map.fitBounds([[78.4448,17.4080],[78.5022,17.4440]], { padding: 8, duration: 0 }); true`);
await idle();

// Source: names the layer; no download link while SHOW_DOWNLOADS is off
await clickSel('#srcBtn');
await waitFor(`!document.getElementById('src').hidden && !!document.querySelector('#src .item')`, 3000);
const src = JSON.parse(await evaluate(`JSON.stringify({ text: document.getElementById('src').innerText, dl: /Download/.test(document.getElementById('src').innerText) })`));
console.log('source:', src.text.replace(/\n/g, ' | '));
if (!/licen|CC |©/i.test(src.text) && !LIVE) problems.push('Source shows no licence');
if (src.dl) problems.push('Source shows a download link (downloads are meant to be off)');
await shot('source');
await clickSel('#nowT');   // outside: closes it
await waitFor(`document.getElementById('src').hidden`, 3000);

// ---------------------------------------------------------------- landmarks
await clickSel('#lm'); await sleep(400);
const lm = JSON.parse(await evaluate(`(() => { const m = window.__tl.V.wins[0].map, fs = m.getStyle().sources.lm.data.features, c = m.getCanvas();
  const hit = fs.map(f => m.project(f.geometry.coordinates)).find(p => p.x > 340 && p.x < c.clientWidth - 80 && p.y > 80 && p.y < c.clientHeight - 80);
  const r = c.getBoundingClientRect(); return JSON.stringify({ n: fs.length, vis: m.getLayoutProperty('lm', 'visibility'), at: hit ? [r.x + hit.x, r.y + hit.y] : null }); })()`));
console.log('landmarks:', JSON.stringify(lm));
if (lm.n < 10) problems.push(`only ${lm.n} landmarks`);
if (lm.vis !== 'visible') problems.push('ticking Landmarks did not show the dots');
if (lm.at) {
  await clickAt(lm.at[0], lm.at[1]);
  await waitFor(`!!document.querySelector('.lm-pop b')`, 3000).catch(() => problems.push('a click on a landmark opened no card'));
  await shot('landmark');
  await evaluate(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`); await sleep(200);
  if (await evaluate(`!!document.querySelector('.lm-pop')`)) problems.push('Escape did not close the landmark card');
} else console.log('  (no landmark in the opening view to click)');

// ---------------------------------------------------------------- compare: divider, then windows
await clickSel('#cmp'); await ready(); await sleep(400); await idle();
st = await state();
console.log('compare:', JSON.stringify(st));
if (st.cls !== 'n2' || st.wins !== 2) problems.push('Compare did not add a second map behind the divider');
if (st.stops[1] !== first.bar.length - 1) problems.push('the second map did not start on today\'s satellite image');
if (await evaluate(`document.getElementById('div').hidden`)) problems.push('no divider with two maps');
if (!st.add) problems.push('"Add map" is not offered with two maps');
// the drop-down changes the second map; the first map's year is greyed out in it
const pickTo = first.bar.length - 2;
await evaluate(`(() => { const s = window.__tl.V.wins[1].sel; s.value = '${pickTo}'; s.dispatchEvent(new Event('change')); return true; })()`); await sleep(300);
st = await state();
if (st.stops[1] !== pickTo) problems.push('the drop-down did not change the second map');
if (!(await evaluate(`window.__tl.V.wins[1].sel.options[window.__tl.V.wins[0].stop].disabled`))) problems.push('the first map\'s year can be picked again in the drop-down');
// picking the second map's stop on the bar swaps the two
const before = st.stops.slice();
await evaluate(`document.querySelectorAll('#stops button')[${pickTo}].click(); true`); await sleep(300);
st = await state();
if (st.stops[0] !== before[1] || st.stops[1] !== before[0]) problems.push('picking the compared year on the bar did not swap the two maps');
await evaluate(`document.querySelector('#stops button').click(); true`); await sleep(300); await idle();
await shot('compare-2');
// both maps stay on the same spot
await evaluate(`window.__tl.V.wins[0].map.jumpTo({ center: [78.48, 17.40], zoom: 13 }); true`); await sleep(300);
if (!(await evaluate(`(() => { const [a, b] = window.__tl.V.wins.map(w => w.map.getCenter()); return Math.abs(a.lng - b.lng) < 1e-6 && Math.abs(a.lat - b.lat) < 1e-6; })()`))) problems.push('the two maps are not on the same spot after a move');

await clickSel('#add'); await ready(); await sleep(400); await idle();
st = await state();
if (st.cls !== 'grid' || st.wins !== 3) problems.push('"Add map" did not make three windows side by side');
await shot('compare-3');
if (first.bar.length >= 4) {
  await clickSel('#add'); await ready(); await sleep(400); await idle();
  st = await state();
  if (st.wins !== 4) problems.push('"Add map" did not make a fourth window');
  if (st.add) problems.push('"Add map" is still offered with four windows');
  if (new Set(st.stops).size !== st.stops.length) problems.push('two windows show the same stop: ' + st.stops.join(','));
  await shot('compare-4');
}
console.log('windows:', JSON.stringify(st));
// ✕ removes one window; unticking Compare goes back to one map
await evaluate(`window.__tl.V.wins[1].el.querySelector('.wctl button').click(); true`); await sleep(400);
if ((await state()).wins !== st.wins - 1) problems.push('✕ did not remove a window');
await clickSel('#cmp'); await sleep(400); await idle();
st = await state();
if (st.cls !== 'n1' || st.wins !== 1 || (await evaluate(`document.querySelectorAll('.win').length`)) !== 1) problems.push('unticking Compare did not go back to one map');

// ---------------------------------------------------------------- phone (the smallest we design for)
if (PHONE) {
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 548, deviceScaleFactor: 2, mobile: true });
  await nav(pageUrl(DATA));
  await ready(); await sleep(600); await idle();
  await evaluate(`document.getElementById('cmp').click(); true`); await ready(); await sleep(400); await idle();
  st = await state();
  const gap = await evaluate(`Math.round(document.querySelector('.wctl').getBoundingClientRect().left - document.getElementById('find').getBoundingClientRect().right)`);
  console.log('phone:', JSON.stringify({ ...st, gap }));
  if (st.cls !== 'n2') problems.push('phone: Compare did not add the second map');
  if (st.add) problems.push('phone: "Add map" is offered (two maps at most on a phone)');
  if (st.scroll) problems.push('phone: the page scrolls at 375 x 548');
  if (gap < 0) problems.push('phone: the search box and the drop-down overlap');
  await shot('phone');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
}

// ---------------------------------------------------------------- the catalogue is missing
expectMissing = BASE + 'missing/';
await nav(pageUrl(expectMissing));
await waitFor(`document.getElementById('nowEy').textContent === 'Could not load'`, 10000);
const err = await evaluate(`document.getElementById('nowT').textContent`);
console.log('load error:', err);
if (!/HTTP 404/.test(err)) problems.push('the load error does not name the HTTP status');
await shot('error');
expectMissing = null;

console.log(problems.length ? `\n${problems.length} problem(s):\n  ` + problems.join('\n  ') : '\nall good');
process.exit(problems.length ? 1 : 0);
