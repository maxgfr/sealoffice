// SPDX-License-Identifier: AGPL-3.0-only
// The file on disk linked to the document of a live session.
import { describe, expect, test } from 'bun:test';
import { LinkedFile } from '../src/diskfile';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('linked file of a live session', () => {
  test('one write at a time, and the newest version ends up in the file', async () => {
    const written: string[] = [];
    let writing = 0;
    const links = {
      write: async (id: string, data: Uint8Array): Promise<void> => {
        expect(++writing).toBe(1);
        await Bun.sleep(5);
        written.push(`${id}:${new TextDecoder().decode(data)}`);
        writing--;
      },
    };
    const file = new LinkedFile(links, 'doc', () => undefined);
    for (const text of ['one', 'two', 'three']) file.write(bytes(text));
    await file.settled(1000);
    expect(written).toEqual(['doc:one', 'doc:three']);
  });

  test('a file that cannot be written is reported once, and again after it worked', async () => {
    let allowed = false;
    const reports: unknown[] = [];
    const links = {
      write: async (): Promise<void> => {
        if (!allowed) throw new Error('no permission');
      },
    };
    const file = new LinkedFile(links, 'doc', (error) => reports.push(error));
    const save = async (): Promise<void> => {
      file.write(bytes('x'));
      await file.settled(1000);
    };
    await save();
    await save();
    expect(reports).toHaveLength(1);
    allowed = true;
    await save();
    allowed = false;
    await save();
    expect(reports).toHaveLength(2);
  });

  test('leaving does not wait for ever for a disk that hangs', async () => {
    const file = new LinkedFile({ write: () => new Promise<void>(() => undefined) }, 'doc', () => undefined);
    file.write(bytes('x'));
    await file.settled(20);
  });

  test('both saves of the live page write the linked file, and leaving waits for it', async () => {
    const source = await Bun.file(new URL('../src/live/ui.ts', import.meta.url)).text();
    expect(source.match(/host\.vault\.write\(/g)).toHaveLength(2);
    expect(source.match(/linkedFile\?\.write\(/g)).toHaveLength(2);
    expect(source).toContain('linkedFile?.settled(');
  });
});
