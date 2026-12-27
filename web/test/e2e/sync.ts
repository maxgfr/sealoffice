// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end test of the documents on a storage of the user's own, against the
// built dist/, with a GitHub repository in memory: nothing leaves while it is
// off, a library of the version before opens unchanged, the documents come back
// once the browser's data was erased, two devices work on the same ones, and
// what erases the library here deletes nothing elsewhere. Run with
// `bun run test:e2e:sync` after `scripts/build.sh`.
// SHOTS=<dir> saves screenshots; HEADED=1 shows the browser.
import type { Browser, BrowserContext, Page } from 'playwright';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import before from '../fixtures/library-before-sync.json';
import { minimalDocx } from '../ooxml';
import { connectGithub, copySetupCode, enterSetupCode, FakeGithub, panel, panelText, syncNow } from './github';
import {
  card, cardMenu, Check, dialog, DIST, docxText, downloadWord, goHome, launch, openCard, serve, shot, SHOTS, startUnprotected,
  typeInEditor, waitHome, wordText,
} from './lib';

const LAPTOP = 'correct horse battery staple';
const CHANGED = 'changed horse battery staple';
/** Each device has its own. */
const PHONE = 'another horse battery staple';
const DIARY = 'document horse staple';
const FILE = 'localkeep/sealoffice.lk';

const check = new Check();
const server = serve();
const origin = `http://localhost:${server.port}`;
const outside: string[] = [];
const loaded: string[] = [];
const errors: string[] = [];

async function device(browser: Browser, github: FakeGithub): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true, serviceWorkers: 'block' });
  await github.serve(context);
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (['blob:', 'data:'].includes(url.protocol)) return;
    (url.origin === origin ? loaded : outside).push(url.origin === origin ? url.pathname : url.href);
  });
  const page = await context.newPage();
  page.on('console', (m) => {
    if (/Content Security Policy|Trusted ?Type/i.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return { context, page };
}

async function createLibrary(page: Page, passphrase: string): Promise<void> {
  await page.goto(`${origin}/`);
  await page.getByRole('heading', { name: 'Protect your library' }).waitFor({ timeout: 60_000 });
  await page.fill('#new-passphrase', passphrase);
  await page.fill('#repeat-passphrase', passphrase);
  await page.getByRole('button', { name: 'Create protected library' }).click();
  await storeRecoveryKey(page);
  await waitHome(page);
}

async function storeRecoveryKey(page: Page): Promise<void> {
  await dialog(page).getByRole('heading', { name: 'Recovery key' }).waitFor({ timeout: 60_000 });
  await page.locator('#recovery-stored').check();
  await dialog(page).getByRole('button', { name: 'Continue' }).click();
}

async function reopen(page: Page, passphrase: string): Promise<void> {
  await page.goto(`${origin}/`);
  await page.fill('#passphrase', passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await waitHome(page);
}

async function add(page: Page, name: string, bytes: Uint8Array): Promise<void> {
  const choosing = page.waitForEvent('filechooser');
  await page.locator('.home-bar').getByRole('button', { name: 'Import', exact: true }).click();
  await (await choosing).setFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
  await card(page, name).waitFor({ timeout: 30_000 });
}

async function openSettings(page: Page): Promise<void> {
  await page.locator('.home-bar').getByRole('button', { name: 'Settings', exact: true }).click();
  await dialog(page).getByRole('heading', { name: 'Settings' }).waitFor({ timeout: 10_000 });
}

async function openPanel(page: Page): Promise<void> {
  await openSettings(page);
  const setUp = dialog(page).getByRole('button', { name: 'Set up your storage…' });
  await setUp.or(panel(page)).waitFor({ timeout: 30_000 });
  if (await setUp.isVisible()) await setUp.click();
  await panel(page).waitFor({ timeout: 30_000 });
}

async function lock(page: Page, name: string): Promise<void> {
  await cardMenu(page, name, 'Lock…');
  await dialog(page).getByLabel('Document passphrase', { exact: true }).fill(DIARY);
  await dialog(page).getByLabel('Repeat document passphrase', { exact: true }).fill(DIARY);
  await dialog(page).getByRole('checkbox').check();
  await dialog(page).getByRole('button', { name: 'Lock', exact: true }).click();
  await dialog(page).waitFor({ state: 'detached', timeout: 60_000 });
}

const closeSettings = (page: Page): Promise<void> => dialog(page).getByRole('button', { name: 'Done', exact: true }).click();

/** A sync asked for in Settings; what the panel then says. */
async function sync(page: Page): Promise<string> {
  await openPanel(page);
  const said = await syncNow(page);
  await closeSettings(page);
  return said;
}

/** The sync that runs by itself when the browser is online again, without the minute between two of them. */
async function syncAlone(page: Page, github: FakeGithub): Promise<void> {
  const calls = github.calls.length;
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 3_600_000;
    dispatchEvent(new Event('online'));
    setTimeout(() => { Date.now = now; }, 300);
  });
  await until(() => github.calls.length > calls);
}

async function until(done: () => boolean | Promise<boolean>, ms = 20_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await done()) return true;
  return false;
}

const names = (page: Page): Promise<string[]> => page.locator('.doc-card').getByRole('button', { name: /^Open / })
  .evaluateAll((all) => all.map((b) => (b.getAttribute('aria-label') ?? '').replace('Open ', '')).sort());

const alertSays = (page: Page, title: string): Promise<boolean> =>
  page.getByRole('heading', { name: title }).waitFor({ timeout: 20_000 }).then(() => true, () => false);

/** The library's files in the browser, by path, in base64. */
const stored = (page: Page): Promise<Record<string, string>> => page.evaluate(async () => {
  const out: Record<string, string> = {};
  const walk = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
    for await (const [name, handle] of (dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
      if (handle.kind === 'directory') await walk(handle as FileSystemDirectoryHandle, `${prefix}${name}/`);
      else {
        const bytes = new Uint8Array(await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer());
        out[`${prefix}${name}`] = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));
      }
    }
  };
  await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle('sealoffice', { create: true }), '');
  return out;
});

/** What localkeep keeps in the browser: its mark in localStorage, and everything of its database as text. */
const kept = (page: Page): Promise<{ on: boolean; text: string }> => page.evaluate(async () => {
  const text: string[] = [];
  for (const { name } of await indexedDB.databases()) {
    if (!name?.startsWith('localkeep')) continue;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    for (const store of db.objectStoreNames) {
      const values = await new Promise<unknown[]>((resolve) => {
        const request = db.transaction(store).objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result);
      });
      if (values.length > 0) {
        text.push(JSON.stringify(values, (_key, value: unknown) => {
          if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return new TextDecoder('latin1').decode(value);
          return value instanceof Map ? [...value] : value;
        }));
      }
    }
    db.close();
  }
  return { on: localStorage.getItem('localkeep:sealoffice') !== null, text: text.join('\n') };
});

/** What "clear the browser's data" does. */
async function eraseBrowserData(page: Page): Promise<void> {
  // From a page that holds nothing open
  await page.goto(`${origin}/robots.txt`);
  await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    for (const { name } of await indexedDB.databases()) {
      await new Promise<void>((resolve) => {
        const request = indexedDB.deleteDatabase(name!);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      });
    }
    const root = await navigator.storage.getDirectory();
    for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) await root.removeEntry(name, { recursive: true });
  });
}

/** Nothing outside, and nothing of localkeep. */
async function whileOff(browser: Browser): Promise<void> {
  const github = new FakeGithub();
  const { context, page } = await device(browser, github);
  // A library written by the version before
  await page.goto(`${origin}/robots.txt`);
  await page.evaluate(async (files) => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('sealoffice', { create: true });
    for (const [path, data] of Object.entries(files)) {
      const parts = path.split('/');
      let dir = root;
      for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
      const out = await (await dir.getFileHandle(parts.at(-1)!, { create: true })).createWritable();
      await out.write(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
      await out.close();
    }
  }, before.files as Record<string, string>);
  await reopen(page, before.passphrase);
  check.ok((await page.getByText('Budget.docx').count()) > 0 && (await page.getByText('Diary.docx').count()) > 0, 'a library of the version before opens');
  await openSettings(page);
  check.ok(await dialog(page).getByRole('button', { name: 'Set up your storage…' }).isVisible(), 'Settings offers a storage of one\'s own');
  await closeSettings(page);
  await page.waitForTimeout(1000);
  const now = await stored(page);
  check.ok(JSON.stringify(Object.entries(now).sort()) === JSON.stringify(Object.entries(before.files).sort()), 'none of its files changed');
  check.ok(outside.length === 0 && !loaded.some((p) => p.includes('localkeep')) && !(await kept(page)).on && (await kept(page)).text === '',
    `nothing is asked of the network, nor kept for a sync, while it is off (${outside.join(', ')})`);
  // Connected, it is still the same library
  await openPanel(page);
  await connectGithub(page);
  await closeSettings(page);
  const { 'sync-key.pqb': key, ...rest } = await stored(page);
  check.ok(key !== undefined && JSON.stringify(Object.entries(rest).sort()) === JSON.stringify(Object.entries(before.files).sort()),
    'connecting it to a storage only adds the sealed key of the sync');
  check.ok(github.files.has(FILE), 'its documents are on the storage');
  await context.close();
}

async function main(): Promise<number> {
  if (!existsSync(join(DIST, 'index.html'))) throw new Error(`${DIST} has no build; run scripts/build.sh first`);
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const browser = await launch();
  try {
    await whileOff(browser);

    // 1. Three documents, one locked and one too large, on the storage.
    const github = new FakeGithub();
    const laptop = (await device(browser, github)).page;
    await createLibrary(laptop, LAPTOP);
    await add(laptop, 'Plan.docx', minimalDocx('budget of the plan'));
    await add(laptop, 'Diary.docx', minimalDocx('dear diary'));
    await add(laptop, 'Movie.docx', minimalDocx('a film', { 'word/media/film.bin': 'x'.repeat(21 * 1024 * 1024) }));
    await cardMenu(laptop, 'Diary.docx', 'Lock…');
    await dialog(laptop).getByLabel('Document passphrase', { exact: true }).fill(DIARY);
    await dialog(laptop).getByLabel('Repeat document passphrase', { exact: true }).fill(DIARY);
    await dialog(laptop).getByRole('checkbox').check();
    await dialog(laptop).getByRole('button', { name: 'Lock', exact: true }).click();
    await dialog(laptop).waitFor({ state: 'detached', timeout: 60_000 });
    await openPanel(laptop);
    await shot(laptop, 'sync-01-setup');
    const [painted, accent] = await panel(laptop).getByRole('button', { name: 'Save and sync' }).evaluate((el) => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = 'var(--accent)';
      const colors = [getComputedStyle(el).backgroundColor, getComputedStyle(probe).color];
      probe.remove();
      return colors;
    });
    check.ok(painted === accent, `its panel has the colours of the page (${painted})`);
    await connectGithub(laptop);
    const said = await panelText(laptop);
    check.ok(/Movie\.docx.*too large for this storage/.test(said) && !/Plan\.docx.*too large/.test(said), 'a document over the limit of the storage is named in Settings');
    await shot(laptop, 'sync-02-connected');
    const code = await copySetupCode(laptop);
    await closeSettings(laptop);
    check.ok((await names(laptop)).join() === 'Diary.docx,Movie.docx,Plan.docx', 'every document stays on the device');
    const sent = Buffer.concat([...github.files.values()].map((f) => f.bytes)).toString('latin1');
    const { text } = await kept(laptop);
    check.ok([sent, text].every((all) => !/Plan\.docx|Diary\.docx|budget of|word\/document|"token":"T"/.test(all)) && !text.includes(code),
      'nothing readable is on the storage, nor in what the sync keeps in the browser');

    // 2. It goes on by itself after a restart, without Settings.
    await add(laptop, 'Later.docx', minimalDocx('later'));
    await laptop.waitForTimeout(500);
    let calls = github.calls.length;
    const sealed = github.files.get(FILE)?.sha;
    await reopen(laptop, LAPTOP);
    check.ok(await until(() => github.files.get(FILE)?.sha !== sealed) && github.calls.length > calls, 'after a restart, the documents sync without opening Settings');

    // 3. The browser's data erased, then the setup code.
    await eraseBrowserData(laptop);
    await createLibrary(laptop, LAPTOP);
    await openPanel(laptop);
    await enterSetupCode(laptop, code);
    await closeSettings(laptop);
    check.ok((await names(laptop)).join() === 'Diary.docx,Later.docx,Plan.docx', `the setup code brings the documents back (${(await names(laptop)).join()})`);
    check.ok((await wordText(laptop, 'Plan.docx')).includes('budget of the plan'), 'with their contents');
    check.ok(await card(laptop, 'Diary.docx').getByText('Locked').isVisible(), 'the locked one is still locked');
    await cardMenu(laptop, 'Diary.docx', 'Download', 'Word file (.docx)');
    await dialog(laptop).getByLabel('Document passphrase', { exact: true }).fill(DIARY);
    const diary = laptop.waitForEvent('download', { timeout: 60_000 });
    await dialog(laptop).getByRole('button', { name: 'Unlock', exact: true }).click();
    check.ok(docxText(await (await diary).path()).includes('dear diary'), 'and opens with its own passphrase');

    // 4. A second device: a document changed on the laptop while it is on screen there.
    const phone = (await device(browser, github)).page;
    await createLibrary(phone, PHONE);
    await openPanel(phone);
    await enterSetupCode(phone, code);
    await closeSettings(phone);
    check.ok((await names(phone)).join() === 'Diary.docx,Later.docx,Plan.docx', 'a second device gets the documents under a passphrase of its own');
    await openCard(phone, 'Plan.docx');
    await openCard(laptop, 'Plan.docx');
    await typeInEditor(laptop, 'LAPTOP');
    await goHome(laptop);
    await sync(laptop);
    await syncAlone(phone, github);
    await phone.waitForTimeout(4000);
    await shot(phone, 'sync-03-replaced-on-screen');
    await typeInEditor(phone, 'PHONE');
    await goHome(phone);
    let plan = await wordText(phone, 'Plan.docx');
    check.ok(plan.includes('LAPTOP') && plan.includes('PHONE'), `the document on screen follows the other device, and goes on from there (${plan})`);
    await sync(phone);
    await sync(laptop);
    check.ok((await wordText(laptop, 'Plan.docx')) === plan, 'and comes back to the first one');

    // 5. Typed on both: neither text is lost.
    await openCard(phone, 'Plan.docx');
    await openCard(laptop, 'Plan.docx');
    await typeInEditor(laptop, 'FIRST');
    await goHome(laptop);
    await sync(laptop);
    await phone.waitForTimeout(1500);
    const release = github.hold();
    const running = syncAlone(phone, github);
    await typeInEditor(phone, 'SECOND');
    release();
    await running;
    await phone.waitForTimeout(4000);
    await goHome(phone);
    if ((await dialog(phone).count()) > 0) await dialog(phone).getByRole('button', { name: 'OK' }).click();
    const conflict = await sync(phone);
    plan = await wordText(phone, 'Plan.docx');
    check.ok(plan.includes('SECOND') && (plan.includes('FIRST') || conflict.includes('Set aside')), `typed on two devices at once, both are kept (${plan})`);
    check.ok(plan.split('SECOND').length === 2, 'what was typed is there once');
    await sync(laptop);
    check.ok((await wordText(laptop, 'Plan.docx')) === plan, 'both devices end with the same document');

    // 6. Deleted on the laptop while it is on screen on the phone.
    await openCard(phone, 'Later.docx');
    await cardMenu(laptop, 'Later.docx', 'Delete…');
    check.ok((await dialog(laptop).innerText()).includes('It goes from your other devices too'), 'deleting says that it goes elsewhere too');
    await dialog(laptop).getByRole('button', { name: 'Delete', exact: true }).click();
    await card(laptop, 'Later.docx').waitFor({ state: 'detached' });
    await sync(laptop);
    await syncAlone(phone, github);
    check.ok(await alertSays(phone, 'Deleted on another device'), 'a document deleted elsewhere while on screen: the page says so');
    await shot(phone, 'sync-04-deleted-on-screen');
    await dialog(phone).getByRole('button', { name: 'OK' }).click();
    await typeInEditor(phone, 'KEPT');
    await goHome(phone);
    check.ok((await names(phone)).includes('Later.docx') && (await wordText(phone, 'Later.docx')).includes('KEPT'), 'typing on saves it as a new document');
    await sync(phone);

    // 7. Locked on the laptop while it is on screen on the phone.
    await openCard(phone, 'Plan.docx');
    await lock(laptop, 'Plan.docx');
    await sync(laptop);
    await syncAlone(phone, github);
    check.ok(await alertSays(phone, 'Locked on another device'), 'a document locked elsewhere while on screen is closed, and the page says so');
    await dialog(phone).getByRole('button', { name: 'OK' }).click();
    check.ok(await card(phone, 'Plan.docx').getByText('Locked').isVisible(), 'it is locked here too');
    await cardMenu(phone, 'Plan.docx', 'Download', 'Word file (.docx)');
    await dialog(phone).getByLabel('Document passphrase', { exact: true }).fill(DIARY);
    const locked = phone.waitForEvent('download', { timeout: 60_000 });
    await dialog(phone).getByRole('button', { name: 'Unlock', exact: true }).click();
    check.ok(docxText(await (await locked).path()) === plan, 'and opens with that passphrase');

    // Locked on the laptop, then changed on the phone, which does not know it yet.
    await lock(laptop, 'Later.docx');
    await sync(laptop);
    await openCard(phone, 'Later.docx');
    await typeInEditor(phone, 'UNAWARE');
    await goHome(phone);
    const aside = await sync(phone);
    await sync(laptop);
    check.ok(await card(phone, 'Later.docx').getByText('Locked').isVisible() && await card(laptop, 'Later.docx').getByText('Locked').isVisible(),
      'a later change made without the lock does not take it off');
    check.ok(aside.includes('Set aside'), 'and is set aside');

    // 8. A new passphrase keeps the sync.
    await openSettings(laptop);
    await dialog(laptop).getByRole('button', { name: 'Change passphrase…' }).click();
    await dialog(laptop).getByLabel('Current passphrase', { exact: true }).fill(LAPTOP);
    await dialog(laptop).getByLabel('New passphrase', { exact: true }).fill(CHANGED);
    await dialog(laptop).getByLabel('Repeat new passphrase', { exact: true }).fill(CHANGED);
    await dialog(laptop).getByRole('button', { name: 'Change', exact: true }).click();
    await storeRecoveryKey(laptop);
    // The former recovery key is still that of old files
    await dialog(laptop).getByRole('button', { name: 'OK' }).click();
    await closeSettings(laptop);
    await reopen(laptop, CHANGED);
    check.ok((await sync(laptop)).includes('Up to date'), 'a new passphrase keeps the storage connected');

    // 9. Without protection, nothing opens the storage from here.
    await openSettings(phone);
    await dialog(phone).getByRole('button', { name: 'Remove protection…' }).click();
    await dialog(phone).getByLabel('Passphrase', { exact: true }).fill('not the passphrase');
    await dialog(phone).getByRole('checkbox').check();
    await dialog(phone).getByRole('button', { name: 'Remove protection', exact: true }).click();
    await dialog(phone).locator('.form-error').filter({ hasText: /./ }).waitFor({ timeout: 60_000 });
    check.ok((await kept(phone)).on, 'a wrong passphrase does not disconnect the storage');
    await dialog(phone).getByLabel('Passphrase', { exact: true }).fill(PHONE);
    await dialog(phone).getByRole('button', { name: 'Remove protection', exact: true }).click();
    await dialog(phone).getByText('Protect the library with a passphrase first').waitFor({ timeout: 60_000 });
    await closeSettings(phone);
    const off = await kept(phone);
    check.ok(!off.on && off.text === '' && (await stored(phone))['sync-key.pqb'] === undefined, 'removing the protection forgets the storage first');
    check.ok((await names(phone)).length === 3, 'and keeps the documents');

    // 10. Everything deleted here, from the lock screen: nothing goes from the storage.
    calls = github.calls.length;
    const there = JSON.stringify([...github.files].map(([name, { sha }]) => [name, sha]));
    await laptop.goto(`${origin}/`);
    await laptop.locator('#passphrase').waitFor();
    await laptop.getByRole('button', { name: /lost both/i }).click();
    check.ok((await dialog(laptop).innerText()).includes('What is on your own storage stays there'), 'starting over says that the storage keeps the documents');
    await dialog(laptop).getByLabel('Confirmation').fill('DELETE');
    await dialog(laptop).getByRole('checkbox').check();
    await dialog(laptop).getByRole('button', { name: 'Delete everything' }).click();
    await laptop.getByRole('heading', { name: 'Protect your library' }).waitFor({ timeout: 60_000 });
    const gone = await kept(laptop);
    check.ok(!gone.on && gone.text === '' && Object.keys(await stored(laptop)).length === 0, 'it leaves nothing in this browser');
    await createLibrary(laptop, LAPTOP);
    await laptop.waitForTimeout(3000);
    check.ok(github.calls.length === calls && JSON.stringify([...github.files].map(([name, { sha }]) => [name, sha])) === there,
      'and deletes nothing from the storage');
    await openPanel(laptop);
    await enterSetupCode(laptop, code);
    await closeSettings(laptop);
    check.ok((await names(laptop)).join() === 'Diary.docx,Later.docx,Plan.docx', 'which gives everything back');

    // 11. A library that is not protected, for the first time.
    const open = (await device(browser, github)).page;
    await open.goto(`${origin}/`);
    await startUnprotected(open);
    await waitHome(open);
    await openSettings(open);
    check.ok(await dialog(open).getByText('Protect the library with a passphrase first').isVisible(), 'an unprotected library is asked for a passphrase first');

    check.ok(outside.every((url) => url.startsWith('https://api.github.com/')), 'nothing but that storage is asked');
    check.ok(errors.length === 0, `no uncaught error, and nothing against the page's policies (${errors.join('; ')})`);
  } finally {
    await browser.close();
    server.stop(true);
  }
  if (check.failures.length > 0) {
    console.log(`sync: ${check.failures.length} failure(s)\n${check.failures.join('\n')}`);
    return 1;
  }
  console.log('sync: PASS');
  return 0;
}

process.exit(await main());
