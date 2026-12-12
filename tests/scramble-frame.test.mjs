import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const moduleSource = await readFile(new URL('../assets/js/scramble-frame.js', import.meta.url), 'utf8');
const appSource = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const singleFileSource = await readFile(new URL('../singlefile/index.html', import.meta.url), 'utf8');

test('creates the browser iframe inside a closed shadow root', () => {
  const elements = [];
  const document = {
    createElement(tagName) {
      const element = {
        tagName: tagName.toUpperCase(),
        style: {},
        attachShadow(options) {
          this.shadowOptions = options;
          const { mode } = options;
          this.shadowMode = mode;
          this.shadowRootContent = {
            appendChild(child) {
              child.parentNode = this;
            }
          };
          return this.shadowRootContent;
        }
      };
      elements.push(element);
      return element;
    }
  };
  const window = {};
  vm.runInNewContext(moduleSource, { document, window });

  const { host, frame } = window.ScrambleFrame.create({
    className: 'browser-tab-frame',
    title: 'SuperUser Browser',
    allow: 'fullscreen'
  });

  assert.equal(host.tagName, 'DIV');
  assert.equal(host.className, 'browser-tab-frame');
  assert.equal(host.shadowMode, 'closed');
  assert.equal(host.shadowOptions.delegatesFocus, true);
  assert.equal(host.style.pointerEvents, 'auto');
  assert.equal(frame.tagName, 'IFRAME');
  assert.equal(frame.title, 'SuperUser Browser');
  assert.equal(frame.allow, 'fullscreen');
  assert.equal(frame.tabIndex, 0);
  assert.equal(frame.parentNode, host.shadowRootContent);
  assert.match(frame.style.cssText, /width:100%;height:100%;.*pointer-events:auto;touch-action:auto/);
  assert.equal(elements.length, 2);
});

test('uses ScrambleFrame for app tabs and inlines it in the single-file build', () => {
  assert.match(appSource, /window\.ScrambleFrame\.create\(/);
  assert.match(appSource, /tab\.frameHost\.classList\.add\('active'\)/);
  assert.match(singleFileSource, /window\.ScrambleFrame = Object\.freeze\(\{ create \}\)/);
});
