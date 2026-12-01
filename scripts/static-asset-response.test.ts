import assert from 'node:assert/strict';
import test from 'node:test';
import type { Env } from '../src/types';
import './offline-workers-loader.mjs';

const { default: worker } = await import('../src/index');
const origin = 'https://vault.example.test';

function fetchAsset(path: string, upstream: Response, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`${origin}${path}`, init);
  const env = {
    ASSETS: {
      fetch(forwarded: Request) {
        assert.equal(forwarded, request);
        return Promise.resolve(upstream);
      },
    },
  } as unknown as Env;
  return worker.fetch(request, env, {} as ExecutionContext);
}

test('a missing static resource never gets the successful, cacheable SPA document', async () => {
  for (const path of ['/assets/missing.js?rev=2', '/assets/missing.css', '/sw.js']) {
    for (const [method, status] of [['GET', 200], ['HEAD', 200], ['GET', 206]] as const) {
      const upstream = new Response(method === 'HEAD' ? null : '<!doctype html>', {
        status,
        headers: {
          'Content-Type': 'text/html; charset=UTF-8',
          'Cache-Control': 'public, max-age=3600',
          ETag: '"spa-shell"',
        },
      });
      const response = await fetchAsset(path, upstream, { method, headers: { Origin: origin } });
      assert.equal(response.status, 404);
      assert.match(response.headers.get('Cache-Control') || '', /no-store/);
      assert.match(response.headers.get('Content-Type') || '', /^text\/plain/);
      assert.equal(response.headers.get('ETag'), null);
      assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(await response.text(), method === 'HEAD' ? '' : 'Not Found');
    }
  }
});

test('valid scripts, conditional requests, and explicit asset errors retain upstream semantics', async () => {
  for (const [method, status, mime, body] of [
    ['GET', 200, 'application/javascript', 'export default 1;'],
    ['HEAD', 200, 'application/javascript', null],
    ['GET', 206, 'application/javascript', 'export'],
    ['GET', 304, 'text/html', null],
    ['GET', 404, 'text/html', '<h1>Custom missing asset page</h1>'],
  ] as const) {
    const headers = { 'Content-Type': mime, 'Cache-Control': 'max-age=17', ETag: '"upstream"' };
    const response = await fetchAsset('/assets/chunk.js', new Response(body, { status, headers }), {
      method, headers: { Accept: 'application/javascript', 'If-None-Match': '"prior"' },
    });
    assert.equal(response.status, status);
    for (const [name, value] of Object.entries(headers)) assert.equal(response.headers.get(name), value);
    assert.equal(await response.text(), body || '');
  }
});

test('application routes and protocol pages still serve HTML with their normal headers', async () => {
  for (const path of ['/login', '/register', '/send/example.js', '/webauthn-connector.html']) {
    const page = '<!doctype html><title>Page</title>';
    const response = await fetchAsset(path, new Response(page, { headers: { 'Content-Type': 'text/html' } }));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), page);
    assert.match(response.headers.get('X-Robots-Tag') || '', /noindex/);
    assert.equal(response.headers.get('X-Frame-Options'), path === '/webauthn-connector.html' ? null : 'DENY');
  }
});
