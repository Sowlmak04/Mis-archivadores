import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import crypto, { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';

const source = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
const release = JSON.parse(source.match(/^const RELEASE = (.*);$/m)[1]);
const root = new URL('../public/', import.meta.url);
const base = 'https://example.test/';

async function harness(fault) {
  const listeners = {}, stores = new Map([['other-app-cache', new Map()], ['mis-archivadores-v0.11.5', new Map()]]);
  const calls = [];
  const cacheStorage = {
    async open(name) { if (!stores.has(name)) stores.set(name, new Map()); const entries = stores.get(name); return { async put(key, value) { entries.set(key, value); }, async match(key) { return entries.get(key); } }; },
    async keys() { return [...stores.keys()]; }, async delete(name) { return stores.delete(name); }
  };
  const fetch = async (url, options) => {
    calls.push({url, options});
    const pathname = new URL(url).pathname.slice(1) || 'index.html';
    if (fault === 'offline') throw Error('offline');
    if (new URL(url).pathname === '/index.html') throw Error('Static Assets canonical redirect');
    const info = release.assets[pathname];
    const bytes = await readFile(new URL(pathname, root));
    const response = new Response(fault === 'content' && pathname === 'app.js' ? 'unexpected' : bytes, {
      status: fault === 'http' && pathname === 'app.js' ? 500 : 200,
      headers: { 'content-type': fault === 'html' && pathname === 'app.js' ? 'text/html' : info.type === 'javascript' ? 'text/javascript' : info.type }
    });
    Object.defineProperty(response, 'url', { value: fault === 'origin' && pathname === 'app.js' ? 'https://auth.example.test/' : url });
    Object.defineProperty(response, 'redirected', { value: (fault === 'redirect' && pathname === 'app.js') || (fault === 'auth-html' && pathname === 'index.html') });
    return response;
  };
  const self = { location: { href: base + 'sw.js' }, addEventListener(name, fn) { listeners[name] = fn; } };
  vm.runInNewContext(source, { self, caches: cacheStorage, fetch, URL, Response, crypto: webcrypto, Uint8Array, Map, Error });
  async function lifecycle(name) { let promise; listeners[name]({ waitUntil(p) { promise = p; } }); return promise; }
  async function request(url, mode = 'same-origin') { let promise; listeners.fetch({request: {url, method: 'GET', mode}, respondWith(p) {promise = p;} }); return promise; }
  return { stores, lifecycle, request, calls };
}

test('la compilación generada es reproducible y está actualizada', () => {
  const output = execFileSync(process.execPath, ['scripts/release.cjs', '--check'], {encoding: 'utf8'});
  assert.match(output, /v0\.12\.0 .* verified/);
});
test('instala recursos verificados y conserva la caché antigua hasta activar', async () => {
  const h = await harness(); await h.lifecycle('install');
  assert.ok(h.stores.has('mis-archivadores-v0.11.5'));
  assert.equal((await h.request(base + 'app.js')).status, 200);
  assert.equal(await h.request(base + 'api/data'), undefined);
  assert.equal(await h.request(base + 'missing.js'), undefined);
  await h.lifecycle('activate');
  assert.equal(h.stores.has('mis-archivadores-v0.11.5'), false);
  assert.equal(h.stores.has('other-app-cache'), true);
});
test('descarga el HTML desde la raíz canónica sin seguir redirecciones', async () => {
  const h = await harness(); await h.lifecycle('install');
  assert.ok(h.calls.some(call => call.url === base));
  assert.ok(h.calls.every(call => call.url !== base + 'index.html' && call.options.redirect === 'error'));
  assert.equal((await h.request(base + 'index.html', 'navigate')).status, 200);
});
for (const fault of ['http', 'content', 'html', 'redirect', 'origin', 'auth-html', 'offline']) test(`rechaza instalación con ${fault}`, async () => {
  const h = await harness(fault); await assert.rejects(h.lifecycle('install'));
  assert.ok(h.stores.has('mis-archivadores-v0.11.5'));
  assert.equal(h.stores.has('mis-archivadores-release-' + release.build), false);
});
test('recupera un recurso ausente solo tras verificarlo', async () => {
  const h = await harness(); await h.lifecycle('install');
  const cache = h.stores.get('mis-archivadores-release-' + release.build);
  cache.delete(base + 'app.js');
  assert.equal((await h.request(base + 'app.js')).status, 200);
  assert.ok(cache.has(base + 'app.js'));
  assert.equal(h.calls.at(-1).options.cache, 'no-store');
});
for (const fault of ['http', 'content', 'html', 'redirect', 'origin', 'offline']) test(`no mezcla versiones al recuperar: ${fault}`, async () => {
  const h = await harness(fault);
  const cacheName = 'mis-archivadores-release-' + release.build;
  h.stores.set(cacheName, new Map());
  assert.equal((await h.request(base + 'app.js')).type, 'error');
  assert.equal(h.stores.get(cacheName).size, 0);
});

test('el generador rechaza marcadores ausentes o manipulados y detecta integridad incorrecta', async () => {
  const script = await readFile(new URL('../scripts/release.cjs', import.meta.url), 'utf8');
  const files = new Map();
  for (const name of ['version.json', 'scripts/release.cjs', 'public/index.html', 'public/sw.js', 'public/reauth/index.html', 'public/_headers', ...Object.keys(release.assets).filter(p => p !== 'index.html').map(p => 'public/' + p)]) {
    files.set(name, await readFile(new URL('../' + name, import.meta.url)));
  }
  function run(changes) {
    const data = new Map(files);
    for (const [file, transform] of changes) data.set(file, Buffer.from(transform(data.get(file).toString('utf8'))));
    const fakeFs = {readFileSync(file) { return data.get(path.relative('/project', file).replaceAll('\\', '/')); }};
    const proc = {argv: ['', '', '--check'], exitCode: 0};
    vm.runInNewContext(script, {require(name) { return name === 'node:fs' ? fakeFs : name === 'node:crypto' ? crypto : path; }, __dirname: '/project/scripts', process: proc, console: {log() {}, error() {}}});
    return proc.exitCode;
  }
  assert.equal(run([]), 0);
  assert.throws(() => run([['public/index.html', s => s.replace('data-build=', 'data-missing=')]]), /marker/);
  assert.throws(() => run([['public/index.html', s => s.replace('Mis Archivadores · v0.12.0', 'Mis Archivadores · version')]]), /marker/);
  assert.throws(() => run([['public/sw.js', s => s.replace('const RELEASE =', 'const RELEASE_MISSING =')]]), /marker/);
  assert.throws(() => run([['public/index.html', s => s.replace(/data-build="[0-9a-f]{64}"/, 'data-build="' + '0'.repeat(64) + '"')]]), /marker/);
  assert.throws(() => run([['public/index.html', s => s.replace('integrity="sha256-', 'integrity="broken-')]]), /integrity/);
  assert.throws(() => run([['public/app.js', s => s.replace('\n', '\r\n')]]), /LF line endings/);
  assert.equal(run([['public/index.html', s => s.replace(/sha256-([A-Za-z0-9])/, (_, c) => 'sha256-' + (c === 'A' ? 'B' : 'A'))]]), 1);
  for (const file of ['public/reauth/index.html', 'public/_headers']) assert.equal(run([[file, s => s + '\n']]), 1);
});
test('no fuerza la activación ni reclama sesiones abiertas', () => {
  assert.doesNotMatch(source, /skipWaiting|clients\.claim/);
});

test('la recuperación se navega por red y regresa a la raíz', async () => {
  const h = await harness(); await h.lifecycle('install');
  for (const url of [base + 'reauth/', base + 'reauth/?next=https://evil.example/']) {
    assert.equal(await h.request(url, 'navigate'), undefined);
  }
  assert.equal(h.calls.some(call => call.url.includes('/reauth/')), false);
  const page = await readFile(new URL('../public/reauth/index.html', import.meta.url), 'utf8');
  const headers = await readFile(new URL('../public/_headers', import.meta.url), 'utf8');
  assert.match(headers, /\/reauth\/\s+Cache-Control: no-store/i);
  assert.match(page, /href="\/"/);
  assert.match(page, /Volviendo a Mis Archivadores…/);
  assert.doesNotMatch(page, /Acceso recuperado|<link|<img|<iframe|<form|<script[^>]+src/i);
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const destinations = [];
  vm.runInNewContext(scripts[0][1], { location: { replace(url) { destinations.push(url); } } });
  assert.deepEqual(destinations, ['/']);
  assert.equal(Object.keys(release.assets).some(name => name.startsWith('reauth/')), false);
});
