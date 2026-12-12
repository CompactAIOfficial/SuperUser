import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const engineSource = await readFile(new URL('../internals/gust/engine.js', import.meta.url), 'utf8');
const engineHtml = await readFile(new URL('../internals/gust/engine.html', import.meta.url), 'utf8');
const libcurlSource = await readFile(new URL('../internals/gust/libcurl.js', import.meta.url), 'utf8');
const appSource = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const pageBridgeStart = engineSource.indexOf('  function pageBridge(');
const pageBridgeEnd = engineSource.indexOf('\n  async function navigate', pageBridgeStart);
const pageBridgeSource = engineSource.slice(pageBridgeStart, pageBridgeEnd).trim();

function createEngineHarness({ loadError, fetchFailures = 0 } = {}) {
  const messages = [];
  const listeners = new Map();
  const requests = [];
  const initializationCalls = [];
  const loggedErrors = [];
  let remainingFetchFailures = fetchFailures;
  const parent = {
    postMessage(message) {
      messages.push(message);
    }
  };
  const page = {
    contentWindow: { focus() {} },
    loadListeners: [],
    addEventListener(type, callback, options) {
      if (type !== 'load') return;
      this.loadListeners.push({ callback, once: options?.once });
    },
    dispatchLoad() {
      for (const listener of this.loadListeners) listener.callback();
      this.loadListeners = this.loadListeners.filter(listener => !listener.once);
    },
    set src(value) {
      this.loadedSource = value;
      queueMicrotask(() => this.dispatchLoad());
    }
  };
  const session = {
    set_connections() {},
    close() {},
    async fetch(url, options) {
      requests.push({ url, options });
      if (remainingFetchFailures > 0) {
        remainingFetchFailures--;
        throw new Error('Temporary Wisp connection failure');
      }
      return {
        url,
        status: 200,
        statusText: 'OK',
        headers: {
          get(name) {
            return name.toLowerCase() === 'content-type' ? 'image/png' : null;
          },
          entries() {
            return [['content-type', 'image/png']];
          }
        },
        async arrayBuffer() {
          return new Uint8Array([1, 2, 3]).buffer;
        }
      };
    }
  };
  const libcurl = {
    websocket_url: null,
    set_websocket(url) {
      initializationCalls.push('set_websocket');
      this.websocket_url = url;
    },
    async load_wasm() {
      initializationCalls.push('load_wasm');
      if (loadError) throw loadError;
    },
    HTTPSession: class {
      constructor() {
        return session;
      }
    }
  };
  const window = {
    SuperUserLibcurl: libcurl,
    addEventListener(type, callback) {
      listeners.set(type, callback);
    }
  };
  const document = {
    getElementById(id) {
      assert.equal(id, 'page');
      return page;
    }
  };
  const context = {
    window,
    parent,
    document,
    location: { origin: 'https://superuser.test', href: 'https://superuser.test/internals/gust/engine.html' },
    localStorage: { getItem: () => 'wss://relay.example/wisp/' },
    URL,
    Blob,
    TextDecoder,
    Uint8Array,
    console: {
      error(...args) {
        loggedErrors.push(args);
      }
    },
    setTimeout,
    clearTimeout,
    Map,
    Set,
    Promise,
    Error,
    DOMException
  };
  vm.runInNewContext(engineSource, context);

  return {
    messages,
    requests,
    initializationCalls,
    loggedErrors,
    async send(data) {
      await listeners.get('message')({
        source: parent,
        origin: context.location.origin,
        data
      });
    },
    async sendFromPage(data) {
      await listeners.get('message')({
        source: page.contentWindow,
        origin: 'null',
        data
      });
    }
  };
}

test('initializes libcurl on the saved Wisp URL and loads through it', async () => {
  const engine = createEngineHarness();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(engine.initializationCalls, ['load_wasm', 'set_websocket']);
  assert.ok(engine.messages.some(message => message.type === 'superuser:gust-ready'));
  await engine.send({
    type: 'superuser:gust-navigate',
    url: 'https://example.com/image.png',
    wisp: 'wss://relay.example/wisp/'
  });

  assert.equal(engine.requests.length, 1);
  assert.equal(engine.requests[0].url, 'https://example.com/image.png');
  assert.equal(engine.requests[0].options.redirect, 'manual');
  assert.equal(engine.requests[0].options.credentials, 'include');
  assert.ok(engine.messages.some(message =>
    message.type === 'superuser:gust-location' && message.url === 'https://example.com/image.png'),
  JSON.stringify(engine.messages));
  assert.ok(engine.messages.some(message =>
    message.type === 'superuser:gust-loaded' && message.url === 'https://example.com/image.png'),
  JSON.stringify(engine.messages));
});

test('retries transient GUST resource failures and reports loaded after the frame load', async () => {
  const engine = createEngineHarness({ fetchFailures: 1 });
  await new Promise(resolve => setImmediate(resolve));
  await engine.send({
    type: 'superuser:gust-navigate',
    url: 'https://example.com/image.png',
    wisp: 'wss://relay.example/wisp/'
  });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(engine.requests.length, 2);
  assert.ok(engine.messages.some(message =>
    message.type === 'superuser:gust-loaded' &&
    message.url === 'https://example.com/image.png'));
});

test('opens target-blank links in a new SuperUser tab', async () => {
  const engine = createEngineHarness();
  await new Promise(resolve => setImmediate(resolve));
  await engine.sendFromPage({
    type: 'navigate',
    url: 'https://example.com/next',
    newTab: true
  });

  assert.ok(engine.messages.some(message =>
    message.type === 'superuser:gust-open' &&
    message.url === 'https://example.com/next'));
});

test('preserves string errors from libcurl WASM initialization', async () => {
  const engine = createEngineHarness({ loadError: 'failed to load wasm binary file' });
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(engine.messages.some(message =>
    message.type === 'superuser:gust-error' &&
    message.message === 'failed to load wasm binary file'));
  assert.equal(engine.loggedErrors[0][1], 'failed to load wasm binary file');
});

test('resolves libcurl WASM relative to the runtime script directory', () => {
  assert.match(libcurlSource, /wasmBinaryFile\s*=\s*"libcurl\.wasm";if\(!isDataURI\(wasmBinaryFile\)\)\{wasmBinaryFile=locateFile\(wasmBinaryFile\)\}/);

  const scriptUrl = new URL('./libcurl.js', 'https://superuser.test/internals/gust/engine.html');
  const scriptDirectory = new URL('.', scriptUrl).href;
  assert.equal(new URL('libcurl.wasm', scriptDirectory).href,
    'https://superuser.test/internals/gust/libcurl.wasm');
  assert.ok(!engineHtml.includes('window.Module'));
});

test('exposes GUST favicon metadata and target-blank navigations to the app', () => {
  assert.match(engineSource, /querySelector\('link\[rel~="icon" i\]'\)/);
  assert.match(engineSource, /report\('loaded', \{ url: baseUrl, title, favicon \}\)/);
  assert.match(appSource, /typeof event\.data\.favicon === 'string' && event\.data\.favicon\.startsWith\('data:image\/'\)/);
  assert.match(appSource, /event\.data\?\.type === 'superuser:gust-open'/);
  const clickBridge = engineSource.match(/window\.addEventListener\('click', event => \{([\s\S]*?)\n    \}\);/)?.[1];
  const submitBridge = engineSource.match(/window\.addEventListener\('submit', event => \{([\s\S]*?)\n    \}, true\);/)?.[1];
  assert.ok(clickBridge);
  assert.ok(submitBridge);
  assert.match(clickBridge, /bridgeParent\.postMessage/);
  assert.match(submitBridge, /bridgeParent\.postMessage/);
  assert.match(clickBridge, /event\.defaultPrevented/);
  assert.doesNotMatch(submitBridge, /event\.defaultPrevented/);
  assert.doesNotMatch(engineSource, /event\.stopImmediatePropagation\(\)/);
});

test('keeps an initialized GUST engine available after a navigation error', () => {
  const errorHandler = appSource.match(/if \(event\.data\?\.type === 'superuser:gust-error'\) \{([\s\S]*?)\n    \}/)?.[1];
  assert.ok(errorHandler);
  assert.doesNotMatch(errorHandler, /tab\.gustReady\s*=\s*false/);
});

test('bridges unhandled links and search forms without overriding page handlers', () => {
  const messages = [];
  const windowListeners = new Map();
  const documentListeners = new Map();
  class FormDataMock {
    constructor(form) {
      this.entries = form.entries;
    }

    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }
  class HTMLFormElementMock {
    constructor() {
      this.method = 'get';
      this.action = 'https://www.google.com/search';
      this.target = '';
      this.entries = [['q', 'guest search']];
    }
  }
  const window = {
    parent: {
      postMessage(message) {
        messages.push(message);
      }
    },
    addEventListener(type, callback, options) {
      windowListeners.set(type, { callback, options });
    }
  };
  const document = {
    baseURI: 'https://www.google.com/',
    addEventListener(type, callback, options) {
      documentListeners.set(type, { callback, options });
    }
  };
  const pageBridge = vm.runInNewContext(`(${pageBridgeSource})`, {
    window,
    document,
    URL,
    URLSearchParams,
    Headers,
    Request,
    Response,
    FormData: FormDataMock,
    HTMLFormElement: HTMLFormElementMock,
    EventTarget,
    Event,
    DOMException,
    TextDecoder,
    Blob,
    setTimeout,
    clearTimeout,
    console
  });
  pageBridge('https://www.google.com/', 'https://www.google.com', {}, {});

  const clickListener = windowListeners.get('click');
  assert.ok(clickListener?.callback);
  assert.notEqual(clickListener.options, true);
  assert.equal(documentListeners.has('click'), false);
  const anchor = {
    target: '',
    getAttribute: () => '/search?q=guest'
  };
  clickListener.callback({
    defaultPrevented: false,
    target: { closest: () => anchor },
    preventDefault() { this.defaultPrevented = true; }
  });
  assert.equal(messages[0].type, 'navigate');
  assert.equal(messages[0].url, 'https://www.google.com/search?q=guest');
  clickListener.callback({
    defaultPrevented: true,
    target: { closest: () => anchor },
    preventDefault() { this.defaultPrevented = true; }
  });
  assert.equal(messages.length, 1);

  const submitListener = windowListeners.get('submit');
  assert.ok(submitListener?.callback);
  assert.equal(submitListener.options, true);
  assert.equal(documentListeners.has('submit'), false);
  submitListener.callback({
    defaultPrevented: false,
    target: new HTMLFormElementMock(),
    preventDefault() { this.defaultPrevented = true; }
  });
  assert.equal(messages[1].type, 'navigate');
  assert.equal(messages[1].url, 'https://www.google.com/search?q=guest+search');
  submitListener.callback({
    defaultPrevented: true,
    target: new HTMLFormElementMock(),
    preventDefault() { this.defaultPrevented = true; }
  });
  assert.equal(messages.length, 3);
});

test('rejects unsupported navigation schemes explicitly', async () => {
  const engine = createEngineHarness();
  await new Promise(resolve => setImmediate(resolve));
  await engine.send({
    type: 'superuser:gust-navigate',
    url: 'ftp://example.com/file',
    wisp: 'wss://relay.example/wisp/'
  });

  assert.ok(engine.messages.some(message =>
    message.type === 'superuser:gust-error' && message.message.includes('ftp:')));
});
