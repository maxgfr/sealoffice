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

/** Runs the script of move.html; what it returns copies `files` as the old address sends them. */
async function movePage(): Promise<(files: Map<string, Uint8Array>) => Promise<void>> {
  const html = await Bun.file(new URL('../public/move.html', import.meta.url)).text();
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
  const page = new FakePage();
  const elements = new Map(['old', 'new', 'status', 'replace', 'agree', 'go'].map((id) => [id, page.document.createElement('div')]));
  const answers: { answer?: number; error?: string }[] = [];
  const popup = { closed: false, postMessage: (message: { answer?: number; error?: string }) => void answers.push(message) };
  let receive: (event: unknown) => Promise<void> = async () => undefined;
  const globals = {
    document: { getElementById: (id: string) => elements.get(id) },
    location: { hostname: 'sealoffice.maxgfr.fr', host: 'sealoffice.maxgfr.fr' },
    localStorage: { length: 0, setItem: () => undefined },
    indexedDB: { databases: async () => [] },
    addEventListener: (type: string, listener: typeof receive) => {
      if (type === 'message') receive = listener;
    },
    open: () => popup,
    setInterval: () => 0,
    clearInterval: () => undefined,
  };
  new Function(...Object.keys(globals), script)(...Object.values(globals));
  await settle();
  return async (files) => {
    const agree = elements.get('agree');
    if (agree) agree.checked = true;
    elements.get('go')?.click();
    let id = 0;
    for (const [path, file] of files) {
      await receive({ origin: OLD, source: popup, data: { step: 'file', id: id++, data: { path: path.split('/'), file } } });
    }
    await receive({ origin: OLD, source: popup, data: { step: 'end', id, data: { databases: 0, records: 0, files: files.size, settings: 0, skipped: 0 } } });
    expect(answers.map((a) => a.error).filter(Boolean)).toEqual([]);
    expect(answers).toHaveLength(files.size + 1);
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

  const copy = await movePage();
  await copy(before.files());

  const moved = new Vault(new OpfsStore(), crypto);
  expect(await moved.state()).toBe('protected');
  await moved.unlock('correct horse battery');
  const [doc, ...others] = moved.list();
  expect(doc?.name).toBe('kept.docx');
  expect(others).toEqual([]);
  expect(await moved.read(doc?.id ?? '')).toEqual(new Uint8Array([1, 2, 3]));
  expect([...here.files().keys()].sort()).toEqual([...before.files().keys()].sort());
});
