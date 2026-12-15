// Drives the built app in a real browser and fails on anything a user would notice: a script error, a console
// error (CSP violations are reported there), a failed same-origin request, or an export that is empty or not the
// right format. Unit tests cover src/lib; nothing else renders the UI, so this is what lets a React, Leaflet,
// Tailwind or Vite bump merge on a green gate.
//
//   node smoke.mjs [base-url]      default http://localhost:8080
//
// The map's OpenStreetMap tiles are answered locally. The request still passes the page's CSP, so a policy that
// blocks the tile host is caught, but the test does not depend on the network. Any other external request fails
// the run: the app is meant to talk to nothing else.
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const base = new URL(process.argv[2] ?? 'http://localhost:8080');
const fixture = fileURLToPath(new URL('./fixtures/route.gpx', import.meta.url));
// A 1x1 transparent PNG.
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const problems = [];
const fail = (msg) => problems.push(msg);
function check(cond, msg) {
  if (!cond) fail(msg);
  return cond;
}

const browser = await chromium.launch();
const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
const page = await context.newPage();

page.on('pageerror', (e) => fail(`page error: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') fail(`console error: ${m.text()}`);
});
page.on('requestfailed', (r) => {
  if (new URL(r.url()).origin === base.origin) fail(`request failed: ${r.url()} (${r.failure()?.errorText})`);
});
page.on('response', (r) => {
  if (new URL(r.url()).origin === base.origin && r.status() >= 400) fail(`HTTP ${r.status()}: ${r.url()}`);
});

await context.route(
  (url) => url.origin !== base.origin,
  (route) => {
    const url = new URL(route.request().url());
    if (url.hostname.endsWith('.tile.openstreetmap.org')) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL });
    }
    fail(`unexpected external request: ${url.origin}`);
    return route.abort();
  },
);

async function step(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    fail(`${name}: ${e.message.split('\n')[0]}`);
    console.log(`FAIL ${name}`);
  }
}

async function download(buttonName) {
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 5000 }),
    page.getByRole('button', { name: buttonName }).click(),
  ]);
  const path = await dl.path();
  return { name: dl.suggestedFilename(), body: await readFile(path) };
}

await step('serves the app with security headers', async () => {
  const res = await page.goto(base.href);
  check(res?.status() === 200, `GET / returned ${res?.status()}`);
  const h = res?.headers() ?? {};
  check(h['content-security-policy']?.includes("default-src 'self'"), 'no Content-Security-Policy on /');
  check(h['x-content-type-options'] === 'nosniff', 'no X-Content-Type-Options on /');
  check(h['x-frame-options'] === 'DENY', 'no X-Frame-Options on /');
});

await step('first visit shows the welcome modal, which dismisses', async () => {
  await page.getByRole('heading', { name: /Welcome to Structured Workout Builder/ }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: /Got it/ }).click();
  await page.getByRole('heading', { name: /Welcome to Structured Workout Builder/ }).waitFor({ state: 'hidden' });
});

await step('imports a GPX route and draws it on the map', async () => {
  await page.locator('input[type=file]').setInputFiles(fixture);
  await page.getByText(/6 points/).waitFor({ timeout: 5000 });
  await page.locator('.leaflet-container').waitFor({ timeout: 5000 });
  await page.locator('.leaflet-overlay-pane path').first().waitFor({ timeout: 5000 });
  check((await page.locator('.leaflet-tile-pane img').count()) > 0, 'map rendered no tiles');
});

// Unmounting the map while Leaflet's fit-to-route animation is pending throws "_leaflet_pos of undefined".
// Any page error fails the run, so this only has to leave the map straight away and wait out the animation.
await step('leaving and re-entering route mode right after loading a route does not throw', async () => {
  await page.getByRole('button', { name: 'Free', exact: true }).click();
  await page.getByRole('button', { name: 'Route', exact: true }).click();
  await page.locator('.leaflet-container').waitFor({ timeout: 5000 });
  await page.waitForTimeout(500);
});

await step('adds a segment to the end of the route', async () => {
  await page.getByRole('button', { name: /\+ Segment to end of route/ }).click();
  await page.getByText(/No segments yet/).waitFor({ state: 'hidden', timeout: 5000 });
  await page.getByRole('button', { name: 'Download FIT Workout' }).waitFor({ state: 'visible' });
  check(await page.getByRole('button', { name: 'Download FIT Workout' }).isEnabled(), 'FIT export stayed disabled');
});

await step('downloads a FIT workout', async () => {
  const { name, body } = await download('Download FIT Workout');
  check(name.toLowerCase().endsWith('.fit'), `FIT file is named ${name}`);
  check(body.length > 30, `FIT file is ${body.length} bytes`);
  check(body.subarray(8, 12).toString('latin1') === '.FIT', 'FIT file has no .FIT signature in its header');
});

await step('downloads a GPX course with waypoints', async () => {
  const { name, body } = await download('Download GPX Course');
  const xml = body.toString('utf8');
  check(name.toLowerCase().endsWith('.gpx'), `GPX file is named ${name}`);
  check(xml.includes('<gpx') && xml.includes('<trkpt'), 'GPX course has no track');
  check(xml.includes('<wpt'), 'GPX course has no waypoints');
});

await step('shows the text summary', async () => {
  await page.getByRole('button', { name: /Show Text Summary/ }).click();
  await page.locator('pre').first().waitFor({ timeout: 5000 });
  check(((await page.locator('pre').first().textContent()) ?? '').trim().length > 0, 'text summary is empty');
});

await step('keeps the workout across a reload', async () => {
  await page.reload();
  await page.getByText(/6 points/).waitFor({ timeout: 5000 });
  check(
    await page.getByRole('button', { name: 'Download FIT Workout' }).isEnabled(),
    'workout was not restored from localStorage',
  );
});

await step('free mode builds a FIT workout without a route', async () => {
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'New workout' }).click();
  await page.getByText(/Upload a GPX file to see the route map/).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Free', exact: true }).click();
  await page.getByRole('button', { name: '+ Segment', exact: true }).click();
  const { body } = await download('Download FIT Workout');
  check(body.subarray(8, 12).toString('latin1') === '.FIT', 'free-mode FIT file has no .FIT signature');
});

await step('unknown paths fall back to the app', async () => {
  const res = await page.goto(new URL('/some/deep/link', base).href);
  check(res?.status() === 200, `deep link returned ${res?.status()}`);
  await page.getByRole('heading', { name: 'Structured Workout Builder' }).waitFor({ timeout: 5000 });
});

await browser.close();

if (problems.length > 0) {
  console.error(`\n${problems.length} problem(s):`);
  // A blocked tile host reports once per tile; keep the log readable.
  for (const p of problems.slice(0, 8)) console.error(`  - ${p.slice(0, 240)}`);
  if (problems.length > 8) console.error(`  ... and ${problems.length - 8} more`);
  process.exit(1);
}
console.log('\nsmoke test passed');
