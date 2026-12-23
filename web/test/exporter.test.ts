// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { DOWNLOAD_FORMATS, download, downloadLabel } from '../src/exporter';
import { FakePage } from './dom';

let page: FakePage;
let restore: () => void;
beforeEach(() => {
  page = new FakePage();
  restore = page.install();
});
afterEach(() => restore());

test('the plain download is named by what it is: it holds the last changes, not the file as it came', () => {
  const plain = (name: string) => downloadLabel('plain', name);
  expect(plain('Letter.docx')).toBe('Word file (.docx)');
  expect(plain('Letter.v2.DOCM')).toBe('Word file (.docm)');
  expect(plain('Budget.xlsx')).toBe('Excel file (.xlsx)');
  expect(plain('Talk.pptx')).toBe('PowerPoint file (.pptx)');
  expect(plain('Export.csv')).toBe('CSV file (.csv)');
  for (const format of DOWNLOAD_FORMATS) expect(downloadLabel(format, 'Letter.docx')).not.toMatch(/original/i);
});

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
