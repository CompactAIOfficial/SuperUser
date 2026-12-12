'use strict';

(() => {
  const libcurl = window.SuperUserLibcurl;
  const page = document.getElementById('page');
  const pageWindow = () => page.contentWindow;
  const objectUrls = new Set();
  const resourceCache = new Map();
  const localStorageByOrigin = new Map();
  const sessionStorageByOrigin = new Map();
  let session;
  let activeUrl = '';
  let initialized = false;
  let navigationSequence = 0;

  function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
  }

  function report(type, fields = {}) {
    parent.postMessage({ type: `superuser:gust-${type}`, ...fields }, location.origin);
  }

  function errorMessage(error, fallback) {
    if (typeof error === 'string' && error) return error;
    if (error instanceof Error && error.message) return error.message;
    if (error != null) return String(error);
    return fallback;
  }

  function makeObjectUrl(content, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    objectUrls.add(url);
    return url;
  }

  function clearObjectUrls() {
    for (const url of objectUrls) URL.revokeObjectURL(url);
    objectUrls.clear();
    resourceCache.clear();
  }

  function decodeText(buffer) {
    return new TextDecoder().decode(buffer);
  }

  function encodeBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  }

  function responseDataUrl(response) {
    return `data:${response.type || 'application/octet-stream'};base64,${encodeBase64(response.body)}`;
  }

  async function fetchThroughWisp(url, options = {}) {
    if (!session) throw new Error('GUST engine is not initialized');
    let target = new URL(url, activeUrl).href;
    let method = options.method || 'GET';
    let body = options.body;

    for (let redirects = 0; redirects < 10; redirects++) {
      let response;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await session.fetch(target, {
            method,
            headers: options.headers || {},
            body,
            redirect: 'manual',
            credentials: options.credentials || 'include'
          });
        } catch (error) {
          if (!['GET', 'HEAD'].includes(method) || attempt >= 2) throw error;
          await delay(150 * (attempt + 1));
          continue;
        }
        if (!['GET', 'HEAD'].includes(method) ||
            ![502, 503, 504].includes(response.status) || attempt >= 2) break;
        await delay(150 * (attempt + 1));
      }
      const locationHeader = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !locationHeader) {
        return {
          url: response.url || target,
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers.entries()),
          type: response.headers.get('content-type')?.split(';', 1)[0] || '',
          body: await response.arrayBuffer()
        };
      }

      target = new URL(locationHeader, target).href;
      if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
    }
    throw new Error(`Too many redirects while requesting ${url}`);
  }

  async function fetchResource(url) {
    const absoluteUrl = new URL(url, activeUrl).href;
    if (!resourceCache.has(absoluteUrl)) {
      const request = fetchThroughWisp(absoluteUrl);
      resourceCache.set(absoluteUrl, request);
      request.catch(() => {
        if (resourceCache.get(absoluteUrl) === request) resourceCache.delete(absoluteUrl);
      });
    }
    return resourceCache.get(absoluteUrl);
  }

  async function runResourceJobs(jobs, concurrency = 8) {
    let nextJob = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (nextJob < jobs.length) {
        const job = jobs[nextJob++];
        await job();
      }
    }));
  }

  async function rewriteCss(css, baseUrl, depth = 0) {
    if (depth > 4) return css;
    const imports = [...css.matchAll(/@import\s+(?:url\()?["']?([^"')\s;]+)["']?\)?([^;]*);/gi)];
    for (const match of imports.reverse()) {
      try {
        const imported = await fetchResource(new URL(match[1], baseUrl));
        if (imported.status >= 400) throw new Error(`HTTP ${imported.status}`);
        const nested = await rewriteCss(decodeText(imported.body), imported.url || baseUrl, depth + 1);
        const nestedCss = new TextEncoder().encode(nested);
        const replacement = `@import url("${responseDataUrl({
          type: 'text/css',
          body: nestedCss.buffer
        })}")${match[2]};`;
        css = css.slice(0, match.index) + replacement + css.slice(match.index + match[0].length);
      } catch (error) {
        console.warn('[GUST engine] Could not load stylesheet import:', match[1], error);
        css = css.replace(match[0], '');
      }
    }

    const resources = [...css.matchAll(/url\(\s*(["']?)(?!data:|blob:|#)([^"')]+)\1\s*\)/gi)];
    for (const match of resources.reverse()) {
      const target = match[2].trim();
      try {
        const response = await fetchResource(new URL(target, baseUrl));
        if (response.status >= 400) throw new Error(`HTTP ${response.status}`);
        const replacement = `url("${responseDataUrl(response)}")`;
        css = css.slice(0, match.index) + replacement + css.slice(match.index + match[0].length);
      } catch (error) {
        console.warn('[GUST engine] Could not load stylesheet resource:', target, error);
        css = css.slice(0, match.index) + 'url("data:,")' + css.slice(match.index + match[0].length);
      }
    }
    return css;
  }

  async function rewriteResources(doc, baseUrl) {
    const jobs = [];
    for (const element of doc.querySelectorAll('script[src], link[rel~="stylesheet"][href], img[src], source[src], video[src], audio[src], video[poster], input[type="image"][src], object[data]')) {
      const attribute = element.hasAttribute('src') ? 'src'
        : element.hasAttribute('href') ? 'href'
          : element.hasAttribute('poster') ? 'poster' : 'data';
      const rawUrl = element.getAttribute(attribute);
      if (!rawUrl || /^(?:data:|blob:|javascript:|#)/i.test(rawUrl)) continue;
      jobs.push(async () => {
        try {
          const response = await fetchResource(new URL(rawUrl, baseUrl));
          if (response.status >= 400) throw new Error(`HTTP ${response.status}`);
          const mime = response.type || 'application/octet-stream';
          const content = element.tagName === 'LINK' && element.relList.contains('stylesheet')
            ? await rewriteCss(decodeText(response.body), response.url || baseUrl)
            : response.body;
          const bytes = typeof content === 'string' ? new TextEncoder().encode(content).buffer : content;
          element.setAttribute(attribute, responseDataUrl({ body: bytes, type: mime }));
        } catch (error) {
          console.warn('[GUST engine] Could not load page resource:', rawUrl, error);
          element.removeAttribute(attribute);
        }
      });
    }
    for (const style of doc.querySelectorAll('style')) {
      jobs.push(async () => {
        const css = await rewriteCss(style.textContent || '', baseUrl);
        style.textContent = css;
      });
    }
    for (const element of doc.querySelectorAll('img[srcset], source[srcset]')) {
      jobs.push(async () => {
        const srcset = element.getAttribute('srcset') || '';
        if (/(?:^|,)\s*data:/i.test(srcset)) return;
        const candidates = [];
        for (const candidate of srcset.split(',')) {
          const [rawUrl, ...descriptor] = candidate.trim().split(/\s+/);
          if (!rawUrl) continue;
          try {
            const response = await fetchResource(new URL(rawUrl, baseUrl));
            if (response.status >= 400) throw new Error(`HTTP ${response.status}`);
            candidates.push(`${responseDataUrl(response)} ${descriptor.join(' ')}`.trim());
          } catch (error) {
            console.warn('[GUST engine] Could not load srcset resource:', rawUrl, error);
          }
        }
        if (candidates.length) element.setAttribute('srcset', candidates.join(', '));
        else element.removeAttribute('srcset');
      });
    }
    await runResourceJobs(jobs);
  }

  async function getPageFavicon(doc, baseUrl) {
    const icon = doc.querySelector('link[rel~="icon" i]')?.getAttribute('href');
    if (!icon) return '';
    if (/^(?:data:image\/|blob:)/i.test(icon)) return icon;
    try {
      const response = await fetchResource(new URL(icon, baseUrl));
      if (response.status < 200 || response.status >= 300) return '';
      const mime = response.type || (/\.ico(?:$|[?#])/i.test(icon) ? 'image/x-icon' : '');
      if (!mime.startsWith('image/')) return '';
      return responseDataUrl({ ...response, type: mime });
    } catch (error) {
      console.warn('[GUST engine] Could not load page favicon:', icon, error);
      return '';
    }
  }

  function addPageBridge(doc, baseUrl) {
    doc.querySelectorAll('meta[http-equiv="refresh" i]').forEach(meta => meta.remove());
    doc.querySelectorAll('meta[http-equiv="content-security-policy" i]').forEach(meta => meta.remove());
    const csp = doc.createElement('meta');
    csp.httpEquiv = 'Content-Security-Policy';
    csp.content = [
      "default-src 'none'",
      "script-src 'unsafe-inline' 'unsafe-eval' blob: data:",
      "style-src 'unsafe-inline' blob: data:",
      "img-src blob: data:",
      "font-src blob: data:",
      "media-src blob: data:",
      "frame-src blob: data:",
      "connect-src 'none'",
      "form-action 'none'",
      "object-src 'none'"
    ].join('; ');
    doc.head.prepend(csp);

    const base = doc.createElement('base');
    base.href = baseUrl;
    doc.head.insertBefore(base, csp.nextSibling);

    const bridge = doc.createElement('script');
    const origin = new URL(baseUrl).origin;
    const localStorageSeed = Object.fromEntries(localStorageByOrigin.get(origin) || []);
    const sessionStorageSeed = Object.fromEntries(sessionStorageByOrigin.get(origin) || []);
    bridge.textContent =
      `(${pageBridge.toString()})(${JSON.stringify(baseUrl)},${JSON.stringify(origin)},` +
      `${JSON.stringify(localStorageSeed)},${JSON.stringify(sessionStorageSeed)});`;
    doc.head.insertBefore(bridge, base.nextSibling);
  }

  function pageBridge(baseUrl, origin, localSeed, sessionSeed) {
    let sequence = 0;
    const requests = new Map();
    const bridgeParent = window.parent;
    const resolveUrl = value => {
      try { return new URL(value, document.baseURI || baseUrl).href; }
      catch { return String(value); }
    };
    const request = (url, options = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      requests.set(id, { resolve, reject });
      const body = options.body;
      options.headers = options.headers instanceof Headers
        ? Object.fromEntries(options.headers.entries()) : options.headers;
      if (body && typeof body.arrayBuffer === 'function') {
        body.arrayBuffer().then(buffer => {
          bridgeParent.postMessage({ type: 'request', id, url, options: { ...options, body: buffer } }, '*', [buffer]);
        }, reject);
      } else {
        bridgeParent.postMessage({ type: 'request', id, url, options }, '*');
      }
    });

    window.addEventListener('message', event => {
      if (event.source !== bridgeParent || event.data?.type !== 'response') return;
      const pending = requests.get(event.data.id);
      if (!pending) return;
      requests.delete(event.data.id);
      if (event.data.error) {
        pending.reject(new TypeError(event.data.error));
      } else {
        const noBody = [204, 205, 304].includes(event.data.status);
        pending.resolve(new Response(noBody ? null : event.data.body, {
          status: event.data.status,
          statusText: event.data.statusText,
          headers: event.data.headers
        }));
      }
    });

    function createStorage(seed, area) {
      const values = new Map(Object.entries(seed || {}));
      return {
        get length() { return values.size; },
        key(index) { return [...values.keys()][index] ?? null; },
        getItem(key) { return values.get(String(key)) ?? null; },
        setItem(key, value) {
          key = String(key);
          value = String(value);
          values.set(key, value);
          bridgeParent.postMessage({ type: 'storage', origin, area, key, value }, '*');
        },
        removeItem(key) {
          key = String(key);
          values.delete(key);
          bridgeParent.postMessage({ type: 'storage', origin, area, key, value: null }, '*');
        },
        clear() {
          values.clear();
          bridgeParent.postMessage({ type: 'storage', origin, area, clear: true }, '*');
        }
      };
    }

    try {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        value: createStorage(localSeed, 'local')
      });
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        value: createStorage(sessionSeed, 'session')
      });
    } catch (error) {
      console.warn('[GUST engine] Could not install page storage adapters:', error);
    }

    window.fetch = (input, init = {}) => {
      const url = typeof input === 'string' || input instanceof URL ? input : input.url;
      const options = { ...init };
      if (!options.method && input instanceof Request) options.method = input.method;
      if (!options.headers && input instanceof Request) options.headers = Object.fromEntries(input.headers.entries());
      if (!options.body && input instanceof Request && !['GET', 'HEAD'].includes(input.method)) {
        options.body = input.clone();
      }
      return request(resolveUrl(url), options);
    };

    class ProxiedXMLHttpRequest extends EventTarget {
      constructor() {
        super();
        this.readyState = 0;
        this.status = 0;
        this.statusText = '';
        this.responseType = '';
        this.response = null;
        this.responseText = '';
        this.timeout = 0;
        this.withCredentials = false;
        this.requestHeaders = {};
        this.responseHeaders = {};
        this.onreadystatechange = null;
        this.onload = null;
        this.onerror = null;
        this.onabort = null;
        this.ontimeout = null;
        this.onloadend = null;
      }

      dispatch(type) {
        const event = new Event(type);
        this.dispatchEvent(event);
        this[`on${type}`]?.call(this, event);
      }

      open(method, url, async = true) {
        if (async === false) throw new DOMException('Synchronous requests are not supported', 'InvalidAccessError');
        this.method = String(method || 'GET').toUpperCase();
        this.url = resolveUrl(url);
        this.readyState = 1;
        this.dispatch('readystatechange');
      }

      setRequestHeader(name, value) {
        this.requestHeaders[name] = this.requestHeaders[name]
          ? `${this.requestHeaders[name]}, ${value}` : String(value);
      }

      async send(body = null) {
        if (this.readyState !== 1) throw new DOMException('Call open() before send()', 'InvalidStateError');
        this.dispatch('loadstart');
        let timeoutId;
        const timeout = this.timeout ? new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new DOMException('Request timed out', 'TimeoutError')), this.timeout);
        }) : null;
        try {
          const response = await (timeout
            ? Promise.race([request(this.url, { method: this.method, headers: this.requestHeaders, body }), timeout])
            : request(this.url, { method: this.method, headers: this.requestHeaders, body }));
          clearTimeout(timeoutId);
          this.status = response.status;
          this.statusText = response.statusText;
          this.responseHeaders = Object.fromEntries(response.headers.entries());
          this.readyState = 2;
          this.dispatch('readystatechange');
          const buffer = await response.arrayBuffer();
          this.readyState = 3;
          this.dispatch('readystatechange');
          this.responseText = new TextDecoder().decode(buffer);
          if (this.responseType === 'arraybuffer') this.response = buffer;
          else if (this.responseType === 'blob') this.response = new Blob([buffer], { type: response.headers.get('content-type') || '' });
          else if (this.responseType === 'json') {
            try { this.response = JSON.parse(this.responseText); } catch { this.response = null; }
          } else if (this.responseType === 'document') {
            this.response = new DOMParser().parseFromString(this.responseText, 'text/html');
          } else this.response = this.responseText;
          this.readyState = 4;
          this.dispatch('readystatechange');
          this.dispatch('load');
          this.dispatch('loadend');
        } catch (error) {
          clearTimeout(timeoutId);
          this.readyState = 4;
          this.dispatch('readystatechange');
          this.dispatch(error?.name === 'TimeoutError' ? 'timeout' : 'error');
          this.dispatch('loadend');
        }
      }

      abort() {
        this.readyState = 0;
        this.dispatch('abort');
      }

      getResponseHeader(name) {
        const entry = Object.entries(this.responseHeaders).find(([key]) => key.toLowerCase() === String(name).toLowerCase());
        return entry ? entry[1] : null;
      }

      getAllResponseHeaders() {
        return Object.entries(this.responseHeaders).map(([name, value]) => `${name}: ${value}\r\n`).join('');
      }
    }

    window.XMLHttpRequest = ProxiedXMLHttpRequest;

    window.addEventListener('click', event => {
      if (event.defaultPrevented) return;
      const anchor = event.target.closest?.('a[href], area[href]');
      if (!anchor) return;
      const target = anchor.getAttribute('href');
      if (!target || target.startsWith('#') || /^(?:javascript:|mailto:|tel:)/i.test(target)) return;
      event.preventDefault();
      bridgeParent.postMessage({
        type: 'navigate',
        url: resolveUrl(target),
        newTab: anchor.target === '_blank' || anchor.target === '_new'
      }, '*');
    });

    window.addEventListener('submit', event => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      event.preventDefault();
      const method = (form.method || 'GET').toUpperCase();
      const target = resolveUrl(form.action || baseUrl);
      const newTab = form.target === '_blank' || form.target === '_new';
      const values = new URLSearchParams(new FormData(form));
      if (method === 'GET') {
        const url = new URL(target);
        for (const [key, value] of values) url.searchParams.append(key, value);
        bridgeParent.postMessage({ type: 'navigate', url: url.href, newTab }, '*');
      } else {
        bridgeParent.postMessage({
          type: 'navigate',
          url: target,
          newTab,
          method,
          body: values.toString(),
          contentType: 'application/x-www-form-urlencoded;charset=UTF-8'
        }, '*');
      }
    }, true);

    window.open = (url, target) => {
      if (url) {
        bridgeParent.postMessage({
          type: 'navigate',
          url: resolveUrl(url),
          newTab: target == null || target === '' || target === '_blank' || target === '_new'
        }, '*');
      }
      return null;
    };
  }

  async function navigate(url, options = {}) {
    const target = new URL(url, activeUrl || location.href);
    if (!['http:', 'https:'].includes(target.protocol)) {
      throw new Error(`GUST engine cannot load ${target.protocol} URLs`);
    }
    activeUrl = target.href;
    const currentNavigation = ++navigationSequence;
    clearObjectUrls();
    const response = await fetchThroughWisp(activeUrl, options);
    if (response.status >= 400) throw new Error(`HTTP ${response.status} loading ${activeUrl}`);
    report('location', { url: response.url || activeUrl });
    const mime = response.type.toLowerCase();
    if (!mime.includes('html') && !mime.includes('xhtml')) {
      const fileUrl = makeObjectUrl(response.body, mime || 'application/octet-stream');
      page.addEventListener('load', () => {
        if (currentNavigation === navigationSequence) {
          report('loaded', { url: response.url, title: new URL(response.url).hostname });
        }
      }, { once: true });
      page.src = fileUrl;
      return;
    }

    const doc = new DOMParser().parseFromString(decodeText(response.body), 'text/html');
    if (!doc.head) {
      const head = doc.createElement('head');
      doc.documentElement.prepend(head);
    }
    const baseUrl = response.url || activeUrl;
    const title = doc.title || new URL(baseUrl).hostname;
    const favicon = await getPageFavicon(doc, baseUrl);
    await rewriteResources(doc, baseUrl);
    addPageBridge(doc, baseUrl);
    page.addEventListener('load', () => {
      if (currentNavigation === navigationSequence) {
        report('loaded', { url: baseUrl, title, favicon });
      }
    }, { once: true });
    page.srcdoc = `<!doctype html>${doc.documentElement.outerHTML}`;
  }

  async function initialize(wispUrl) {
    if (!libcurl) throw new Error('libcurl runtime did not load');
    if (!wispUrl || !/^wss?:\/\//i.test(wispUrl)) throw new Error('No valid Wisp URL is configured');
    await libcurl.load_wasm();
    libcurl.set_websocket(wispUrl);
    session = new libcurl.HTTPSession({ enable_cookies: true });
    session.set_connections(12, 8, 4);
    initialized = true;
    report('ready');
  }

  window.addEventListener('message', async event => {
    const message = event.data;
    if (event.source === pageWindow() && message?.type === 'storage' &&
        typeof message.origin === 'string' && ['local', 'session'].includes(message.area)) {
      const stores = message.area === 'local' ? localStorageByOrigin : sessionStorageByOrigin;
      const values = stores.get(message.origin) || new Map();
      if (message.clear) {
        values.clear();
      } else if (typeof message.key === 'string') {
        if (message.value == null) values.delete(message.key);
        else values.set(message.key, String(message.value));
      }
      stores.set(message.origin, values);
      return;
    }
    if (event.source === pageWindow() && message?.type === 'request') {
      try {
        const response = await fetchThroughWisp(message.url, message.options || {});
        const headers = Object.fromEntries(Object.entries(response.headers)
          .filter(([name]) => !['set-cookie', 'set-cookie2', 'content-length', 'transfer-encoding'].includes(name.toLowerCase())));
        const body = response.body;
        pageWindow().postMessage({
          type: 'response',
          id: message.id,
          status: response.status >= 200 && response.status <= 599 ? response.status : 200,
          statusText: response.statusText,
          headers,
          body
        }, '*', [body]);
      } catch (error) {
        pageWindow().postMessage({
          type: 'response',
          id: message.id,
          error: errorMessage(error, 'Wisp request failed')
        }, '*');
      }
      return;
    }

    if (event.source === pageWindow() && message?.type === 'navigate') {
      if (message.newTab && ['GET', undefined].includes(message.method)) {
        report('open', { url: message.url });
        return;
      }
      try {
        await navigate(message.url, {
          method: message.method || 'GET',
          body: message.body,
          headers: message.contentType ? { 'Content-Type': message.contentType } : {}
        });
      } catch (error) {
        report('error', { message: errorMessage(error, 'GUST engine navigation failed') });
      }
      return;
    }

    if (event.origin !== location.origin || event.source !== parent) return;
    if (message?.type === 'superuser:gust-navigate') {
      try {
        const wispUrl = message.wisp || localStorage.getItem('superuser_wisp_working');
        if (!initialized || (wispUrl && wispUrl !== libcurl.websocket_url)) {
          session?.close();
          initialized = false;
          await initialize(wispUrl);
        }
        await navigate(message.url, {
          method: message.method || 'GET',
          body: message.body,
          headers: message.contentType ? { 'Content-Type': message.contentType } : {}
        });
      } catch (error) {
        report('error', { message: errorMessage(error, 'GUST engine navigation failed') });
      }
    }
  });

  page.addEventListener('load', () => {
    try { page.contentWindow.focus(); } catch {}
  });

  initialize(localStorage.getItem('superuser_wisp_working') || '')
    .catch(error => {
      console.error('GUST engine initialization failed:', error);
      report('error', { message: errorMessage(error, 'GUST engine initialization failed') });
    });
})();
