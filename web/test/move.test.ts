// SPDX-License-Identifier: AGPL-3.0-only
// move.html, which copies a library from the old address of the site: run
// against two file systems, with the test as the window of the old address.
import { expect, setDefaultTimeout, test } from 'bun:test';
import { OpfsStore } from '../src/store';
import { Vault } from '../src/vault';
import { FakePage, settle } from './dom';
import { FakeOpfs } from './opfs';
import { crypto } from './seal';

setDefaultTimeout(120_000);

const OLD = 'https://maxgfr.github.io';

interface Answer {
  answer?: number;
  error?: string;
}

/** A page running the script of move.html. */
interface MovePage {
  elements: Map<string, ReturnType<FakePage['document']['createElement']>>;
  /** What the page says. */
  status(): string;
  /** Clicks "Copy my data"; `agree` ticks the box that lets it replace what is here. */
  start(agree?: boolean): void;
  /** Sends one step as the window of the old address does; resolves to its error, if any. */
  send(step: string, data: unknown): Promise<string | undefined>;
  /** Sends `files`, then the end. */
  copy(files: Map<string, Uint8Array>): Promise<string[]>;
  /** How many windows of the old address were opened. */
  windows(): number;
  /** The user closes the window of the old address, and the page has the time to see it. */
  closeWindow(): void;
}

async function movePage(): Promise<MovePage> {
  const html = await Bun.file(new URL('../public/move.html', import.meta.url)).text();
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
  const page = new FakePage();
  const elements = new Map(['old', 'new', 'status', 'replace', 'agree', 'go'].map((id) => [id, page.document.createElement('div')]));
  const answers: Answer[] = [];
  const makeWindow = () => {
    const made = { closed: false, close: () => void (made.closed = true), postMessage: (message: Answer) => void answers.push(message) };
    return made;
  };
  const windows: ReturnType<typeof makeWindow>[] = [];
  let popup = makeWindow();
  let receive: (event: unknown) => Promise<void> = async () => undefined;
  const intervals = new Map<number, () => void>();
  let lastInterval = 0;
  const globals = {
    document: { getElementById: (id: string) => elements.get(id) },
    location: { hostname: 'sealoffice.maxgfr.fr', host: 'sealoffice.maxgfr.fr' },
    localStorage: { length: 0, setItem: () => undefined },
    indexedDB: { databases: async () => [] },
    addEventListener: (type: string, listener: typeof receive) => {
      if (type === 'message') receive = listener;
    },
    open: () => {
      // The name of a window that is open gives that window back, as it is: only the fragment of its address is new.
      popup = windows.find((w) => !w.closed) ?? makeWindow();
      if (!windows.includes(popup)) windows.push(popup);
      return popup;
    },
    setInterval: (callback: () => void) => {
      intervals.set(++lastInterval, callback);
      return lastInterval;
    },
    clearInterval: (id: number) => void intervals.delete(id),
  };
  new Function(...Object.keys(globals), script)(...Object.values(globals));
  await settle();
  const el = (id: string): ReturnType<FakePage['document']['createElement']> => {
    const found = elements.get(id);
    if (!found) throw new Error(`no #${id}`);
    return found;
  };
  let id = 0;
  const send: MovePage['send'] = async (step, data) => {
    await receive({ origin: OLD, source: popup, data: { step, id, data } });
    const answer = answers.find((a) => a.answer === id);
    id++;
    if (!answer) throw new Error(`no answer to ${step}`);
    answers.length = 0;
    return answer.error;
  };
  return {
    elements,
    status: () => el('status').textContent,
    start: (agree = false) => {
      el('agree').checked = agree;
      el('go').click();
    },
    send,
    copy: async (files) => {
      for (const [path, file] of files) {
        const error = await send('file', { path: path.split('/'), file });
        if (error) return [error];
      }
      const error = await send('end', { databases: 0, records: 0, files: files.size, settings: 0, skipped: 0 });
      return error ? [error] : [];
    },
    windows: () => windows.length,
    closeWindow: () => {
      popup.closed = true;
      for (const tick of [...intervals.values()]) tick();
    },
  };
}

test('a protected library moved over an unprotected one opens with its passphrase', async () => {
  const before = new FakeOpfs();
  before.install();
  const old = new Vault(new OpfsStore(), crypto);
  await old.create('correct horse battery');
  await old.write('kept.docx', new Uint8Array([1, 2, 3]));

  const here = new FakeOpfs();
  here.install();
  const tried = new Vault(new OpfsStore(), crypto);
  await tried.createUnprotected();
  await tried.write('trial.docx', new Uint8Array([9]));

  const page = await movePage();
  page.start(true);
  expect(await page.copy(before.files())).toEqual([]);

  const moved = new Vault(new OpfsStore(), crypto);
  expect(await moved.state()).toBe('protected');
  await moved.unlock('correct horse battery');
  const [doc, ...others] = moved.list();
  expect(doc?.name).toBe('kept.docx');
  expect(others).toEqual([]);
  expect(await moved.read(doc?.id ?? '')).toEqual(new Uint8Array([1, 2, 3]));
  expect([...here.files().keys()].sort()).toEqual([...before.files().keys()].sort());
});

/** A library kept at the old address, with one document. */
async function oldLibrary(): Promise<Map<string, Uint8Array>> {
  const before = new FakeOpfs();
  before.install();
  const old = new Vault(new OpfsStore(), crypto);
  await old.createUnprotected();
  await old.write('old.docx', new Uint8Array([1]));
  return before.files();
}

test('a library made here since the page was opened is not replaced unasked', async () => {
  const files = await oldLibrary();
  const here = new FakeOpfs();
  here.install();
  const page = await movePage();
  expect(page.elements.get('replace')?.hidden).toBe(true);
  // In another tab, meanwhile.
  const vault = new Vault(new OpfsStore(), crypto);
  await vault.createUnprotected();
  await vault.write('new.docx', new Uint8Array([2]));
  const kept = [...here.files().keys()].sort();

  page.start();
  expect(await page.copy(files)).toEqual([expect.stringContaining('already has data')]);
  expect([...here.files().keys()].sort()).toEqual(kept);
  expect(page.status()).toContain('already has data');
  expect(page.elements.get('replace')?.hidden).toBe(false);

  page.start(true);
  expect(await page.copy(files)).toEqual([]);
  expect([...here.files().keys()].sort()).toEqual([...files.keys()].sort());
});

test('a second copy asks before it replaces what the first one brought', async () => {
  const files = await oldLibrary();
  new FakeOpfs().install();
  const page = await movePage();
  page.start();
  expect(await page.copy(files)).toEqual([]);
  expect(page.status()).toStartWith('Done');
  expect(page.elements.get('replace')?.hidden).toBe(false);
  page.elements.get('go')?.click();
  expect(page.status()).toContain('Tick the box first');
});

test('with nothing at the old address, nothing is said to be here', async () => {
  new FakeOpfs().install();
  const page = await movePage();
  page.start();
  expect(await page.send('settings', { entries: [] })).toBeUndefined();
  expect(await page.copy(new Map())).toEqual([]);
  expect(page.status()).toStartWith('Nothing was found');
  expect(page.elements.get('replace')?.hidden).toBe(true);
});

test('the window of the old address closed in the middle: the copy is said to be unfinished, and can start again', async () => {
  const files = await oldLibrary();
  const here = new FakeOpfs();
  here.install();
  const page = await movePage();
  page.start();
  page.closeWindow();
  expect(page.status()).toContain('Nothing changed');

  page.start();
  const [first] = files;
  if (!first) throw new Error('nothing to copy');
  expect(await page.send('file', { path: first[0].split('/'), file: first[1] })).toBeUndefined();
  expect(page.elements.get('go')?.disabled).toBe(true);
  page.closeWindow();
  expect(page.status()).toContain('not everything is here');
  expect(page.elements.get('go')?.disabled).toBe(false);

  page.start(true);
  expect(await page.copy(files)).toEqual([]);
  expect([...here.files().keys()].sort()).toEqual([...files.keys()].sort());
  page.closeWindow();
  expect(page.status()).toStartWith('Done');
});

test('an address where the app only opened has no data to replace', async () => {
  const here = new FakeOpfs();
  here.install();
  // What the first launch screen does: it looks for a library, which makes its folder.
  expect(await new Vault(new OpfsStore(), crypto).state()).toBe('none');
  const page = await movePage();
  expect(page.elements.get('replace')?.hidden).toBe(true);
});

test('the browser is asked to keep what was copied, as it is for a new library', async () => {
  const files = await oldLibrary();
  new FakeOpfs().install();
  let asked = 0;
  Object.assign(navigator.storage, { persist: async () => ++asked > 0 });
  const page = await movePage();
  page.start();
  expect(await page.copy(files)).toEqual([]);
  expect(asked).toBe(1);
});

test('a second copy gets a window that asks, not the one that has finished', async () => {
  const files = await oldLibrary();
  new FakeOpfs().install();
  const page = await movePage();
  page.start();
  expect(await page.copy(files)).toEqual([]);
  page.start(true);
  expect(page.windows()).toBe(2);
});
