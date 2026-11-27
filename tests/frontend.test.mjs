import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const remote = { inventory: { id: "home-main" }, locations: [{ id: "l", name: "Remota" }], zones: [{ id: "z", location_id: "l", name: "Zona" }], containers: [{ id: "C053", uid: "u", location_id: "l", zone_id: null, name: "Caja", type: null, version: 4 }], items: [{ id: "i", container_id: "C053", name: "Objeto", note: "Nota", version: 2 }], item_photos: [{ id: "p", item_id: "i", object_key: "foto" }] };
const legacy = { locations: [{ id: "old", name: "Local" }], zones: [], containers: [], nextContainerNumber: 1 };

async function launch(response, hash = "#home") {
  const elements = new Map();
  const element = () => ({ innerHTML: "", textContent: "", hidden: false, dataset: {}, style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, setAttribute() {}, querySelector() { return null; }, querySelectorAll() { return []; }, contains() { return false; } });
  const get = key => { if (!elements.has(key)) elements.set(key, element()); return elements.get(key); };
  const writes = [], calls = [];
  const context = { console, URL, Blob, setTimeout() {}, location: { hash }, navigator: {},
    localStorage: { getItem(key) { return key.includes("data") ? JSON.stringify(legacy) : null; }, setItem(...args) { writes.push(args); } },
    document: { documentElement: get("html"), querySelector: get, querySelectorAll() { return []; }, addEventListener() {} },
    window: { matchMedia() { return { matches: false, addEventListener() {} }; }, addEventListener() {}, alert() {} },
    fetch: async (...args) => { calls.push(args); if (response instanceof Error) throw response; return response; }
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  await new Promise(resolve => setImmediate(resolve));
  return { context, get, writes, calls };
}
const ok = () => ({ ok: true, status: 200, json: async () => remote });

test("carga remota y renderiza sin mezclar ni escribir datos locales", async () => {
  const app = await launch(ok());
  assert.equal(app.calls[0][0], "/api/data?inventory_id=home-main");
  assert.match(app.get("#app").innerHTML, /Remota/);
  assert.doesNotMatch(app.get("#app").innerHTML, /Local/);
  assert.match(app.get("#app").innerHTML, /1 contenedores · 1 referencias/);
  assert.equal(app.writes.length, 0);
  assert.equal(vm.runInContext('data.containers[0].items[0].photos[0].object_key', app.context), "foto");
  assert.equal(vm.runInContext('data.containers[0].zoneId', app.context), null);
});

test("fallo de red usa solo la copia local con aviso", async () => {
  const app = await launch(new Error("offline"));
  assert.match(app.get("#app").innerHTML, /Local/);
  assert.match(app.get("#loadStatus").textContent, /copia local/);
  assert.equal(app.writes.length, 0);
});

for (const status of [401, 403, 404]) test(`${status} muestra error sin revelar la copia local`, async () => {
  const app = await launch({ ok: false, status });
  assert.match(app.get("#app").innerHTML, /no disponible/);
  assert.ok(app.get("#loadStatus").textContent);
  assert.doesNotMatch(app.get("#app").innerHTML, /Local/);
  assert.equal(app.writes.length, 0);
});

test("rutas de escritura no conectadas permanecen bloqueadas", async () => {
  for (const hash of ["#zones-edit"]) {
    const app = await launch(ok(), hash);
    assert.match(app.get("#app").innerHTML, /no está conectada/);
    assert.equal(app.writes.length, 0);
  }
  const item = await launch(ok(), "#item/u/i");
  assert.match(item.get("#app").innerHTML, /Guardar elemento/);
  assert.doesNotMatch(item.get("#app").innerHTML, /data-delete-item/);
  const transfer = await launch(ok(), "#transfer");
  assert.doesNotMatch(transfer.get("#app").innerHTML, /data-import>/);
});

test("importación desactivada en remoto y fallback, sin leer archivos ni alterar datos", async () => {
  for (const response of [ok(), new Error("offline")]) {
    const app = await launch(response, "#transfer");
    const before = vm.runInContext("JSON.stringify(data)", app.context);
    assert.doesNotMatch(app.get("#app").innerHTML, /id="importFile"|data-import/);
    assert.match(app.get("#app").innerHTML, /data-export/);
    let read = false;
    app.context.testFile = { text() { read = true; throw new Error("should not read"); } };
    assert.equal(await vm.runInContext("importBackup(testFile)", app.context), false);
    assert.equal(read, false);
    assert.equal(vm.runInContext("JSON.stringify(data)", app.context), before);
    assert.equal(app.writes.length, 0);
    assert.throws(() => vm.runInContext("saveData()", app.context), /read-only/);
  }
});

test("formularios realizan operaciones remotas y actualizan la version", async () => {
  for (const kind of ["create", "edit", "move"]) {
    const app = await launch(ok());
    vm.runInContext(`
      globalThis.handlers = {}; globalThis.values = {
        '#newName': 'Nueva', '#newType': 'Caja', '#newNote': 'Nota',
        '#name': 'Nueva', '#type': 'Caja', '#note': 'Nota', '#locationSelect': 'l', '#zoneSelect': 'z'
      };
      app.querySelector = selector => ({ value: values[selector] || '', addEventListener: (event, callback) => { handlers[selector + ':' + event] = callback; } });
      document.querySelector = selector => ({ value: values[selector] || '' });
    `, app.context);
    const server = { ...remote.containers[0], id: kind === "create" ? "C054" : "C053", name: "Nueva", type: "Caja", note: "Nota", version: 5, zone_id: kind === "move" || kind === "create" ? "z" : null };
    app.context.fetch = async (...args) => { app.calls.push(args); return { ok: true, json: async () => ({ container: server }) }; };
    vm.runInContext(kind === "create" ? "newContainerView('z')" : kind === "edit" ? "editView('C053')" : "moveContainerView('C053')", app.context);
    assert.doesNotMatch(app.get("#app").innerHTML, /id="(?:items|newItems)"|data-delete-container/);
    const form = kind === "create" ? "#newContainerForm" : kind === "edit" ? "#editorForm" : "#moveContainerForm";
    await app.context.handlers[form + ":submit"]({ preventDefault() {} });
    const [url, options] = app.calls.at(-1);
    const body = JSON.parse(options.body);
    assert.equal(options.method, kind === "create" ? "POST" : "PATCH");
    assert.equal(url, kind === "create" ? "/api/containers" : `/api/containers/C053${kind === "move" ? "/move" : ""}?inventory_id=home-main`);
    if (kind !== "create") assert.equal(body.expected_version, 4);
    if (kind === "move" || kind === "create") assert.equal(body.zone_id, "z");
    assert.equal(vm.runInContext(`containerById('${server.id}').version`, app.context), 5);
    if (kind !== "create") assert.equal(vm.runInContext("containerById('C053').items[0].name", app.context), "Objeto");
    assert.equal(app.writes.length, 0);
  }
});

for (const status of [409, 401, 403, 404, 500, "network"]) test(`error ${status} no altera datos ni almacenamiento`, async () => {
  const app = await launch(ok());
  const before = vm.runInContext("JSON.stringify(data)", app.context);
  let message = "";
  app.context.window.alert = text => { message = text; };
  app.context.fetch = async () => { if (status === "network") throw Error("offline"); return { ok: false, status }; };
  await vm.runInContext(`writeContainer('/api/containers/C053?inventory_id=home-main', 'PATCH', {expected_version: 4, name: 'Cambio'}, containerById('C053'))`, app.context);
  assert.equal(vm.runInContext("JSON.stringify(data)", app.context), before);
  assert.equal(app.writes.length, 0);
  assert.ok(message);
  if (status === 409) assert.match(message, /otro dispositivo.*[Rr]ecarga/);
});

test("fallback mantiene bloqueadas las rutas de contenedor", async () => {
  for (const hash of ["#new/z", "#new-location/l", "#edit/C053", "#move/C053"]) {
    const app = await launch(new Error("offline"), hash);
    assert.match(app.get("#app").innerHTML, /no est. conectada/);
    assert.equal(app.writes.length, 0);
  }
});


test("formularios de elementos crean, editan y eliminan remotamente con confirmacion", async () => {
  for (const kind of ["create", "edit", "delete"]) {
    const app = await launch(ok());
    vm.runInContext(`
      data.containers[0].items[0].photos = [];
      globalThis.handlers = {}; globalThis.values = { '#newItemName': 'Nuevo', '#newItemNote': 'Detalle', '#itemName': 'Nuevo', '#itemNote': 'Detalle' };
      app.querySelector = selector => ({ value: values[selector] || '', addEventListener: (event, callback) => { handlers[selector + ':' + event] = callback; } });
      window.confirm = () => false;
    `, app.context);
    const server = { id: kind === "create" ? "j" : "i", container_id: "C053", name: "Nuevo", note: "Detalle", version: kind === "create" ? 1 : 3 };
    app.context.fetch = async (...args) => { app.calls.push(args); return { ok: true, json: async () => ({ item: server }) }; };
    vm.runInContext(kind === "create" ? "containerView('C053')" : "itemView('u', 'i')", app.context);
    const handler = app.context.handlers[kind === "create" ? "#newItemForm:submit" : kind === "edit" ? "#itemForm:submit" : "[data-delete-item]:click"];
    if (kind === "delete") {
      await handler();
      assert.equal(app.calls.length, 1);
      app.context.window.confirm = () => true;
    }
    await handler({ preventDefault() {} });
    const [url, options] = app.calls.at(-1);
    assert.equal(options.method, kind === "create" ? "POST" : kind === "edit" ? "PATCH" : "DELETE");
    assert.equal(url, `/api/containers/C053/items${kind === "create" ? "" : "/i"}?inventory_id=home-main`);
    const body = JSON.parse(options.body);
    if (kind !== "create") assert.equal(body.expected_version, 2);
    if (kind !== "delete") assert.equal(body.name, "Nuevo");
    assert.equal(vm.runInContext(`containerById('C053').items.find(i => i.id === '${server.id}')?.version`, app.context), kind === "delete" ? undefined : server.version);
    assert.equal(app.writes.length, 0);
  }
});

for (const [status, code] of [[400, "VALIDATION_ERROR"], [401, "UNAUTHORIZED"], [403, "FORBIDDEN"], [404, "ITEM_NOT_FOUND"], [409, "ITEM_HAS_PHOTOS"], [409, "VERSION_CONFLICT"], [409, "OTHER"], [500, "INTERNAL_ERROR"], ["network", ""]]) test(`error de elemento ${status} ${code} conserva datos`, async () => {
  const app = await launch(ok());
  const before = vm.runInContext("JSON.stringify(data)", app.context);
  let message = "";
  app.context.window.alert = value => { message = value; };
  app.context.fetch = async () => { if (status === "network") throw Error("offline"); return { ok: false, status, json: async () => ({ error: { code } }) }; };
  await vm.runInContext("writeItem(containerById('C053'), 'DELETE', {expected_version: 2}, containerById('C053').items[0])", app.context);
  assert.equal(vm.runInContext("JSON.stringify(data)", app.context), before);
  assert.equal(app.writes.length, 0);
  assert.ok(message);
  if (code === "ITEM_HAS_PHOTOS") assert.match(message, /fotograf/);
  if (code === "VERSION_CONFLICT") assert.match(message, /otro dispositivo/);
});

test("fallback bloquea escrituras de elementos incluso al invocar el adaptador", async () => {
  const app = await launch(new Error("offline"));
  vm.runInContext("data = adaptRemoteData(" + JSON.stringify(remote) + ")", app.context);
  vm.runInContext("containerView('C053')", app.context);
  assert.doesNotMatch(app.get("#app").innerHTML, /newItemForm/);
  vm.runInContext("itemView('u', 'i')", app.context);
  assert.match(app.get("#app").innerHTML, /readonly/);
  assert.doesNotMatch(app.get("#app").innerHTML, /Guardar elemento|data-delete-item/);
  await vm.runInContext("writeItem(containerById('C053'), 'POST', {name: 'X', note: ''})", app.context);
  assert.equal(app.calls.length, 1);
  assert.equal(app.writes.length, 0);
});

async function setupItemForm() {
  const app = await launch(ok());
  vm.runInContext(`
    globalThis.handlers = {};
    globalThis.values = { '#newItemName': 'Nuevo', '#newItemNote': 'Detalle', '#itemName': 'Editado', '#itemNote': 'Nota nueva' };
    globalThis.toasts = [];
    showToast = message => toasts.push(message);
    app.querySelector = selector => ({ value: values[selector] || '', addEventListener: (event, callback) => { handlers[selector + ':' + event] = callback; } });
    window.confirm = () => true;
  `, app.context);
  return app;
}

for (const kind of ["create", "edit"]) {
  for (const status of [400, 401, 403, 404, 409, 500, "network"]) {
    test(`${kind}: error ${status} conserva el estado y no muestra éxito`, async () => {
      const app = await setupItemForm();
      const before = vm.runInContext("JSON.stringify(data.containers[0].items)", app.context);
      let alertMessage = "";
      app.context.window.alert = message => { alertMessage = message; };
      app.context.fetch = async (...args) => {
        app.calls.push(args);
        if (status === "network") throw new Error("offline");
        return { ok: false, status, json: async () => ({ error: { code: status === 409 ? "VERSION_CONFLICT" : "ERROR" } }) };
      };
      vm.runInContext(kind === "create" ? "containerView('C053')" : "itemView('u', 'i')", app.context);
      await app.context.handlers[kind === "create" ? "#newItemForm:submit" : "#itemForm:submit"]({ preventDefault() {} });
      assert.equal(app.calls.at(-1)[1].method, kind === "create" ? "POST" : "PATCH");
      assert.equal(vm.runInContext("JSON.stringify(data.containers[0].items)", app.context), before);
      assert.equal(vm.runInContext("data.containers[0].items[0].version", app.context), 2);
      assert.equal(app.context.toasts.length, 0);
      assert.ok(alertMessage);
      assert.equal(app.writes.length, 0);
    });
  }
}

test("dos ediciones consecutivas utilizan la versión devuelta por el servidor", async () => {
  const app = await setupItemForm();
  const versions = [];
  app.context.fetch = async (...args) => {
    const body = JSON.parse(args[1].body);
    versions.push(body.expected_version);
    return { ok: true, json: async () => ({ item: { id: "i", container_id: "C053", name: body.name, note: body.note, version: body.expected_version + 1 } }) };
  };
  vm.runInContext("itemView('u', 'i')", app.context);
  await app.context.handlers["#itemForm:submit"]({ preventDefault() {} });
  assert.equal(vm.runInContext("data.containers[0].items[0].version", app.context), 3);
  app.context.values["#itemName"] = "Segunda edición";
  await app.context.handlers["#itemForm:submit"]({ preventDefault() {} });
  assert.deepEqual(versions, [2, 3]);
  assert.equal(vm.runInContext("data.containers[0].items[0].version", app.context), 4);
  assert.equal(vm.runInContext("data.containers[0].items[0].name", app.context), "Segunda edición");
  assert.equal(app.writes.length, 0);
});

test("una eliminación rechazada conserva el elemento en el índice", async () => {
  const app = await setupItemForm();
  vm.runInContext("data.containers[0].items[0].photos = []", app.context);
  const before = vm.runInContext("JSON.stringify(data.containers[0].items)", app.context);
  app.context.fetch = async (...args) => {
    app.calls.push(args);
    return { ok: false, status: 409, json: async () => ({ error: { code: "ITEM_HAS_PHOTOS" } }) };
  };
  vm.runInContext("itemView('u', 'i')", app.context);
  await app.context.handlers["[data-delete-item]:click"]();
  assert.equal(app.calls.at(-1)[1].method, "DELETE");
  assert.equal(vm.runInContext("JSON.stringify(data.containers[0].items)", app.context), before);
  assert.equal(app.context.toasts.length, 0);
  vm.runInContext("containerView('C053')", app.context);
  assert.match(app.get("#app").innerHTML, /data-item="i"/);
  assert.match(app.get("#app").innerHTML, /Objeto/);
});

test("la ficha de un elemento con fotografías no ofrece eliminar", async () => {
  const app = await launch(ok(), "#item/u/i");
  assert.equal(vm.runInContext("data.containers[0].items[0].photos.length", app.context), 1);
  assert.doesNotMatch(app.get("#app").innerHTML, /data-delete-item/);
  assert.match(app.get("#app").innerHTML, /No se puede eliminar un elemento con fotografías/);
});
