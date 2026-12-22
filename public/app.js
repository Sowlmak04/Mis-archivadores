const STORAGE_KEY = "misArchivadores.data.v8";

const EMPTY_DATA = { nextContainerNumber: 1, locations: [], zones: [], containers: [] };

const SETTINGS_KEY = "misArchivadores.settings.v1";
const DEFAULT_SETTINGS = { theme: "auto", accent: "blue" };
const ACCENTS = {
  blue: "#0a84ff",
  indigo: "#5e5ce6",
  purple: "#af52de",
  green: "#30d158",
  orange: "#ff9f0a",
  pink: "#ff375f"
};

function loadSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
    return {
      theme: ["auto", "light", "dark"].includes(stored?.theme) ? stored.theme : DEFAULT_SETTINGS.theme,
      accent: ACCENTS[stored?.accent] ? stored.accent : DEFAULT_SETTINGS.accent
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

let settings = loadSettings();

function resolvedTheme() {
  if (settings.theme !== "auto") return settings.theme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applySettings() {
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty("--accent", ACCENTS[settings.accent]);
  document.documentElement.style.colorScheme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#000000" : "#f5f5f7");
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  applySettings();
}

applySettings();
window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
  if (settings.theme === "auto") applySettings();
});



function uiIcon(name, className = "ui-icon") {
  const paths = {
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V21h13V9.5"/><path d="M9.5 21v-7h5v7"/>',
    zone: '<path d="M4 6.5h6l2 2h8v10H4z"/><path d="M4 10.5h16"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    box: '<path d="M4 7.5 12 4l8 3.5-8 3.5z"/><path d="M4 7.5V17l8 3 8-3V7.5"/><path d="M12 11v9"/>',
    archive: '<path d="M4 6h16v4H4z"/><path d="M5.5 10v10h13V10"/><path d="M9 14h6"/>',
    drawer: '<path d="M4 5h16v14H4z"/><path d="M4 12h16"/><path d="M10 8.5h4"/><path d="M10 15.5h4"/>',
    download: '<path d="M12 3v12"/><path d="m7.5 11 4.5 4.5 4.5-4.5"/><path d="M4 20h16"/>',
    upload: '<path d="M12 16V4"/><path d="m7.5 8.5 4.5-4.5 4.5 4.5"/><path d="M4 20h16"/>',
    edit: '<path d="M4 20h4l11-11-4-4L4 16v4z"/><path d="m13.5 6.5 4 4"/>',
    trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="m6 7 1 13h10l1-13"/><path d="M10 11v5M14 11v5"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>'
  };
  return `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.box}</svg>`;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeItem(item) {
  if (typeof item === "string") return { id: newId("item"), name: item, note: "", photoKey: null };
  return {
    id: item?.id || newId("item"),
    name: String(item?.name || "").trim(),
    note: String(item?.note || "").trim(),
    version: item?.version,
    photoKey: item?.photoKey || null,
    photos: Array.isArray(item?.photos) ? item.photos : []
  };
}

function normalizeData(candidate) {
  const normalized = clone(candidate);
  normalized.zones = Array.isArray(normalized.zones)
    ? normalized.zones.map(({ order, ...zone }) => zone)
    : [];
  normalized.containers = normalized.containers.map(c => ({
    ...c,
    uid: c.uid || newId("container"),
    items: Array.isArray(c.items) ? c.items.map(normalizeItem).filter(item => item.name) : []
  }));
  if (!Object.hasOwn(normalized, "nextContainerNumber")) {
    normalized.nextContainerNumber = maxContainerNumber(normalized) + 1;
  }
  validateContainerCounter(normalized);
  return normalized;
}

function itemById(container, itemId) {
  return container?.items.find(item => item.id === itemId);
}

function containerByUid(uid) {
  return data.containers.find(c => c.uid === uid);
}

function sortedLocations() {
  return [...data.locations].sort((a, b) => a.name.localeCompare(b.name, "es", { sensitivity: "base", numeric: true }));
}

function zonesForLocation(locationId) {
  return data.zones
    .filter(zone => zone.locationId === locationId)
    .sort((a, b) => a.name.localeCompare(b.name, "es", { sensitivity: "base", numeric: true }));
}

function itemNamesFromTextarea(value) {
  return value.split("\n").map(v => v.trim()).filter(Boolean);
}

function reconcileItems(oldItems, names) {
  const used = new Set();
  return names.map((name, index) => {
    let match = oldItems[index]?.name === name ? oldItems[index] : null;
    if (match && used.has(match.id)) match = null;
    if (!match) match = oldItems.find(item => item.name === name && !used.has(item.id));
    if (match) { used.add(match.id); return { ...match, name }; }
    return { id: newId("item"), name, note: "", photoKey: null };
  });
}

function loadData() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) throw new Error("No local backup");
    const loaded = JSON.parse(stored);
    if (!Array.isArray(loaded.locations) || !Array.isArray(loaded.zones) || !Array.isArray(loaded.containers)) {
      throw new Error("Invalid local backup");
    }
    const normalized = normalizeData(loaded);
    return normalized;
  } catch (error) {
    throw error;
  }
}

// El almacenamiento anterior solo se consulta como fallback de lectura.
let data = clone(EMPTY_DATA);
let loadState = "loading";
let structureRole = null;

function adaptRemoteData(payload) {
  for (const key of ["locations", "zones", "containers", "items", "item_photos"]) {
    if (!Array.isArray(payload?.[key])) throw new Error("Invalid inventory");
  }
  if (!payload.inventory || typeof payload.inventory !== "object") throw new Error("Invalid inventory");
  const photos = new Map();
  for (const photo of payload.item_photos) {
    if (!photos.has(photo.item_id)) photos.set(photo.item_id, []);
    photos.get(photo.item_id).push({ ...photo });
  }
  const items = new Map();
  for (const item of payload.items) {
    if (!items.has(item.container_id)) items.set(item.container_id, []);
    items.get(item.container_id).push({ id: item.id, name: item.name, note: item.note || "", version: item.version, photos: photos.get(item.id) || [] });
  }
  return normalizeData({
    locations: payload.locations.map(location => ({ ...location })),
    zones: payload.zones.map(zone => ({ ...zone, locationId: zone.location_id })),
    containers: payload.containers.map(container => ({
      ...container, locationId: container.location_id, zoneId: container.zone_id,
      type: container.type || "", note: container.note || "", items: items.get(container.id) || []
    }))
  });
}

async function loadInventory(fetchInventory) {
  try {
    const response = await fetchInventory("/api/data?inventory_id=home-main", { redirect: "follow", cache: "no-store" });
    if (response.redirected || (response.url && new URL(response.url, location.href).origin !== location.origin)) {
      return { state: "denied", status: 401, data: clone(EMPTY_DATA) };
    }
    if ([401, 403, 404].includes(response.status)) return { state: "denied", status: response.status, data: clone(EMPTY_DATA) };
    if (!response.ok) return { state: "unavailable", data: clone(EMPTY_DATA) };
    const contentType = response.headers?.get("content-type");
    if (contentType && !/\bapplication\/(?:[\w.+-]*\+)?json\b/i.test(contentType)) {
      return { state: "denied", status: 401, data: clone(EMPTY_DATA) };
    }
    const payload = await response.json();
    return { state: "remote", data: adaptRemoteData(payload), role: payload.role ?? payload.inventory?.role ?? null };
  } catch {
    return { state: "unavailable", data: clone(EMPTY_DATA) };
  }
}

// Las escrituras locales heredadas permanecen desactivadas.
function inventoryIsReadOnly() {
  return true;
}

async function writeItem(container, method, body, previous = null) {
  if (loadState !== "remote" || (previous && (!Number.isSafeInteger(previous.version) || previous.version < 1))) return null;
  const url = `/api/containers/${encodeURIComponent(container.id)}/items${previous ? `/${encodeURIComponent(previous.id)}` : ""}?inventory_id=home-main`;
  try {
    const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) {
      let code;
      try { code = (await response.json()).error?.code; } catch {}
      const messages = {
        400: "Los datos del elemento no son válidos. No se ha guardado el cambio.",
        401: "Tu sesión ha caducado. Vuelve a acceder; no se ha guardado el cambio.",
        403: "No tienes permiso para modificar este elemento.",
        404: "No se ha encontrado el elemento o el contenedor. Recarga los datos.",
        409: code === "ITEM_HAS_PHOTOS" ? "No se puede eliminar el elemento porque tiene fotografías asociadas. Recarga los datos." : code === "VERSION_CONFLICT" ? "El elemento ha cambiado en otro dispositivo. Recarga los datos antes de volver a intentarlo." : "Hay un conflicto. No se ha guardado el cambio; recarga los datos."
      };
      window.alert(messages[response.status] || "No se ha podido guardar el cambio. Recarga los datos antes de volver a intentarlo.");
      return null;
    }
    const result = await response.json();
    const item = result.item;
    if (!item || !item.id || item.container_id !== container.id || !Number.isSafeInteger(item.version) || item.version < 1 || (previous && item.id !== previous.id)) throw new Error("Invalid response");
    if (method === "DELETE") container.items.splice(container.items.indexOf(previous), 1);
    else {
      const updated = normalizeItem({ ...item, photos: previous?.photos || [] });
      if (previous) container.items[container.items.indexOf(previous)] = updated;
      else container.items.push(updated);
    }
    return item;
  } catch {
    window.alert("No se pudo confirmar el cambio. Comprueba la conexión y recarga los datos antes de volver a intentarlo.");
    return null;
  }
}

async function writeContainer(url, method, body, previous = null) {
  if (loadState !== "remote") return null;
  try {
    const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) {
      const messages = {
        401: "Tu sesión ha caducado. Vuelve a acceder; no se ha guardado el cambio.",
        403: "No tienes permiso para guardar este cambio.",
        404: "No se ha encontrado el contenedor o su destino. Recarga los datos.",
        409: previous ? "El contenedor cambió en otro dispositivo. Recarga los datos antes de volver a intentarlo." : "No se pudo crear el contenedor por un conflicto. Recarga los datos antes de volver a intentarlo."
      };
      window.alert(messages[response.status] || "No se ha podido guardar el cambio. Comprueba la conexión y vuelve a intentarlo.");
      return null;
    }
    const result = await response.json();
    const c = result.container;
    if (!c || !c.id || !c.uid || !Number.isSafeInteger(c.version) || c.version < 1 || (previous && c.id !== previous.id)) throw new Error("Invalid response");
    const updated = { ...c, locationId: c.location_id, zoneId: c.zone_id, type: c.type || "", note: c.note || "", items: previous ? previous.items : [] };
    if (previous) data.containers[data.containers.indexOf(previous)] = updated;
    else {
      data.containers.push(updated);
      data.nextContainerNumber = Math.max(data.nextContainerNumber, maxContainerNumber(data) + 1);
    }
    return updated;
  } catch {
    window.alert("No se pudo confirmar el cambio. Comprueba la conexión y recarga los datos antes de volver a intentarlo.");
    return null;
  }
}

function bindCreateContainer(locationId, zoneId) {
  let pending = false;
  app.querySelector("#newContainerForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (pending || loadState !== "remote") return;
    const name = document.querySelector("#newName").value.trim();
    const type = document.querySelector("#newType").value.trim();
    if (!name || !type) { showToast("Completa nombre y tipo"); return; }
    pending = true;
    const created = await writeContainer("/api/containers", "POST", {
      inventory_id: "home-main", uid: newId("container"), location_id: locationId, zone_id: zoneId,
      name, type, note: document.querySelector("#newNote").value.trim()
    });
    pending = false;
    if (created) { showToast("Contenedor creado"); navigate(`#container/${created.id}`); }
  });
}

function saveData() {
  if (inventoryIsReadOnly()) throw new Error("Inventory is read-only");
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

function exportBackup() {
  const backup = {
    app: "Mis Archivadores",
    formatVersion: 4,
    exportedAt: new Date().toISOString(),
    data
  };

  const blob = new Blob(
    [JSON.stringify(backup, null, 2)],
    { type: "application/json;charset=utf-8" }
  );

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const date = new Date().toISOString().slice(0, 10);

  link.href = url;
  link.download = `mis-archivadores-backup-${date}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();

  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function validateImportedData(payload) {
  const candidate = payload?.data || payload;
  if (!candidate || typeof candidate !== "object" ||
      !Array.isArray(candidate.locations) || !Array.isArray(candidate.zones) || !Array.isArray(candidate.containers)) {
    throw new Error("El archivo no tiene la estructura de Mis Archivadores v0.8.");
  }

  const imported = normalizeData(candidate);
  const locationIds = new Set();
  const zoneIds = new Set();
  const containerIds = new Set();
  const containerUids = new Set();
  const itemIds = new Set();

  for (const loc of imported.locations) {
    if (!loc?.id || !loc?.name || locationIds.has(loc.id)) throw new Error("Hay una ubicación incompleta o duplicada.");
    locationIds.add(loc.id);
  }
  for (const zone of imported.zones) {
    if (!zone?.id || !zone?.name || !locationIds.has(zone.locationId) || zoneIds.has(zone.id)) throw new Error("Hay una zona incompleta, duplicada o sin ubicación válida.");
    zoneIds.add(zone.id);
  }
  for (const c of imported.containers) {
    if (!c?.id || !c?.name || !locationIds.has(c.locationId) || containerIds.has(c.id)) throw new Error("Hay un contenedor incompleto o duplicado.");
    if (c.zoneId && !zoneIds.has(c.zoneId)) throw new Error("Hay un contenedor asociado a una zona inexistente.");
    if (c.zoneId && zoneByImportedId(imported, c.zoneId)?.locationId !== c.locationId) throw new Error("Hay un contenedor asociado a una ubicación incorrecta.");
    if (!c.uid || containerUids.has(c.uid)) throw new Error("Hay un identificador permanente de contenedor inválido o duplicado.");
    if (!Array.isArray(c.items)) throw new Error("El índice de uno de los contenedores no es válido.");
    for (const item of c.items) {
      if (!item?.id || !item?.name || itemIds.has(item.id)) throw new Error("Hay un elemento incompleto o con identificador duplicado.");
      itemIds.add(item.id);
    }
    containerIds.add(c.id);
    containerUids.add(c.uid);
  }
  return imported;
}

function zoneByImportedId(imported, id) {
  return imported.zones.find(zone => zone.id === id);
}

async function importBackup(file) {
  if (inventoryIsReadOnly()) return false;
  if (!file) return false;

  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch {
    throw new Error("El archivo seleccionado no es un JSON válido.");
  }

  const imported = validateImportedData(payload);

  const confirmed = window.confirm(
    `Se sustituirán los datos actuales por el contenido de este archivo.\n\n` +
    `${countLabel(imported.locations.length, "ubicación", "ubicaciones")} · ` +
    `${countLabel(imported.zones.length, "zona", "zonas")} · ` +
    `${countLabel(imported.containers.length, "contenedor", "contenedores")}\n\n` +
    `Esta acción no se puede deshacer salvo que antes hayas exportado una copia.`
  );

  if (!confirmed) return false;

  validateContainerCounter(data);
  imported.nextContainerNumber = Math.max(imported.nextContainerNumber, data.nextContainerNumber);
  data = imported;
  saveData();
  return true;
}

const app = document.querySelector("#app");
const screenTitle = document.querySelector("#screenTitle");
const toast = document.querySelector("#toast");

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 1800);
}

function escapeHTML(value = "") {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function locationById(id) {
  return data.locations.find(x => x.id === id);
}

function zoneById(id) {
  return data.zones.find(x => x.id === id);
}

function containerById(id) {
  return data.containers.find(x => x.id === id);
}

function maxContainerNumber(candidate) {
  return candidate.containers.reduce((maximum, c) => {
    const match = /^C(\d+)$/.exec(c.id);
    if (!match) return maximum;
    const number = Number(match[1]);
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error("Hay un número de contenedor inválido.");
    }
    return Math.max(maximum, number);
  }, 0);
}

function validateContainerCounter(candidate) {
  if (!Number.isSafeInteger(candidate.nextContainerNumber) ||
      candidate.nextContainerNumber < 1 ||
      candidate.nextContainerNumber <= maxContainerNumber(candidate)) {
    throw new Error("El siguiente número de contenedor no es válido o ya se ha utilizado.");
  }
}

function nextContainerId() {
  validateContainerCounter(data);
  if (!Number.isSafeInteger(data.nextContainerNumber + 1)) {
    throw new Error("Se ha alcanzado el límite de numeración de contenedores.");
  }
  return `C${String(data.nextContainerNumber).padStart(3, "0")}`;
}

function newId(prefix) {
  const raw = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${raw}`;
}

function zonePath(zoneId) {
  const zone = zoneById(zoneId);
  return zone ? [zone.name] : [];
}

function setActiveTab(route) {
  document.querySelectorAll(".tab").forEach(btn => {
    btn.classList.toggle("is-active", btn.dataset.route === route);
  });
}

function navigate(hash) {
  location.hash = hash;
}

function homeView() {
  screenTitle.textContent = "Mis Archivadores";
  setActiveTab("home");
  const counts = {
    locations: data.locations.length,
    containers: data.containers.length,
    items: data.containers.reduce((sum, c) => sum + c.items.length, 0)
  };

  app.innerHTML = `
    <section class="hero hero-compact">
      <div class="hero-compact-copy">
        <p class="hero-kicker">Índice</p>
        <p class="hero-summary">${countLabel(counts.containers, "contenedor", "contenedores")} · ${countLabel(counts.items, "referencia", "referencias")}</p>
      </div>
    </section>
    ${counts.locations ? `
      <div class="section-title"><h2>Ubicaciones</h2><span>${counts.locations}</span></div>
      <section class="grid">
        ${sortedLocations().map(loc => {
          const count = data.containers.filter(c => c.locationId === loc.id).length;
          const zones = data.zones.filter(z => z.locationId === loc.id).length;
          return `<button class="card" data-location="${loc.id}">
            <div class="card-icon">${uiIcon("home")}</div><h3>${escapeHTML(loc.name)}</h3>
            <p>${zones ? `${countLabel(zones, "zona", "zonas")} · ` : ""}${countLabel(count, "contenedor", "contenedores")}</p>
          </button>`;
        }).join("")}
      </section>` : `
      <section class="setup-empty">
        <div class="setup-icon">${uiIcon("home")}</div>
        <h2>Configura tu espacio</h2>
        <p>Todavía no has creado ninguna ubicación. Añade las estancias o espacios donde guardas tus cosas.</p>
        <button class="primary-button" data-configure>Configurar zonas</button>
      </section>`}
  `;
  app.querySelectorAll("[data-location]").forEach(btn => btn.addEventListener("click", () => navigate(`#location/${btn.dataset.location}`)));
  app.querySelector("[data-configure]")?.addEventListener("click", () => navigate("#zones-edit"));
}
function containerRow(c) {
  const loc = locationById(c.locationId);
  const zone = zoneById(c.zoneId);
  return `
    <button class="list-row" data-container="${c.id}">
      <div class="row-icon">${uiIcon(c.type.includes("Archivador") ? "archive" : c.type.includes("Cajón") ? "drawer" : "box")}</div>
      <div class="row-copy">
        <strong>${escapeHTML(c.id)} · ${escapeHTML(c.name)}</strong>
        <small>${escapeHTML(c.type)} · ${escapeHTML(loc?.name || "")}${zone ? ` · ${escapeHTML(zone.name)}` : ""}</small>
      </div>
      <span class="chevron">›</span>
    </button>
  `;
}

function bindContainerLinks() {
  app.querySelectorAll("[data-container]").forEach(btn => {
    btn.addEventListener("click", () => navigate(`#container/${btn.dataset.container}`));
  });
}

function locationView(locationId) {
  const loc = locationById(locationId);
  if (!loc) return notFound();

  screenTitle.textContent = loc.name;
  setActiveTab("home");

  const zones = zonesForLocation(locationId);
  const containers = data.containers.filter(c => c.locationId === locationId);
  const directContainers = containers.filter(c => !c.zoneId);

  app.innerHTML = `
    <div class="breadcrumbs">
      <button data-home>Inicio</button><span>›</span><span>${escapeHTML(loc.name)}</span>
    </div>

    ${zones.length ? `
      <div class="section-title">
        <h2>Zonas</h2>
        <span>${zones.length}</span>
      </div>
      <section class="list">
        ${zones.map(zone => {
          const count = containers.filter(c => c.zoneId === zone.id).length;
          return `<button class="list-row" data-zone="${zone.id}">
            <div class="row-icon">${uiIcon("zone")}</div>
            <div class="row-copy"><strong>${escapeHTML(zone.name)}</strong><small>${countLabel(count, "contenedor", "contenedores")}</small></div>
            <span class="chevron">›</span>
          </button>`;
        }).join("")}
      </section>
    ` : ""}

      <div class="section-title ${zones.length ? "section-spaced" : ""}">
        <h2>Sin zona</h2>
        <span>${countLabel(directContainers.length, "contenedor", "contenedores")}</span>
      </div>
      <section class="list">
        ${directContainers.length ? directContainers.map(containerRow).join("") : `<div class="empty"><strong>Sin contenedores</strong>Añade aquí el primer archivador, caja, cajón u otro elemento que quieras indexar.</div>`}
      </section>

    <div class="actions">
      <button class="primary-button" data-add-location-container>+ Añadir contenedor sin zona</button>
    </div>
  `;

  app.querySelector("[data-home]")?.addEventListener("click", () => navigate("#home"));
  app.querySelectorAll("[data-zone]").forEach(btn => btn.addEventListener("click", () => navigate(`#zone/${btn.dataset.zone}`)));
  app.querySelector("[data-add-location-container]")?.addEventListener("click", () => navigate(`#new-location/${loc.id}`));
  bindContainerLinks();
}
function zoneView(zoneId) {
  const zone = zoneById(zoneId);
  if (!zone) return notFound();

  const loc = locationById(zone.locationId);
  const containers = data.containers.filter(c => c.zoneId === zoneId);

  screenTitle.textContent = zone.name;
  setActiveTab("home");

  app.innerHTML = `
    <div class="breadcrumbs">
      <button data-home>Inicio</button><span>›</span>
      <button data-location-link>${escapeHTML(loc?.name || "")}</button><span>›</span>
      <span>${escapeHTML(zone.name)}</span>
    </div>

    <div class="section-title">
      <h2>Contenido</h2>
      <span>${countLabel(containers.length, "contenedor", "contenedores")}</span>
    </div>

    <section class="list">
      ${containers.length ? containers.map(containerRow).join("") : `<div class="empty"><strong>Sin contenedores</strong>Añade aquí el primer archivador, caja, cajón u otro elemento que quieras indexar.</div>`}
    </section>

    <div class="actions">
      <button class="primary-button" data-add-container>+ Añadir contenedor</button>
    </div>
  `;

  app.querySelector("[data-home]")?.addEventListener("click", () => navigate("#home"));
  app.querySelector("[data-location-link]")?.addEventListener("click", () => navigate(`#location/${zone.locationId}`));
  app.querySelector("[data-add-container]")?.addEventListener("click", () => navigate(`#new/${zone.id}`));
  bindContainerLinks();
}

function newContainerView(zoneId) {
  const zone = zoneById(zoneId);
  if (!zone) return notFound();

  const loc = locationById(zone.locationId);
  const path = zonePath(zoneId);

  screenTitle.textContent = "Nuevo";
  setActiveTab("home");

  app.innerHTML = `
    <div class="breadcrumbs">
      <button data-back>‹ Volver a ${escapeHTML(zone.name)}</button>
    </div>

    <section class="detail-header">
      <div class="detail-meta">
        <span class="pill">${escapeHTML(loc?.name || "")}</span>
        <span class="pill">${escapeHTML(path.join(" › "))}</span>
      </div>
      <h2>Nuevo contenedor</h2>
      <p>Crea aquí un archivador, caja, cajón u otro elemento cuyo contenido quieras consultar.</p>
    </section>

    <form class="editor" id="newContainerForm">
      <div class="field">
        <label for="newName">Nombre</label>
        <input id="newName" placeholder="Ej. Documentación vivienda" autocomplete="off" required />
      </div>

      <div class="field">
        <label for="newType">Tipo</label>
        <input id="newType" placeholder="Ej. Archivador, caja, cajón…" autocomplete="off" required />
      </div>

      <div class="field">
        <label for="newNote">Nota</label>
        <input id="newNote" placeholder="Opcional" autocomplete="off" />
      </div>

      <div class="actions">
        <button type="button" class="secondary-button" data-cancel>Cancelar</button>
        <button type="submit" class="primary-button">Crear contenedor</button>
      </div>
    </form>
  `;

  const back = () => navigate(`#zone/${zone.id}`);
  app.querySelector("[data-back]")?.addEventListener("click", back);
  app.querySelector("[data-cancel]")?.addEventListener("click", back);

  bindCreateContainer(zone.locationId, zone.id);
}


function newLocationContainerView(locationId) {
  const loc = locationById(locationId);
  if (!loc) return notFound();

  screenTitle.textContent = "Nuevo";
  setActiveTab("home");

  app.innerHTML = `
    <div class="breadcrumbs">
      <button data-back>‹ Volver a ${escapeHTML(loc.name)}</button>
    </div>

    <section class="detail-header">
      <div class="detail-meta">
        <span class="pill">${escapeHTML(loc.name)}</span>
      </div>
      <h2>Nuevo contenedor</h2>
      <p>Crea aquí un archivador, caja, cajón u otro elemento cuyo contenido quieras consultar.</p>
    </section>

    <form class="editor" id="newContainerForm">
      <div class="field">
        <label for="newName">Nombre</label>
        <input id="newName" placeholder="Ej. Sillón izquierdo" autocomplete="off" required />
      </div>

      <div class="field">
        <label for="newType">Tipo</label>
        <input id="newType" placeholder="Ej. Caja, cajón, compartimento…" autocomplete="off" required />
      </div>

      <div class="field">
        <label for="newNote">Nota</label>
        <input id="newNote" placeholder="Opcional" autocomplete="off" />
      </div>

      <div class="actions">
        <button type="button" class="secondary-button" data-cancel>Cancelar</button>
        <button type="submit" class="primary-button">Crear contenedor</button>
      </div>
    </form>
  `;

  const back = () => navigate(`#location/${loc.id}`);
  app.querySelector("[data-back]")?.addEventListener("click", back);
  app.querySelector("[data-cancel]")?.addEventListener("click", back);

  bindCreateContainer(loc.id, null);
}

function containerView(id) {
  const c = containerById(id);
  if (!c) return notFound();
  const loc = locationById(c.locationId);
  const zone = zoneById(c.zoneId);

  screenTitle.textContent = c.name;
  setActiveTab("home");

  app.innerHTML = `
    <div class="breadcrumbs">
      <button data-home>Inicio</button><span>›</span>
      <button data-location-link>${escapeHTML(loc?.name || "")}</button><span>›</span>
      ${zone ? `<button data-zone-link>${escapeHTML(zone.name)}</button><span>›</span>` : ""}
      <span>${escapeHTML(c.id)}</span>
    </div>

    <section class="detail-header">
      <div class="detail-meta">
        <span class="pill">${escapeHTML(c.type)}</span>
        <span class="pill">ID ${escapeHTML(c.id)}</span>
        <span class="pill">${c.items.length} elementos</span>
      </div>
      <h2>${escapeHTML(c.name)}</h2>
      <p>${escapeHTML(c.note || "Sin notas adicionales.")}</p>
    </section>

    <div class="section-title">
      <h2>Índice</h2>
      <span>${c.items.length} entradas</span>
    </div>

    <section class="index-list">
      ${c.items.length ? c.items.map((item, i) => `
        <button class="index-item index-item-button" data-item="${item.id}">
          <div class="index-number">${String(i + 1).padStart(2, "0")}</div>
          <div class="index-item-copy"><strong>${escapeHTML(item.name)}</strong>${item.note ? `<small>Con nota</small>` : ""}</div>
          <span class="chevron">›</span>
        </button>
      `).join("") : `<div class="empty"><strong>Índice vacío</strong>${loadState === "remote" ? "Añade el primer elemento." : "Sin elementos para mostrar."}</div>`}
    </section>

    ${loadState === "remote" ? `<form class="editor" id="newItemForm">
      <div class="field"><label for="newItemName">Nombre del elemento</label><input id="newItemName" required /></div>
      <div class="field"><label for="newItemNote">Nota</label><textarea id="newItemNote"></textarea></div>
      <button class="primary-button" type="submit">Añadir elemento</button>
    </form>` : ""}
    <div class="actions">
      <button class="primary-button" data-edit>Editar contenedor</button>
      <button class="secondary-button" data-move>Mover contenedor</button>
    </div>
  `;

  app.querySelector("[data-home]")?.addEventListener("click", () => navigate("#home"));
  app.querySelector("[data-location-link]")?.addEventListener("click", () => navigate(`#location/${c.locationId}`));
  app.querySelector("[data-zone-link]")?.addEventListener("click", () => navigate(`#zone/${c.zoneId}`));
  app.querySelector("[data-edit]")?.addEventListener("click", () => navigate(`#edit/${c.id}`));
  app.querySelector("[data-move]")?.addEventListener("click", () => navigate(`#move/${c.id}`));
  app.querySelectorAll("[data-item]").forEach(btn => btn.addEventListener("click", () => navigate(`#item/${c.uid}/${btn.dataset.item}`)));
  let pending = false;
  app.querySelector("#newItemForm")?.addEventListener("submit", async event => {
    event.preventDefault();
    if (pending || loadState !== "remote") return;
    const name = app.querySelector("#newItemName").value.trim();
    if (!name) { showToast("Completa el nombre"); return; }
    pending = true;
    const created = await writeItem(c, "POST", { name, note: app.querySelector("#newItemNote").value.trim() });
    pending = false;
    if (created) { showToast("Elemento añadido"); containerView(c.id); }
  });
}

function moveContainerView(id) {
  const c = containerById(id);
  if (!c) return notFound();
  screenTitle.textContent = "Mover contenedor";
  setActiveTab("home");
  const locationOptions = sortedLocations().map(loc => `<option value="${loc.id}" ${loc.id === c.locationId ? "selected" : ""}>${escapeHTML(loc.name)}</option>`).join("");
  app.innerHTML = `
    <div class="breadcrumbs"><button data-back>‹ Volver a ${escapeHTML(c.id)}</button></div>
    <form class="editor" id="moveContainerForm">
      <div class="field"><label for="locationSelect">Ubicación</label><select id="locationSelect">${locationOptions}</select></div>
      <div class="field"><label for="zoneSelect">Zona</label><select id="zoneSelect"></select><p class="helper">Sin zona guarda el contenedor directamente en la ubicación.</p></div>
      <div class="actions">
        <button type="button" class="secondary-button" data-cancel>Cancelar</button>
        <button type="submit" class="primary-button">Mover contenedor</button>
      </div>
    </form>`;
  const back = () => navigate(`#container/${c.id}`);
  const locationSelect = app.querySelector("#locationSelect");
  const zoneSelect = app.querySelector("#zoneSelect");
  function renderZoneOptions(preferredZoneId = null) {
    zoneSelect.innerHTML = `<option value="">Sin zona</option>` + zonesForLocation(locationSelect.value).map(zone => `<option value="${zone.id}" ${zone.id === preferredZoneId ? "selected" : ""}>${escapeHTML(zone.name)}</option>`).join("");
  }
  renderZoneOptions(c.zoneId);
  locationSelect.addEventListener("change", () => renderZoneOptions());
  app.querySelector("[data-back]").addEventListener("click", back);
  app.querySelector("[data-cancel]").addEventListener("click", back);
  let pending = false;
  app.querySelector("#moveContainerForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (pending || loadState !== "remote") return;
    const locationId = locationSelect.value;
    const zoneId = zoneSelect.value || null;
    if (!locationById(locationId) || (zoneId && zoneById(zoneId)?.locationId !== locationId)) {
      window.alert("Selecciona una ubicación y una zona válidas. No se ha movido el contenedor.");
      return;
    }
    pending = true;
    const updated = await writeContainer(`/api/containers/${encodeURIComponent(c.id)}/move?inventory_id=home-main`, "PATCH", {
      expected_version: c.version, location_id: locationId, zone_id: zoneId
    }, c);
    pending = false;
    if (updated) { showToast("Contenedor movido"); back(); }
  });
}

function editView(id) {
  const c = containerById(id);
  if (!c) return notFound();

  screenTitle.textContent = "Editar contenedor";
  setActiveTab("home");
  app.innerHTML = `
    <div class="breadcrumbs"><button data-back>‹ Volver a ${escapeHTML(c.id)}</button></div>
    <form class="editor" id="editorForm">
      <div class="field"><label for="name">Nombre</label><input id="name" value="${escapeHTML(c.name)}" autocomplete="off" /></div>
      <div class="field"><label for="type">Tipo</label><input id="type" value="${escapeHTML(c.type)}" autocomplete="off" /></div>
      <div class="field"><label for="note">Nota</label><input id="note" value="${escapeHTML(c.note || "")}" autocomplete="off" /></div>


      <div class="actions">
        <button type="button" class="secondary-button" data-cancel>Cancelar</button>
        <button type="submit" class="primary-button">Guardar cambios</button>
      </div>
    </form>

  `;

  const back = () => navigate(`#container/${c.id}`);
  app.querySelector("[data-back]")?.addEventListener("click", back);
  app.querySelector("[data-cancel]")?.addEventListener("click", back);

  let pending = false;
  app.querySelector("#editorForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (pending || loadState !== "remote") return;
    const name = app.querySelector("#name").value.trim();
    const type = app.querySelector("#type").value.trim();
    if (!name) { showToast("Completa el nombre"); return; }
    pending = true;
    const updated = await writeContainer(`/api/containers/${encodeURIComponent(c.id)}?inventory_id=home-main`, "PATCH", {
      expected_version: c.version, name, type, note: app.querySelector("#note").value.trim()
    }, c);
    pending = false;
    if (updated) { showToast("Contenedor actualizado"); back(); }
  });
}
function itemView(containerUid, itemId) {
  const c = containerByUid(containerUid);
  const item = itemById(c, itemId);
  if (!c || !item) return notFound();
  const loc = locationById(c.locationId);
  const zone = zoneById(c.zoneId);
  const editable = loadState === "remote" && Number.isSafeInteger(item.version) && item.version > 0;

  screenTitle.textContent = item.name;
  setActiveTab("home");
  app.innerHTML = `
    <div class="breadcrumbs"><button data-container-back>‹ Volver a ${escapeHTML(c.name)}</button></div>
    <section class="detail-header item-detail-header">
      <div class="detail-meta"><span class="pill">Elemento</span><span class="pill">${escapeHTML(c.id)}</span></div>
      <h2>${escapeHTML(item.name)}</h2>
      <p>${escapeHTML(loc?.name || "")}${zone ? ` · ${escapeHTML(zone.name)}` : ""} · ${escapeHTML(c.name)}</p>
    </section>
    <form class="editor" id="itemForm">
      <div class="field"><label for="itemName">Nombre</label><input id="itemName" ${editable ? "" : "readonly"} value="${escapeHTML(item.name)}" autocomplete="off" required /></div>
      <div class="field"><label for="itemNote">Nota</label><textarea id="itemNote" ${editable ? "" : "readonly"} class="item-note-input" placeholder="Opcional. Añade aquí detalles que ayuden a identificar este objeto.">${escapeHTML(item.note || "")}</textarea></div>
      <section class="photo-placeholder">
        <div class="photo-placeholder-icon">${uiIcon("box")}</div>
        <div><strong>Fotografía opcional</strong><p>La ficha ya está preparada para asociar una imagen a este elemento. La subida se activará con Cloudflare R2 para que la foto esté sincronizada entre dispositivos.</p></div>
      </section>
      <div class="actions"><button type="button" class="secondary-button" data-cancel>Cancelar</button>${editable ? `<button type="submit" class="primary-button">Guardar elemento</button>${item.photos.length || item.photoKey ? `<span>No se puede eliminar un elemento con fotografías.</span>` : `<button type="button" class="secondary-button" data-delete-item>Eliminar elemento</button>`}` : `<span>La edición no está disponible. Recarga los datos cuando haya conexión.</span>`}</div>
    </form>
  `;
  const back = () => navigate(`#c/${c.uid}`);
  app.querySelector("[data-container-back]")?.addEventListener("click", back);
  app.querySelector("[data-cancel]")?.addEventListener("click", back);
  let pending = false;
  app.querySelector("#itemForm")?.addEventListener("submit", async event => {
    event.preventDefault();
    if (!editable || pending) return;
    const name = app.querySelector("#itemName").value.trim();
    if (!name) { showToast("Completa el nombre"); return; }
    pending = true;
    const updated = await writeItem(c, "PATCH", { expected_version: item.version, name, note: app.querySelector("#itemNote").value.trim() }, item);
    pending = false;
    if (updated) { showToast("Elemento actualizado"); itemView(c.uid, item.id); }
  });
  app.querySelector("[data-delete-item]")?.addEventListener("click", async () => {
    if (!editable || pending || item.photos.length || item.photoKey || !window.confirm(`¿Eliminar “${item.name}”?`)) return;
    pending = true;
    const deleted = await writeItem(c, "DELETE", { expected_version: item.version }, item);
    pending = false;
    if (deleted) { showToast("Elemento eliminado"); back(); }
  });
}

function searchView() {
  screenTitle.textContent = "Buscar";
  setActiveTab("search");

  app.innerHTML = `
    <div class="search-box">
      <input id="globalSearch" class="search-input" type="search" placeholder="Buscar cualquier cosa…" autocomplete="off" autofocus />
    </div>
    <section id="searchResults" class="list"></section>
  `;

  const input = app.querySelector("#globalSearch");
  const results = app.querySelector("#searchResults");

  function renderResults(query) {
    const q = query.trim().toLowerCase();
    if (!q) {
      results.innerHTML = `
        <div class="empty">
          <strong>Busca por contenido o contenedor</strong>
          Prueba con “HDMI”, “seguro”, “A01” o “papelería”.
        </div>`;
      return;
    }

    const matches = [];
    for (const c of data.containers) {
      const loc = locationById(c.locationId);
      const zone = zoneById(c.zoneId);
      const haystack = [
        c.id, c.name, c.type, c.note,
        loc?.name || "", zone?.name || "",
        ...c.items.flatMap(item => [item.name, item.note])
      ].join(" ").toLowerCase();

      if (haystack.includes(q)) {
        const matchedItems = c.items.filter(item => `${item.name} ${item.note}`.toLowerCase().includes(q));
        matches.push({ c, loc, zone, matchedItems });
      }
    }

    if (!matches.length) {
      results.innerHTML = `<div class="empty"><strong>Sin resultados</strong>No hay ninguna coincidencia con “${escapeHTML(query)}”.</div>`;
      return;
    }

    results.innerHTML = matches.map(({ c, loc, zone, matchedItems }) => `
      <button class="list-row" data-container="${c.id}">
        <div class="row-icon">${uiIcon("search")}</div>
        <div class="row-copy">
          <strong>${escapeHTML(c.id)} · ${escapeHTML(c.name)}</strong>
          <small>${escapeHTML(loc?.name || "")}${zone ? ` · ${escapeHTML(zone.name)}` : ""}${matchedItems.length ? ` · ${escapeHTML(matchedItems.slice(0,2).map(item => item.name).join(" · "))}` : ""}</small>
        </div>
        <span class="chevron">›</span>
      </button>
    `).join("");

    bindContainerLinks();
  }

  renderResults("");
  input.addEventListener("input", () => renderResults(input.value));
}


function countLabel(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

let structurePending = false;
let structureNeedsReload = false;
let structureConfirmation = null;
let structurePanelTrigger = null;

function structureCanWrite() {
  return loadState === "remote" && !structureNeedsReload && structureRole !== "viewer" && structureRole !== "denied";
}

function updateStructureControls() {
  app.querySelectorAll("#locationForm input, #locationForm button, [data-add-zone] input, [data-add-zone] button, [data-rename-location], [data-delete-location], [data-rename-zone], [data-delete-zone], [data-confirm-delete], [data-cancel-delete]").forEach(control => {
    control.disabled = structurePending || !structureCanWrite();
  });
}

function invalidateStructureConfirmation() {
  structureConfirmation?.remove();
  structureConfirmation = null;
}

function showStructurePanel(panel, trigger = document.activeElement) {
  invalidateStructureConfirmation();
  structureConfirmation = panel;
  structurePanelTrigger = trigger;
  app.prepend(panel);
  panel.focus({ preventScroll: true });
  const header = document.querySelector(".topbar");
  const top = panel.getBoundingClientRect().top + window.scrollY - (header?.getBoundingClientRect().height || 0) - 12;
  window.scrollTo({ top: Math.max(0, top), behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

function dismissStructurePanel() {
  const trigger = structurePanelTrigger;
  invalidateStructureConfirmation();
  structurePanelTrigger = null;
  if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
}

function showStructureNotice(message, trigger = structurePanelTrigger || document.activeElement) {
  if (location.hash !== "#zones-edit") return;
  const panel = document.createElement("section");
  panel.className = "structure-card structure-panel";
  panel.tabIndex = -1;
  panel.setAttribute("role", "alert");
  panel.innerHTML = `<div class="detail-header"><h2>Aviso</h2><p>${escapeHTML(message)}</p></div><div class="actions"><button class="secondary-button" type="button" data-dismiss-notice>Cerrar</button></div>`;
  panel.querySelector("[data-dismiss-notice]").addEventListener("click", dismissStructurePanel);
  showStructurePanel(panel, trigger);
}

function requireStructureReload() {
  structureNeedsReload = true;
  invalidateStructureConfirmation();
  updateStructureControls();
}

async function writeStructure(kind, method, body, previous = null) {
  if (structurePending || !structureCanWrite()) return false;
  if (previous && (!Number.isSafeInteger(previous.version) || previous.version < 1)) {
    requireStructureReload();
    showStructureNotice("Los datos están desactualizados. Recarga el inventario antes de continuar.");
    return false;
  }
  const currentList = kind === "locations" ? data.locations : data.zones;
  if (previous && !currentList.some(entry => entry.id === previous.id && entry.version === body.expected_version)) {
    requireStructureReload();
    showStructureNotice("Los datos están desactualizados. Recarga la página antes de continuar.");
    return false;
  }
  const snapshot = JSON.stringify(data);
  structurePending = true;
  updateStructureControls();
  try {
    const url = `/api/${kind}${previous ? `/${encodeURIComponent(previous.id)}?inventory_id=home-main` : ""}`;
    const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) {
      let code;
      try { code = (await response.json()).error?.code; } catch {}
      const messages = {
        400: "Los datos no son válidos. No se ha guardado el cambio.",
        401: "Tu sesión ha caducado. Vuelve a acceder.",
        403: "No tienes permiso para modificar el inventario.",
        404: "No se ha encontrado el recurso o el inventario. Recarga los datos.",
        409: code === "LOCATION_NOT_EMPTY" ? "La ubicación contiene zonas o contenedores. Recarga los datos y vacíala antes de eliminarla." : "Los datos han cambiado en otro dispositivo. Recarga el inventario antes de volver a intentarlo."
      };
      if (response.status === 403) structureRole = "denied";
      if ([404, 409].includes(response.status) || response.status >= 500) requireStructureReload();
      showStructureNotice(messages[response.status] || "No se pudo confirmar el cambio. Recarga el inventario antes de volver a intentarlo.");
      return false;
    }
    const result = await response.json();
    const list = kind === "locations" ? data.locations : data.zones;
    if (JSON.stringify(data) !== snapshot) throw new Error("Inventory changed");
    const index = previous ? list.findIndex(entry => entry.id === previous.id) : -1;
    if (previous && (index < 0 || list[index].version !== body.expected_version)) throw new Error("Inventory changed");
    if (method === "DELETE") {
      if (result.deleted !== previous.id) throw new Error("Invalid response");
      if (kind === "zones") {
        const expected = body.expected_containers;
        if (!Array.isArray(result.moved_containers) || result.moved_containers.length !== expected.length || expected.some(c => !result.moved_containers.some(m => m.id === c.id && Number.isSafeInteger(m.version) && m.version === c.version + 1))) throw new Error("Invalid response");
        for (const moved of result.moved_containers) {
          const container = data.containers.find(c => c.id === moved.id);
          if (!container || container.zoneId !== previous.id) throw new Error("Invalid response");
        }
        for (const moved of result.moved_containers) {
          const container = data.containers.find(c => c.id === moved.id);
          container.zoneId = null; container.zone_id = null; container.version = moved.version;
        }
      }
      list.splice(index, 1);
    } else {
      const item = result[kind === "locations" ? "location" : "zone"];
      if (!item || !item.id || !Number.isSafeInteger(item.version) || item.version < 1 || (previous && item.id !== previous.id) || (kind === "zones" && item.location_id !== (previous?.locationId || body.location_id))) throw new Error("Invalid response");
      const updated = kind === "zones" ? { ...item, locationId: item.location_id } : { ...item };
      if (previous) list.splice(index, 1, updated);
      else {
        if (list.some(entry => entry.id === item.id)) throw new Error("Duplicate ID");
        list.push(updated);
      }
    }
    return true;
  } catch {
    requireStructureReload();
    showStructureNotice("No se pudo confirmar el cambio o el inventario ha cambiado. Recarga la página antes de volver a intentarlo.");
    return false;
  } finally { structurePending = false; updateStructureControls(); }
}

function zonesEditView(expandedLocations = new Set()) {
  structureConfirmation = null;
  screenTitle.textContent = "Gestionar ubicaciones y zonas";
  setActiveTab("");
  app.innerHTML = `
    <section class="detail-header settings-header"><h2>Ubicaciones y zonas</h2>${structureNeedsReload ? "<p>Recarga la página para actualizar el inventario antes de continuar.</p>" : structureRole === "viewer" || structureRole === "denied" ? "<p>Solo tienes permiso de lectura.</p>" : ""}<p>Crea la estructura que necesites. Toca una ubicación para desplegar o plegar sus zonas.</p></section>
    <form class="inline-create" id="locationForm">
      <input id="locationName" maxlength="60" placeholder="Nueva ubicación" autocomplete="off" required />
      <button class="primary-button" type="submit">Añadir</button>
    </form>
    <section class="structure-editor">
      ${data.locations.length ? sortedLocations().map(loc => {
        const zones = zonesForLocation(loc.id);
        const direct = data.containers.filter(c => c.locationId === loc.id && !c.zoneId).length;
        const total = data.containers.filter(c => c.locationId === loc.id).length;
        const expanded = expandedLocations.has(loc.id);
        return `<article class="structure-card ${expanded ? "is-expanded" : ""}" data-location-card="${loc.id}">
          <div class="structure-head">
            <button class="structure-toggle" type="button" data-toggle-location="${loc.id}" aria-expanded="${expanded}" aria-controls="location-body-${loc.id}">
              <span class="structure-chevron">${uiIcon("chevronDown")}</span>
              <span class="structure-title"><strong>${escapeHTML(loc.name)}</strong><small>${countLabel(zones.length, "zona", "zonas")} · ${countLabel(total, "contenedor", "contenedores")}</small></span>
            </button>
            <div class="mini-actions">
              <button class="icon-action" type="button" data-rename-location="${loc.id}" aria-label="Renombrar ${escapeHTML(loc.name)}" title="Renombrar">${uiIcon("edit")}</button>
              <button class="icon-action danger-text" type="button" data-delete-location="${loc.id}" aria-label="Eliminar ${escapeHTML(loc.name)}" title="Eliminar">${uiIcon("trash")}</button>
            </div>
          </div>
          <div class="structure-body" id="location-body-${loc.id}" ${expanded ? "" : "hidden"}>
            <div class="zone-editor-list ${zones.length ? "has-zones" : ""}">
              ${zones.length ? zones.map((zone, index) => {
                const count=data.containers.filter(c=>c.zoneId===zone.id).length;
                return `<div class="zone-editor-row" data-zone-row="${zone.id}"><span class="tree-branch" aria-hidden="true">${index === zones.length - 1 ? "└" : "├"}</span><div class="zone-editor-copy"><strong>${escapeHTML(zone.name)}</strong><small>${countLabel(count, "contenedor", "contenedores")}</small></div><div class="mini-actions"><button class="icon-action" type="button" data-rename-zone="${zone.id}" aria-label="Renombrar ${escapeHTML(zone.name)}" title="Renombrar">${uiIcon("edit")}</button><button class="icon-action danger-text" type="button" data-delete-zone="${zone.id}" aria-label="Eliminar ${escapeHTML(zone.name)}" title="Eliminar">${uiIcon("trash")}</button></div></div>`;
              }).join("") : `<p class="structure-note">Sin zonas. Los contenedores se pueden guardar directamente aquí.</p>`}
            </div>
            <form class="add-zone-form zone-child-form" data-add-zone="${loc.id}">
              <input maxlength="60" placeholder="Nueva zona" autocomplete="off" required />
              <button class="secondary-button" type="submit">+ Zona</button>
            </form>
            ${direct ? `<p class="helper zone-direct-note">${countLabel(direct, "contenedor", "contenedores")} ${direct === 1 ? "está" : "están"} directamente en esta ubicación y ${direct === 1 ? "puede" : "pueden"} convivir con las zonas.</p>` : ""}
          </div>
        </article>`;
      }).join("") : `<div class="empty"><strong>Aún no hay ubicaciones</strong>Crea la primera para empezar a organizar tu espacio.</div>`}
    </section>`;

  updateStructureControls();
  app.querySelectorAll("[data-toggle-location]").forEach(btn => btn.addEventListener("click", () => {
    const id = btn.dataset.toggleLocation;
    expandedLocations.has(id) ? expandedLocations.delete(id) : expandedLocations.add(id);
    zonesEditView(expandedLocations);
  }));
  const finish = async (kind, method, body, previous, message) => {
    const success = await writeStructure(kind, method, body, previous);
    if (location.hash === "#zones-edit") {
      if (success) { zonesEditView(expandedLocations); showToast(message); }
    }
    return success;
  };
  app.querySelector("#locationForm")?.addEventListener("submit", e => {
    e.preventDefault(); const name = app.querySelector("#locationName").value.trim();
    if (name) return finish("locations", "POST", { inventory_id: "home-main", name }, null, "Ubicación añadida");
  });
  app.querySelectorAll("[data-add-zone]").forEach(form => form.addEventListener("submit", e => {
    e.preventDefault(); const name = form.querySelector("input").value.trim();
    if (name) return finish("zones", "POST", { inventory_id: "home-main", location_id: form.dataset.addZone, name }, null, "Zona añadida");
  }));
  for (const [selector, kind, key] of [["[data-rename-location]", "locations", "renameLocation"], ["[data-rename-zone]", "zones", "renameZone"]]) {
    app.querySelectorAll(selector).forEach(btn => btn.addEventListener("click", e => {
      e.stopPropagation(); if (structurePending) return;
      const item = kind === "locations" ? locationById(btn.dataset[key]) : zoneById(btn.dataset[key]);
      if (!item) return;
      const name = window.prompt(`Nuevo nombre de la ${kind === "locations" ? "ubicación" : "zona"}:`, item.name)?.trim();
      if (name && name !== item.name) return finish(kind, "PATCH", { name, expected_version: item.version }, item, "Nombre actualizado");
    }));
  }
  function confirmDelete(item, kind, containers = [], trigger) {
    if (structurePending || !structureCanWrite()) return;
    invalidateStructureConfirmation();
    if (!Number.isSafeInteger(item.version) || item.version < 1 || containers.some(c => !Number.isSafeInteger(c.version) || c.version < 1)) {
      requireStructureReload();
      showStructureNotice("Los datos están desactualizados. Recarga el inventario antes de continuar."); return;
    }
    const confirmedVersion = item.version;
    const confirmed = containers.map(c => ({ id: c.id, version: c.version }));
    const panel = document.createElement("section");
    panel.className = "structure-card structure-panel";
    panel.tabIndex = -1;
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", "Confirmar eliminación");
    panel.innerHTML = `<div class="detail-header"><h2>Confirmar eliminación</h2><p>¿Eliminar ${kind === "zones" ? "la zona" : "la ubicación vacía"} “${escapeHTML(item.name)}”?</p>${containers.length ? `<p>Estos contenedores pasarán a «Sin zona» y conservarán sus índices:</p><ul>${containers.map(c => `<li>${escapeHTML(c.id)} · ${escapeHTML(c.name)}</li>`).join("")}</ul>` : ""}</div><div class="actions"><button class="secondary-button" type="button" data-cancel-delete>Cancelar</button><button class="confirm-danger-button" type="button" data-confirm-delete>Eliminar</button></div>`;
    panel.querySelector("[data-cancel-delete]").addEventListener("click", dismissStructurePanel);
    panel.querySelector("[data-confirm-delete]").addEventListener("click", async () => {
      const body = kind === "zones" ? { expected_version: confirmedVersion, expected_containers: confirmed } : { expected_version: confirmedVersion };
      await finish(kind, "DELETE", body, item, kind === "zones" ? "Zona eliminada" : "Ubicación eliminada");
    });
    showStructurePanel(panel, trigger);
  }
  app.querySelectorAll("[data-delete-zone]").forEach(btn => btn.addEventListener("click", () => {
    const zone = zoneById(btn.dataset.deleteZone); if (!zone) return;
    const containers = data.containers.filter(c => c.zoneId === zone.id);
    if (!locationById(zone.locationId) || containers.some(c => c.locationId !== zone.locationId)) { showStructureNotice("Los datos están desactualizados. Recarga el inventario.", btn); return; }
    confirmDelete(zone, "zones", containers, btn);
  }));
  app.querySelectorAll("[data-delete-location]").forEach(btn => btn.addEventListener("click", e => {
    e.stopPropagation(); const loc = locationById(btn.dataset.deleteLocation); if (!loc) return;
    if (data.containers.some(c => c.locationId === loc.id) || data.zones.some(z => z.locationId === loc.id)) {
      showStructureNotice("La ubicación contiene zonas o contenedores. Vacíala antes de eliminarla.", btn); return;
    }
    confirmDelete(loc, "locations", [], btn);
  }));
}
function personalizationView() {
  screenTitle.textContent = "Personalización";
  setActiveTab("");

  const accentOptions = [
    ["blue", "Azul"], ["indigo", "Índigo"], ["purple", "Morado"],
    ["green", "Verde"], ["orange", "Naranja"], ["pink", "Rosa"]
  ];

  app.innerHTML = `
    <section class="detail-header settings-header">
      <h2>Personalización</h2>
      <p>Ajusta la apariencia de este dispositivo. Estas preferencias se guardan por separado de tus archivadores.</p>
    </section>

    <section class="preference-card">
      <div class="preference-heading">
        <strong>Tema</strong>
        <span>El modo automático sigue la apariencia del iPhone.</span>
      </div>
      <div class="segmented-control" role="group" aria-label="Tema">
        ${[["auto","Automático"],["light","Claro"],["dark","Oscuro"]].map(([value,label]) => `
          <button class="${settings.theme === value ? "is-selected" : ""}" data-theme="${value}">${label}</button>
        `).join("")}
      </div>
    </section>

    <section class="preference-card">
      <div class="preference-heading">
        <strong>Color de acento</strong>
        <span>Se aplica a botones, navegación y elementos destacados.</span>
      </div>
      <div class="accent-grid" role="group" aria-label="Color de acento">
        ${accentOptions.map(([value,label]) => `
          <button class="accent-option ${settings.accent === value ? "is-selected" : ""}" data-accent="${value}">
            <span class="accent-swatch" style="--swatch:${ACCENTS[value]}"></span>
            <span>${label}</span>
            <span class="accent-check">${settings.accent === value ? "✓" : ""}</span>
          </button>
        `).join("")}
      </div>
    </section>

    <section class="backup-note preference-note">
      <strong>Preferencia local</strong>
      <p>El tema y el color no se incluyen en las copias de Importar/Exportar. Los datos de tus archivadores permanecen independientes.</p>
    </section>
  `;

  app.querySelectorAll("[data-theme]").forEach(btn => btn.addEventListener("click", () => {
    settings.theme = btn.dataset.theme;
    saveSettings();
    personalizationView();
  }));

  app.querySelectorAll("[data-accent]").forEach(btn => btn.addEventListener("click", () => {
    settings.accent = btn.dataset.accent;
    saveSettings();
    personalizationView();
  }));
}

function transferView() {
  screenTitle.textContent = "Importar/Exportar";
  setActiveTab("");

  const counts = {
    locations: data.locations.length,
    zones: data.zones.length,
    containers: data.containers.length,
    items: data.containers.reduce((sum, container) => sum + (container.items?.length || 0), 0)
  };

  app.innerHTML = `
    <section class="detail-header transfer-header">
      <div class="detail-meta">
        <span class="pill">${countLabel(counts.locations, "ubicación", "ubicaciones")}</span>
        <span class="pill">${countLabel(counts.zones, "zona", "zonas")}</span>
        <span class="pill">${countLabel(counts.containers, "contenedor", "contenedores")}</span>
      </div>
      <h2>Copia de seguridad</h2>
      <p>Exporta los datos que estás consultando como copia de seguridad.</p>
    </section>

    <section class="transfer-grid">
      <article class="transfer-card">
        <div class="transfer-icon">${uiIcon("download")}</div>
        <div>
          <h3>Exportar</h3>
          <p>Guarda ubicaciones, zonas, contenedores e índices en un único archivo JSON.</p>
        </div>
        <button class="primary-button" data-export>Exportar JSON</button>
      </article>

      <article class="transfer-card">
        <div class="transfer-icon">${uiIcon("upload")}</div>
        <div>
          <h3>Importar</h3>
          <p>La restauración de copias estará disponible cuando se conecte la escritura remota.</p>
        </div>
        <p>La importación aún no está conectada a la sincronización remota.</p>
      </article>
    </section>

    <section class="backup-note">
      <strong>${countLabel(counts.items, "referencia", "referencias")} ${counts.items === 1 ? "indexada" : "indexadas"}</strong>
      <p>La copia incluye también toda la estructura de ubicaciones y zonas.</p>
    </section>
  `;

  app.querySelector("[data-export]")?.addEventListener("click", () => {
    exportBackup();
    showToast("Copia preparada");
  });


}

function notFound() {
  screenTitle.textContent = "No encontrado";
  app.innerHTML = `
    <div class="empty">
      <strong>Ese elemento no existe</strong>
      Comprueba la dirección o vuelve al inicio.
      <div class="actions">
        <button class="primary-button" data-home>Ir al inicio</button>
      </div>
    </div>
  `;
  app.querySelector("[data-home]")?.addEventListener("click", () => navigate("#home"));
}

function route() {
  if (loadState === "loading" || loadState === "denied" || loadState === "unavailable") return;
  const raw = location.hash.replace(/^#/, "") || "home";
  const [section, id] = raw.split("/");

  if (loadState !== "remote" && ["zones-edit", "new", "new-location", "edit", "move"].includes(section)) {
    screenTitle.textContent = "Edición no disponible";
    app.innerHTML = `<div class="empty"><strong>Edición no disponible todavía</strong>Esta acción aún no está conectada a la sincronización remota. No se ha guardado ningún cambio.<div class="actions"><button class="primary-button" data-home>Ir al inicio</button></div></div>`;
    app.querySelector("[data-home]")?.addEventListener("click", () => navigate("#home"));
    return;
  }
  if (section === "home") return homeView();
  if (section === "search") return searchView();
  if (section === "transfer") return transferView();
  if (section === "zones-edit") return zonesEditView();
  if (section === "personalization") return personalizationView();
  if (section === "location") return locationView(id);
  if (section === "zone") return zoneView(id);
  if (section === "new") return newContainerView(id);
  if (section === "new-location") return newLocationContainerView(id);
  if (section === "container") return containerView(id);
  if (section === "c") { const c = containerByUid(id); return c ? containerView(c.id) : notFound(); }
  if (section === "item") { const parts = raw.split("/"); return itemView(parts[1], parts[2]); }
  if (section === "edit") return editView(id);
  if (section === "move") return moveContainerView(id);
  return notFound();
}

document.querySelectorAll(".tab").forEach(btn => {
  btn.addEventListener("click", () => navigate(`#${btn.dataset.route}`));
});

const settingsBtn = document.querySelector("#settingsBtn");
const settingsMenu = document.querySelector("#settingsMenu");
settingsBtn.addEventListener("click", event => {
  event.stopPropagation();
  const open = settingsMenu.classList.toggle("is-open");
  settingsBtn.setAttribute("aria-expanded", String(open));
});
settingsMenu.querySelectorAll("[data-menu-route]").forEach(btn => btn.addEventListener("click", () => {
  settingsMenu.classList.remove("is-open");
  settingsBtn.setAttribute("aria-expanded", "false");
  navigate(`#${btn.dataset.menuRoute}`);
}));
document.addEventListener("click", event => {
  if (!settingsMenu.contains(event.target) && event.target !== settingsBtn) {
    settingsMenu.classList.remove("is-open");
    settingsBtn.setAttribute("aria-expanded", "false");
  }
});

window.addEventListener("hashchange", route);

let inventoryRequestPending = false;
async function startApp() {
  if (inventoryRequestPending) return;
  inventoryRequestPending = true;
  const status = document.querySelector("#loadStatus");
  loadState = "loading";
  status.hidden = true;
  app.innerHTML = `<div class="empty"><strong>Cargando inventario…</strong>Espera un momento.</div>`;
  const result = await loadInventory(fetch);
  inventoryRequestPending = false;
  data = result.data;
  loadState = result.state;
  structureRole = result.role ?? null;
  if (result.state === "remote") {
    status.hidden = true;
  } else if (result.state === "fallback") {
    status.hidden = false;
    status.textContent = "No se pudo conectar con el inventario. Se muestra la copia local de este dispositivo, que puede estar desactualizada. La edición está desactivada.";
  } else {
    status.hidden = false;
    status.textContent = result.state === "denied"
      ? ({ 401: "Tu sesión no está disponible. Vuelve a acceder para consultar el inventario.", 403: "No tienes acceso a este inventario.", 404: "No se ha encontrado el inventario." })[result.status]
      : "No se pudo comprobar el acceso al inventario. Comprueba la conexión y vuelve a intentarlo.";
    app.innerHTML = `<div class="empty"><strong>Inventario no disponible</strong><div class="actions"><button class="primary-button" type="button" data-retry-inventory>Volver a intentar</button><a class="primary-button" href="/reauth/">Volver a iniciar sesión</a></div></div>`;
    app.querySelector("[data-retry-inventory]")?.addEventListener("click", startApp);
    return;
  }
  route();
}
startApp();

const versionButton = document.querySelector("#appVersion");
const versionPanel = document.querySelector("#versionPanel");
function closeVersionPanel() {
  versionPanel.hidden = true;
  settingsBtn.focus();
}
versionButton.addEventListener("click", () => {
  document.querySelector("#versionText").textContent = versionButton.textContent;
  document.querySelector("#versionBuild").textContent = versionButton.dataset.build;
  settingsMenu.classList.remove("is-open");
  settingsBtn.setAttribute("aria-expanded", "false");
  versionPanel.hidden = false;
  document.querySelector("#versionTitle").focus();
});
document.querySelector("#closeVersion").addEventListener("click", closeVersionPanel);
versionPanel.addEventListener("keydown", event => {
  if (event.key === "Escape") closeVersionPanel();
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").then(registration => {
      const notice = () => { if (registration.waiting && navigator.serviceWorker.controller) document.querySelector("#updateStatus").hidden = false; };
      notice();
      registration.addEventListener("updatefound", () => {
        const worker = registration.installing;
        worker?.addEventListener("statechange", () => { if (worker.state === "installed") notice(); });
      });
    }).catch(() => {});
  });
}
