// SPDX-License-Identifier: AGPL-3.0-only
// The home screen's own behaviour, with everything it asks of the page faked.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { DocActions } from '../src/docactions';
import { Home, type HomeHost } from '../src/home';
import type { SealCrypto } from '../src/crypto';
import type { Vault } from '../src/vault';
import { deferred, type FakeElement, FakePage, settle } from './dom';

let page: FakePage;
let restore: () => void;
beforeEach(() => {
  page = new FakePage();
  restore = page.install();
});
afterEach(() => restore());

/** The button whose text or label contains `text`. */
function buttonWith(text: string): FakeElement {
  const found = page.body.querySelectorAll('button').find((b) => b.textContent.includes(text));
  if (!found) throw new Error(`no button with "${text}"`);
  return found;
}

test('a tile clicked again while the editor downloads makes one document, not one per click', async () => {
  const vault = {} as unknown as Vault;
  const made: string[] = [];
  const editor = deferred<void>();
  const nothing = async (): Promise<void> => undefined;
  const host: HomeHost = {
    graphics: true,
    create: async (kind) => {
      await editor.promise;
      made.push(kind);
    },
    createLive: nothing, open: nothing, settings: nothing, about: nothing, lockLibrary: nothing, protect: nothing,
  };
  new Home(vault, new DocActions(vault, {} as unknown as SealCrypto), host);
  for (let i = 0; i < 3; i++) buttonWith('Word document').click();
  buttonWith('Excel workbook').click();
  editor.resolve();
  await settle();
  expect(made).toEqual(['docx', 'xlsx']);
  // Once it is there, the same tile makes another one.
  buttonWith('Word document').click();
  await settle();
  expect(made).toEqual(['docx', 'xlsx', 'docx']);
});
