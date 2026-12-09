import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/worker.js';

const jpeg = Uint8Array.from([255, 216, 255, 217]);
const path = '/movie/35337634.jpg';
const incoming = (p = path, init) => new Request('https://dover.example' + p, init);
function fixture(t, origin) {
  const objects = new Map();
  const calls = [];
  const env = {
    DOUBAN_API_KEY: 'example',
    AUTH_TOKEN: 'private-test-token',
    COVERS: {
      async get(key) { const o = objects.get(key); return o && { ...o, body: new Response(o.body).body }; },
      async head(key) { const o = objects.get(key); return o && { ...o, body: undefined }; },
      async put(key, body, { httpMetadata, onlyIf }) {
        assert.deepEqual(onlyIf, { etagDoesNotMatch: '*' });
        if (objects.has(key)) return null;
        const obj = { body, httpMetadata, size: body.length, httpEtag: '"' + createHash('md5').update(body).digest('hex') + '"' };
        objects.set(key, obj);
        return obj;
      },
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options]);
    return origin(url, options);
  });
  return { env, objects, calls };
}

test('R2 miss persists the image and a normalized hit does not contact upstream', async (t) => {
  const { env, objects, calls } = fixture(t, (url, options) => {
    assert.equal(options.redirect, 'manual');
    if (url.hostname === 'frodo.douban.com') {
      assert.equal(url.pathname, '/api/v2/movie/35337634');
      assert.equal(options.headers.authorization, 'Bearer private-test-token');
      return Response.json({ cover_url: 'https://img1.doubanio.com/cover.jpg' });
    }
    assert.deepEqual(options.headers, { referer: 'https://www.douban.com/' });
    assert.equal(url.searchParams.has('apiKey'), false);
    return new Response(jpeg);
  });
  const a = await worker.fetch(incoming(), env);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('x-dover-cache'), 'MISS');
  assert.equal(a.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(new Uint8Array(await a.arrayBuffer()), jpeg);
  assert.equal(objects.size, 1);
  delete env.DOUBAN_API_KEY;
  const b = await worker.fetch(incoming('/MOVIE/35337634.JPG?utm=unused'), env);
  assert.equal(b.headers.get('x-dover-cache'), 'HIT');
  assert.deepEqual(new Uint8Array(await b.arrayBuffer()), jpeg);
  const head = await worker.fetch(incoming(path, { method: 'HEAD' }), env);
  assert.equal(head.headers.get('content-length'), '4');
  assert.equal(await head.text(), '');
  const cached = await worker.fetch(incoming(path, { headers: { 'if-none-match': 'W/' + b.headers.get('etag') } }), env);
  assert.equal(cached.status, 304);
  assert.equal(calls.length, 2);
});

test('celebrity cover uses nested metadata and follows safe redirects', async (t) => {
  const { env, calls } = fixture(t, (url) => {
    if (url.hostname === 'frodo.douban.com') return Response.json({ cover_img: { url: 'https://img1.doubanio.com/old' } });
    if (url.pathname === '/old') return new Response(null, { status: 302, headers: { location: '/new' } });
    return new Response(jpeg);
  });
  assert.equal((await worker.fetch(incoming('/celebrity/1041028.jpg'), env)).status, 200);
  assert.equal(calls[2][0].pathname, '/new');
});

test('unknown paths and write methods do not call origin', async (t) => {
  const { env, calls } = fixture(t, () => assert.fail('unexpected fetch'));
  assert.equal((await worker.fetch(incoming('/invalid'), env)).status, 404);
  assert.equal((await worker.fetch(incoming(path, { method: 'PUT' }), env)).status, 405);
  assert.equal(calls.length, 0);
});

test('failed/missing responses are not written', async (t) => {
  const modes = [
    ['not-found', 404], ['denied', 502], ['invalid-image', 502],
    ['large-image', 502], ['invalid-metadata', 502],
  ];
  let mode;
  const { env, objects } = fixture(t, (url) => {
    if (url.hostname === 'frodo.douban.com') {
      if (mode === 'not-found') return new Response(null, { status: 404 });
      if (mode === 'denied') return new Response(null, { status: 403 });
      if (mode === 'invalid-metadata') return new Response('not JSON');
      return Response.json({ cover_url: 'https://img1.doubanio.com/cover.jpg' });
    }
    if (mode === 'large-image') return new Response(jpeg, { headers: { 'content-length': '11000000' } });
    return new Response('<html>error</html>');
  });
  for (const [name, status] of modes) {
    mode = name;
    const response = await worker.fetch(incoming(), env);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(objects.size, 0);
  }
});

test('metadata follows a same-host movie-to-tv redirect', async (t) => {
  const { env, calls } = fixture(t, (url) => {
    if (url.pathname.includes('/movie/')) {
      return new Response(null, { status: 301, headers: { location: '/rexxar/api/v2/tv/35337634' } });
    }
    if (url.hostname === 'frodo.douban.com') return Response.json({ cover_url: 'https://img1.doubanio.com/cover.jpg' });
    return new Response(jpeg);
  });
  assert.equal((await worker.fetch(incoming(), env)).status, 200);
  assert.equal(calls[1][0].searchParams.get('apiKey'), 'example');
});

test('a racing fill returns the R2 winner rather than replacing it', async (t) => {
  const { env, objects } = fixture(t, (url) => url.hostname === 'frodo.douban.com'
    ? Response.json({ cover_url: 'https://img1.doubanio.com/cover.jpg' })
    : new Response(jpeg));
  const put = env.COVERS.put.bind(env.COVERS);
  const winner = Uint8Array.from([255, 216, 255, 224, 217]);
  env.COVERS.put = async (...args) => {
    await put(args[0], winner, args[2]);
    return put(...args);
  };
  const response = await worker.fetch(incoming(), env);
  assert.equal(response.status, 200);
  assert.equal(objects.size, 1);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), winner);
});
