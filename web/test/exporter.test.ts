// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { download } from '../src/exporter';
import { FakePage } from './dom';

let page: FakePage;
let restore: () => void;
beforeEach(() => {
  page = new FakePage();
  restore = page.install();
});
afterEach(() => restore());

test('a file offered for download stays readable while the browser asks what to do with it', () => {
  const delays: number[] = [];
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((_callback: () => void, ms: number) => {
    delays.push(ms);
    return 0;
  }) as unknown as typeof setTimeout);
  try {
    download({ name: 'a.docx', bytes: new Uint8Array([1]) });
  } finally {
    timer.mockRestore();
  }
  expect(page.downloads).toEqual(['a.docx']);
  expect(Math.min(...delays)).toBeGreaterThanOrEqual(30_000);
});
