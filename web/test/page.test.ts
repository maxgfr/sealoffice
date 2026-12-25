// SPDX-License-Identifier: AGPL-3.0-only
// What the published pages tell a browser or a search engine about the site.
import { expect, test } from 'bun:test';

const read = (path: string): Promise<string> => Bun.file(new URL(`../${path}`, import.meta.url)).text();

test('the pages have a description and an icon that exists', async () => {
  for (const page of ['index.html', 'live.html']) {
    const html = await read(page);
    expect(html).toMatch(/<meta name="description" content="[^"]{40,160}" \/>/);
    const icons = [...html.matchAll(/<link rel="icon" href="\.\/([^"]+)"/g)].map((icon) => icon[1] ?? 'none');
    expect(icons.filter((icon) => icon.endsWith('.svg'))).not.toEqual([]);
    for (const icon of icons) expect(await read(`public/${icon}`)).toStartWith(icon.endsWith('.ico') ? '\0\0\x01\0' : '<svg');
  }
});

test('the home page has one address, says it once, and links to the pages that explain the app', async () => {
  const html = await read('index.html');
  expect(html.match(/<link rel="canonical" href="[^"]*" \/>/g)).toEqual(['<link rel="canonical" href="https://sealoffice.maxgfr.fr/" />']);
  const data = /<script type="application\/ld\+json">([^<]*)<\/script>/.exec(html)?.[1] ?? '';
  expect(JSON.parse(data)).toMatchObject({ '@type': 'WebApplication', url: 'https://sealoffice.maxgfr.fr/' });
  expect(html).toContain('<a href="./about/">');
  for (const page of ['about/index.html', 'about/fr/index.html']) expect(await read(`public/${page}`)).toContain('<h1>');
});

test('the installed app is the whole site, whatever page it was installed from', async () => {
  expect(await read('index.html')).toContain('<link rel="manifest" href="./manifest.webmanifest" />');
  const manifest = JSON.parse(await read('public/manifest.webmanifest')) as Record<string, unknown>;
  expect(manifest).toMatchObject({ id: '/', start_url: './', scope: './' });
  for (const { src } of manifest.icons as { src: string }[]) expect(await read(`public/${src}`)).toStartWith('<svg');
});
