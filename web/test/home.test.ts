// SPDX-License-Identifier: AGPL-3.0-only
// The home screen's own behaviour, with everything it asks of the page faked.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { DocActions } from '../src/docactions';
import { Home, type HomeHost } from '../src/home';
import type { SealCrypto } from '../src/crypto';
import { menuButton } from '../src/ui';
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

/** A home screen over the documents `names`. */
function homeWith(names: string[]): Home {
  const entries = names.map((name, i) => ({ id: `id-${name}`, name, size: 1, created: 1, modified: 1000 - i, sha256: '', blob: '', versions: [] }));
  const vault = { isProtected: true, list: () => entries, folders: () => [] } as unknown as Vault;
  const nothing = async (): Promise<void> => undefined;
  const home = new Home(vault, new DocActions(vault, {} as unknown as SealCrypto), {
    graphics: true, create: nothing, createLive: nothing, open: nothing, settings: nothing, about: nothing, lockLibrary: nothing, protect: nothing,
  });
  home.refresh();
  return home;
}

const labelled = (label: string): FakeElement | undefined =>
  page.body.all().find((el) => el.getAttribute('aria-label') === label);

test('the keyboard stays where it was when the screen is drawn again', () => {
  const home = homeWith(['a.docx', 'b.docx']);
  const list = labelled('List view');
  list?.focus();
  list?.click(); // draws the filters and the documents again
  expect(page.document.activeElement).not.toBe(list as FakeElement);
  expect(page.document.activeElement).toBe(labelled('List view') as FakeElement);
  const more = labelled('More actions for b.docx');
  more?.focus();
  home.refresh();
  expect(page.document.activeElement).not.toBe(more as FakeElement);
  expect(page.document.activeElement).toBe(labelled('More actions for b.docx') as FakeElement);
});

test('an action picked in a menu starts with the focus back on the menu\'s button', () => {
  let focused: unknown = null;
  const more = menuButton('…', 'More', () => [{
    label: 'Rename…',
    action: () => {
      focused = page.document.activeElement;
    },
  }]) as unknown as FakeElement;
  page.body.append(more);
  more.click();
  buttonWith('Rename…').click();
  expect(focused).toBe(more);
});
