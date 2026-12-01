import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const workerSource = readFileSync(new URL('../dist/sw.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
const entryScript = indexHtml.match(/<script\b[^>]*\bsrc="([^"]+\.js)"/)[1];
const origin = 'https://vault.example.test';
const html = (body) => new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
const javascript = (body) => new Response(body, { headers: { 'Content-Type': 'text/javascript' } });
const urlOf = (request) => new URL(request.url ?? request, origin);

class WorkerRequest extends Request {
  constructor(input, options) {
    super(typeof input === 'string' ? urlOf(input) : input, options);
  }
}

async function createWorker(reply) {
  const requests = [];
  const fetch = async (request) => {
    const url = urlOf(request);
    assert.equal(url.origin, origin);
    requests.push(url.pathname);
    return reply(url.pathname);
  };

  const stores = new Map();
  const caches = {
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
    async open(name) {
      if (!stores.has(name)) {
        const entries = new Map();
        stores.set(name, {
          async match(request) { return entries.get(urlOf(request).href)?.clone(); },
          async put(request, response) { entries.set(urlOf(request).href, response.clone()); },
          async delete(request) { return entries.delete(urlOf(request).href); },
          async keys() { return [...entries.keys()].map((url) => new Request(url)); },
          async add(request) {
            const response = await fetch(request);
            if (!response.ok) throw new Error(`Cannot cache ${urlOf(request).pathname}`);
            await this.put(request, response);
          },
          async addAll(list) { await Promise.all(list.map((request) => this.add(request))); },
        });
      }
      return stores.get(name);
    },
  };

  const listeners = new Map();
  const self = {
    location: new URL(origin),
    addEventListener(type, listener) { listeners.set(type, listener); },
    async skipWaiting() {},
  };
  const [shellName, runtimeName] = runInNewContext(
    `${workerSource}\n;[APP_SHELL_CACHE, RUNTIME_CACHE]`,
    { self, caches, fetch, Request: WorkerRequest, Response, URL, navigator: { onLine: true } },
    { filename: 'dist/sw.js' },
  );

  function dispatch(type, path, mode = 'cors') {
    const request = path && new WorkerRequest(path);
    if (request) Object.defineProperties(request, {
      mode: { value: mode },
      destination: { value: mode === 'navigate' ? 'document' : 'script' },
    });
    const lifetime = [];
    let response;
    listeners.get(type)({
      request,
      respondWith(promise) { response = Promise.resolve(promise); },
      waitUntil(promise) { lifetime.push(promise); },
    });
    return { response, lifetime };
  }
  return { dispatch, requests, shell: await caches.open(shellName), runtime: await caches.open(runtimeName) };
}

test('registration navigates directly to the server even with a cached home page', async () => {
  const worker = await createWorker(() => assert.fail('the service worker fetched the registration URL'));
  await worker.shell.put('/', html('cached home'));
  const event = worker.dispatch('fetch', '/register?inviteCode=example', 'navigate');
  assert.equal(event.response, undefined);
  assert.equal(event.lifetime.length, 0);
  assert.deepEqual(worker.requests, []);
});

test('a valid runtime module survives an HTML fallback stored in the shell cache', async () => {
  const worker = await createWorker(() => { throw new Error('offline'); });
  await worker.shell.put(entryScript, html('SPA fallback'));
  await worker.runtime.put(entryScript, javascript('export const cached = true;'));
  const { response } = worker.dispatch('fetch', entryScript);
  assert.equal(await (await response).text(), 'export const cached = true;');
  assert.deepEqual(worker.requests, []);
});

test('the network module is served when both caches contain HTML for its URL', async () => {
  const worker = await createWorker(() => javascript('export const online = true;'));
  await worker.shell.put(entryScript, html('SPA fallback'));
  await worker.runtime.put(entryScript, html('old SPA fallback'));
  const { response } = worker.dispatch('fetch', entryScript);
  assert.equal(await (await response).text(), 'export const online = true;');
  assert.deepEqual(worker.requests, [entryScript]);
});

test('installation keeps the home page but skips HTTP 200 HTML at the module URL', async () => {
  const worker = await createWorker((path) => {
    if (path === entryScript) return html('SPA fallback');
    if (path.endsWith('.js')) return javascript('export default 1;');
    return html('home');
  });
  const event = worker.dispatch('install');
  await Promise.all(event.lifetime);
  assert.ok(worker.requests.includes(entryScript));
  const validModule = worker.requests.find((path) => path !== entryScript && path.endsWith('.js'));
  assert.equal(await (await worker.shell.match('/')).text(), 'home');
  assert.equal(await (await worker.shell.match(validModule)).text(), 'export default 1;');
  assert.equal(await worker.shell.match(entryScript), undefined);
});

test('warming dependencies caches the valid module and skips the HTML fallback', async () => {
  const available = '/assets/available.js';
  const missing = '/assets/removed.js';
  const worker = await createWorker((path) => {
    if (path === '/') return html(`<script src="${available}"></script><script src="${missing}"></script>`);
    if (path === available) return javascript('export default 1;');
    return html('SPA fallback');
  });
  await worker.shell.put('/', html('cached home'));
  const event = worker.dispatch('fetch', '/', 'navigate');
  await event.response;
  await Promise.all(event.lifetime);
  assert.ok(worker.requests.includes(missing));
  assert.equal(await (await worker.runtime.match(available)).text(), 'export default 1;');
  assert.equal(await worker.runtime.match(missing), undefined);
});

test('home serves the cached page while waitUntil keeps its refresh alive', { timeout: 3000 }, async () => {
  const pendingNetwork = Promise.withResolvers();
  const worker = await createWorker(() => pendingNetwork.promise);
  await worker.shell.put('/', html('cached home'));
  const event = worker.dispatch('fetch', '/', 'navigate');
  const lifetime = Promise.all(event.lifetime);
  let refreshed = false;
  lifetime.then(() => { refreshed = true; });
  try {
    assert.equal(await (await event.response).text(), 'cached home');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(refreshed, false, 'the fetch event ended before the network refresh');
  } finally {
    pendingNetwork.resolve(html('updated home'));
  }
  await lifetime;
  assert.equal(await (await worker.shell.match('/')).text(), 'updated home');
});
