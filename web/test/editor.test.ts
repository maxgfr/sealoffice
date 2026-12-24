// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test';
import { type BlankKind, editorSaveHandler, replaceDocument } from '../src/editor';
import { isUntitled } from '../src/savetracker';

test('a save keeps the bytes the editor handed over, even once its memory has moved', async () => {
  // The editor passes a view on its wasm memory; while the page saves
  // asynchronously, that memory can grow (its buffer is then detached) or be reused.
  const memory = new ArrayBuffer(64);
  const view = new Uint8Array(memory, 8, 4);
  view.set([0x50, 0x4b, 0x03, 0x04]);
  const kept: number[][] = [];
  const handler = editorSaveHandler(async (_name, bytes) => {
    await Promise.resolve();
    kept.push([...bytes]);
    await Promise.resolve();
    kept.push([...bytes]);
    return 'a.docx';
  });
  const saving = handler('a.docx', view, false);
  structuredClone(memory, { transfer: [memory] });
  expect(view.length).toBe(0);
  expect(await saving).toBe('a.docx');
  expect(kept).toEqual([[0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x03, 0x04]]);
});

test('a file the editor cannot read does not leave the document before on screen under its name', () => {
  const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  let shown = { name: 'secret.docx', text: 'secret' };
  const editor = {
    blank_file: (kind: BlankKind) => new TextEncoder().encode(`blank ${kind}`),
    // Like the real one: it says in its status bar that it cannot read a file, and keeps what it shows.
    open_bytes: (name: string, bytes: Uint8Array) => {
      if (text(bytes) !== 'damaged') shown = { name, text: text(bytes) };
    },
  };
  replaceDocument(editor, 'broken.xlsx', new TextEncoder().encode('damaged'));
  expect(shown.text).toBe('blank xlsx');
  // Typed into, it is saved as a new document, not over the one that could not be read.
  expect(isUntitled(shown.name)).toBe(true);
  replaceDocument(editor, 'b.docx', new TextEncoder().encode('b'));
  expect(shown).toEqual({ name: 'b.docx', text: 'b' });
});
