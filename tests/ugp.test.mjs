import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const launcherSource = await readFile(new URL('../internals/games/ugp.js', import.meta.url), 'utf8');
const gameCatalog = await readFile(new URL('../internals/games/UGS/index.html', import.meta.url), 'utf8');
const providers = JSON.parse(await readFile(new URL('../internals/games/providers.json', import.meta.url), 'utf8'));

test('restores the internal UGS provider and loads its game launcher', () => {
  assert.ok(providers.some(provider => provider.title === 'UGS' && provider.url === 'internal'));
  assert.match(gameCatalog, /<script src="\.\.\/ugp\.js"><\/script>/);
  assert.match(gameCatalog, /id="gamePlayerFrame"/);
});

test('opens game HTML in the embedded player instead of a popup', () => {
  const overlay = { hidden: true };
  const operations = [];
  const gameDocument = {
    open() { operations.push('open'); },
    write(content) { operations.push(['write', content]); },
    close() { operations.push('close'); }
  };
  const gameWindow = { document: gameDocument };
  const frame = { contentWindow: gameWindow, contentDocument: gameDocument };
  let closeHandler;
  const closeButton = {
    addEventListener(type, handler) {
      assert.equal(type, 'click');
      closeHandler = handler;
    }
  };
  const elements = new Map([
    ['gamePlayerOverlay', overlay],
    ['gamePlayerFrame', frame],
    ['closeGamePlayer', closeButton]
  ]);
  const nativeOpenCalls = [];
  const window = {
    open(...args) {
      nativeOpenCalls.push(args);
      return 'native-window';
    }
  };
  const document = { getElementById: id => elements.get(id) };

  vm.runInNewContext(launcherSource, { window, document });

  const game = window.open('about:blank', '_blank');
  assert.equal(game, gameWindow);
  assert.equal(overlay.hidden, false);
  game.document.open();
  game.document.write('<h1>Game</h1>');
  game.document.close();
  assert.deepEqual(operations, ['open', ['write', '<h1>Game</h1>'], 'close']);

  assert.equal(window.open('https://example.com/', '_blank'), 'native-window');
  assert.deepEqual(nativeOpenCalls, [['https://example.com/', '_blank', undefined]]);

  closeHandler();
  assert.equal(overlay.hidden, true);
  assert.deepEqual(operations.slice(-3), ['open', ['write', ''], 'close']);
});
