import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const appSource = await readFile(new URL('../index.html', import.meta.url), 'utf8');

test('resolves app assets from the loaded app URL inside an about:blank wrapper', () => {
  const expression = appSource.match(/const APP_BASE_URL = ([^;]+);/)?.[1];
  assert.ok(expression);

  const base = vm.runInNewContext(expression, {
    URL,
    location: { href: 'https://proxy.example/SuperUser/index.html' }
  });

  assert.equal(base.href, 'https://proxy.example/SuperUser/');
  assert.equal(
    new URL('internals/gust/engine.html', base).href,
    'https://proxy.example/SuperUser/internals/gust/engine.html'
  );
});

test('only the top-level app auto-launches into about:blank after startup setup', () => {
  assert.match(
    appSource,
    /if \(window\.self === window\.top && !sessionStorage\.getItem\('su_page_blanked'\)\)\s*\{\s*launchInAboutBlank\(\);/
  );
  assert.doesNotMatch(appSource, /setTimeout\(\(\) => launchInAboutBlank\(\)/);
  const introHandler = appSource.match(/function finishIntro\(\)([\s\S]*?)introOverlay\.addEventListener/);
  assert.ok(introHandler);
  assert.doesNotMatch(introHandler[1], /launchInAboutBlank/);
});
