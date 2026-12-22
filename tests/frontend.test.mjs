import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const remote = { inventory: { id: "home-main" }, locations: [{ id: "l", name: "Remota", version: 1 }], zones: [{ id: "z", location_id: "l", name: "Zona", version: 2 }], containers: [{ id: "C053", uid: "u", location_id: "l", zone_id: null, name: "Caja", type: null, version: 4 }], items: [{ id: "i", container_id: "C053", name: "Objeto", note: "Nota", version: 2 }], item_photos: [{ id: "p", item_id: "i", object_key: "foto" }] };
const legacy = { locations: [{ id: "old", name: "Local" }], zones: [], containers: [], nextContainerNumber: 1 };

async function launch(response, hash = "#home") {
  const elements = new Map();
  const element = () => ({ innerHTML: "", textContent: "", hidden: false, dataset: {}, handlers: {}, focused: false, style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, addEventListener(type, handler) { this.handlers[type] = handler; }, setAttribute() {}, focus() { this.focused = true; }, querySelector(selector) { return selector === "[data-retry-inventory]" ? get(selector) : null; }, querySelectorAll() { return []; }, contains() { return false; } });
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

test("manifest con credenciales y etiquetas de instalación para iOS y navegadores modernos", () => {
  assert.match(html, /<link rel="manifest" href="\.\/manifest\.webmanifest" crossorigin="use-credentials"/);
  assert.match(html, /<meta name="mobile-web-app-capable" content="yes"/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /id="versionPanel"[^>]*aria-labelledby="versionTitle"[^>]*hidden/);
});

test("carga remota y renderiza sin mezclar ni escribir datos locales", async () => {
  const app = await launch(ok());
  assert.equal(app.calls[0][0], "/api/data?inventory_id=home-main");
  assert.equal(app.calls[0][1].cache, "no-store");
  assert.match(app.get("#app").innerHTML, /Remota/);
  assert.doesNotMatch(app.get("#app").innerHTML, /Local/);
  assert.match(app.get("#app").innerHTML, /1 contenedor · 1 referencia/);
  assert.equal(app.writes.length, 0);
  assert.equal(vm.runInContext('data.containers[0].items[0].photos[0].object_key', app.context), "foto");
  assert.equal(vm.runInContext('data.containers[0].zoneId', app.context), null);
});

test("fallo de red no revela la copia local", async () => {
  const app = await launch(new Error("offline"));
  assert.doesNotMatch(app.get("#app").innerHTML, /Local/);
  assert.match(app.get("#loadStatus").textContent, /comprobar el acceso/);
  assert.equal(app.writes.length, 0);
});

test("reintento evita solicitudes duplicadas y recupera el inventario remoto", async () => {
  const app = await launch(new Error("offline"));
  assert.match(app.get("#app").innerHTML, /Volver a intentar/);
  assert.match(app.get("#app").innerHTML, /<a class="primary-button" href="\/reauth\/">Volver a iniciar sesión<\/a>/);
  let resolve, calls = 0;
  app.context.fetch = () => { calls++; return new Promise(done => { resolve = done; }); };
  const retry = app.get("[data-retry-inventory]").handlers.click;
  const first = retry();
  await retry();
  assert.equal(calls, 1);
  assert.match(app.get("#app").innerHTML, /Cargando inventario/);
  resolve(ok());
  await first;
  assert.match(app.get("#app").innerHTML, /Remota/);
  assert.equal(app.get("#loadStatus").hidden, true);
  assert.equal(app.writes.length, 0);
});

test("reintentos fallidos y sin autorización mantienen bloqueada la copia local", async () => {
  const app = await launch(new Error("offline"));
  for (const response of [{ ok: false, status: 401 }, new Error("offline")]) {
    app.context.fetch = async () => { if (response instanceof Error) throw response; return response; };
    await app.get("[data-retry-inventory]").handlers.click();
    assert.match(app.get("#app").innerHTML, /Volver a intentar/);
    assert.doesNotMatch(app.get("#app").innerHTML, /Local/);
    assert.equal(app.writes.length, 0);
  }
});

test("el panel integrado muestra la compilación completa y devuelve el foco al cerrar", async () => {
  const app = await launch(ok());
  app.get("#appVersion").textContent = "Mis Archivadores · v0.12.0";
  app.get("#appVersion").dataset.build = "a".repeat(64);
  app.get("#appVersion").handlers.click();
  assert.equal(app.get("#versionPanel").hidden, false);
  assert.equal(app.get("#versionBuild").textContent, "a".repeat(64));
  assert.equal(app.get("#versionTitle").focused, true);
  app.get("#closeVersion").handlers.click();
  assert.equal(app.get("#versionPanel").hidden, true);
  assert.equal(app.get("#settingsBtn").focused, true);
  app.get("#appVersion").handlers.click();
  app.get("#versionPanel").handlers.keydown({ key: "Escape" });
  assert.equal(app.get("#versionPanel").hidden, true);
});

for (const status of [401, 403, 404]) test(`${status} muestra error sin revelar la copia local`, async () => {
  const app = await launch({ ok: false, status });
  assert.match(app.get("#app").innerHTML, /no disponible/);
  assert.match(app.get("#app").innerHTML, /Volver a intentar/);
  assert.match(app.get("#app").innerHTML, /href="\/reauth\/">Volver a iniciar sesión/);
  assert.equal(app.context.location.hash, "#home");
  assert.ok(app.get("#loadStatus").textContent);
  assert.doesNotMatch(app.get("#app").innerHTML, /Local/);
  assert.equal(app.writes.length, 0);
});

test("rutas de escritura no conectadas permanecen bloqueadas", async () => {
  for (const hash of ["#zones-edit"]) {
    const app = await launch(new Error("offline"), hash);
    assert.match(app.get("#app").innerHTML, /no disponible/);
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
    if (!(response instanceof Error)) assert.match(app.get("#app").innerHTML, /data-export/);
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
    assert.match(app.get("#app").innerHTML, /no disponible/);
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


test("estructura remota env?a versiones y conserva contenedores al eliminar zona", async () => {
  const app = await launch(ok());
  vm.runInContext("data.containers[0].zoneId = 'z'", app.context);
  app.context.fetch = async (...args) => { app.calls.push(args); return { ok: true, json: async () => ({ deleted: 'z', moved_containers: [{ id: 'C053', version: 5 }] }) }; };
  assert.equal(await vm.runInContext("writeStructure('zones', 'DELETE', {expected_version: 2, expected_containers: [{id: 'C053', version: 4}]}, zoneById('z'))", app.context), true);
  assert.deepEqual(JSON.parse(app.calls.at(-1)[1].body), { expected_version: 2, expected_containers: [{ id: 'C053', version: 4 }] });
  assert.equal(vm.runInContext("data.containers[0].zoneId", app.context), null);
  assert.equal(vm.runInContext("data.containers[0].version", app.context), 5);
  assert.equal(vm.runInContext("data.containers[0].items[0].name", app.context), "Objeto");
  assert.equal(app.writes.length, 0);
});

for (const status of [401, 403, 404, 409, 500, 'network']) test(`estructura rechazada ${status} conserva inventario`, async () => {
  const app = await launch(ok()); const before = vm.runInContext('JSON.stringify(data)', app.context); let message = '';
  app.context.showStructureNotice = value => { message = value; };
  app.context.fetch = async () => { if (status === 'network') throw Error('offline'); return { ok: false, status, json: async () => ({error: {code: 'VERSION_CONFLICT'}}) }; };
  assert.equal(await vm.runInContext("writeStructure('locations', 'PATCH', {name:'Nueva', expected_version:1}, locationById('l'))", app.context), false);
  assert.equal(vm.runInContext('JSON.stringify(data)', app.context), before); assert.ok(message); assert.equal(app.writes.length, 0);
});

test("estructura impide env?os duplicados y escritura en fallback", async () => {
  const app = await launch(ok()); let resolve; let count = 0;
  app.context.fetch = () => { count++; return new Promise(r => { resolve = r; }); };
  const first = vm.runInContext("writeStructure('locations', 'POST', {inventory_id:'home-main', name:'Nueva'})", app.context);
  assert.equal(await vm.runInContext("writeStructure('locations', 'POST', {inventory_id:'home-main', name:'Nueva'})", app.context), false);
  resolve({ok:true, json:async () => ({location:{id:'new',name:'Nueva',version:1}})}); assert.equal(await first, true); assert.equal(count, 1);
  vm.runInContext("loadState = 'fallback'", app.context);
  assert.equal(await vm.runInContext("writeStructure('locations', 'POST', {inventory_id:'home-main', name:'Otra'})", app.context), false); assert.equal(count, 1);
});


test("formularios de estructura crean y renombran mediante API", async () => {
  for (const kind of ['location-create', 'zone-create', 'location-rename', 'zone-rename']) {
    const app = await launch(ok());
    vm.runInContext(`globalThis.handlers = {}; globalThis.control = { value: 'Nuevo', dataset: {addZone:'l', renameLocation:'l', renameZone:'z'}, querySelector() { return this; }, addEventListener(event, fn) { handlers[event] = fn; } }; app.querySelector = () => control; app.querySelectorAll = () => [control]; window.prompt = () => 'Nuevo';`, app.context);
    app.context.fetch = async (...args) => { app.calls.push(args); const zone = kind.startsWith('zone'); return {ok:true, json:async () => zone ? {zone:{id:kind.endsWith('create')?'new':'z',location_id:'l',name:'Nuevo',version:3}} : {location:{id:kind.endsWith('create')?'new':'l',name:'Nuevo',version:2}}}; };
    // Capture the specific control handler without relying on a browser DOM.
    vm.runInContext(`globalThis.listeners = {}; app.querySelector = selector => ({value:'Nuevo', addEventListener:(event,fn)=>listeners[selector+':'+event]=fn}); app.querySelectorAll = selector => [{dataset:{addZone:'l',renameLocation:'l',renameZone:'z'}, querySelector:()=>({value:'Nuevo'}), addEventListener:(event,fn)=>listeners[selector+':'+event]=fn}]; zonesEditView();`, app.context);
    const selector = kind === 'location-create' ? '#locationForm:submit' : kind === 'zone-create' ? '[data-add-zone]:submit' : kind === 'location-rename' ? '[data-rename-location]:click' : '[data-rename-zone]:click';
    await app.context.listeners[selector]({preventDefault(){}, stopPropagation(){}});
    const [url, options] = app.calls.at(-1); const body = JSON.parse(options.body);
    assert.equal(options.method, kind.endsWith('create') ? 'POST' : 'PATCH');
    assert.match(url, kind.startsWith('zone') ? /api\/zones/ : /api\/locations/);
    if (kind.endsWith('rename')) assert.equal(body.expected_version, kind.startsWith('zone') ? 2 : 1);
    if (kind === 'zone-create') assert.equal(body.location_id, 'l');
    assert.equal(app.writes.length, 0);
  }
});


test("cambio local durante la peticion no aplica una respuesta parcial", async () => {
  const app = await launch(ok()); let resolve;
  vm.runInContext("data.containers[0].zoneId = 'z'", app.context);
  app.context.fetch = () => new Promise(r => { resolve = r; });
  const pending = vm.runInContext("writeStructure('zones','DELETE',{expected_version:2,expected_containers:[{id:'C053',version:4}]},zoneById('z'))", app.context);
  vm.runInContext("data.zones = []", app.context);
  const before = vm.runInContext("JSON.stringify(data)", app.context);
  resolve({ok:true,json:async()=>({deleted:'z',moved_containers:[{id:'C053',version:5}]})});
  assert.equal(await pending, false);
  assert.equal(vm.runInContext("JSON.stringify(data)", app.context), before);
  assert.equal(vm.runInContext("structureNeedsReload", app.context), true);
});

test("registro reemplazado con el mismo ID se actualiza sin afectar otros", async () => {
  const app = await launch(ok());
  app.context.fetch = async () => ({ok:true,json:async()=>({location:{id:'l',name:'Nueva',version:2}})});
  assert.equal(await vm.runInContext("globalThis.old = locationById('l'); data.locations[0] = {...old}; writeStructure('locations','PATCH',{name:'Nueva',expected_version:1},old)", app.context), true);
  assert.equal(vm.runInContext("data.locations[0].name", app.context), 'Nueva');
});

test("respuesta incierta bloquea reintentos y conflictos invalidan confirmacion", async () => {
  for (const status of ['network', 409, 500]) {
    const app = await launch(ok()); let count = 0;
    vm.runInContext("globalThis.panel = {removed:false, remove(){this.removed=true}}; structureConfirmation=panel", app.context);
    app.context.fetch = async () => { count++; if(status === 'network') throw Error('offline'); return {ok:false,status,json:async()=>({error:{code:'VERSION_CONFLICT'}})}; };
    await vm.runInContext("writeStructure('zones','DELETE',{expected_version:2,expected_containers:[]},zoneById('z'))", app.context);
    assert.equal(vm.runInContext("panel.removed && structureNeedsReload", app.context), true);
    assert.equal(await vm.runInContext("writeStructure('zones','DELETE',{expected_version:2,expected_containers:[]},zoneById('z'))", app.context), false);
    assert.equal(count, 1);
  }
});

test("permisos y peticiones pendientes deshabilitan controles", async () => {
  const app = await launch(ok());
  vm.runInContext("globalThis.controls = [{disabled:false},{disabled:false}]; app.querySelectorAll = () => controls", app.context);
  let resolve; app.context.fetch = () => new Promise(r => { resolve = r; });
  const pending = vm.runInContext("writeStructure('locations','POST',{inventory_id:'home-main',name:'Nueva'})", app.context);
  assert.equal(vm.runInContext("controls.every(c => c.disabled)", app.context), true);
  resolve({ok:false,status:403,json:async()=>({error:{code:'FORBIDDEN'}})}); await pending;
  assert.equal(vm.runInContext("controls.every(c => c.disabled) && !structureCanWrite()", app.context), true);
  const viewer = await launch({ok:true,status:200,json:async()=>({...remote, role:'viewer'})}, '#zones-edit');
  assert.equal(vm.runInContext("structureCanWrite()", viewer.context), false);
  assert.match(viewer.get('#app').innerHTML, /permiso de lectura/);
});

test("solo hay una confirmacion activa y el conflicto la invalida", async () => {
  const app = await launch(ok(), '#zones-edit');
  vm.runInContext(`globalThis.listeners={}; globalThis.panels=[];
    app.querySelector = () => ({value:'',addEventListener(){}});
    app.querySelectorAll = selector => selector === '[data-delete-zone]' ? [{dataset:{deleteZone:'z'},addEventListener:(event,fn)=>listeners.zone=fn}] : [];
    document.createElement = () => { const p={removed:false, handlers:{}, remove(){this.removed=true}, setAttribute(){}, focus(){}, getBoundingClientRect(){return {top:200}}, querySelector(sel){return {addEventListener:(event,fn)=>p.handlers[sel]=fn}}}; panels.push(p); return p; };
    app.prepend=()=>{}; window.scrollY=0; window.scrollTo=()=>{}; document.querySelector=()=>({getBoundingClientRect:()=>({height:80})}); zonesEditView();`, app.context);
  app.context.listeners.zone(); app.context.listeners.zone();
  assert.equal(vm.runInContext("panels.length === 2 && panels[0].removed && !panels[1].removed", app.context), true);
  app.context.fetch = async () => ({ok:false,status:409,json:async()=>({error:{code:'CONTAINERS_CONFLICT'}})});
  await app.context.panels[1].handlers['[data-confirm-delete]']();
  assert.equal(vm.runInContext("panels[1].removed && structureNeedsReload", app.context), true);
});

test("respuesta tras navegar no vuelve a la gestion", async () => {
  const app = await launch(ok(), '#zones-edit'); let resolve;
  vm.runInContext(`globalThis.listeners={}; app.querySelector = selector => ({value:'Nueva',addEventListener:(event,fn)=>listeners[selector]=fn}); app.querySelectorAll=()=>[]; zonesEditView();`, app.context);
  app.context.fetch = () => new Promise(r => {resolve=r});
  const pending = app.context.listeners['#locationForm']({preventDefault(){}});
  app.context.location.hash = '#home'; app.get('#app').innerHTML = 'pantalla nueva';
  resolve({ok:true,json:async()=>({location:{id:'new',name:'Nueva',version:1}})}); await pending;
  assert.equal(app.get('#app').innerHTML, 'pantalla nueva');
  assert.equal(vm.runInContext("data.locations.some(l=>l.id==='new')", app.context), true);
});


test("contadores usan singular y plural", async () => {
  const app = await launch(ok(), "#zones-edit");
  assert.match(app.get("#app").innerHTML, /1 zona \u00b7 1 contenedor/);
  assert.equal(vm.runInContext("countLabel(0, 'zona', 'zonas')", app.context), "0 zonas");
  assert.equal(vm.runInContext("countLabel(2, 'zona', 'zonas')", app.context), "2 zonas");
});

test("aviso de ubicacion ocupada desplaza, enfoca y restaura el foco", async () => {
  const app = await launch(ok(), "#zones-edit");
  vm.runInContext(`globalThis.listeners={}; globalThis.panels=[]; globalThis.scrolls=[];
    globalThis.trigger={isConnected:true, disabled:false, focus(){this.focused=true}}; document.activeElement=trigger;
    app.querySelector=()=>({addEventListener(){}});
    app.querySelectorAll=selector=>selector==='[data-delete-location]' ? [Object.assign(trigger,{dataset:{deleteLocation:'l'},addEventListener:(event,fn)=>listeners.remove=fn})] : [];
    document.createElement=()=>{const p={handlers:{},remove(){this.removed=true},setAttribute(){},focus(options){this.focusOptions=options},getBoundingClientRect(){return {top:300}},querySelector(sel){return {addEventListener:(event,fn)=>p.handlers[sel]=fn}}}; panels.push(p);return p};
    document.querySelector=()=>({getBoundingClientRect:()=>({height:80})}); app.prepend=()=>{};
    window.scrollY=100; window.scrollTo=options=>scrolls.push(options); window.matchMedia=()=>({matches:true}); zonesEditView();`, app.context);
  app.context.listeners.remove({stopPropagation(){}});
  assert.match(app.context.panels[0].innerHTML, /contiene zonas o contenedores/);
  assert.equal(app.context.panels[0].focusOptions.preventScroll, true);
  assert.equal(app.context.scrolls[0].top, 308);
  assert.equal(app.context.scrolls[0].behavior, 'auto');
  app.context.panels[0].handlers['[data-dismiss-notice]']();
  assert.equal(app.context.trigger.focused, true);
  assert.equal(app.calls.length, 1);
});


test("la frase de contenedores directos concuerda en singular y plural", async () => {
  const app = await launch(ok(), "#zones-edit");
  vm.runInContext("zonesEditView(new Set(['l']))", app.context);
  assert.match(app.get("#app").innerHTML, /1 contenedor est\u00e1 directamente en esta ubicaci\u00f3n y puede convivir/);
  vm.runInContext("data.containers.push({...data.containers[0], id: 'C054'}); zonesEditView(new Set(['l']))", app.context);
  assert.match(app.get("#app").innerHTML, /2 contenedores est\u00e1n directamente en esta ubicaci\u00f3n y pueden convivir/);
});

for (const response of [
  { ok: true, status: 200, redirected: true },
  { ok: true, status: 200, headers: { get: () => "text/html" } },
  { ok: false, status: 500 },
  { ok: true, status: 200, json: async () => { throw Error("invalid JSON"); } }
]) test("respuesta no autorizada o inv?lida no revela inventario local", async () => {
  const app = await launch(response);
  assert.doesNotMatch(app.get("#app").innerHTML, /Local/);
  assert.match(app.get("#app").innerHTML, /no disponible/);
  assert.equal(app.writes.length, 0);
});
