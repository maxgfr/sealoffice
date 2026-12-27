// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { SaveTracker, type SavePrompts } from '../src/savetracker';
import { MemoryStore } from '../src/store';
import { Vault } from '../src/vault';
import { crypto } from './seal';

// bun ignores bunfig's [test] timeout, and the default is reset per file: Argon2id needs the intended 120 s.
setDefaultTimeout(120_000);

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

async function setup(prompts: Partial<SavePrompts> = {}): Promise<{ vault: Vault; tracker: SaveTracker }> {
  const vault = new Vault(new MemoryStore(), crypto);
  await vault.create('correct horse battery');
  const tracker = new SaveTracker(vault, {
    askName: prompts.askName ?? (async (name) => name),
    confirmReplace: prompts.confirmReplace ?? (async () => false),
  });
  return { vault, tracker };
}

describe('save tracker', () => {
  test('a second new file named like a saved one does not overwrite it', async () => {
    const { vault, tracker } = await setup();
    const first = await tracker.save('Document1.docx', bytes('first'), false);
    expect(first).not.toBeNull();
    const firstId = tracker.currentId;
    if (!firstId) throw new Error('first save not tracked');
    // File > New again: the editor names it Document1.docx once more.
    const second = await tracker.save('Document1.docx', bytes('second'), false);
    expect(vault.list()).toHaveLength(2);
    expect(second).not.toBe(first);
    expect(text(await vault.read(firstId))).toBe('first');
  });

  test('saving the current document again updates it in place', async () => {
    const { vault, tracker } = await setup();
    const name = await tracker.save('Document1.docx', bytes('one'), false);
    if (!name) throw new Error('not saved');
    const id = tracker.currentId;
    expect(await tracker.save(name, bytes('two'), false)).toBe(name);
    expect(vault.list()).toHaveLength(1);
    expect(tracker.currentId).toBe(id);
    if (!id) throw new Error('not tracked');
    expect(text(await vault.read(id))).toBe('two');
  });

  test('a file whose name matches a stored document that was not opened gets a new entry', async () => {
    const { vault, tracker } = await setup();
    const stored = await vault.write('report.docx', bytes('stored'));
    tracker.opened({ id: null, name: 'report.docx' });
    expect(await tracker.save('report.docx', bytes('imported'), false)).toBe('report (2).docx');
    expect(text(await vault.read(stored.id))).toBe('stored');
  });

  test('an opened vault document is updated by its own save', async () => {
    const { vault, tracker } = await setup();
    const stored = await vault.write('report.docx', bytes('v1'));
    tracker.opened({ id: stored.id, name: stored.name });
    expect(await tracker.save('report.docx', bytes('v2'), false)).toBe('report.docx');
    expect(vault.list()).toHaveLength(1);
    expect(text(await vault.read(stored.id))).toBe('v2');
  });

  test('a document renamed on the home screen while it was open keeps its new name', async () => {
    const { vault, tracker } = await setup();
    const stored = await vault.write('draft.docx', bytes('v1'));
    tracker.opened({ id: stored.id, name: stored.name });
    await vault.rename(stored.id, 'final.docx');
    // The editor still has the old name, and takes the one it is given back.
    expect(await tracker.save('draft.docx', bytes('v2'), false)).toBe('final.docx');
    expect(await tracker.save('final.docx', bytes('v3'), false)).toBe('final.docx');
    expect(vault.list().map((e) => e.name)).toEqual(['final.docx']);
    expect(text(await vault.read(stored.id))).toBe('v3');
  });

  test('a stored document with the name of a new file is updated in place, and stays locked', async () => {
    const { vault, tracker } = await setup();
    // Word's own name for a new file: it comes with many imported ones.
    const stored = await vault.write('Document1.docx', bytes('v1'));
    await vault.lockDoc(stored.id, 'a passphrase');
    const shown = tracker.opened({ id: stored.id, name: stored.name });
    const again = await tracker.save(shown, bytes('v2'), false);
    if (!again) throw new Error('not saved');
    await tracker.save(again, bytes('v3'), false);
    expect(vault.list().map((e) => [e.name, e.lock !== undefined])).toEqual([['Document1.docx', true]]);
    expect(text(await vault.read(stored.id))).toBe('v3');
    // File > New in its place: the editor names it Document1.docx.
    expect(await tracker.save('Document1.docx', bytes('new'), false)).toBe('Document1 (2).docx');
    expect(text(await vault.read(stored.id))).toBe('v3');
  });

  test('save as onto an existing name needs confirmation', async () => {
    let asked = 0;
    const { vault, tracker } = await setup({ askName: async () => 'other.docx', confirmReplace: async () => { asked++; return false; } });
    const other = await vault.write('other.docx', bytes('keep'));
    expect(await tracker.save('mine.docx', bytes('new'), true)).toBeNull();
    expect(asked).toBe(1);
    expect(text(await vault.read(other.id))).toBe('keep');
  });

  test('save as to a fresh name creates a new entry', async () => {
    const { vault, tracker } = await setup({ askName: async () => 'copy.docx' });
    const stored = await vault.write('report.docx', bytes('v1'));
    tracker.opened({ id: stored.id, name: stored.name });
    expect(await tracker.save('report.docx', bytes('v2'), true)).toBe('copy.docx');
    expect(vault.list()).toHaveLength(2);
    expect(text(await vault.read(stored.id))).toBe('v1');
  });

  test('Save As asks again when the document it would replace was renamed, changed or deleted meanwhile', async () => {
    let meanwhile: (() => Promise<unknown>) | null = null;
    const asked: string[] = [];
    const { vault, tracker } = await setup({
      askName: async () => 'Plan.docx',
      confirmReplace: async (name) => {
        asked.push(name);
        await meanwhile?.();
        meanwhile = null;
        return true;
      },
    });
    const plan = await vault.write('Plan.docx', bytes('plan'));
    const draft = await vault.write('Draft.docx', bytes('draft'));
    const saveAs = (): Promise<string | null> => {
      tracker.opened({ id: draft.id, name: draft.name });
      return tracker.save('Draft.docx', bytes('draft'), true);
    };
    meanwhile = () => vault.write('Plan.docx', bytes('newer'), plan.id);
    expect(await saveAs()).toBe('Plan.docx');
    expect(asked).toEqual(['Plan.docx', 'Plan.docx']);
    // No longer there under that name: nothing is left to replace
    await vault.write('Plan.docx', bytes('plan'), plan.id);
    meanwhile = () => vault.rename(plan.id, 'Archive.docx');
    expect(await saveAs()).toBe('Plan.docx');
    expect(vault.entry(plan.id)?.name).toBe('Archive.docx');
    expect(text(await vault.read(plan.id))).toBe('plan');
    meanwhile = () => vault.remove(tracker.currentId ?? '');
    tracker.opened({ id: vault.list().find((e) => e.name === 'Plan.docx')!.id, name: 'Plan.docx' });
    expect(await saveAs()).toBe('Plan.docx');
  });

  test('Save As under a name that two documents have replaces the one on screen, or none', async () => {
    const { vault, tracker } = await setup({ confirmReplace: async () => true });
    // As a sync leaves them, made apart on two devices.
    const open = await vault.write('Plan.docx', bytes('open'), undefined, { modified: 1000 });
    const other = await vault.write('Plan.docx', bytes('other'), undefined, { modified: 2000 });
    tracker.opened({ id: open.id, name: open.name });
    await tracker.save('Plan.docx', bytes('mine'), true);
    expect([text(await vault.read(open.id)), text(await vault.read(other.id))]).toEqual(['mine', 'other']);
    // From a third document: which one is meant cannot be told.
    const third = await vault.write('Third.docx', bytes('third'));
    const asked = new SaveTracker(vault, { askName: async () => 'plan.docx', confirmReplace: async () => true });
    asked.opened({ id: third.id, name: third.name });
    expect(await asked.save('Third.docx', bytes('copy'), true)).toBe('plan (2).docx');
    expect([text(await vault.read(open.id)), text(await vault.read(other.id))]).toEqual(['mine', 'other']);
  });
});
