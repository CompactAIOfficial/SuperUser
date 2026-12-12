import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const singlefile = await readFile(new URL('../singlefile/index.html', import.meta.url), 'utf8');

for (const [label, html] of [['app', source], ['single-file build', singlefile]]) {
  test(`${label} exposes the cloak options and lazy-loads the disguise`, () => {
    for (const id of ['disguisePageBtn', 'cloakPageBtn', 'launchAboutBlankBtn']) {
      assert.match(html, new RegExp(`id="${id}"`));
    }
    assert.match(html, /<title>SuperUser Proxy<\/title>/);
    assert.match(html, /titleOverride = 'Redwood Academy'/);
    assert.match(html, /mockupFrame\.src = appPath\('Mockups\/learning\.html'\)/);
    assert.match(html, /learningMockupFrame" title="Redwood Academy" loading="lazy"/);
    assert.match(html, /type: 'superuser:title', title: nextTitle/);
    assert.match(html, /event\.data\?\.type !== 'superuser:title'/);
    assert.doesNotMatch(html, /getElementById\('learningMockupFrame'\)\.src = appPath/);
  });
}
