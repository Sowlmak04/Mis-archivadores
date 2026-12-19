import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Both databases are temporary Miniflare D1 instances, with no external bindings.
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: 'export default { fetch() { return new Response("test"); } }',
  compatibilityDate: '2026-10-06', telemetry: { enabled: false },
  d1Databases: { EMPTY: 'version-empty', POPULATED: 'version-populated' },
  outboundService: () => new Response('Network disabled', { status: 503 })
}));
const files = ['0001_initial_schema.sql', '0002_add_inventories.sql', '0003_add_container_version.sql', '0004_add_users_and_memberships.sql', '0005_add_item_version.sql'];
const migration = '0006_add_location_zone_versions.sql';
const timestamp = '2020-01-01T00:00:00.000Z';
let empty, populated;

async function apply(db, file) {
  const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
  const statements = sql.replace(/^\s*--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
  await db.batch(statements.map(s => db.prepare(s)));
}
const query = async (db, sql) => (await db.prepare(sql).all()).results;
async function snapshot(db) {
  const result = {};
  for (const table of ['inventories', 'locations', 'zones', 'containers', 'items', 'item_photos', 'users', 'user_identities', 'inventory_memberships']) {
    result[table] = await query(db, `SELECT * FROM ${table} ORDER BY rowid`);
  }
  result.sequence = await query(db, 'SELECT * FROM sqlite_sequence ORDER BY name');
  return result;
}
async function foreignKeys(db) { assert.deepEqual(await query(db, 'PRAGMA foreign_key_check'), []); }

before(async () => {
  empty = await mf.getD1Database('EMPTY');
  populated = await mf.getD1Database('POPULATED');
  for (const db of [empty, populated]) for (const file of files) await apply(db, file);
  const statements = [
    populated.prepare('INSERT INTO inventories (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').bind('inv', 'Inventario', timestamp, timestamp),
    ...['home', 'other', 'empty-location'].map(id => populated.prepare('INSERT INTO locations (id, inventory_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(id, 'inv', `Ubicación ${id}`, timestamp, timestamp)),
    ...[['zone-a', 'home'], ['zone-b', 'home'], ['zone-c', 'other']].map(([id, loc]) => populated.prepare('INSERT INTO zones (id, location_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(id, loc, `Zona ${id}`, timestamp, timestamp))
  ];
  for (let n = 1; n <= 53; n++) {
    const loc = n <= 40 ? 'home' : 'other';
    const zone = n <= 20 ? 'zone-a' : n <= 30 ? 'zone-b' : n > 45 ? 'zone-c' : null;
    statements.push(populated.prepare('INSERT INTO containers (number, uid, location_id, zone_id, name, type, note, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(n, `uid-${n}`, loc, zone, `Contenedor ${n}`, 'Caja', `Nota ${n}`, timestamp, timestamp, 2));
    if (n <= 50) statements.push(populated.prepare('INSERT INTO items (id, container_id, name, note, position, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(`item-${n}`, `C${String(n).padStart(3, '0')}`, `Elemento ${n}`, `Detalle ${n}`, n, timestamp, timestamp, 3));
  }
  await populated.batch(statements);
});
after(async () => { await mf.dispose(); });

test('0006 applies to empty database, adds defaults and retains foreign keys', async () => {
  const before = await snapshot(empty);
  await apply(empty, migration);
  assert.deepEqual(await snapshot(empty), before);
  for (const table of ['locations', 'zones']) {
    const column = (await query(empty, `PRAGMA table_info(${table})`)).find(c => c.name === 'version');
    assert.equal(column.type, 'INTEGER');
    assert.equal(column.notnull, 1);
    assert.equal(String(column.dflt_value), '1');
  }
  await foreignKeys(empty);
});

test('0006 preserves all 53 containers, 50 items, structure and data', async () => {
  const before = await snapshot(populated);
  assert.equal(before.containers.length, 53);
  assert.equal(before.items.length, 50);
  assert.equal(before.locations.length, 3);
  assert.equal(before.zones.length, 3);
  await apply(populated, migration);
  const after = await snapshot(populated);
  assert.ok(after.locations.every(row => row.version === 1));
  assert.ok(after.zones.every(row => row.version === 1));
  for (const table of ['locations', 'zones']) after[table] = after[table].map(({ version, ...row }) => row);
  assert.deepEqual(after, before);
  await foreignKeys(populated);
});

test('new rows receive default version 1', async () => {
  await populated.batch([
    populated.prepare('INSERT INTO locations (id, inventory_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind('new-location', 'inv', 'Nueva', timestamp, timestamp),
    populated.prepare('INSERT INTO zones (id, location_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind('new-zone', 'new-location', 'Nueva', timestamp, timestamp)
  ]);
  assert.equal((await populated.prepare('SELECT version FROM locations WHERE id = ?').bind('new-location').first()).version, 1);
  assert.equal((await populated.prepare('SELECT version FROM zones WHERE id = ?').bind('new-zone').first()).version, 1);
  await foreignKeys(populated);
});

for (const table of ['locations', 'zones']) {
  test(`${table}: positive integer boundaries are accepted`, async () => {
    const id = table === 'locations' ? 'new-location' : 'new-zone';
    for (const value of [1, 2, 9007199254740991]) {
      await populated.prepare(`UPDATE ${table} SET version = ? WHERE id = ?`).bind(value, id).run();
      assert.equal((await populated.prepare(`SELECT version FROM ${table} WHERE id = ?`).bind(id).first()).version, value);
    }
    await foreignKeys(populated);
  });
  for (const [label, value] of [['zero', 0], ['negative', -1], ['fraction', 1.5], ['text', 'invalid'], ['null', null], ['above safe maximum', 9007199254740992]]) {
    test(`${table}: rejects ${label} without changing any data`, async () => {
      const id = table === 'locations' ? 'new-location' : 'new-zone';
      const before = await snapshot(populated);
      await assert.rejects(populated.prepare(`UPDATE ${table} SET version = ? WHERE id = ?`).bind(value, id).run());
      assert.deepEqual(await snapshot(populated), before);
      await foreignKeys(populated);
    });
  }
}
