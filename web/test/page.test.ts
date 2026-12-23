// SPDX-License-Identifier: AGPL-3.0-only
// What the published pages tell a browser or a search engine about the site.
import { expect, test } from 'bun:test';

const read = (path: string): Promise<string> => Bun.file(new URL(`../${path}`, import.meta.url)).text();

test('the pages have a description and an icon that exists', async () => {
  for (const page of ['index.html', 'live.html']) {
    const html = await read(page);
    expect(html).toMatch(/<meta name="description" content="[^"]{40,160}" \/>/);
    const icon = /<link rel="icon" href="\.\/([^"]+)"/.exec(html)?.[1] ?? 'none';
    expect(await read(`public/${icon}`)).toStartWith('<svg');
  }
});

test('the installed app is told apart from the other sites of the origin', async () => {
  expect(await read('index.html')).toContain('<link rel="manifest" href="./manifest.webmanifest" />');
  const manifest = JSON.parse(await read('public/manifest.webmanifest')) as Record<string, unknown>;
  expect(manifest).toMatchObject({ id: '/sealoffice/', start_url: './', scope: './' });
  for (const { src } of manifest.icons as { src: string }[]) expect(await read(`public/${src}`)).toStartWith('<svg');
});
