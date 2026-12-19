import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Isolated in-memory D1: no Wrangler configuration, persisted state or network.
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: 'export default { fetch() { return new Response("test"); } }',
  compatibilityDate: '2026-10-06', telemetry: { enabled: false },
  d1Databases: { DB: 'transaction-experiments' },
  outboundService: () => new Response('Network disabled', { status: 503 })
}));
let db;
before(async () => {
  db = await mf.getD1Database('DB');
  await db.batch([
    db.prepare('CREATE TABLE zones (id TEXT PRIMARY KEY, version INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE containers (id TEXT PRIMARY KEY, uid TEXT NOT NULL, zone_id TEXT REFERENCES zones(id) ON DELETE CASCADE, version INTEGER NOT NULL CHECK(version <= 9007199254740991))'),
    db.prepare('CREATE TABLE items (id TEXT PRIMARY KEY, container_id TEXT NOT NULL REFERENCES containers(id) ON DELETE CASCADE)')
  ]);
});
beforeEach(async () => {
  await db.batch([
    db.prepare('DELETE FROM items'), db.prepare('DELETE FROM containers'), db.prepare('DELETE FROM zones'),
    db.prepare("INSERT INTO zones VALUES ('z', 1)"),
    db.prepare("INSERT INTO containers VALUES ('c1', 'u1', 'z', 1), ('c2', 'u2', 'z', 2)"),
    db.prepare("INSERT INTO items VALUES ('i1', 'c1')")
  ]);
});
after(async () => { await mf.dispose(); });
const rows = async sql => (await db.prepare(sql).all()).results;
const snapshot = async () => ({ zones: await rows('SELECT * FROM zones ORDER BY id'), containers: await rows('SELECT * FROM containers ORDER BY id'), items: await rows('SELECT * FROM items ORDER BY id') });
const exact = `NOT EXISTS (SELECT 1 FROM containers c WHERE c.zone_id = ?1 AND NOT EXISTS
  (SELECT 1 FROM json_each(?2) e WHERE json_extract(e.value, '$.id') = c.id AND json_extract(e.value, '$.version') = c.version))
  AND NOT EXISTS (SELECT 1 FROM json_each(?2) e WHERE NOT EXISTS
  (SELECT 1 FROM containers c WHERE c.zone_id = ?1 AND c.id = json_extract(e.value, '$.id') AND c.version = json_extract(e.value, '$.version')))`;
const expected = JSON.stringify([{ id: 'c1', version: 1 }, { id: 'c2', version: 2 }]);

test('batch rolls back earlier writes on SQL constraint failure', async () => {
  const before = await snapshot();
  await assert.rejects(db.batch([
    db.prepare("UPDATE containers SET zone_id = NULL WHERE id = 'c1'"),
    db.prepare("INSERT INTO zones VALUES ('z', 9)")
  ]));
  assert.deepEqual(await snapshot(), before);
});

test('changes() immediately after DELETE RETURNING reports deleted rows', async () => {
  const result = await db.batch([
    db.prepare("DELETE FROM items WHERE id = 'i1' RETURNING id"),
    db.prepare('SELECT changes() AS n')
  ]);
  assert.deepEqual(result[0].results.map(r => r.id), ['i1']);
  assert.equal(result[1].results[0].n, 1);
  const none = await db.batch([db.prepare("DELETE FROM items WHERE id = 'missing' RETURNING id"), db.prepare('SELECT changes() AS n')]);
  assert.equal(none[1].results[0].n, 0);
});

test('CASE short-circuits and overflow assertion rolls back batch', async () => {
  assert.equal((await db.prepare('SELECT CASE WHEN 1 THEN 1 ELSE abs(-9223372036854775808) END AS n').first()).n, 1);
  const before = await snapshot();
  await assert.rejects(db.batch([
    db.prepare("UPDATE containers SET zone_id = NULL WHERE id = 'c1'"),
    db.prepare('SELECT CASE WHEN 0 THEN 1 ELSE abs(-9223372036854775808) END')
  ]), /overflow/i);
  assert.deepEqual(await snapshot(), before);
});

test('zero-row UPDATE and DELETE do not roll back preceding writes', async () => {
  const result = await db.batch([
    db.prepare("UPDATE containers SET version = 3 WHERE id = 'c1'"),
    db.prepare("UPDATE containers SET version = 3 WHERE id = 'missing'"),
    db.prepare("DELETE FROM zones WHERE id = 'missing' RETURNING id")
  ]);
  assert.equal(result[1].meta.changes, 0);
  assert.equal(result[2].results.length, 0);
  assert.equal((await db.prepare("SELECT version FROM containers WHERE id = 'c1'").first()).version, 3);
});

test('json_each compares exact ID/version sets, including empty and stale lists', async () => {
  async function matches(zone, list) {
    return (await db.prepare(`SELECT CASE WHEN ${exact} THEN 1 ELSE 0 END AS ok`).bind(zone, JSON.stringify(list)).first()).ok;
  }
  assert.equal(await matches('z', JSON.parse(expected)), 1);
  assert.equal(await matches('z', JSON.parse(expected).reverse()), 1);
  assert.equal(await matches('z', []), 0);
  assert.equal(await matches('z', [{ id: 'c1', version: 1 }]), 0);
  assert.equal(await matches('z', [{ id: 'c1', version: 9 }, { id: 'c2', version: 2 }]), 0);
  assert.equal(await matches('z', [...JSON.parse(expected), { id: 'extra', version: 1 }]), 0);
  assert.equal(await matches('empty', []), 1);
  // Set comparison alone accepts duplicates; request validation must reject them.
  assert.equal(await matches('z', [...JSON.parse(expected), { id: 'c1', version: 1 }]), 1);
});

// Initial assertion and final assertion are in the same serialized batch as both writes.
async function deleteZone(list, version = 1, failAfterMove = false) {
  return db.batch([
    db.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM zones WHERE id = ?1 AND version = ?3)
      AND ${exact} THEN 1 ELSE abs(-9223372036854775808) END`).bind('z', JSON.stringify(list), version),
    db.prepare("UPDATE containers SET zone_id = NULL, version = version + 1 WHERE zone_id = 'z' RETURNING id, uid, version"),
    ...(failAfterMove ? [db.prepare("INSERT INTO zones VALUES ('z', 1)")] : []),
    db.prepare("DELETE FROM zones WHERE id = 'z' AND version = ?1 AND NOT EXISTS (SELECT 1 FROM containers WHERE zone_id = 'z') RETURNING id").bind(version),
    db.prepare('SELECT CASE WHEN changes() = 1 THEN 1 ELSE abs(-9223372036854775808) END')
  ]);
}

test('atomic zone deletion without helper table preserves IDs, UIDs and items', async () => {
  const result = await deleteZone(JSON.parse(expected));
  assert.equal(result[1].results.length, 2);
  assert.deepEqual(await rows('SELECT id, uid, zone_id, version FROM containers ORDER BY id'), [
    { id: 'c1', uid: 'u1', zone_id: null, version: 2 }, { id: 'c2', uid: 'u2', zone_id: null, version: 3 }
  ]);
  assert.deepEqual(await rows('SELECT * FROM items'), [{ id: 'i1', container_id: 'c1' }]);
  assert.deepEqual(await rows('SELECT * FROM zones'), []);
});

test('stale set or zone version fails before any move, without helper table', async () => {
  const before = await snapshot();
  for (const [list, version] of [[[], 1], [[{ id: 'c1', version: 1 }], 1], [JSON.parse(expected), 2]]) {
    await assert.rejects(deleteZone(list, version), /overflow/i);
    assert.deepEqual(await snapshot(), before);
  }
});

test('failure after move rolls back entire zone deletion without helper table', async () => {
  const before = await snapshot();
  await assert.rejects(deleteZone(JSON.parse(expected), 1, true));
  assert.deepEqual(await snapshot(), before);
});

test('final assertion prevents partial move when DELETE affects zero rows', async () => {
  const before = await snapshot();
  await assert.rejects(db.batch([
    db.prepare("UPDATE containers SET zone_id = NULL WHERE zone_id = 'z'"),
    db.prepare("DELETE FROM zones WHERE id = 'missing' RETURNING id"),
    db.prepare('SELECT CASE WHEN changes() = 1 THEN 1 ELSE abs(-9223372036854775808) END')
  ]), /overflow/i);
  assert.deepEqual(await snapshot(), before);
});
