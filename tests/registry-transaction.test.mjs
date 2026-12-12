import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const registrySource = await readFile(new URL('../assets/js/registry.js', import.meta.url), 'utf8');

function createStrictIndexedDb() {
  const records = new Map();
  const database = {
    objectStoreNames: { contains: () => true },
    transaction() {
      let active = true;
      const transaction = {
        oncomplete: null,
        onabort: null,
        onerror: null,
        objectStore() {
          const assertActive = () => {
            if (!active) throw new Error('Transaction is inactive');
          };
          const requestFor = result => {
            const request = {};
            queueMicrotask(() => {
              request.result = result();
              request.onsuccess?.();
              active = false;
              queueMicrotask(() => transaction.oncomplete?.());
            });
            return request;
          };
          return {
            getAll() {
              assertActive();
              return requestFor(() => [...records.values()]);
            },
            get(key) {
              assertActive();
              return requestFor(() => records.get(key));
            },
            put(record) {
              assertActive();
              records.set(record.hash, record);
            },
            delete(key) {
              assertActive();
              records.delete(key);
            }
          };
        }
      };
      return transaction;
    }
  };
  return {
    open() {
      const request = {};
      queueMicrotask(() => {
        request.result = database;
        request.onsuccess?.();
      });
      return request;
    }
  };
}

test('registry records and reads targets without writing after IndexedDB transactions deactivate', async () => {
  const sandbox = {
    indexedDB: createStrictIndexedDb(),
    crypto: webcrypto,
    URL,
    TextEncoder,
    TextDecoder,
    console
  };
  runInNewContext(registrySource, sandbox);

  const target = 'https://proxy-target.test/page.html';
  const hash = '0123456789abcdef';
  await sandbox.SuperUserRegistry.recordTarget(target, hash);
  assert.equal(await sandbox.SuperUserRegistry.lookupTarget(hash), target);
});
