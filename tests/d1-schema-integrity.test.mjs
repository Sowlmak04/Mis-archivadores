import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Miniflare owns this temporary database; no project bindings or network are used.
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: 'export default { fetch() { return new Response("test"); } }',
  compatibilityDate: '2026-10-06', telemetry: { enabled: false },
  d1Databases: { DB: 'schema-integrity-ephemeral' },
  outboundService: () => new Response('Network disabled', { status: 503 })
}));
let db;
const oldTime = '2020-01-01T00:00:00.000Z';
const newTime = '2026-01-01T00:00:00.000Z';
const maxVersion = 9007199254740991;

before(async () => {
  db = await mf.getD1Database('DB');
  const directory = new URL('../migrations/', import.meta.url);
  // This suite deliberately exercises the historical schema before migration 0006.
  const migrations = (await readdir(directory)).filter(name => /^000[1-5]_.*\.sql$/.test(name)).sort();
  assert.deepEqual(migrations, ['0001_initial_schema.sql', '0002_add_inventories.sql', '0003_add_container_version.sql', '0004_add_users_and_memberships.sql', '0005_add_item_version.sql']);
  for (const migration of migrations) {
    const sql = await readFile(new URL(migration, directory), 'utf8');
    const statements = sql.replace(/^\s*--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
    await db.batch(statements.map(s => db.prepare(s)));
  }
});

beforeEach(async () => {
  const stmts = [
    db.prepare('DROP TRIGGER IF EXISTS test_reject_delete'),
    db.prepare('DELETE FROM item_photos'), db.prepare('DELETE FROM items'),
    db.prepare('DELETE FROM containers'), db.prepare('DELETE FROM zones'),
    db.prepare('DELETE FROM locations'), db.prepare('DELETE FROM inventories'),
    db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').bind('containers'),
    db.prepare('INSERT INTO inventories (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').bind('inv', 'Inventario', oldTime, oldTime),
    ...['home', 'other', 'zones-only', 'empty'].map(id => db.prepare('INSERT INTO locations (id, inventory_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(id, 'inv', id, oldTime, oldTime)),
    ...[['occupied', 'home'], ['another', 'home'], ['lonely', 'zones-only']].map(([id, loc]) => db.prepare('INSERT INTO zones (id, location_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(id, loc, id, oldTime, oldTime))
  ];
  for (let n = 1; n <= 53; n++) {
    const loc = n <= 40 ? 'home' : 'other';
    const zone = n <= 20 ? 'occupied' : n <= 30 ? 'another' : null;
    stmts.push(db.prepare('INSERT INTO containers (number, uid, location_id, zone_id, name, type, note, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(n, `uid-${n}`, loc, zone, `Contenedor ${n}`, 'Caja', `Nota ${n}`, oldTime, oldTime, (n % 3) + 1));
    if (n <= 50) stmts.push(db.prepare('INSERT INTO items (id, container_id, name, note, position, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(`item-${n}`, `C${String(n).padStart(3, '0')}`, `Elemento ${n}`, `Detalle ${n}`, n, oldTime, oldTime, 1));
  }
  await db.batch(stmts);
});
after(async () => { await mf.dispose(); });

const read = async sql => (await db.prepare(sql).all()).results;
async function snapshot() {
  const data = {};
  for (const table of ['inventories', 'locations', 'zones', 'containers', 'items', 'item_photos', 'users', 'user_identities', 'inventory_memberships']) {
    data[table] = await read(`SELECT * FROM ${table} ORDER BY rowid`);
  }
  data.sequence = await read('SELECT * FROM sqlite_sequence ORDER BY name');
  return data;
}
const foreignKeys = async () => assert.deepEqual(await read('PRAGMA foreign_key_check'), []);
const confirmed = async () => (await db.prepare('SELECT id, version FROM containers WHERE zone_id = ? ORDER BY id').bind('occupied').all()).results;

// Test-only prototype. The current schema has no zone/location version columns.
// No authorization is modeled here; endpoint tests must cover it separately.
const guard = `EXISTS (SELECT 1 FROM zones z JOIN locations l ON l.id = z.location_id WHERE z.id = ?1 AND l.inventory_id = ?2)
  AND json_array_length(?3) = (SELECT COUNT(DISTINCT json_extract(value, '$.id')) FROM json_each(?3))
  AND NOT EXISTS (SELECT 1 FROM containers c WHERE c.zone_id = ?1 AND NOT EXISTS
    (SELECT 1 FROM json_each(?3) e WHERE json_extract(e.value, '$.id') = c.id AND json_extract(e.value, '$.version') = c.version))
  AND NOT EXISTS (SELECT 1 FROM json_each(?3) e WHERE NOT EXISTS
    (SELECT 1 FROM containers c WHERE c.zone_id = ?1 AND c.id = json_extract(e.value, '$.id') AND c.version = json_extract(e.value, '$.version')))`;
async function removeZone(list, fault = '') {
  const input = JSON.stringify(list);
  return db.batch([
    db.prepare(`SELECT CASE WHEN ${guard} THEN 1 ELSE abs(-9223372036854775808) END`).bind('occupied', 'inv', input),
    db.prepare('UPDATE containers SET zone_id = NULL, version = version + 1, updated_at = ? WHERE zone_id = ? RETURNING id').bind(newTime, 'occupied'),
    ...(fault === 'after-update' ? [db.prepare('INSERT INTO inventories (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').bind('inv', 'duplicate', oldTime, oldTime)] : []),
    db.prepare('DELETE FROM zones WHERE id = ? AND NOT EXISTS (SELECT 1 FROM containers WHERE zone_id = zones.id) RETURNING id').bind(fault === 'final-assertion' ? 'missing' : 'occupied'),
    db.prepare('SELECT CASE WHEN changes() = 1 THEN 1 ELSE abs(-9223372036854775808) END')
  ]);
}
async function deleteEmptyLocation(id) {
  return db.prepare(`DELETE FROM locations WHERE id = ? AND inventory_id = ?
    AND NOT EXISTS (SELECT 1 FROM zones WHERE location_id = locations.id)
    AND NOT EXISTS (SELECT 1 FROM containers WHERE location_id = locations.id) RETURNING id`).bind(id, 'inv').all();
}

test('real migrations expose 53 known containers and 50 related items', async () => {
  const before = await snapshot();
  assert.equal(before.containers.length, 53);
  assert.equal(before.items.length, 50);
  for (let n = 1; n <= 53; n++) {
    const c = before.containers[n - 1];
    assert.equal(c.number, n);
    assert.equal(c.id, `C${String(n).padStart(3, '0')}`);
    assert.equal(c.uid, `uid-${n}`);
    assert.equal(c.location_id, n <= 40 ? 'home' : 'other');
    assert.equal(c.zone_id, n <= 20 ? 'occupied' : n <= 30 ? 'another' : null);
    if (n <= 50) assert.equal(before.items.find(i => i.id === `item-${n}`).container_id, c.id);
  }
  assert.equal((await read('PRAGMA table_info(zones)')).some(c => c.name === 'version'), false);
  assert.equal((await read('PRAGMA table_info(locations)')).some(c => c.name === 'version'), false);
  await foreignKeys();
});

test('occupied zone deletion preserves every other field and all relationships', async () => {
  const before = await snapshot();
  const list = await confirmed();
  assert.equal(list.length, 20);
  const result = await removeZone(list);
  assert.equal(result[1].results.length, 20);
  const after = await snapshot();
  const expected = structuredClone(before);
  expected.zones = expected.zones.filter(z => z.id !== 'occupied');
  for (const c of expected.containers.filter(c => c.zone_id === 'occupied')) {
    c.zone_id = null; c.version++; c.updated_at = newTime;
  }
  assert.deepEqual(after, expected);
  await foreignKeys();
});

for (const id of ['home', 'zones-only', 'other']) {
  test(`occupied or zoned location ${id} is not deleted`, async () => {
    const before = await snapshot();
    const result = await deleteEmptyLocation(id);
    assert.equal(result.results.length, 0);
    assert.deepEqual(await snapshot(), before);
    await foreignKeys();
  });
}
test('empty location can be deleted without changing other data', async () => {
  const before = await snapshot();
  assert.equal((await deleteEmptyLocation('empty')).results.length, 1);
  before.locations = before.locations.filter(l => l.id !== 'empty');
  assert.deepEqual(await snapshot(), before);
  await foreignKeys();
});

for (const [label, mutate] of [
  ['incomplete', list => list.slice(1)],
  ['additional', list => [...list, { id: 'C053', version: 3 }]],
  ['duplicate', list => [...list, list[0]]],
  ['stale version', list => list.map((c, i) => i ? c : { ...c, version: c.version + 1 })],
  ['empty for occupied zone', () => []]
]) {
  test(`confirmed list ${label} rejects without changes`, async () => {
    const before = await snapshot();
    await assert.rejects(removeZone(mutate(await confirmed())), /overflow/i);
    assert.deepEqual(await snapshot(), before);
    await foreignKeys();
  });
}

for (const fault of ['after-update', 'final-assertion']) {
  test(`failure ${fault} rolls back all changes`, async () => {
    const before = await snapshot();
    await assert.rejects(removeZone(await confirmed(), fault));
    assert.deepEqual(await snapshot(), before);
    await foreignKeys();
  });
}
test('container version overflow rolls back all changes', async () => {
  await db.prepare('UPDATE containers SET version = ? WHERE id = ?').bind(maxVersion, 'C010').run();
  const before = await snapshot();
  await assert.rejects(removeZone(await confirmed()));
  assert.deepEqual(await snapshot(), before);
  await foreignKeys();
});
test('DELETE failure after move rolls back all changes', async () => {
  await db.prepare("CREATE TRIGGER test_reject_delete BEFORE DELETE ON zones BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END").run();
  const before = await snapshot();
  await assert.rejects(removeZone(await confirmed()), /injected delete failure/i);
  assert.deepEqual(await snapshot(), before);
  await foreignKeys();
});
