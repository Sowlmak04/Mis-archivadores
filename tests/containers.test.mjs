import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";

const workerPath = fileURLToPath(new URL("../src/worker.js", import.meta.url));
const bundleWorker = async source => (await build({
  stdin: { contents: source, resolveDir: fileURLToPath(new URL("../src", import.meta.url)), sourcefile: "worker.js" },
  bundle: true, write: false, format: "esm", platform: "browser"
})).outputFiles[0].text;
const workerSource = await readFile(workerPath, "utf8");
const productionScript = await bundleWorker(workerSource);

// Uses Wrangler's installed Miniflare, with ephemeral D1 only. No Wrangler
// configuration, remote bindings, R2, or existing local database is loaded.
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: await bundleWorker(workerSource.replace(
    "export default createWorker(getCloudflareAccessIdentity);",
    `const testWorker = createWorker(async request => {
      const subject = request.headers.get("x-test-identity") ?? "user-a";
      return subject === "unauthenticated" ? null : { provider: "test", issuer: "local", subject };
    });
    export default { async fetch(request, env) {
      if (!request.headers.has("x-test-revoke")) return testWorker.fetch(request, env);
      const db = env.DB;
      const wrapped = {
        prepare: db.prepare.bind(db),
        async batch(statements) {
          await db.prepare("DELETE FROM inventory_memberships WHERE inventory_id = ? AND user_id = ?")
            .bind(request.headers.get("x-test-revoke"), "user-a").run();
          return db.batch(statements);
        }
      };
      return testWorker.fetch(request, { ...env, DB: wrapped });
    } };`
  )),
  compatibilityDate: "2026-10-06",
  telemetry: { enabled: false },
  d1Databases: { DB: "containers-tests", MIGRATION_DB: "migration-tests" },
  outboundService: () => new Response("Network disabled in tests", { status: 503 })
}));
let db;
const base = {
  inventory_id: "home-main", uid: "new-container", location_id: "home-a",
  zone_id: null, name: "  Documentación  ", type: "", note: ""
};
const timestamp = "2020-01-01T00:00:00.000Z";

async function migrate(database, files) {
  for (const file of files) {
    const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8");
    const statements = sql.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
    await database.batch(statements.map(s => database.prepare(s)));
  }
}

before(async () => {
  db = await mf.getD1Database("DB");
  await migrate(db, ["0001_initial_schema.sql", "0002_add_inventories.sql", "0003_add_container_version.sql", "0004_add_users_and_memberships.sql", "0005_add_item_version.sql", "0006_add_location_zone_versions.sql"]);
  await db.batch([
    ...["user-a", "user-b", "user-c"].map(id => db.prepare(
      "INSERT INTO users VALUES (?1, ?2, ?3, ?3)"
    ).bind(id, `${id}@example.test`, timestamp)),
    ...["user-a", "user-b", "user-c"].map(id => db.prepare(
      "INSERT INTO user_identities VALUES (?1, ?1, 'test', 'local', ?1, ?2, ?2)"
    ).bind(id, timestamp)),
    ...["home-main", "other", "inventory-a", "inventory-b"].map(id => db.prepare(
      "INSERT INTO inventories VALUES (?1, ?1, ?2, ?2)"
    ).bind(id, timestamp)),
    db.prepare("INSERT INTO inventory_memberships VALUES ('home-main', 'user-a', 'owner', ?1, ?1)").bind(timestamp),
    db.prepare("INSERT INTO inventory_memberships VALUES ('other', 'user-a', 'owner', ?1, ?1)").bind(timestamp),
    db.prepare("INSERT INTO inventory_memberships VALUES ('home-main', 'user-b', 'viewer', ?1, ?1)").bind(timestamp),
    db.prepare("INSERT INTO inventory_memberships VALUES ('other', 'user-b', 'editor', ?1, ?1)").bind(timestamp),
    db.prepare("INSERT INTO inventory_memberships VALUES ('inventory-a', 'user-a', 'owner', ?1, ?1)").bind(timestamp),
    db.prepare("INSERT INTO inventory_memberships VALUES ('inventory-a', 'user-b', 'viewer', ?1, ?1)").bind(timestamp),
    db.prepare("INSERT INTO inventory_memberships VALUES ('inventory-b', 'user-b', 'editor', ?1, ?1)").bind(timestamp),
    ...[["inventory-a-location", "inventory-a"], ["inventory-b-location", "inventory-b"], ["home-a", "home-main"], ["home-b", "home-main"], ["other-a", "other"]].map(([id, inventory]) =>
      db.prepare("INSERT INTO locations (id, inventory_id, name, created_at, updated_at) VALUES (?1, ?2, ?1, ?3, ?3)").bind(id, inventory, timestamp)),
    ...[["zone-a", "home-a"], ["zone-b", "home-b"]].map(([id, location]) =>
      db.prepare("INSERT INTO zones (id, location_id, name, created_at, updated_at) VALUES (?1, ?2, ?1, ?3, ?3)").bind(id, location, timestamp))
  ]);
});
after(async () => { await mf.dispose(); });
beforeEach(async () => {
  await db.batch([
    db.prepare("DROP TRIGGER IF EXISTS test_failure"),
    db.prepare("DELETE FROM containers"),
    db.prepare("DELETE FROM sqlite_sequence WHERE name = 'containers'"),
    db.prepare(`INSERT INTO containers
      (number, uid, location_id, name, type, note, created_at, updated_at)
      VALUES (53, 'seed', 'home-a', 'Seed', '', '', ?1, ?1)`).bind(timestamp)
  ]);
});

async function request(body = base, options = {}) {
  const response = await mf.dispatchFetch("http://localhost/api/containers", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), ...options
  });
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  return response;
}
async function count() {
  return (await db.prepare("SELECT count(*) AS n FROM containers").first()).n;
}

async function structureRequest(path, method, body, identity = 'user-a', extra = {}) {
  return mf.dispatchFetch(`http://localhost${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'x-test-identity': identity, ...extra },
    body: JSON.stringify(body)
  });
}

test('locations and zones: owner and editor create, rename and GET versions', async () => {
  for (const [identity, inventory, parent] of [['user-a', 'home-main', 'home-a'], ['user-b', 'other', 'other-a']]) {
    for (const [kind, body] of [['locations', { inventory_id: inventory, name: '  Nueva ubicación  ' }], ['zones', { inventory_id: inventory, location_id: parent, name: '  Nueva zona  ' }]]) {
      const key = kind === 'locations' ? 'location' : 'zone';
      const created = await structureRequest(`/api/${kind}`, 'POST', body, identity);
      assert.equal(created.status, 201);
      const row = (await created.json())[key];
      assert.equal(row.name, body.name.trim());
      assert.equal(row.version, 1);
      const changed = await structureRequest(`/api/${kind}/${row.id}?inventory_id=${inventory}`, 'PATCH', { name: 'Cambio', expected_version: 1 }, identity);
      assert.equal(changed.status, 200);
      assert.equal((await changed.json())[key].version, 2);
      const stale = await structureRequest(`/api/${kind}/${row.id}?inventory_id=${inventory}`, 'PATCH', { name: 'Obsoleto', expected_version: 1 }, identity);
      assert.equal(stale.status, 409);
      const conflict = await stale.json();
      assert.equal(conflict.error.code, 'VERSION_CONFLICT');
      assert.equal(conflict[`current_${key}`].name, 'Cambio');
      const data = await mf.dispatchFetch(`http://localhost/api/data?inventory_id=${inventory}`, { headers: { 'x-test-identity': identity } });
      assert.equal((await data.json())[kind].find(entry => entry.id === row.id).version, 2);
    }
  }
});

test('structure endpoints reject unauthorized, cross-inventory and missing targets', async () => {
  const cases = [
    ['/api/locations', 'POST', { inventory_id: 'home-main', name: 'X' }, 'user-b', 403],
    ['/api/zones', 'POST', { inventory_id: 'home-main', location_id: 'home-a', name: 'X' }, 'user-b', 403],
    ['/api/locations/home-a?inventory_id=home-main', 'PATCH', { name: 'X', expected_version: 1 }, 'user-b', 403],
    ['/api/zones/zone-a?inventory_id=home-main', 'PATCH', { name: 'X', expected_version: 1 }, 'user-b', 403],
    ['/api/zones', 'POST', { inventory_id: 'home-main', location_id: 'other-a', name: 'X' }, 'user-a', 404],
    ['/api/locations/other-a?inventory_id=home-main', 'PATCH', { name: 'X', expected_version: 1 }, 'user-a', 404],
    ['/api/zones/zone-a?inventory_id=other', 'PATCH', { name: 'X', expected_version: 1 }, 'user-a', 404],
    ['/api/locations', 'POST', { inventory_id: 'home-main', name: 'X' }, 'unauthenticated', 401],
    ['/api/locations', 'POST', { inventory_id: 'home-main', name: 'X' }, 'unknown', 403]
  ];
  const before = await db.batch([db.prepare('SELECT * FROM locations ORDER BY id'), db.prepare('SELECT * FROM zones ORDER BY id')]);
  for (const [path, method, body, identity, status] of cases) assert.equal((await structureRequest(path, method, body, identity)).status, status, path);
  const after = await db.batch([db.prepare('SELECT * FROM locations ORDER BY id'), db.prepare('SELECT * FROM zones ORDER BY id')]);
  assert.deepEqual(after.map(r => r.results), before.map(r => r.results));
});

test('structure endpoints validate bodies, identifiers, methods and query parameters', async () => {
  const cases = [
    ['/api/locations', 'POST', { inventory_id: '', name: 'X' }, 400],
    ['/api/zones', 'POST', { inventory_id: 'home-main', location_id: ' other-a', name: 'X' }, 400],
    ['/api/locations', 'POST', { inventory_id: 'home-main', name: ' ' }, 400],
    ['/api/locations', 'POST', { inventory_id: 'home-main', name: 'x'.repeat(61) }, 400],
    ['/api/locations', 'POST', { inventory_id: 'home-main', name: 'X', id: 'forced' }, 400],
    ['/api/zones/zone-a?inventory_id=home-main', 'PATCH', { name: 'X', expected_version: 0 }, 400],
    ['/api/zones/zone-a?inventory_id=home-main', 'PATCH', { name: 'X', expected_version: 1.5 }, 400],
    ['/api/zones/zone-a?inventory_id=home-main&inventory_id=other', 'PATCH', { name: 'X', expected_version: 1 }, 400],
    ['/api/zones/zone-a?inventory_id=home-main&extra=x', 'PATCH', { name: 'X', expected_version: 1 }, 400],
    ['/api/locations/home-a?inventory_id=home-main', 'PUT', {}, 405],
    ['/api/zones', 'PATCH', {}, 405],
    ['/api/locations/', 'PATCH', { name: 'X', expected_version: 1 }, 400]
  ];
  for (const [path, method, body, status] of cases) assert.equal((await structureRequest(path, method, body)).status, status, path);
  const malformed = await mf.dispatchFetch('http://localhost/api/locations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400);
  const contentType = await mf.dispatchFetch('http://localhost/api/locations', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(contentType.status, 415);
});

test('structure writes honor revocation before batch', async () => {
  const before = await db.prepare('SELECT COUNT(*) AS n FROM locations').first();
  const response = await structureRequest('/api/locations', 'POST', { inventory_id: 'home-main', name: 'No' }, 'user-a', { 'x-test-revoke': 'home-main' });
  assert.equal(response.status, 404);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM locations').first()).n, before.n);
  await db.prepare("INSERT INTO inventory_memberships VALUES ('home-main', 'user-a', 'owner', ?1, ?1)").bind(timestamp).run();
});

test('concurrent structure renames have one winner and preserve inventory data', async () => {
  for (const [kind, id] of [['locations', 'home-a'], ['zones', 'zone-a']]) {
    const table = kind;
    const original = await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
    const children = await db.batch([db.prepare('SELECT * FROM containers ORDER BY number'), db.prepare('SELECT * FROM items ORDER BY id')]);
    const url = `/api/${kind}/${id}?inventory_id=home-main`;
    const responses = await Promise.all(['Adri', 'Laura'].map(name => structureRequest(url, 'PATCH', { name, expected_version: original.version })));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const current = await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
    assert.equal(current.version, original.version + 1);
    assert.ok(['Adri', 'Laura'].includes(current.name));
    const after = await db.batch([db.prepare('SELECT * FROM containers ORDER BY number'), db.prepare('SELECT * FROM items ORDER BY id')]);
    assert.deepEqual(after.map(r => r.results), children.map(r => r.results));
  }
});

async function deletionFixture() {
  await db.batch([
    db.prepare("DELETE FROM zones WHERE id IN ('delete-zone','delete-zone-empty','delete-zone-only')"),
    db.prepare("DELETE FROM locations WHERE id IN ('delete-loc','delete-empty','delete-zones')"),
    db.prepare("INSERT INTO locations (id,inventory_id,name,created_at,updated_at) VALUES ('delete-loc','home-main','Casa',?1,?1), ('delete-empty','home-main','Vacía',?1,?1), ('delete-zones','home-main','Zonas',?1,?1)").bind(timestamp),
    db.prepare("INSERT INTO zones (id,location_id,name,created_at,updated_at) VALUES ('delete-zone','delete-loc','Zona',?1,?1), ('delete-zone-empty','delete-loc','Vacía',?1,?1), ('delete-zone-only','delete-zones','Zona',?1,?1)").bind(timestamp),
    db.prepare("UPDATE containers SET location_id='delete-loc', zone_id='delete-zone', version=3 WHERE id='C053'"),
    db.prepare("INSERT INTO items (id,container_id,name,note,position,created_at,updated_at) VALUES ('delete-item','C053','Objeto','nota',0,?1,?1)").bind(timestamp),
    db.prepare("INSERT INTO item_photos (id,item_id,object_key,created_at) VALUES ('delete-photo','delete-item','key',?1)").bind(timestamp)
  ]);
}
async function deletionSnapshot() {
  const tables = ['inventories', 'locations', 'zones', 'containers', 'items', 'item_photos', 'users', 'user_identities', 'inventory_memberships'];
  const results = await db.batch(tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`)));
  return Object.fromEntries(tables.map((table, i) => [table, results[i].results]));
}
async function deleteStructureCall(kind, id, body, identity = 'user-a', extra = {}) {
  return structureRequest(`/api/${kind}/${id}?inventory_id=home-main`, 'DELETE', body, identity, extra);
}
const confirmedContainer = [{ id: 'C053', version: 3 }];

test('safe DELETE preserves full inventory and relocates occupied zone contents', async () => {
  await deletionFixture();
  const before = await deletionSnapshot();
  const response = await deleteStructureCall('zones', 'delete-zone', { expected_version: 1, expected_containers: confirmedContainer });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(payload.moved_containers, [{ id: 'C053', version: 4 }]);
  const after = await deletionSnapshot();
  const expected = structuredClone(before);
  expected.zones = expected.zones.filter(z => z.id !== 'delete-zone');
  const container = expected.containers.find(c => c.id === 'C053');
  container.zone_id = null; container.version = 4;
  container.updated_at = after.containers.find(c => c.id === 'C053').updated_at;
  assert.notEqual(container.updated_at, timestamp);
  assert.deepEqual(after, expected);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
});

test('safe DELETE accepts empty zones and locations and blocks occupied locations', async () => {
  await deletionFixture();
  for (const id of ['delete-loc', 'delete-zones']) {
    const before = await deletionSnapshot();
    const response = await deleteStructureCall('locations', id, { expected_version: 1 });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'LOCATION_NOT_EMPTY');
    assert.deepEqual(await deletionSnapshot(), before);
  }
  let before = await deletionSnapshot();
  let response = await deleteStructureCall('zones', 'delete-zone-empty', { expected_version: 1, expected_containers: [] });
  assert.equal(response.status, 200);
  before.zones = before.zones.filter(z => z.id !== 'delete-zone-empty');
  assert.deepEqual(await deletionSnapshot(), before);
  before = await deletionSnapshot();
  response = await deleteStructureCall('locations', 'delete-empty', { expected_version: 1 });
  assert.equal(response.status, 200);
  before.locations = before.locations.filter(l => l.id !== 'delete-empty');
  assert.deepEqual(await deletionSnapshot(), before);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
});

test('safe DELETE rejects stale, incomplete, extra and duplicate confirmations without changes', async () => {
  await deletionFixture();
  const cases = [
    [{ expected_version: 2, expected_containers: confirmedContainer }, 409, 'VERSION_CONFLICT'],
    [{ expected_version: 1, expected_containers: [] }, 409, 'CONTAINERS_CONFLICT'],
    [{ expected_version: 1, expected_containers: [...confirmedContainer, { id: 'C054', version: 1 }] }, 409, 'CONTAINERS_CONFLICT'],
    [{ expected_version: 1, expected_containers: [{ id: 'C053', version: 2 }] }, 409, 'CONTAINERS_CONFLICT'],
    [{ expected_version: 1, expected_containers: [...confirmedContainer, ...confirmedContainer] }, 400, 'VALIDATION_ERROR'],
    [{ expected_version: 1, expected_containers: [{ id: 'C053', version: 3, extra: 1 }] }, 400, 'VALIDATION_ERROR']
  ];
  for (const [body, status, code] of cases) {
    const before = await deletionSnapshot();
    const response = await deleteStructureCall('zones', 'delete-zone', body);
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
    assert.deepEqual(await deletionSnapshot(), before);
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  }
  const before = await deletionSnapshot();
  const response = await deleteStructureCall('locations', 'delete-loc', { expected_version: 2 });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'VERSION_CONFLICT');
  assert.deepEqual(await deletionSnapshot(), before);
});

test('safe DELETE enforces roles, inventory scope and revocation without data disclosure', async () => {
  await deletionFixture();
  for (const [kind, id, body] of [['locations', 'delete-empty', { expected_version: 1 }], ['zones', 'delete-zone', { expected_version: 1, expected_containers: confirmedContainer }]]) {
    const before = await deletionSnapshot();
    assert.equal((await deleteStructureCall(kind, id, body, 'user-b')).status, 403);
    const foreign = await structureRequest(`/api/${kind}/${id}?inventory_id=other`, 'DELETE', body, 'user-a');
    assert.equal(foreign.status, 404);
    assert.doesNotMatch(JSON.stringify(await foreign.json()), /delete-item|C053|uid|Casa/);
    assert.deepEqual(await deletionSnapshot(), before);
  }
  const before = await deletionSnapshot();
  const response = await deleteStructureCall('zones', 'delete-zone', { expected_version: 1, expected_containers: confirmedContainer }, 'user-a', { 'x-test-revoke': 'home-main' });
  assert.equal(response.status, 404);
  await db.prepare("INSERT INTO inventory_memberships VALUES ('home-main', 'user-a', 'owner', ?1, ?1)").bind(timestamp).run();
  assert.deepEqual(await deletionSnapshot(), before);
});

test('safe DELETE concurrent zone requests have one winner and do not cascade', async () => {
  await deletionFixture();
  const responses = await Promise.all([1, 2].map(() => deleteStructureCall('zones', 'delete-zone', { expected_version: 1, expected_containers: confirmedContainer })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 404]);
  assert.equal((await db.prepare("SELECT version FROM containers WHERE id = 'C053'").first()).version, 4);
  assert.ok(await db.prepare("SELECT id FROM items WHERE id = 'delete-item'").first());
  assert.ok(await db.prepare("SELECT id FROM item_photos WHERE id = 'delete-photo'").first());
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
});

test('safe DELETE rolls back when update or delete fails', async () => {
  await deletionFixture();
  await db.prepare("UPDATE containers SET version = ? WHERE id = 'C053'").bind(Number.MAX_SAFE_INTEGER).run();
  let before = await deletionSnapshot();
  let response = await deleteStructureCall('zones', 'delete-zone', { expected_version: 1, expected_containers: [{ id: 'C053', version: Number.MAX_SAFE_INTEGER }] });
  assert.equal(response.status, 409);
  assert.deepEqual(await deletionSnapshot(), before);
  await db.prepare("UPDATE containers SET version = 3 WHERE id = 'C053'").run();
  await db.prepare("CREATE TRIGGER test_failure BEFORE DELETE ON zones BEGIN SELECT RAISE(ABORT, 'injected'); END").run();
  before = await deletionSnapshot();
  response = await deleteStructureCall('zones', 'delete-zone', { expected_version: 1, expected_containers: confirmedContainer });
  assert.equal(response.status, 500);
  assert.deepEqual(await deletionSnapshot(), before);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
});

test('safe DELETE final assertion rolls back a silently ignored DELETE', async () => {
  await deletionFixture();
  await db.prepare("CREATE TRIGGER test_failure BEFORE DELETE ON zones BEGIN SELECT RAISE(IGNORE); END").run();
  const before = await deletionSnapshot();
  const response = await deleteStructureCall('zones', 'delete-zone', { expected_version: 1, expected_containers: confirmedContainer });
  assert.equal(response.status, 409);
  assert.deepEqual(await deletionSnapshot(), before);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
});

test('editor can delete empty location and occupied zone within their inventory', async () => {
  await db.batch([
    db.prepare("INSERT INTO locations (id,inventory_id,name,created_at,updated_at) VALUES ('editor-delete','other','Editar',?1,?1), ('editor-empty','other','Vacía',?1,?1)").bind(timestamp),
    db.prepare("INSERT INTO zones (id,location_id,name,created_at,updated_at) VALUES ('editor-zone','editor-delete','Zona',?1,?1)").bind(timestamp),
    db.prepare("UPDATE containers SET location_id='editor-delete',zone_id='editor-zone',version=3 WHERE id='C053'")
  ]);
  const body = { expected_version: 1, expected_containers: confirmedContainer };
  let response = await structureRequest('/api/zones/editor-zone?inventory_id=other', 'DELETE', body, 'user-b');
  assert.equal(response.status, 200);
  response = await structureRequest('/api/locations/editor-empty?inventory_id=other', 'DELETE', { expected_version: 1 }, 'user-b');
  assert.equal(response.status, 200);
  assert.equal((await db.prepare("SELECT zone_id FROM containers WHERE id='C053'").first()).zone_id, null);
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
});
async function expectError(body, status, code, options) {
  const previous = await count();
  const response = await request(body, options);
  assert.equal(response.status, status);
  const result = await response.json();
  assert.equal(result.error.code, code);
  assert.deepEqual(Object.keys(result), ["error"]);
  assert.equal(await count(), previous, "Rejected requests must not insert rows");
  return result;
}

test("creación sin zona aunque la ubicación tenga zonas; estado 53 -> C054", async () => {
  const response = await request();
  assert.equal(response.status, 201);
  const { container } = await response.json();
  assert.equal(container.number, 54);
  assert.equal(container.id, "C054");
  assert.equal(container.zone_id, null);
  assert.equal(container.name, "Documentación");
  assert.equal(container.type, "");
  assert.equal(container.note, "");
  assert.equal(container.version, 1);
  assert.equal((await db.prepare("SELECT version FROM containers WHERE id = ?1").bind(container.id).first()).version, 1);
});
test("creación válida con zona", async () => {
  const response = await request({ ...base, zone_id: "zone-a", type: " Caja ", note: " Nota " });
  assert.equal(response.status, 201);
  const { container } = await response.json();
  assert.equal(container.zone_id, "zone-a");
  assert.equal(container.location_id, "home-a");
  assert.equal(container.type, " Caja ");
  assert.equal(container.note, " Nota ");
});
test("dos creaciones consecutivas -> C054/C055", async () => {
  const first = await request();
  const second = await request({ ...base, uid: "second" });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const a = (await first.json()).container;
  const b = (await second.json()).container;
  assert.deepEqual([a.number, a.id, b.number, b.id], [54, "C054", 55, "C055"]);
});
test("dos creaciones concurrentes con UIDs distintos -> números e IDs distintos", async () => {
  const responses = await Promise.all([
    request({ ...base, uid: "parallel-a" }), request({ ...base, uid: "parallel-b" })
  ]);
  assert.deepEqual(responses.map(r => r.status), [201, 201]);
  const rows = await Promise.all(responses.map(async r => (await r.json()).container));
  assert.deepEqual(rows.map(r => r.number).sort((a, b) => a - b), [54, 55]);
  assert.deepEqual(rows.map(r => r.id).sort(), ["C054", "C055"]);
  for (const row of rows) {
    assert.deepEqual(await db.prepare("SELECT * FROM containers WHERE uid = ?1").bind(row.uid).first(), row);
  }
  assert.equal(await count(), 3);
});
test("UID duplicado: no altera la fila existente", async () => {
  const original = await db.prepare("SELECT * FROM containers WHERE uid = 'seed'").first();
  await expectError({ ...base, uid: "seed" }, 409, "UID_ALREADY_EXISTS");
  assert.deepEqual(await db.prepare("SELECT * FROM containers WHERE uid = 'seed'").first(), original);
});
test("dos peticiones concurrentes con el mismo UID: un 201, un 409, una fila", async () => {
  const responses = await Promise.all([request(), request()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 409]);
  const conflict = responses.find(r => r.status === 409);
  assert.equal((await conflict.json()).error.code, "UID_ALREADY_EXISTS");
  assert.equal((await db.prepare("SELECT count(*) AS n FROM containers WHERE uid = ?1").bind(base.uid).first()).n, 1);
  assert.equal(await count(), 2);
});
for (const [label, patch, status, code] of [
  ["inventario inexistente", { inventory_id: "missing" }, 404, "INVENTORY_NOT_FOUND"],
  ["ubicación inexistente", { location_id: "missing" }, 404, "LOCATION_NOT_FOUND"],
  ["ubicación de otro inventario", { location_id: "other-a" }, 404, "LOCATION_NOT_FOUND"],
  ["zona inexistente", { zone_id: "missing" }, 422, "INVALID_ZONE"],
  ["zona de otra ubicación", { zone_id: "zone-b" }, 422, "INVALID_ZONE"]
]) {
  test(label, () => expectError({ ...base, ...patch }, status, code));
}
test("JSON inválido", () => expectError(base, 400, "INVALID_BODY", { body: "{" }));
test("body vacío", () => expectError(base, 400, "INVALID_BODY", { body: "" }));
for (const body of [null, [], "text", 3, true]) {
  test(`raíz JSON inválida: ${JSON.stringify(body)}`, () => expectError(body, 400, "INVALID_BODY"));
}
for (const field of ["extra", "number", "id", "created_at", "updated_at", "items", "version", "expected_version"]) {
  test(`campo inesperado/prohibido: ${field}`, () =>
    expectError({ ...base, [field]: field === "number" ? 54 : ["version", "expected_version"].includes(field) ? 1 : "forbidden" }, 400, "VALIDATION_ERROR"));
}
for (const field of Object.keys(base)) {
  test(`campo obligatorio: ${field}`, () => {
    const body = { ...base };
    delete body[field];
    return expectError(body, 400, "VALIDATION_ERROR");
  });
  for (const value of [42, false, [], {}]) {
    test(`tipo inválido: ${field}=${JSON.stringify(value)}`, () =>
      expectError({ ...base, [field]: value }, 400, "VALIDATION_ERROR"));
  }
  if (field !== "zone_id") {
    test(`null inválido: ${field}`, () => expectError({ ...base, [field]: null }, 400, "VALIDATION_ERROR"));
  }
}
for (const field of ["inventory_id", "uid", "location_id", "zone_id"]) {
  for (const value of ["", " ", " leading", "trailing "]) {
    test(`identificador inválido: ${field}=${JSON.stringify(value)}`, () =>
      expectError({ ...base, [field]: value }, 400, "VALIDATION_ERROR"));
  }
}
for (const name of ["", "  \n\t "]) {
  test(`nombre vacío: ${JSON.stringify(name)}`, () => expectError({ ...base, name }, 400, "VALIDATION_ERROR"));
}
for (const contentType of [null, "text/plain", "application/jsonp"]) {
  test(`Content-Type no admitido: ${contentType}`, () => expectError(base, 415, "UNSUPPORTED_MEDIA_TYPE", {
    headers: contentType ? { "Content-Type": contentType } : {}
  }));
}
test("Content-Type application/json con charset", async () => {
  assert.equal((await request(base, { headers: { "Content-Type": "application/json; charset=utf-8" } })).status, 201);
});
for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
  test(`método no permitido: ${method}`, async () => {
    const previous = await count();
    const response = await request(base, { method, body: undefined });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("Allow"), "POST");
    if (method !== "HEAD") assert.equal((await response.json()).error.code, "METHOD_NOT_ALLOWED");
    assert.equal(await count(), previous);
  });
}
test("timestamps del servidor iguales y fila devuelta idéntica a la persistida", async () => {
  const start = Date.now();
  const response = await request();
  const end = Date.now();
  assert.equal(response.status, 201);
  const { container } = await response.json();
  assert.deepEqual(Object.keys(container).sort(), [
    "number", "id", "uid", "location_id", "zone_id", "name", "type", "note", "created_at", "updated_at", "version"
  ].sort());
  assert.equal(container.created_at, container.updated_at);
  const created = Date.parse(container.created_at);
  assert.ok(created >= start && created <= end);
  assert.equal(new Date(created).toISOString(), container.created_at);
  assert.deepEqual(await db.prepare("SELECT * FROM containers WHERE uid = ?1").bind(base.uid).first(), container);
});
test("conflicto SQL inesperado: 409 genérico y rollback", async () => {
  await db.prepare(`CREATE TRIGGER test_failure BEFORE INSERT ON containers
    BEGIN SELECT RAISE(ABORT, 'CHECK constraint failed: private_test'); END`).run();
  const result = await expectError(base, 409, "CONTAINER_CONFLICT");
  assert.ok(!JSON.stringify(result).includes("private_test"));
});
test("error interno: 500 sin detalles SQL y rollback", async () => {
  await db.prepare(`CREATE TRIGGER test_failure BEFORE INSERT ON containers
    BEGIN SELECT RAISE(ABORT, 'private SQL details'); END`).run();
  const result = await expectError(base, 500, "INTERNAL_ERROR");
  assert.ok(!JSON.stringify(result).includes("private SQL details"));
});
test("restricciones SQL: UNIQUE(uid) y FK compuesta siguen activas", async () => {
  const insert = db.prepare(`INSERT INTO containers
    (uid, location_id, zone_id, name, type, note, created_at, updated_at)
    VALUES (?1, 'home-a', ?2, 'Direct test', '', '', ?3, ?3)`);
  await assert.rejects(insert.bind("seed", null, timestamp).run(), /UNIQUE constraint failed/);
  await assert.rejects(insert.bind("bad-zone", "zone-b", timestamp).run(), /FOREIGN KEY constraint failed/);
  assert.equal(await count(), 1);
});
test("0003 conserva los 53 contenedores existentes, relaciones e items y añade version 1", async () => {
  const database = await mf.getD1Database("MIGRATION_DB");
  await migrate(database, ["0001_initial_schema.sql", "0002_add_inventories.sql"]);
  await database.batch([
    database.prepare("INSERT INTO inventories VALUES ('inventory', 'Inventario', ?1, ?1)").bind(timestamp),
    database.prepare("INSERT INTO locations VALUES ('location', 'inventory', 'Casa', ?1, ?1)").bind(timestamp),
    database.prepare("INSERT INTO zones VALUES ('zone', 'location', 'Zona', ?1, ?1)").bind(timestamp),
    ...Array.from({ length: 53 }, (_, index) => database.prepare(`
      INSERT INTO containers
        (number, uid, location_id, zone_id, name, type, note, created_at, updated_at)
      VALUES (?1, ?2, 'location', ?3, ?4, ?5, ?6, ?7, ?8)
    `).bind(index + 1, `uid-${index}`, index % 2 ? 'zone' : null,
      `Nombre ${index}`, `Tipo ${index}`, `Nota ${index}`, timestamp, '2021-02-03T04:05:06.000Z')),
    ...Array.from({ length: 53 }, (_, index) => database.prepare(`
      INSERT INTO items VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    `).bind(`item-${index}`, `C${String(index + 1).padStart(3, '0')}`,
      `Item ${index}`, `Nota item ${index}`, index, timestamp, '2022-02-03T04:05:06.000Z'))
  ]);
  const tables = ['inventories', 'locations', 'zones', 'containers', 'items', 'sqlite_sequence'];
  const snapshot = async () => Promise.all(tables.map(async table =>
    (await database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results));
  const beforeMigration = await snapshot();
  await migrate(database, ["0003_add_container_version.sql"]);
  const afterMigration = await snapshot();
  const containersIndex = tables.indexOf('containers');
  assert.equal(afterMigration[containersIndex].length, 53);
  afterMigration[containersIndex] = afterMigration[containersIndex].map(({ version, ...unchanged }) => {
    assert.equal(version, 1);
    return unchanged;
  });
  assert.deepEqual(afterMigration, beforeMigration);
});

test("GET devuelve la version persistida sin cambiar el resto del contenedor", async () => {
  await db.prepare("UPDATE containers SET version = 7 WHERE uid = 'seed'").run();
  const response = await mf.dispatchFetch("http://localhost/api/data?inventory_id=home-main");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.containers.length, 1);
  assert.equal(data.containers[0].version, 7);
  assert.deepEqual(data.containers[0], await db.prepare("SELECT * FROM containers WHERE uid = 'seed'").first());
});

for (const [label, value] of [
  ['cero', 0], ['negativo', -1], ['decimal', 1.5], ['texto', 'invalid'],
  ['fuera del rango seguro', 9007199254740992], ['null', null]
]) {
  test(`version SQL rechaza ${label} sin alterar la fila`, async () => {
    const original = await db.prepare("SELECT * FROM containers WHERE uid = 'seed'").first();
    await assert.rejects(db.prepare("UPDATE containers SET version = ?1 WHERE uid = 'seed'").bind(value).run(),
      /(?:CHECK|NOT NULL) constraint failed/);
    assert.deepEqual(await db.prepare("SELECT * FROM containers WHERE uid = 'seed'").first(), original);
  });
}

test("version SQL admite el máximo entero seguro", async () => {
  await db.prepare("UPDATE containers SET version = ?1 WHERE uid = 'seed'").bind(Number.MAX_SAFE_INTEGER).run();
  assert.equal((await db.prepare("SELECT version FROM containers WHERE uid = 'seed'").first()).version, Number.MAX_SAFE_INTEGER);
});

test("cabeceras de las otras respuestas API existentes", async () => {
  for (const path of ["/api/health", "/api/db-health", "/api/data", "/api/data?inventory_id=home-main"]) {
    const response = await mf.dispatchFetch(`http://localhost${path}`);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    await response.text();
  }
});

// PATCH integration tests exercise the real Worker against ephemeral local D1.
async function seedPatch(zone = null) {
  await db.prepare("UPDATE containers SET version = 4, zone_id = ? WHERE id = 'C053'").bind(zone).run();
  await db.prepare("INSERT INTO items (id, container_id, name, note, position, created_at, updated_at) VALUES ('patch-item', 'C053', 'Item', 'Note', 2, ?1, ?1)").bind(timestamp).run();
}
const row = () => db.prepare("SELECT * FROM containers WHERE id = 'C053'").first();
const items = async () => (await db.prepare("SELECT * FROM items ORDER BY id").all()).results;
async function patch(body = { expected_version: 4, name: "New" }, options = {}) {
  const { path = "C053?inventory_id=home-main", ...init } = options;
  const response = await mf.dispatchFetch(`http://localhost/api/containers/${path}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), ...init
  });
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  return response;
}
async function patchError(body, status, code, options) {
  const original = await row();
  const originalItems = await items();
  const response = await patch(body, options);
  assert.equal(response.status, status);
  const result = await response.json();
  assert.equal(result.error.code, code);
  assert.deepEqual(await row(), original);
  assert.deepEqual(await items(), originalItems);
  if (code === "VERSION_CONFLICT") {
    assert.deepEqual(result.current_container, original);
    assert.equal(result.error.message, "El contenedor ha cambiado desde que lo leíste.");
  } else assert.deepEqual(Object.keys(result), ["error"]);
  return result;
}
for (const zone of [null, "zone-a"]) {
  for (const change of [{ name: "  Nuevo  " }, { type: "" }, { note: "" },
    { name: "Several", type: " Type ", note: " Note " }, { name: "Seed" }]) {
    test(`PATCH updates ${JSON.stringify(change)} zone=${zone}, preserves identity/items`, async () => {
      await seedPatch(zone);
      const original = await row();
      const originalItems = await items();
      const start = Date.now();
      const response = await patch({ expected_version: 4, ...change });
      const end = Date.now();
      assert.equal(response.status, 200);
      const { container } = await response.json();
      const expected = { ...original, ...change, version: 5, updated_at: container.updated_at };
      if (change.name) expected.name = change.name.trim();
      assert.deepEqual(container, expected);
      assert.deepEqual(await row(), container);
      assert.deepEqual(await items(), originalItems);
      assert.notEqual(container.updated_at, original.updated_at);
      assert.ok(Date.parse(container.updated_at) >= start && Date.parse(container.updated_at) <= end);
      await patchError({ expected_version: 4, ...change }, 409, "VERSION_CONFLICT");
    });
  }
}
for (const version of [undefined, "4", 1.5, 0, -1, Number.MAX_SAFE_INTEGER + 1, null, true]) {
  test(`PATCH rejects version ${version}`, () => patchError({ expected_version: version, name: "New" }, 400, "VALIDATION_ERROR"));
}
for (const body of [{ expected_version: 1 }, {}, { expected_version: 1, name: " " },
  { expected_version: 1, name: "" }, ...["name", "type", "note"].flatMap(field =>
    [null, 3, false, [], {}].map(value => ({ expected_version: 1, [field]: value })))]) {
  test(`PATCH invalid fields ${JSON.stringify(body)}`, () => patchError(body, 400, "VALIDATION_ERROR"));
}
for (const field of ["extra", "version", "uid", "number", "id", "location_id", "zone_id", "created_at", "updated_at", "items"]) {
  test(`PATCH forbidden ${field}`, () => patchError({ expected_version: 1, name: "New", [field]: 1 }, 400, "VALIDATION_ERROR"));
}
for (const id of ["c053", "C53", "C05x", "C053x", "C-053", "C053/", "C%30%35%33", "C053%20"]) {
  test(`PATCH invalid id ${id}`, () => patchError(undefined, 400, "INVALID_CONTAINER_ID", { path: `${id}?inventory_id=home-main` }));
}
for (const query of ["", "?inventory_id=", "?inventory_id=%20", "?inventory_id=%20home-main", "?inventory_id=home-main%20", "?inventory_id=home-main&inventory_id=home-main"]) {
  test(`PATCH invalid inventory ${query}`, () => patchError(undefined, 400, "INVALID_INVENTORY_ID", { path: `C053${query}` }));
}
for (const [path, code] of [["C053?inventory_id=missing", "INVENTORY_NOT_FOUND"],
  ["C054?inventory_id=home-main", "CONTAINER_NOT_FOUND"], ["C053?inventory_id=other", "CONTAINER_NOT_FOUND"],
  ["C001?inventory_id=home-main", "CONTAINER_NOT_FOUND"], ["C1000?inventory_id=home-main", "CONTAINER_NOT_FOUND"]]) {
  test(`PATCH scoped not found ${path}`, () => patchError(undefined, 404, code, { path }));
}
for (const version of [1, 3, 5, Number.MAX_SAFE_INTEGER]) {
  test(`PATCH conflicting version ${version}`, async () => {
    await seedPatch();
    await patchError({ expected_version: version, note: "Changed" }, 409, "VERSION_CONFLICT");
  });
}
for (const changes of [[{ name: "A" }, { name: "B" }], [{ type: "A" }, { note: "B" }]]) {
  test(`PATCH concurrent ${JSON.stringify(changes)}`, async () => {
    await seedPatch("zone-a");
    const original = await row();
    const originalItems = await items();
    const responses = await Promise.all(changes.map(change => patch({ expected_version: 4, ...change })));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const winner = (await responses.find(r => r.status === 200).json()).container;
    const loser = await responses.find(r => r.status === 409).json();
    assert.equal(loser.error.code, "VERSION_CONFLICT");
    assert.deepEqual(loser.current_container, winner);
    assert.deepEqual(await row(), winner);
    assert.equal(winner.version, 5);
    const winnerIndex = responses.findIndex(r => r.status === 200);
    assert.deepEqual(winner, { ...original, ...changes[winnerIndex], version: 5, updated_at: winner.updated_at });
    assert.deepEqual(await items(), originalItems);
  });
}
for (const body of [null, [], "text", 3, true]) {
  test(`PATCH invalid JSON root ${JSON.stringify(body)}`, () => patchError(body, 400, "INVALID_BODY"));
}
for (const body of ["{", ""]) {
  test(`PATCH invalid JSON ${body}`, () => patchError(undefined, 400, "INVALID_BODY", { body }));
}
for (const contentType of [null, "text/plain", "application/jsonp"]) {
  test(`PATCH content type ${contentType}`, () => patchError(undefined, 415, "UNSUPPORTED_MEDIA_TYPE", {
    headers: contentType ? { "Content-Type": contentType } : {}
  }));
}
test("PATCH accepts JSON charset", async () => {
  assert.equal((await patch({ expected_version: 1, type: "box" }, {
    headers: { "Content-Type": "application/json; charset=utf-8" }
  })).status, 200);
});
for (const method of ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
  test(`PATCH route disallows ${method}`, async () => {
    const original = await row();
    const response = await patch(undefined, { method, body: undefined });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("Allow"), "PATCH");
    if (method !== "HEAD") assert.equal((await response.json()).error.code, "METHOD_NOT_ALLOWED");
    assert.deepEqual(await row(), original);
  });
}
for (const [detail, status, code] of [["private SQL details", 500, "INTERNAL_ERROR"],
  ["CHECK constraint failed: private_test", 409, "CONTAINER_CONFLICT"]]) {
  test(`PATCH SQL failure rollback ${code}`, async () => {
    await seedPatch();
    // Fail after the write to verify the entire statement/transaction rolls back.
    await db.prepare(`CREATE TRIGGER test_failure AFTER UPDATE ON containers
      BEGIN UPDATE items SET name = 'Damaged'; SELECT RAISE(ABORT, '${detail}'); END`).run();
    const result = await patchError(undefined, status, code);
    assert.ok(!JSON.stringify(result).includes("private"));
  });
}
test("PATCH version overflow is an integrity conflict with rollback", async () => {
  await db.prepare("UPDATE containers SET version = ? WHERE id = 'C053'").bind(Number.MAX_SAFE_INTEGER).run();
  await patchError({ expected_version: Number.MAX_SAFE_INTEGER, name: "New" }, 409, "CONTAINER_CONFLICT");
});

async function move(body = { expected_version: 4, location_id: "home-b", zone_id: null }, options = {}) {
  const { path = "C053/move?inventory_id=home-main", ...init } = options;
  const response = await mf.dispatchFetch(`http://localhost/api/containers/${path}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...init
  });
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  return response;
}
async function moveError(body, status, code, options) {
  const original = await row();
  const originalItems = await items();
  const response = await move(body, options);
  assert.equal(response.status, status);
  const result = await response.json();
  assert.equal(result.error.code, code);
  if (code === "VERSION_CONFLICT") {
    assert.deepEqual(result.current_container, original);
    assert.equal(result.error.message, "El contenedor ha cambiado desde que lo leíste.");
  } else assert.deepEqual(Object.keys(result), ["error"]);
  assert.deepEqual(await row(), original);
  assert.deepEqual(await items(), originalItems);
  return result;
}
for (const [initial, location, zone] of [
  ["zone-a", "home-b", "zone-b"], ["zone-a", "home-a", null],
  [null, "home-a", "zone-a"], [null, "home-b", null],
  [null, "home-b", "zone-b"], ["zone-a", "home-a", "zone-a"]
]) {
  test(`move ${initial} to ${location}/${zone} preserves identity, content and items`, async () => {
    await seedPatch(initial);
    const original = await row();
    const originalItems = await items();
    const response = await move({ expected_version: 4, location_id: location, zone_id: zone });
    assert.equal(response.status, 200);
    const { container } = await response.json();
    assert.deepEqual(container, { ...original, location_id: location, zone_id: zone, updated_at: container.updated_at, version: 5 });
    assert.notEqual(container.updated_at, original.updated_at);
    assert.deepEqual(await row(), container);
    assert.deepEqual(await items(), originalItems);
  });
}
for (const [location, zone, status, code] of [
  ["missing", null, 404, "LOCATION_NOT_FOUND"], ["other-a", null, 404, "LOCATION_NOT_FOUND"],
  ["home-a", "missing", 404, "ZONE_NOT_FOUND"], ["home-a", "zone-b", 400, "ZONE_LOCATION_MISMATCH"]
]) {
  test(`move invalid destination ${location}/${zone}`, () => moveError({ expected_version: 1, location_id: location, zone_id: zone }, status, code));
}
test("move treats zone in another inventory as not found", async () => {
  await db.prepare("INSERT INTO zones (id, location_id, name, created_at, updated_at) VALUES ('other-zone', 'other-a', 'Other', ?1, ?1)").bind(timestamp).run();
  try { await moveError({ expected_version: 1, location_id: "home-a", zone_id: "other-zone" }, 404, "ZONE_NOT_FOUND"); }
  finally { await db.prepare("DELETE FROM zones WHERE id = 'other-zone'").run(); }
});
for (const field of ["expected_version", "location_id", "zone_id"]) {
  test(`move missing ${field}`, () => {
    const body = { expected_version: 1, location_id: "home-a", zone_id: null };
    delete body[field];
    return moveError(body, 400, "VALIDATION_ERROR");
  });
}
for (const value of [0, -1, 1.5, "4", null, true, Number.MAX_SAFE_INTEGER + 1]) {
  test(`move invalid version ${value}`, () => moveError({ expected_version: value, location_id: "home-a", zone_id: null }, 400, "VALIDATION_ERROR"));
}
for (const field of ["location_id", "zone_id"]) for (const value of ["", " ", " home-a", "home-a ", 1, false, [], {}]) {
  test(`move invalid ${field} ${JSON.stringify(value)}`, () => moveError({ expected_version: 1, location_id: "home-a", zone_id: null, [field]: value }, 400, "VALIDATION_ERROR"));
}
for (const field of ["name", "type", "note", "id", "uid", "number", "version", "created_at", "updated_at", "items", "extra"]) {
  test(`move rejects ${field}`, () => moveError({ expected_version: 1, location_id: "home-a", zone_id: null, [field]: "x" }, 400, "VALIDATION_ERROR"));
}
for (const id of ["c053", "C53", "C053x", "C%30%35%33", "C053/extra"]) {
  test(`move invalid id ${id}`, () => moveError(undefined, 400, "INVALID_CONTAINER_ID", { path: `${id}/move?inventory_id=home-main` }));
}
for (const query of ["", "?inventory_id=", "?inventory_id=%20", "?inventory_id=%20home-main", "?inventory_id=home-main%20", "?inventory_id=home-main&inventory_id=other"]) {
  test(`move invalid inventory ${query}`, () => moveError(undefined, 400, "INVALID_INVENTORY_ID", { path: `C053/move${query}` }));
}
for (const [path, code] of [["C053/move?inventory_id=missing", "INVENTORY_NOT_FOUND"], ["C054/move?inventory_id=home-main", "CONTAINER_NOT_FOUND"], ["C053/move?inventory_id=other", "CONTAINER_NOT_FOUND"]]) {
  test(`move scoped ${path}`, () => moveError(undefined, 404, code, { path }));
}
for (const version of [3, 5]) {
  test(`move version conflict ${version}`, async () => {
    await seedPatch("zone-a");
    await moveError({ expected_version: version, location_id: "home-b", zone_id: null }, 409, "VERSION_CONFLICT");
  });
}
for (const kind of ["move", "edit"]) {
  test(`concurrent move and ${kind}: one winner`, async () => {
    await seedPatch("zone-a");
    const original = await row();
    const originalItems = await items();
    const responses = await Promise.all([
      move(), kind === "move" ? move({ expected_version: 4, location_id: "home-b", zone_id: "zone-b" }) : patch({ expected_version: 4, name: "Concurrent" })
    ]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const winner = (await responses.find(r => r.status === 200).json()).container;
    const loser = await responses.find(r => r.status === 409).json();
    assert.equal(loser.error.code, "VERSION_CONFLICT");
    assert.deepEqual(loser.current_container, winner);
    assert.deepEqual(await row(), winner);
    assert.equal(winner.version, 5);
    for (const key of ["number", "id", "uid", "type", "note", "created_at"]) assert.equal(winner[key], original[key]);
    assert.deepEqual(await items(), originalItems);
  });
}
for (const body of [null, [], "text", 3, true]) test(`move invalid root ${JSON.stringify(body)}`, () => moveError(body, 400, "INVALID_BODY"));
for (const body of ["{", ""]) test(`move malformed JSON ${body}`, () => moveError(undefined, 400, "INVALID_BODY", { body }));
for (const contentType of [null, "text/plain", "application/jsonp"]) test(`move content type ${contentType}`, () => moveError(undefined, 415, "UNSUPPORTED_MEDIA_TYPE", { headers: contentType ? { "Content-Type": contentType } : {} }));
for (const method of ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
  test(`move method ${method}`, async () => {
    const original = await row();
    const response = await move(undefined, { method, body: undefined });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("Allow"), "PATCH");
    if (method !== "HEAD") assert.equal((await response.json()).error.code, "METHOD_NOT_ALLOWED");
    assert.deepEqual(await row(), original);
  });
}
for (const [detail, status, code] of [["private SQL details", 500, "INTERNAL_ERROR"], ["CHECK constraint failed: private_test", 409, "CONTAINER_CONFLICT"]]) {
  test(`move SQL failure rollback ${code}`, async () => {
    await seedPatch();
    await db.prepare(`CREATE TRIGGER test_failure AFTER UPDATE ON containers
      BEGIN UPDATE items SET name = 'Damaged'; SELECT RAISE(ABORT, '${detail}'); END`).run();
    const result = await moveError(undefined, status, code);
    assert.ok(!JSON.stringify(result).includes("private"));
  });
}


// Identity headers below are interpreted only by the injected test entrypoint.
const authFetch = (path, user, init = {}) => mf.dispatchFetch(`http://localhost${path}`, {
  ...init, headers: { "Content-Type": "application/json", "x-test-identity": user, ...init.headers }
});
const apiCall = (path, user, method, body, headers = {}) => authFetch(path, user, {
  method, headers, body: JSON.stringify(body)
});

test("roles, usuario no registrado y privacidad de inventarios", async () => {
  for (const [user, inventory, status] of [
    ["user-a", "inventory-a", 200], ["user-b", "inventory-a", 200],
    ["user-b", "inventory-b", 200], ["user-a", "inventory-b", 404],
    ["user-c", "inventory-a", 404], ["user-c", "inventory-b", 404],
    ["unknown", "inventory-a", 403], ["unauthenticated", "inventory-a", 401]
  ]) {
    const response = await authFetch(`/api/data?inventory_id=${inventory}`, user);
    assert.equal(response.status, status, `${user} ${inventory}`);
    if (status === 403) assert.equal((await response.json()).error.code, "USER_NOT_REGISTERED");
    if (status === 401) assert.equal((await response.json()).error.code, "UNAUTHENTICATED");
  }
  const foreign = await authFetch("/api/data?inventory_id=inventory-b", "user-a");
  const missing = await authFetch("/api/data?inventory_id=does-not-exist", "user-a");
  assert.equal(foreign.status, 404);
  assert.equal(await foreign.text(), await missing.text());
});

test("owner y editor pueden crear, editar y mover; viewer no puede escribir", async () => {
  for (const [user, inventory, location, role] of [
    ["user-a", "inventory-a", "inventory-a-location", "owner"],
    ["user-b", "inventory-b", "inventory-b-location", "editor"]
  ]) {
    const created = await apiCall("/api/containers", user, "POST", {
      inventory_id: inventory, uid: `uid-${role}`, location_id: location,
      zone_id: null, name: "A", type: "", note: ""
    });
    assert.equal(created.status, 201);
    const { container } = await created.json();
    let response = await apiCall(`/api/containers/${container.id}?inventory_id=${inventory}`, user, "PATCH", { expected_version: 1, name: "B" });
    assert.equal(response.status, 200);
    response = await apiCall(`/api/containers/${container.id}/move?inventory_id=${inventory}`, user, "PATCH", { expected_version: 2, location_id: location, zone_id: null });
    assert.equal(response.status, 200);
  }
  const create = { inventory_id: "inventory-a", uid: "viewer", location_id: "inventory-a-location", zone_id: null, name: "A", type: "", note: "" };
  for (const [path, method, body] of [
    ["/api/containers", "POST", create],
    ["/api/containers/C054?inventory_id=inventory-a", "PATCH", { expected_version: 3, name: "C" }],
    ["/api/containers/C054/move?inventory_id=inventory-a", "PATCH", { expected_version: 3, location_id: "inventory-a-location", zone_id: null }]
  ]) {
    const response = await apiCall(path, "user-b", method, body);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, "FORBIDDEN");
  }
});

test("revocación antes del batch impide escribir y oculta current_container", async () => {
  const original = await row();
  try {
    const response = await apiCall("/api/containers/C053?inventory_id=home-main", "user-a", "PATCH",
      { expected_version: 99, name: "Forbidden" }, { "x-test-revoke": "home-main" });
    assert.equal(response.status, 404);
    assert.deepEqual(Object.keys(await response.json()), ["error"]);
    assert.deepEqual(await row(), original);
  } finally {
    await db.prepare("INSERT INTO inventory_memberships VALUES ('home-main', 'user-a', 'owner', ?1, ?1)").bind(timestamp).run();
  }
});

test("0004 conserva toda la estructura y datos anteriores", async () => {
  const database = await mf.getD1Database("MIGRATION_DB");
  await database.prepare("INSERT INTO item_photos VALUES ('photo', 'item-0', 'key', 0, 'image/png', 12, 2, 3, ?1)").bind(timestamp).run();
  const tables = ["inventories", "locations", "zones", "containers", "items", "item_photos", "sqlite_sequence"];
  const snapshot = async () => Promise.all(tables.map(async table => (await database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results));
  const before = await snapshot();
  await migrate(database, ["0004_add_users_and_memberships.sql"]);
  assert.deepEqual(await snapshot(), before);
});

test("identificadores ajenos no permiten cruzar inventarios", async () => {
  await db.prepare("INSERT INTO zones (id, location_id, name, created_at, updated_at) VALUES ('foreign-zone', 'other-a', 'Foreign', ?1, ?1)").bind(timestamp).run();
  try {
    const create = { inventory_id: "inventory-a", uid: "foreign-location", location_id: "other-a", zone_id: null, name: "A", type: "", note: "" };
    let response = await apiCall("/api/containers", "user-a", "POST", create);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "LOCATION_NOT_FOUND");
    response = await apiCall("/api/containers/C053?inventory_id=inventory-a", "user-a", "PATCH", { expected_version: 1, name: "X" });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "CONTAINER_NOT_FOUND");
    response = await apiCall("/api/containers/C053/move?inventory_id=home-main", "user-a", "PATCH", { expected_version: 1, location_id: "home-a", zone_id: "foreign-zone" });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "ZONE_NOT_FOUND");
    response = await apiCall("/api/containers/C053?inventory_id=inventory-b", "user-a", "PATCH", { expected_version: 1, name: "X" });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "INVENTORY_NOT_FOUND");
  } finally {
    await db.prepare("DELETE FROM zones WHERE id = 'foreign-zone'").run();
  }
});

test("revocación anterior al batch impide POST, PATCH y move", async () => {
  const operations = [
    ["/api/containers", "POST", { inventory_id: "home-main", uid: "revoked", location_id: "home-a", zone_id: null, name: "A", type: "", note: "" }],
    ["/api/containers/C053?inventory_id=home-main", "PATCH", { expected_version: 1, name: "A" }],
    ["/api/containers/C053/move?inventory_id=home-main", "PATCH", { expected_version: 1, location_id: "home-b", zone_id: null }]
  ];
  for (const [path, method, body] of operations) {
    const original = await row();
    const oldCount = await count();
    try {
      const response = await apiCall(path, "user-a", method, body, { "x-test-revoke": "home-main" });
      assert.equal(response.status, 404);
      assert.deepEqual(Object.keys(await response.json()), ["error"]);
      assert.deepEqual(await row(), original);
      assert.equal(await count(), oldCount);
    } finally {
      await db.prepare("INSERT INTO inventory_memberships VALUES ('home-main', 'user-a', 'owner', ?1, ?1)").bind(timestamp).run();
    }
  }
});

test("Worker sin proveedor rechaza cabeceras de identidad sintética", async () => {
  const isolated = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: productionScript,
    compatibilityDate: "2026-10-06", telemetry: { enabled: false }
  }));
  try {
    const response = await isolated.dispatchFetch("http://localhost/api/data?inventory_id=home-main", { headers: { "x-test-identity": "user-a" } });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, "UNAUTHENTICATED");
  } finally { await isolated.dispose(); }
});

test("0004 impone roles, unicidad y claves foráneas", async () => {
  await assert.rejects(db.prepare("INSERT INTO inventory_memberships VALUES ('inventory-a', 'user-c', 'admin', ?1, ?1)").bind(timestamp).run(), /CHECK constraint failed/);
  await assert.rejects(db.prepare("INSERT INTO inventory_memberships VALUES ('inventory-a', 'user-a', 'owner', ?1, ?1)").bind(timestamp).run(), /UNIQUE constraint failed/);
  await assert.rejects(db.prepare("INSERT INTO inventory_memberships VALUES ('inventory-a', 'missing', 'viewer', ?1, ?1)").bind(timestamp).run(), /FOREIGN KEY constraint failed/);
  await assert.rejects(db.prepare("INSERT INTO user_identities VALUES ('duplicate', 'user-c', 'test', 'local', 'user-a', ?1, ?1)").bind(timestamp).run(), /UNIQUE constraint failed/);
  await assert.rejects(db.prepare("DELETE FROM users WHERE id = 'user-a'").run(), /FOREIGN KEY constraint failed/);
});

const accessModule = await import(`data:text/javascript;base64,${Buffer.from(productionScript).toString("base64")}`);
const accessIssuer = "https://example.cloudflareaccess.com";
const accessAudience = "test-audience";
const accessEnv = { TEAM_DOMAIN: accessIssuer, POLICY_AUD: accessAudience };
const signingKeys = await generateKeyPair("RS256");
const otherKeys = await generateKeyPair("RS256");
const publicJwk = { ...await exportJWK(signingKeys.publicKey), kid: "test-key", alg: "RS256" };
const localKeys = createLocalJWKSet({ keys: [publicJwk] });
const accessProvider = (request, env) => accessModule.getCloudflareAccessIdentity(request, env, () => localKeys);
const accessWorker = accessModule.createWorker(accessProvider);
const makeToken = async (changes = {}, key = signingKeys.privateKey, header = {}) => {
  const claims = { iss: accessIssuer, sub: "access-owner", aud: accessAudience,
    exp: Math.floor(Date.now() / 1000) + 300, ...changes };
  for (const name of Object.keys(claims)) if (claims[name] === undefined) delete claims[name];
  return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "test-key", ...header }).sign(key);
};
const accessRequest = (token, path = "/api/data?inventory_id=inventory-a", init = {}) =>
  new Request(`http://localhost${path}`, { ...init, headers: { ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}), ...init.headers } });

test("Access JWT: firma, claims, configuración y entradas inválidas fallan cerrados", async () => {
  const valid = await makeToken();
  assert.deepEqual(await accessProvider(accessRequest(valid), accessEnv),
    { provider: "cloudflare-access", issuer: accessIssuer, subject: "access-owner" });
  const parts = valid.split(".");
  const manipulated = `${Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key", extra: true })).toString("base64url")}.${parts[1]}.${parts[2]}`;
  const cases = [
    [null, accessEnv], [await makeToken({}, otherKeys.privateKey), accessEnv],
    [await makeToken({ iss: "https://wrong.example" }), accessEnv],
    [await makeToken({ aud: "wrong" }), accessEnv],
    [await makeToken({ exp: 1 }), accessEnv],
    [await makeToken({ nbf: Math.floor(Date.now() / 1000) + 300 }), accessEnv],
    [await makeToken({ sub: undefined }), accessEnv], [await makeToken({ iss: undefined }), accessEnv],
    [await makeToken({ aud: undefined }), accessEnv], [await makeToken({ exp: undefined }), accessEnv],
    [valid, { POLICY_AUD: accessAudience }], [valid, { TEAM_DOMAIN: accessIssuer }],
    [manipulated, accessEnv], ["not.a.jwt", accessEnv],
    [await makeToken({}, signingKeys.privateKey, { kid: "unknown" }), accessEnv]
  ];
  for (const [token, env] of cases) {
    const response = await accessWorker.fetch(accessRequest(token), env);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: { code: "UNAUTHENTICATED", message: "Autenticación requerida." } });
  }
});

test("Access JWT y membership D1 son capas separadas", async () => {
  await db.batch([
    db.prepare("INSERT INTO user_identities VALUES ('access-owner', 'user-a', 'cloudflare-access', ?1, 'access-owner', ?2, ?2)").bind(accessIssuer, timestamp),
    db.prepare("INSERT INTO user_identities VALUES ('access-viewer', 'user-b', 'cloudflare-access', ?1, 'access-viewer', ?2, ?2)").bind(accessIssuer, timestamp)
  ]);
  try {
    const env = { ...accessEnv, DB: db };
    const owner = await makeToken();
    const viewer = await makeToken({ sub: "access-viewer" });
    const unknown = await makeToken({ sub: "unregistered" });
    let response = await accessWorker.fetch(accessRequest(unknown), env);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, "USER_NOT_REGISTERED");
    response = await accessWorker.fetch(accessRequest(owner), env);
    assert.equal(response.status, 200);
    response = await accessWorker.fetch(accessRequest(owner, "/api/data?inventory_id=inventory-b"), env);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "INVENTORY_NOT_FOUND");
    response = await accessWorker.fetch(accessRequest(viewer, "/api/containers", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inventory_id: "inventory-a", uid: "access-viewer", location_id: "inventory-a-location", zone_id: null, name: "A", type: "", note: "" })
    }), env);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, "FORBIDDEN");
  } finally {
    await db.prepare("DELETE FROM user_identities WHERE id IN ('access-owner', 'access-viewer')").run();
  }
});

test("items: owner y editor crean, editan y eliminan con control de versión", async () => {
  for (const [user, inventory, location] of [["user-a", "inventory-a", "inventory-a-location"], ["user-b", "inventory-b", "inventory-b-location"]]) {
    const c = await apiCall("/api/containers", user, "POST", { inventory_id: inventory, uid: `items-${user}`, location_id: location, zone_id: null, name: "C", type: "", note: "" });
    const id = (await c.json()).container.id;
    const base = `/api/containers/${id}/items`;
    let r = await apiCall(`${base}?inventory_id=${inventory}`, user, "POST", { name: " Item ", note: "Nota" });
    assert.equal(r.status, 201); const item = (await r.json()).item;
    assert.equal(item.name, "Item"); assert.equal(item.version, 1);
    r = await apiCall(`${base}/${item.id}?inventory_id=${inventory}`, user, "PATCH", { expected_version: 1, name: "Nuevo" });
    assert.equal(r.status, 200); assert.equal((await r.json()).item.version, 2);
    r = await apiCall(`${base}/${item.id}?inventory_id=${inventory}`, user, "DELETE", { expected_version: 1 });
    assert.equal(r.status, 409); assert.equal((await r.json()).error.code, "VERSION_CONFLICT");
    r = await apiCall(`${base}/${item.id}?inventory_id=${inventory}`, user, "DELETE", { expected_version: 2 });
    assert.equal(r.status, 200);
  }
});

test("items: validación, aislamiento, permisos y métodos", async () => {
  const base = "/api/containers/C053/items";
  await db.prepare("INSERT INTO items (id, container_id, name, note, position, created_at, updated_at) VALUES ('existing', 'C053', 'Item', '', 0, ?1, ?1)").bind(timestamp).run();
  for (const [path, user, method, body, status] of [
    [`${base}?inventory_id=home-main`, "user-b", "POST", {name:"x",note:""}, 403],
    [`${base}/existing?inventory_id=home-main`, "user-b", "PATCH", {expected_version:1,name:"x"}, 403],
    [`${base}/existing?inventory_id=home-main`, "user-b", "DELETE", {expected_version:1}, 403],
    [`${base}/existing?inventory_id=home-main`, "user-c", "PATCH", {expected_version:1,name:"x"}, 404],
    [`${base}/existing?inventory_id=missing`, "user-a", "DELETE", {expected_version:1}, 404],
    [`${base}/existing?inventory_id=other`, "user-a", "DELETE", {expected_version:1}, 404],
    [`/api/containers/C054/items/existing?inventory_id=home-main`, "user-a", "DELETE", {expected_version:1}, 404],
    [`${base}/missing?inventory_id=home-main`, "user-a", "DELETE", {expected_version:1}, 404],
    [`${base}?inventory_id=home-main`, "user-a", "POST", {name:"x"}, 400],
    [`${base}?inventory_id=home-main`, "user-a", "POST", {name:4,note:""}, 400],
    [`${base}?inventory_id=home-main`, "user-a", "POST", {name:"x",note:"",id:"injected"}, 400],
    [`${base}/existing?inventory_id=home-main`, "user-a", "PATCH", {expected_version:1,container_id:"C054"}, 400],
    [`${base}/existing?inventory_id=home-main`, "user-a", "DELETE", {expected_version:"1"}, 400],
    [`${base}?inventory_id=home-main`, "user-a", "PUT", {}, 405],
    [`${base}/existing?inventory_id=home-main`, "user-a", "POST", {}, 405]
  ]) assert.equal((await apiCall(path, user, method, body)).status, status, `${method} ${path} ${user}`);
  const malformed = await mf.dispatchFetch(`http://localhost${base}?inventory_id=home-main`, { method: "POST", headers: {"Content-Type":"application/json"}, body:"{" });
  assert.equal(malformed.status, 400);
  assert.equal((await db.prepare("SELECT name FROM items WHERE id = 'existing'").first()).name, "Item");
});

test("items: revocación y errores SQL cierran la escritura y revierten", async () => {
  const path = "/api/containers/C053/items?inventory_id=home-main";
  try {
    let r = await apiCall(path, "user-a", "POST", {name:"X",note:""}, {"x-test-revoke":"home-main"});
    assert.equal(r.status, 404);
  } finally { await db.prepare("INSERT INTO inventory_memberships VALUES ('home-main', 'user-a', 'owner', ?1, ?1)").bind(timestamp).run(); }
  await db.prepare("CREATE TRIGGER test_failure BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT, 'secret SQL'); END").run();
  const r = await apiCall(path, "user-a", "POST", {name:"X",note:""});
  assert.equal(r.status, 500); assert.doesNotMatch(await r.text(), /secret SQL/);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM items").first()).n, 0);
});

test("0005 conserva 53 contenedores y 50 items y añade versión", async () => {
  const database = await mf.getD1Database("MIGRATION_DB");
  await database.prepare("DELETE FROM items WHERE rowid > 50").run();
  const beforeItems = (await database.prepare("SELECT * FROM items ORDER BY id").all()).results;
  const beforeContainers = (await database.prepare("SELECT * FROM containers ORDER BY id").all()).results;
  await migrate(database, ["0005_add_item_version.sql"]);
  const afterItems = (await database.prepare("SELECT * FROM items ORDER BY id").all()).results;
  assert.equal(beforeItems.length, 50); assert.equal(beforeContainers.length, 53);
  assert.deepEqual(afterItems.map(({version,...rest}) => { assert.equal(version,1); return rest; }), beforeItems);
  assert.deepEqual((await database.prepare("SELECT * FROM containers ORDER BY id").all()).results, beforeContainers);
});

const itemPath = "/api/containers/C053/items";
const itemQuery = "?inventory_id=home-main";
async function seedItem() {
  await db.prepare(`INSERT INTO items (id, container_id, name, note, position, created_at, updated_at, version)
    VALUES ('item-test', 'C053', 'Original', 'Note', 3, ?1, ?1, 4)`).bind(timestamp).run();
}
const itemRow = () => db.prepare("SELECT * FROM items WHERE id = 'item-test'").first();
const itemCall = (method, body, path = `${itemPath}/item-test${itemQuery}`) => apiCall(path, "user-a", method, body);
async function rejectItem(method, body, status = 400, path) {
  const before = await itemRow();
  const response = await itemCall(method, body, path);
  assert.equal(response.status, status);
  assert.deepEqual(await itemRow(), before);
  return response;
}

test("DELETE protege las fotos en la propia sentencia SQL", () => {
  assert.match(workerSource, /DELETE FROM items WHERE[\s\S]*?AND NOT EXISTS\s*\(SELECT 1 FROM item_photos WHERE item_id = items\.id\)\s+RETURNING/);
});

test("DELETE sin fotos elimina el elemento", async () => {
  await seedItem();
  const response = await itemCall("DELETE", {expected_version: 4});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).item.id, "item-test");
  assert.equal(await itemRow(), null);
});

for (const count of [1, 3]) test(`DELETE con ${count} fotos conserva el elemento y sus metadatos`, async () => {
  await seedItem();
  for (let i = 0; i < count; i++) {
    await db.prepare("INSERT INTO item_photos (id, item_id, object_key, position, created_at) VALUES (?1, 'item-test', ?2, ?3, ?4)")
      .bind(`photo-${i}`, `object-${i}`, i, timestamp).run();
  }
  const before = await itemRow();
  const photosBefore = (await db.prepare("SELECT * FROM item_photos ORDER BY id").all()).results;
  let response = await itemCall("DELETE", {expected_version: 4});
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "ITEM_HAS_PHOTOS");
  response = await itemCall("DELETE", {expected_version: 3});
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "VERSION_CONFLICT");
  response = await apiCall(`${itemPath}/item-test${itemQuery}`, "user-b", "DELETE", {expected_version: 4});
  assert.equal(response.status, 403);
  response = await itemCall("DELETE", {expected_version: 4}, `${itemPath}/item-test?inventory_id=other`);
  assert.equal(response.status, 404);
  assert.deepEqual(await itemRow(), before);
  assert.deepEqual((await db.prepare("SELECT * FROM item_photos ORDER BY id").all()).results, photosBefore);
});

for (const [first, second] of [["PATCH", "PATCH"], ["PATCH", "DELETE"], ["DELETE", "DELETE"]]) {
  test(`items concurrencia ${first} vs ${second}`, async () => {
    await seedItem();
    const call = (method, name) => itemCall(method, method === "PATCH" ? {expected_version: 4, name} : {expected_version: 4});
    const responses = await Promise.all([call(first, "First"), call(second, "Second")]);
    const statuses = responses.map(r => r.status).sort();
    assert.equal(statuses[0], 200);
    assert.ok([404, 409].includes(statuses[1]));
    if (first === "PATCH" && second === "PATCH") assert.equal(statuses[1], 409);
    const winnerIndex = responses.findIndex(r => r.status === 200);
    const winnerMethod = [first, second][winnerIndex];
    const winner = (await responses[winnerIndex].json()).item;
    const loser = await responses[1 - winnerIndex].json();
    const row = await itemRow();
    if (winnerMethod === "DELETE") {
      assert.equal(row, null);
      assert.equal(loser.error.code, "ITEM_NOT_FOUND");
    } else {
      assert.equal(row.version, 5);
      assert.equal(row.name, winner.name);
      assert.equal(loser.error.code, "VERSION_CONFLICT");
      assert.deepEqual(loser.current_item, row);
    }
  });
}

for (const method of ["PATCH", "DELETE"]) {
  for (const [label, value] of [["missing", undefined], ["zero", 0], ["negative", -1], ["decimal", 1.5], ["string", "4"], ["null", null], ["boolean", true], ["unsafe", Number.MAX_SAFE_INTEGER + 1]]) {
    test(`items ${method} invalid expected_version ${label}`, async () => {
      await seedItem();
      const body = method === "PATCH" ? { name: "Changed" } : {};
      if (value !== undefined) body.expected_version = value;
      await rejectItem(method, body);
    });
  }
}

for (const query of ["", "?inventory_id=", "?inventory_id=%20", "?inventory_id=%20home-main", "?inventory_id=home-main%20", "?inventory_id=home-main&inventory_id=home-main"]) {
  for (const method of ["POST", "PATCH", "DELETE"]) {
    test(`items ${method} invalid inventory ${query}`, async () => {
      await seedItem();
      const path = `${itemPath}${method === "POST" ? "" : "/item-test"}${query}`;
      const body = method === "POST" ? {name:"x",note:""} : method === "PATCH" ? {expected_version:4,name:"x"} : {expected_version:4};
      await rejectItem(method, body, 400, path);
    });
  }
}

for (const method of ["POST", "PATCH", "DELETE"]) {
  const path = `${itemPath}${method === "POST" ? "" : "/item-test"}${itemQuery}`;
  for (const [label, raw] of [["empty", ""], ["null", "null"], ["array", "[]"], ["string", '"text"'], ["number", "42"], ["boolean", "true"], ["malformed", "{"]]) {
    test(`items ${method} invalid JSON ${label}`, async () => {
      await seedItem(); const before = await itemRow();
      const response = await mf.dispatchFetch(`http://localhost${path}`, {method, headers:{"Content-Type":"application/json"}, body:raw});
      assert.equal(response.status, 400); assert.deepEqual(await itemRow(), before);
    });
  }
  for (const type of [null, "text/plain", "application/jsonp", "application/json; charset=utf-8"]) {
    test(`items ${method} content type ${type}`, async () => {
      await seedItem();
      const body = method === "POST" ? {name:"x",note:""} : method === "PATCH" ? {expected_version:4,name:"x"} : {expected_version:4};
      const headers = type === null ? {} : {"Content-Type":type};
      const response = await mf.dispatchFetch(`http://localhost${path}`, {method, headers, body:JSON.stringify(body)});
      assert.equal(response.status, type?.startsWith("application/json;") ? (method === "POST" ? 201 : 200) : 415);
    });
  }
}

for (const body of [{name:"",note:""}, {name:"  ",note:""}, {name:"x",note:null}, {name:"x",note:1}, {name:"x",note:"",extra:1}, ...["id","container_id","version","position","created_at","updated_at"].map(key => ({name:"x",note:"",[key]:"x"}))]) {
  test(`items POST rejects ${JSON.stringify(body)}`, async () => { await seedItem(); await rejectItem("POST", body, 400, `${itemPath}${itemQuery}`); });
}
for (const body of [{expected_version:4}, {expected_version:4,name:""}, {expected_version:4,name:"  "}, ...[null, 1, false, [], {}].flatMap(value => [{expected_version:4,name:value}, {expected_version:4,note:value}]), ...["extra","container_id","id","version","position","created_at","updated_at"].map(key => ({expected_version:4,name:"x",[key]:"x"}))]) {
  test(`items PATCH rejects ${JSON.stringify(body)}`, async () => { await seedItem(); await rejectItem("PATCH", body); });
}
for (const key of ["extra","name","note","container_id","id","version","position","created_at","updated_at"]) {
  test(`items DELETE rejects ${key}`, async () => { await seedItem(); await rejectItem("DELETE", {expected_version:4,[key]:"x"}); });
}

for (const id of ["c053", "C53", "C053x", "C%30%35%33"]) {
  test(`items invalid container ${id}`, async () => { await rejectItem("POST", {name:"x",note:""}, 400, `/api/containers/${id}/items${itemQuery}`); });
}
for (const id of ["%20", "item%2Dtest", "item%2Ftest"]) {
  test(`items manipulated id ${id}`, async () => { await seedItem(); await rejectItem("DELETE", {expected_version:4}, 400, `${itemPath}/${id}${itemQuery}`); });
}
test("items empty id cannot delete", async () => {
  await seedItem(); await rejectItem("DELETE", {expected_version:4}, 405, `${itemPath}/${itemQuery}`);
});
test("items belonging to another container or inventory are inaccessible", async () => {
  await seedItem();
  await db.batch([
    db.prepare("INSERT INTO containers (number,uid,location_id,name,created_at,updated_at) VALUES (54,'other-container','home-a','Other',?1,?1)").bind(timestamp),
    db.prepare("INSERT INTO containers (number,uid,location_id,name,created_at,updated_at) VALUES (55,'foreign-container','other-a','Foreign',?1,?1)").bind(timestamp),
    db.prepare("INSERT INTO items (id,container_id,name,created_at,updated_at) VALUES ('foreign-item','C055','Foreign',?1,?1)").bind(timestamp)
  ]);
  await rejectItem("DELETE", {expected_version:4}, 404, `/api/containers/C054/items/item-test${itemQuery}`);
  await rejectItem("DELETE", {expected_version:1}, 404, `${itemPath}/foreign-item${itemQuery}`);
  await rejectItem("DELETE", {expected_version:1}, 404, `/api/containers/C055/items/foreign-item${itemQuery}`);
  assert.ok(await db.prepare("SELECT id FROM items WHERE id = 'foreign-item'").first());
});

for (const [method, action] of [["POST","INSERT"], ["PATCH","UPDATE"], ["DELETE","DELETE"]]) {
  test(`items ${method} SQL error rolls back`, async () => {
    await seedItem(); const before = await itemRow();
    await db.prepare(`CREATE TRIGGER test_failure AFTER ${action} ON items BEGIN SELECT RAISE(ABORT, 'private SQL failure'); END`).run();
    const body = method === "POST" ? {name:"new",note:""} : method === "PATCH" ? {expected_version:4,name:"Changed"} : {expected_version:4};
    const response = await itemCall(method, body, method === "POST" ? `${itemPath}${itemQuery}` : undefined);
    assert.equal(response.status, 500); assert.doesNotMatch(await response.text(), /private|SQL/i);
    assert.deepEqual(await itemRow(), before);
    assert.equal((await db.prepare("SELECT count(*) AS n FROM items").first()).n, 1);
  });
}

test("items version increments once, stale DELETE returns current item, GET exposes version", async () => {
  await seedItem(); const before = await itemRow();
  const patched = await itemCall("PATCH", {expected_version:4, note:"Changed"});
  assert.equal(patched.status, 200); const current = (await patched.json()).item;
  assert.equal(current.version, before.version + 1); assert.deepEqual(current, await itemRow());
  const deleted = await itemCall("DELETE", {expected_version:4});
  assert.equal(deleted.status, 409); assert.deepEqual((await deleted.json()).current_item, current);
  const data = await authFetch("/api/data?inventory_id=home-main", "user-a");
  assert.equal(data.status, 200); assert.deepEqual((await data.json()).items.find(item => item.id === "item-test"), current);
});

for (const [label, value] of [["zero",0], ["negative",-1], ["decimal",1.5], ["text","abc"], ["null",null], ["unsafe",Number.MAX_SAFE_INTEGER + 1]]) {
  test(`items version SQL constraint rejects ${label}`, async () => {
    await seedItem(); const before = await itemRow();
    await assert.rejects(db.prepare("UPDATE items SET version = ? WHERE id = 'item-test'").bind(value).run());
    assert.deepEqual(await itemRow(), before);
  });
}
