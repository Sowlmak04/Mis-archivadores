import { createRemoteJWKSet, jwtVerify } from "jose";

// Reuse jose's remote key set and its rotation-aware cache within this isolate.
let remoteKeySet;
let remoteTeamDomain;
function accessKeySet(teamDomain) {
  if (!remoteKeySet || remoteTeamDomain !== teamDomain) {
    remoteKeySet = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
    remoteTeamDomain = teamDomain;
  }
  return remoteKeySet;
}

export async function getCloudflareAccessIdentity(request, env, getKeySet = accessKeySet) {
  const { TEAM_DOMAIN, POLICY_AUD } = env;
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (typeof TEAM_DOMAIN !== "string" || !TEAM_DOMAIN ||
      typeof POLICY_AUD !== "string" || !POLICY_AUD || !token) return null;
  try {
    const domain = new URL(TEAM_DOMAIN);
    if (domain.protocol !== "https:" || domain.origin !== TEAM_DOMAIN ||
        domain.username || domain.password) return null;
    const { payload } = await jwtVerify(token, getKeySet(TEAM_DOMAIN), {
      issuer: TEAM_DOMAIN, audience: POLICY_AUD, algorithms: ["RS256"],
      requiredClaims: ["iss", "sub", "aud", "exp"]
    });
    if (typeof payload.sub !== "string" || !payload.sub.trim()) return null;
    return { provider: "cloudflare-access", issuer: payload.iss, subject: payload.sub };
  } catch {
    return null;
  }
}

const apiJson = (body, status = 200, extraHeaders = {}) =>
  Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    }
  });

const apiError = (status, code, message, headers) =>
  apiJson({ error: { code, message } }, status, headers);

// Identity must be supplied by a trusted adapter.
async function requireInventoryAccess(env, identity, inventoryId, permission) {
  if (!identity || ![identity.provider, identity.issuer, identity.subject].every(
    value => typeof value === "string" && value.length > 0
  )) return { error: apiError(401, "UNAUTHENTICATED", "Autenticación requerida.") };
  const user = await env.DB.prepare(`
    SELECT user_id FROM user_identities WHERE provider = ? AND issuer = ? AND subject = ?
  `).bind(identity.provider, identity.issuer, identity.subject).first();
  if (!user) return { error: apiError(403, "USER_NOT_REGISTERED", "Usuario no registrado.") };
  const membership = await env.DB.prepare(`
    SELECT role FROM inventory_memberships WHERE inventory_id = ? AND user_id = ?
  `).bind(inventoryId, user.user_id).first();
  return membershipAccess(user.user_id, inventoryId, permission, membership?.role);
}

function membershipAccess(userId, inventoryId, permission, role) {
  if (!role) return { error: apiError(404, "INVENTORY_NOT_FOUND", "El inventario no existe.") };
  const allowed = { viewer: ["read"], editor: ["read", "write"], owner: ["read", "write", "admin"] };
  if (!allowed[role]?.includes(permission)) return { error: apiError(403, "FORBIDDEN", "Permiso insuficiente.") };
  return { userId, inventoryId, role };
}

async function deleteStructure(request, env, url, kind, id, identity) {
  const validId = value => typeof value === "string" && value.length > 0 && value === value.trim() && !value.includes("/") && !value.includes("%");
  const ids = url.searchParams.getAll("inventory_id");
  if (!validId(id)) return apiError(400, "VALIDATION_ERROR", "Identificador inválido.");
  if (ids.length !== 1 || !validId(ids[0]) || url.searchParams.size !== 1) return apiError(400, "INVALID_INVENTORY_ID", "El inventario no es válido.");
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return apiError(415, "UNSUPPORTED_MEDIA_TYPE", "Se requiere Content-Type application/json.");
  let body;
  try { body = await request.json(); } catch { return apiError(400, "INVALID_BODY", "El body debe contener JSON válido."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "INVALID_BODY", "El body debe ser un objeto JSON.");
  const fields = kind === "location" ? ["expected_version"] : ["expected_version", "expected_containers"];
  const validVersion = value => Number.isSafeInteger(value) && value >= 1;
  if (fields.some(k => !Object.hasOwn(body, k)) || Object.keys(body).some(k => !fields.includes(k)) || !validVersion(body.expected_version) ||
      (kind === "zone" && (!Array.isArray(body.expected_containers) || body.expected_containers.some(c =>
        !c || typeof c !== "object" || Array.isArray(c) || Object.keys(c).length !== 2 || !/^C[0-9]{3,}$/.test(c.id) || !validVersion(c.version)) ||
        new Set(body.expected_containers.map(c => c.id)).size !== body.expected_containers.length))) {
    return apiError(400, "VALIDATION_ERROR", "Campos ausentes, inesperados o con valores inválidos.");
  }
  const inventoryId = ids[0];
  let access;
  try {
    access = await requireInventoryAccess(env, identity, inventoryId, "write");
    if (access.error) return access.error;
    const permission = "EXISTS (SELECT 1 FROM inventory_memberships WHERE inventory_id = ?1 AND user_id = ?2 AND role IN ('owner', 'editor'))";
    if (kind === "location") {
      const [authorization, deleted, current] = await env.DB.batch([
        env.DB.prepare("SELECT role FROM inventory_memberships WHERE inventory_id = ? AND user_id = ?").bind(inventoryId, access.userId),
        env.DB.prepare(`DELETE FROM locations WHERE inventory_id = ?1 AND id = ?3 AND version = ?4 AND ${permission}
          AND NOT EXISTS (SELECT 1 FROM zones WHERE location_id = locations.id)
          AND NOT EXISTS (SELECT 1 FROM containers WHERE location_id = locations.id) RETURNING id`)
          .bind(inventoryId, access.userId, id, body.expected_version),
        env.DB.prepare(`SELECT id, version, EXISTS(SELECT 1 FROM zones WHERE location_id = locations.id) AS has_zones,
          EXISTS(SELECT 1 FROM containers WHERE location_id = locations.id) AS has_containers
          FROM locations WHERE inventory_id = ?1 AND id = ?2`).bind(inventoryId, id)
      ]);
      if ([authorization, deleted, current].some(r => !r.success)) throw new Error("D1 batch failed");
      const effective = membershipAccess(access.userId, inventoryId, "write", authorization.results[0]?.role);
      if (effective.error) return effective.error;
      if (deleted.results.length === 1) return apiJson({ deleted: id });
      const row = current.results[0];
      if (!row) return apiError(404, "LOCATION_NOT_FOUND", "La ubicación no existe en ese inventario.");
      if (row.version !== body.expected_version) return apiError(409, "VERSION_CONFLICT", "La ubicación ha cambiado.");
      return apiError(409, "LOCATION_NOT_EMPTY", "La ubicación contiene zonas o contenedores.");
    }
    const list = JSON.stringify(body.expected_containers);
    const guard = `EXISTS (SELECT 1 FROM zones z JOIN locations l ON l.id = z.location_id
      WHERE z.id = ?3 AND z.version = ?4 AND l.inventory_id = ?1) AND ${permission}
      AND NOT EXISTS (SELECT 1 FROM containers c WHERE c.zone_id = ?3 AND NOT EXISTS
        (SELECT 1 FROM json_each(?5) e WHERE json_extract(e.value, '$.id') = c.id AND json_extract(e.value, '$.version') = c.version))
      AND NOT EXISTS (SELECT 1 FROM json_each(?5) e WHERE NOT EXISTS
        (SELECT 1 FROM containers c WHERE c.zone_id = ?3 AND c.id = json_extract(e.value, '$.id') AND c.version = json_extract(e.value, '$.version')))`;
    const results = await env.DB.batch([
      env.DB.prepare(`SELECT CASE WHEN ${guard} THEN 1 ELSE abs(-9223372036854775808) END`).bind(inventoryId, access.userId, id, body.expected_version, list),
      env.DB.prepare("UPDATE containers SET zone_id = NULL, version = version + 1, updated_at = ? WHERE zone_id = ? RETURNING id, version").bind(new Date().toISOString(), id),
      env.DB.prepare(`DELETE FROM zones WHERE id = ?3 AND version = ?4 AND ${permission}
        AND EXISTS (SELECT 1 FROM locations l WHERE l.id = zones.location_id AND l.inventory_id = ?1)
        AND NOT EXISTS (SELECT 1 FROM containers WHERE zone_id = zones.id) RETURNING id`)
        .bind(inventoryId, access.userId, id, body.expected_version),
      env.DB.prepare("SELECT CASE WHEN changes() = 1 THEN 1 ELSE abs(-9223372036854775808) END")
    ]);
    if (results.some(r => !r.success) || results[2].results.length !== 1) throw new Error("D1 batch failed");
    return apiJson({ deleted: id, moved_containers: results[1].results });
  } catch (error) {
    const message = String(error?.cause?.message || error?.message || "");
    // The failed batch has already rolled back. Recheck access before any scoped diagnostics.
    if (kind === "zone" && access && /integer overflow/i.test(message)) {
      try {
        const effective = await requireInventoryAccess(env, identity, inventoryId, "write");
        if (effective.error) return effective.error;
        const row = await env.DB.prepare(`SELECT z.version FROM zones z JOIN locations l ON l.id = z.location_id
          WHERE z.id = ? AND l.inventory_id = ?`).bind(id, inventoryId).first();
        if (!row) return apiError(404, "ZONE_NOT_FOUND", "La zona no existe en ese inventario.");
        if (row.version !== body.expected_version) return apiError(409, "VERSION_CONFLICT", "La zona ha cambiado.");
        return apiError(409, "CONTAINERS_CONFLICT", "Los contenedores de la zona han cambiado; recarga el inventario.");
      } catch { return apiError(500, "INTERNAL_ERROR", "No se pudo eliminar la zona."); }
    }
    if (/(?:UNIQUE|PRIMARY KEY|FOREIGN KEY|CHECK|NOT NULL) constraint failed/i.test(message)) return apiError(409, "STRUCTURE_CONFLICT", "Conflicto de integridad.");
    return apiError(500, "INTERNAL_ERROR", "No se pudo eliminar el recurso.");
  }
}

async function writeStructure(request, env, url, kind, id, identity) {
  const creating = id === null;
  const method = creating ? "POST" : "PATCH";
  if (request.method !== method) return apiError(405, "METHOD_NOT_ALLOWED", `Solo se permite el método ${method}.`, { Allow: method });
  const validId = value => typeof value === "string" && value.length > 0 && value === value.trim() && !value.includes("/") && !value.includes("%");
  if (!creating && !validId(id)) return apiError(400, "VALIDATION_ERROR", "Identificador inválido.");
  const inventoryIds = url.searchParams.getAll("inventory_id");
  if (creating ? inventoryIds.length !== 0 : inventoryIds.length !== 1 || !validId(inventoryIds[0])) {
    return apiError(400, "INVALID_INVENTORY_ID", "El inventario no es válido.");
  }
  if (url.searchParams.size !== (creating ? 0 : 1)) return apiError(400, "VALIDATION_ERROR", "Parámetros inesperados.");
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return apiError(415, "UNSUPPORTED_MEDIA_TYPE", "Se requiere Content-Type application/json.");
  }
  let body;
  try { body = await request.json(); } catch { return apiError(400, "INVALID_BODY", "El body debe contener JSON válido."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "INVALID_BODY", "El body debe ser un objeto JSON.");
  const fields = creating ? (kind === "zone" ? ["inventory_id", "location_id", "name"] : ["inventory_id", "name"]) : ["expected_version", "name"];
  if (fields.some(k => !Object.hasOwn(body, k)) || Object.keys(body).some(k => !fields.includes(k)) ||
      typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 60 ||
      (creating && (!validId(body.inventory_id) || (kind === "zone" && !validId(body.location_id)))) ||
      (!creating && (!Number.isSafeInteger(body.expected_version) || body.expected_version < 1))) {
    return apiError(400, "VALIDATION_ERROR", "Campos ausentes, inesperados o con valores inválidos.");
  }
  const inventoryId = creating ? body.inventory_id : inventoryIds[0];
  const table = kind === "location" ? "locations" : "zones";
  const columns = kind === "location" ? "id, inventory_id, name, created_at, updated_at, version" : "id, location_id, name, created_at, updated_at, version";
  const scope = kind === "location" ? `${table}.inventory_id = ?1` : `EXISTS (SELECT 1 FROM locations l WHERE l.id = ${table}.location_id AND l.inventory_id = ?1)`;
  try {
    const access = await requireInventoryAccess(env, identity, inventoryId, "write");
    if (access.error) return access.error;
    const timestamp = new Date().toISOString();
    const rowId = creating ? crypto.randomUUID() : id;
    const permission = "EXISTS (SELECT 1 FROM inventory_memberships WHERE inventory_id = ?1 AND user_id = ?2 AND role IN ('owner', 'editor'))";
    const mutation = creating
      ? env.DB.prepare(kind === "location" ? `INSERT INTO locations (id, inventory_id, name, created_at, updated_at)
          SELECT ?3, ?1, ?4, ?5, ?5 WHERE EXISTS (SELECT 1 FROM inventories WHERE id = ?1) AND ${permission} RETURNING ${columns}`
        : `INSERT INTO zones (id, location_id, name, created_at, updated_at)
          SELECT ?3, ?6, ?4, ?5, ?5 WHERE EXISTS (SELECT 1 FROM locations WHERE id = ?6 AND inventory_id = ?1) AND ${permission} RETURNING ${columns}`)
        .bind(...(kind === "location" ? [inventoryId, access.userId, rowId, body.name.trim(), timestamp] : [inventoryId, access.userId, rowId, body.name.trim(), timestamp, body.location_id]))
      : env.DB.prepare(`UPDATE ${table} SET name = ?4, updated_at = ?5, version = version + 1
          WHERE ${scope} AND id = ?3 AND version = ?6 AND ${permission} RETURNING ${columns}`)
        .bind(inventoryId, access.userId, rowId, body.name.trim(), timestamp, body.expected_version);
    const [authorization, parent, changed, current] = await env.DB.batch([
      env.DB.prepare("SELECT role FROM inventory_memberships WHERE inventory_id = ? AND user_id = ?").bind(inventoryId, access.userId),
      env.DB.prepare(kind === "zone" && creating ? "SELECT id FROM locations WHERE id = ? AND inventory_id = ?" : "SELECT id FROM inventories WHERE id = ?")
        .bind(...(kind === "zone" && creating ? [body.location_id, inventoryId] : [inventoryId])),
      mutation,
      env.DB.prepare(`SELECT ${columns} FROM ${table} WHERE ${scope} AND id = ?2`).bind(inventoryId, rowId)
    ]);
    if ([authorization, parent, changed, current].some(result => !result.success)) throw new Error("D1 batch failed");
    const effective = membershipAccess(access.userId, inventoryId, "write", authorization.results[0]?.role);
    if (effective.error) return effective.error;
    if (!parent.results.length) return apiError(404, kind === "zone" && creating ? "LOCATION_NOT_FOUND" : "INVENTORY_NOT_FOUND", "No se encontró el recurso.");
    if (changed.results.length === 1) return apiJson({ [kind]: changed.results[0] }, creating ? 201 : 200);
    if (!creating && !current.results.length) return apiError(404, kind === "location" ? "LOCATION_NOT_FOUND" : "ZONE_NOT_FOUND", "No se encontró el recurso.");
    if (!creating) return apiJson({ error: { code: "VERSION_CONFLICT", message: "El recurso ha cambiado desde que lo leíste." }, [`current_${kind}`]: current.results[0] }, 409);
    throw new Error("Unexpected insertion result");
  } catch (error) {
    const message = String(error?.cause?.message || error?.message || "");
    if (/(?:UNIQUE|PRIMARY KEY|FOREIGN KEY|CHECK|NOT NULL) constraint failed/.test(message)) return apiError(409, "STRUCTURE_CONFLICT", "Conflicto de integridad.");
    return apiError(500, "INTERNAL_ERROR", "No se pudo guardar el recurso.");
  }
}

async function createContainer(request, env, identity) {
  if (request.method !== "POST") {
    return apiError(405, "METHOD_NOT_ALLOWED", "Solo se permite el método POST.", { Allow: "POST" });
  }
  const mediaType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return apiError(415, "UNSUPPORTED_MEDIA_TYPE", "Se requiere Content-Type application/json.");
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "INVALID_BODY", "El body debe contener JSON válido.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return apiError(400, "INVALID_BODY", "El body debe ser un objeto JSON.");
  }

  const fields = ["inventory_id", "uid", "location_id", "zone_id", "name", "type", "note"];
  const validIdentifier = value =>
    typeof value === "string" && value.length > 0 && value === value.trim();
  if (
    Object.keys(body).some(key => !fields.includes(key)) ||
    fields.some(key => !Object.hasOwn(body, key)) ||
    ![body.inventory_id, body.uid, body.location_id].every(validIdentifier) ||
    (body.zone_id !== null && !validIdentifier(body.zone_id)) ||
    typeof body.name !== "string" || !body.name.trim() ||
    typeof body.type !== "string" || typeof body.note !== "string"
  ) {
    return apiError(400, "VALIDATION_ERROR", "Campos ausentes, inesperados o con valores inválidos.");
  }

  try {
    const access = await requireInventoryAccess(env, identity, body.inventory_id, "write");
    if (access.error) return access.error;
    const timestamp = new Date().toISOString();
    const identifiers = [body.inventory_id, body.location_id, body.zone_id, body.uid];
    // The guarded INSERT repeats validation inside the same D1 transaction.
    // Neither number nor the generated id is supplied by the Worker.
    const [authorization, validation, insertion] = await env.DB.batch([
      env.DB.prepare("SELECT role FROM inventory_memberships WHERE inventory_id = ? AND user_id = ?").bind(body.inventory_id, access.userId),
      env.DB.prepare(`
        SELECT
          EXISTS(SELECT 1 FROM inventories WHERE id = ?1) AS inventory_exists,
          EXISTS(SELECT 1 FROM locations WHERE id = ?2 AND inventory_id = ?1) AS location_valid,
          (?3 IS NULL OR EXISTS(
            SELECT 1 FROM zones WHERE id = ?3 AND location_id = ?2
          )) AS zone_valid,
          EXISTS(SELECT 1 FROM containers WHERE uid = ?4) AS uid_exists
      `).bind(...identifiers),
      env.DB.prepare(`
        INSERT INTO containers (
          uid, location_id, zone_id, name, type, note, created_at, updated_at
        )
        SELECT ?4, ?2, ?3, ?5, ?6, ?7, ?8, ?8
        WHERE EXISTS (
          SELECT 1 FROM inventories AS i
          JOIN locations AS l ON l.inventory_id = i.id
          WHERE i.id = ?1 AND l.id = ?2
        )
        AND (?3 IS NULL OR EXISTS (
          SELECT 1 FROM zones WHERE id = ?3 AND location_id = ?2
        ))
        AND NOT EXISTS (SELECT 1 FROM containers WHERE uid = ?4)
        AND EXISTS (SELECT 1 FROM inventory_memberships WHERE inventory_id = ?1
          AND user_id = ?9 AND role IN ('owner', 'editor'))
        RETURNING number, id, uid, location_id, zone_id,
                  name, type, note, created_at, updated_at, version
      `).bind(...identifiers, body.name.trim(), body.type, body.note, timestamp, access.userId)
    ]);

    if (!authorization.success || !validation.success || !insertion.success || validation.results.length !== 1) {
      throw new Error("Unexpected D1 batch result");
    }
    const effective = membershipAccess(access.userId, body.inventory_id, "write", authorization.results[0]?.role);
    if (effective.error) return effective.error;
    const checks = validation.results[0];
    if (!checks.inventory_exists) {
      return apiError(404, "INVENTORY_NOT_FOUND", "El inventario no existe.");
    }
    if (!checks.location_valid) {
      return apiError(404, "LOCATION_NOT_FOUND", "La ubicación no existe en ese inventario.");
    }
    if (!checks.zone_valid) {
      return apiError(422, "INVALID_ZONE", "La zona no existe en esa ubicación.");
    }
    if (checks.uid_exists) {
      return apiError(409, "UID_ALREADY_EXISTS", "Ya existe un contenedor con ese UID.");
    }
    if (insertion.results.length !== 1) {
      throw new Error("Unexpected D1 insertion result");
    }
    return apiJson({ container: insertion.results[0] }, 201);
  } catch (error) {
    // Only recognized integrity failures are conflicts; never expose SQL details.
    const message = String(error?.cause?.message || error?.message || "");
    if (/UNIQUE constraint failed: containers\.uid(?:\s|:|$)/.test(message)) {
      return apiError(409, "UID_ALREADY_EXISTS", "Ya existe un contenedor con ese UID.");
    }
    if (/(?:UNIQUE|PRIMARY KEY|FOREIGN KEY|CHECK|NOT NULL) constraint failed/.test(message)) {
      return apiError(409, "CONTAINER_CONFLICT", "No se pudo crear el contenedor por un conflicto de integridad.");
    }
    return apiError(500, "INTERNAL_ERROR", "No se pudo crear el contenedor.");
  }
}

async function patchContainer(request, env, url, id, identity) {
  if (request.method !== "PATCH") {
    return apiError(405, "METHOD_NOT_ALLOWED", "Solo se permite el método PATCH.", { Allow: "PATCH" });
  }
  if (!/^C[0-9]{3,}$/.test(id)) {
    return apiError(400, "INVALID_CONTAINER_ID", "El identificador del contenedor no es válido.");
  }
  const inventoryIds = url.searchParams.getAll("inventory_id");
  if (inventoryIds.length !== 1 || !inventoryIds[0] || inventoryIds[0] !== inventoryIds[0].trim()) {
    return apiError(400, "INVALID_INVENTORY_ID", "Se requiere exactamente un inventory_id válido.");
  }
  const mediaType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return apiError(415, "UNSUPPORTED_MEDIA_TYPE", "Se requiere Content-Type application/json.");
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "INVALID_BODY", "El body debe contener JSON válido.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return apiError(400, "INVALID_BODY", "El body debe ser un objeto JSON.");
  }
  // SQL identifiers come exclusively from this fixed allowlist.
  const editable = ["name", "type", "note"];
  const fields = editable.filter(field => Object.hasOwn(body, field));
  if (
    Object.keys(body).some(field => !["expected_version", ...editable].includes(field)) ||
    !Number.isSafeInteger(body.expected_version) || body.expected_version < 1 ||
    fields.length === 0 || fields.some(field => typeof body[field] !== "string") ||
    (Object.hasOwn(body, "name") && !body.name.trim())
  ) {
    return apiError(400, "VALIDATION_ERROR", "Campos ausentes, inesperados o con valores inválidos.");
  }
  const inventoryId = inventoryIds[0];
  try {
    const access = await requireInventoryAccess(env, identity, inventoryId, "write");
    if (access.error) return access.error;
    const values = fields.map(field => field === "name" ? body[field].trim() : body[field]);
    const columns = "number, id, uid, location_id, zone_id, name, type, note, created_at, updated_at, version";
    // D1 batch is transactional: the conditional UPDATE decides success, and
    // the following scoped read supplies a consistent current row on conflict.
    const [authorization, inventory, update, current] = await env.DB.batch([
      env.DB.prepare("SELECT role FROM inventory_memberships WHERE inventory_id = ? AND user_id = ?").bind(inventoryId, access.userId),
      env.DB.prepare("SELECT id FROM inventories WHERE id = ?").bind(inventoryId),
      env.DB.prepare(`
        UPDATE containers
        SET ${fields.map(field => `${field} = ?`).join(", ")},
            updated_at = ?, version = version + 1
        WHERE id = ? AND version = ?
          AND EXISTS (
            SELECT 1 FROM locations
            WHERE locations.id = containers.location_id
              AND locations.inventory_id = ?
          )
          AND EXISTS (SELECT 1 FROM inventory_memberships WHERE inventory_id = ?
            AND user_id = ? AND role IN ('owner', 'editor'))
        RETURNING ${columns}
      `).bind(...values, new Date().toISOString(), id, body.expected_version, inventoryId, inventoryId, access.userId),
      env.DB.prepare(`
        SELECT ${columns} FROM containers
        WHERE id = ? AND EXISTS (
          SELECT 1 FROM locations
          WHERE locations.id = containers.location_id AND locations.inventory_id = ?
        )
      `).bind(id, inventoryId)
    ]);
    if ([authorization, inventory, update, current].some(result => !result.success)) {
      throw new Error("Unexpected D1 batch result");
    }
    const effective = membershipAccess(access.userId, inventoryId, "write", authorization.results[0]?.role);
    if (effective.error) return effective.error;
    if (!inventory.results.length) {
      return apiError(404, "INVENTORY_NOT_FOUND", "El inventario no existe.");
    }
    if (update.results.length === 1) {
      return apiJson({ container: update.results[0] });
    }
    if (!current.results.length) {
      return apiError(404, "CONTAINER_NOT_FOUND", "El contenedor no existe en ese inventario.");
    }
    return apiJson({
      error: { code: "VERSION_CONFLICT", message: "El contenedor ha cambiado desde que lo leíste." },
      current_container: current.results[0]
    }, 409);
  } catch (error) {
    const message = String(error?.cause?.message || error?.message || "");
    if (/(?:UNIQUE|PRIMARY KEY|FOREIGN KEY|CHECK|NOT NULL) constraint failed/.test(message)) {
      return apiError(409, "CONTAINER_CONFLICT", "No se pudo actualizar el contenedor por un conflicto de integridad.");
    }
    return apiError(500, "INTERNAL_ERROR", "No se pudo actualizar el contenedor.");
  }
}

async function moveContainer(request, env, url, id, identity) {
  if (request.method !== "PATCH") {
    return apiError(405, "METHOD_NOT_ALLOWED", "Solo se permite el método PATCH.", { Allow: "PATCH" });
  }
  if (!/^C[0-9]{3,}$/.test(id)) {
    return apiError(400, "INVALID_CONTAINER_ID", "El identificador del contenedor no es válido.");
  }
  const inventoryIds = url.searchParams.getAll("inventory_id");
  if (inventoryIds.length !== 1 || !inventoryIds[0] || inventoryIds[0] !== inventoryIds[0].trim()) {
    return apiError(400, "INVALID_INVENTORY_ID", "Se requiere exactamente un inventory_id válido.");
  }
  const mediaType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return apiError(415, "UNSUPPORTED_MEDIA_TYPE", "Se requiere Content-Type application/json.");
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "INVALID_BODY", "El body debe contener JSON válido.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return apiError(400, "INVALID_BODY", "El body debe ser un objeto JSON.");
  }
  const fields = ["expected_version", "location_id", "zone_id"];
  const validId = value => typeof value === "string" && value.length > 0 && value === value.trim();
  if (Object.keys(body).some(key => !fields.includes(key)) ||
      fields.some(key => !Object.hasOwn(body, key)) ||
      !Number.isSafeInteger(body.expected_version) || body.expected_version < 1 ||
      !validId(body.location_id) || (body.zone_id !== null && !validId(body.zone_id))) {
    return apiError(400, "VALIDATION_ERROR", "Campos ausentes, inesperados o con valores inválidos.");
  }
  const inventoryId = inventoryIds[0];
  const columns = "number, id, uid, location_id, zone_id, name, type, note, created_at, updated_at, version";
  try {
    const access = await requireInventoryAccess(env, identity, inventoryId, "write");
    if (access.error) return access.error;
    // D1 executes the checks, guarded update and scoped conflict read atomically.
    const [authorization, validation, update, current] = await env.DB.batch([
      env.DB.prepare("SELECT role FROM inventory_memberships WHERE inventory_id = ? AND user_id = ?").bind(inventoryId, access.userId),
      env.DB.prepare(`
        SELECT EXISTS(SELECT 1 FROM inventories WHERE id = ?1) AS inventory_exists,
          EXISTS(SELECT 1 FROM locations WHERE id = ?2 AND inventory_id = ?1) AS location_valid,
          EXISTS(SELECT 1 FROM zones AS z JOIN locations AS l ON l.id = z.location_id
            WHERE z.id = ?3 AND l.inventory_id = ?1) AS zone_exists,
          EXISTS(SELECT 1 FROM zones WHERE id = ?3 AND location_id = ?2) AS zone_valid
      `).bind(inventoryId, body.location_id, body.zone_id),
      env.DB.prepare(`
        UPDATE containers
        SET location_id = ?1, zone_id = ?2, updated_at = ?3, version = version + 1
        WHERE id = ?4 AND version = ?5
          AND EXISTS (SELECT 1 FROM locations WHERE id = containers.location_id AND inventory_id = ?6)
          AND EXISTS (SELECT 1 FROM locations WHERE id = ?1 AND inventory_id = ?6)
          AND (?2 IS NULL OR EXISTS (SELECT 1 FROM zones WHERE id = ?2 AND location_id = ?1))
          AND EXISTS (SELECT 1 FROM inventory_memberships WHERE inventory_id = ?6
            AND user_id = ?7 AND role IN ('owner', 'editor'))
        RETURNING ${columns}
      `).bind(body.location_id, body.zone_id, new Date().toISOString(), id, body.expected_version, inventoryId, access.userId),
      env.DB.prepare(`
        SELECT ${columns} FROM containers WHERE id = ? AND EXISTS (
          SELECT 1 FROM locations WHERE id = containers.location_id AND inventory_id = ?
        )
      `).bind(id, inventoryId)
    ]);
    if ([authorization, validation, update, current].some(result => !result.success) || validation.results.length !== 1) {
      throw new Error("Unexpected D1 batch result");
    }
    const effective = membershipAccess(access.userId, inventoryId, "write", authorization.results[0]?.role);
    if (effective.error) return effective.error;
    const checks = validation.results[0];
    if (!checks.inventory_exists) return apiError(404, "INVENTORY_NOT_FOUND", "El inventario no existe.");
    if (!current.results.length) return apiError(404, "CONTAINER_NOT_FOUND", "El contenedor no existe en ese inventario.");
    if (!checks.location_valid) return apiError(404, "LOCATION_NOT_FOUND", "La ubicación no existe en ese inventario.");
    if (body.zone_id !== null && !checks.zone_exists) return apiError(404, "ZONE_NOT_FOUND", "La zona no existe.");
    if (body.zone_id !== null && !checks.zone_valid) return apiError(400, "ZONE_LOCATION_MISMATCH", "La zona no pertenece a la ubicación.");
    if (update.results.length === 1) return apiJson({ container: update.results[0] });
    return apiJson({
      error: { code: "VERSION_CONFLICT", message: "El contenedor ha cambiado desde que lo leíste." },
      current_container: current.results[0]
    }, 409);
  } catch (error) {
    const message = String(error?.cause?.message || error?.message || "");
    if (/(?:UNIQUE|PRIMARY KEY|FOREIGN KEY|CHECK|NOT NULL) constraint failed/.test(message)) {
      return apiError(409, "CONTAINER_CONFLICT", "No se pudo mover el contenedor por un conflicto de integridad.");
    }
    return apiError(500, "INTERNAL_ERROR", "No se pudo mover el contenedor.");
  }
}

async function writeItem(request, env, url, containerId, itemId, identity) {
  const creating = itemId === null;
  const allowed = creating ? ["POST"] : ["PATCH", "DELETE"];
  if (!allowed.includes(request.method)) return apiError(405, "METHOD_NOT_ALLOWED", "Metodo no permitido.", { Allow: allowed.join(", ") });
  if (!/^C[0-9]{3,}$/.test(containerId) || (!creating && (!itemId || itemId !== itemId.trim() || itemId.includes("/") || itemId.includes("%"))))
    return apiError(400, "INVALID_ID", "Identificador no valido.");
  const ids = url.searchParams.getAll("inventory_id");
  if (ids.length !== 1 || !ids[0] || ids[0] !== ids[0].trim()) return apiError(400, "INVALID_INVENTORY_ID", "Se requiere exactamente un inventory_id valido.");
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return apiError(415, "UNSUPPORTED_MEDIA_TYPE", "Se requiere Content-Type application/json.");
  let body;
  try { body = await request.json(); } catch { return apiError(400, "INVALID_BODY", "El body debe contener JSON valido."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "INVALID_BODY", "El body debe ser un objeto JSON.");
  const fields = creating ? ["name", "note"] : request.method === "PATCH" ? ["expected_version", "name", "note"] : ["expected_version"];
  const editable = ["name", "note"].filter(key => Object.hasOwn(body, key));
  if (Object.keys(body).some(key => !fields.includes(key)) ||
      (creating && (!Object.hasOwn(body, "name") || !Object.hasOwn(body, "note"))) ||
      (!creating && (!Number.isSafeInteger(body.expected_version) || body.expected_version < 1)) ||
      (request.method === "PATCH" && !editable.length) ||
      editable.some(key => typeof body[key] !== "string") ||
      (Object.hasOwn(body, "name") && !body.name.trim()))
    return apiError(400, "VALIDATION_ERROR", "Campos ausentes, inesperados o con valores invalidos.");
  const inventoryId = ids[0];
  const columns = "id, container_id, name, note, position, created_at, updated_at, version";
  try {
    const access = await requireInventoryAccess(env, identity, inventoryId, "write");
    if (access.error) return access.error;
    const scope = `EXISTS (SELECT 1 FROM containers c JOIN locations l ON l.id = c.location_id
      WHERE c.id = ?1 AND l.inventory_id = ?2)`;
    const permission = `EXISTS (SELECT 1 FROM inventory_memberships WHERE inventory_id = ?2 AND user_id = ?3 AND role IN ('owner', 'editor'))`;
    let mutation;
    if (creating) {
      mutation = env.DB.prepare(`INSERT INTO items (id, container_id, name, note, position, created_at, updated_at)
        SELECT ?4, ?1, ?5, ?6, COALESCE((SELECT MAX(position) + 1 FROM items WHERE container_id = ?1), 0), ?7, ?7
        WHERE ${scope} AND ${permission} RETURNING ${columns}`)
        .bind(containerId, inventoryId, access.userId, crypto.randomUUID(), body.name.trim(), body.note, new Date().toISOString());
    } else if (request.method === "PATCH") {
      const assignments = editable.map((key, index) => `${key} = ?${index + 7}`).join(", ");
      mutation = env.DB.prepare(`UPDATE items SET ${assignments}, updated_at = ?6, version = version + 1
        WHERE container_id = ?1 AND id = ?4 AND version = ?5 AND ${scope} AND ${permission} RETURNING ${columns}`)
        .bind(containerId, inventoryId, access.userId, itemId, body.expected_version, new Date().toISOString(), ...editable.map(key => key === "name" ? body[key].trim() : body[key]));
    } else {
      mutation = env.DB.prepare(`DELETE FROM items WHERE container_id = ?1 AND id = ?4 AND version = ?5
        AND ${scope} AND ${permission}
        AND NOT EXISTS (SELECT 1 FROM item_photos WHERE item_id = items.id) RETURNING ${columns}`)
        .bind(containerId, inventoryId, access.userId, itemId, body.expected_version);
    }
    const [authorization, container, result, current, photos] = await env.DB.batch([
      env.DB.prepare("SELECT role FROM inventory_memberships WHERE inventory_id = ? AND user_id = ?").bind(inventoryId, access.userId),
      env.DB.prepare(`SELECT c.id FROM containers c JOIN locations l ON l.id = c.location_id WHERE c.id = ? AND l.inventory_id = ?`).bind(containerId, inventoryId),
      mutation,
      env.DB.prepare(`SELECT ${columns} FROM items WHERE container_id = ? AND id = ? AND EXISTS
        (SELECT 1 FROM containers c JOIN locations l ON l.id = c.location_id WHERE c.id = items.container_id AND l.inventory_id = ?)`)
        .bind(containerId, itemId, inventoryId),
      ...(request.method === "DELETE" ? [env.DB.prepare("SELECT 1 FROM item_photos WHERE item_id = ? LIMIT 1").bind(itemId)] : [])
    ]);
    if ([authorization, container, result, current, ...(photos ? [photos] : [])].some(r => !r.success)) throw new Error("D1 batch failed");
    const effective = membershipAccess(access.userId, inventoryId, "write", authorization.results[0]?.role);
    if (effective.error) return effective.error;
    if (!container.results.length) return apiError(404, "CONTAINER_NOT_FOUND", "El contenedor no existe en ese inventario.");
    if (result.results.length === 1) return apiJson({ item: result.results[0] }, creating ? 201 : 200);
    if (!creating && !current.results.length) return apiError(404, "ITEM_NOT_FOUND", "El elemento no existe en ese contenedor.");
    if (request.method === "DELETE" && current.results[0].version === body.expected_version && photos.results.length)
      return apiError(409, "ITEM_HAS_PHOTOS", "No se puede eliminar el elemento porque tiene fotografias asociadas.");
    if (!creating) return apiJson({ error: { code: "VERSION_CONFLICT", message: "El elemento ha cambiado desde que lo leiste." }, current_item: current.results[0] }, 409);
    throw new Error("Unexpected D1 result");
  } catch (error) {
    const message = String(error?.cause?.message || error?.message || "");
    if (/(?:UNIQUE|PRIMARY KEY|FOREIGN KEY|CHECK|NOT NULL) constraint failed/.test(message))
      return apiError(409, "ITEM_CONFLICT", "No se pudo guardar el elemento por un conflicto de integridad.");
    return apiError(500, "INTERNAL_ERROR", "No se pudo guardar el elemento.");
  }
}

export function createWorker(getAuthenticatedIdentity = async () => null) {
  return {
  async fetch(request, env) {
    const url = new URL(request.url);
    let identity = null;
    if (url.pathname === "/api/data" || url.pathname === "/api/containers" || url.pathname.startsWith("/api/containers/") || /^\/api\/(locations|zones)(?:\/|$)/.test(url.pathname)) {
      try {
        identity = await getAuthenticatedIdentity(request, env);
      } catch {
        return apiError(401, "UNAUTHENTICATED", "Autenticación requerida.");
      }
      if (!identity) return apiError(401, "UNAUTHENTICATED", "Autenticación requerida.");
    }

    const structureRoute = url.pathname.match(/^\/api\/(locations|zones)(?:\/([^/]*))?$/);
    if (structureRoute) {
      const kind = structureRoute[1] === "locations" ? "location" : "zone";
      const id = structureRoute[2] ?? null;
      if (request.method === "DELETE" && id !== null) return deleteStructure(request, env, url, kind, id, identity);
      return writeStructure(request, env, url, kind, id, identity);
    }

    const itemRoute = url.pathname.match(/^\/api\/containers\/([^/]+)\/items(?:\/([^/]+))?$/);
    if (itemRoute) return writeItem(request, env, url, itemRoute[1], itemRoute[2] ?? null, identity);

    if (url.pathname.startsWith("/api/containers/") && url.pathname.endsWith("/move")) {
      return moveContainer(request, env, url, url.pathname.slice("/api/containers/".length, -"/move".length), identity);
    }

    if (url.pathname.startsWith("/api/containers/")) {
      return patchContainer(request, env, url, url.pathname.slice("/api/containers/".length), identity);
    }

    if (url.pathname === "/api/containers") {
      return createContainer(request, env, identity);
    }

    if (url.pathname === "/api/health") {
      return apiJson({
        ok: true,
        service: "mis-archivadores",
        timestamp: new Date().toISOString()
      });
    }

    if (request.method === "GET" && url.pathname === "/api/db-health") {
      try {
        await env.DB.prepare("SELECT 1 AS value").first();

        return apiJson(
          { ok: true, database: "D1" },
          200
        );
      } catch {
        return apiJson(
          { ok: false, error: "No se pudo comprobar la conexión con D1." },
          503
        );
      }
    }

    if (url.pathname === "/api/data") {
      const json = apiJson;

      if (request.method !== "GET") {
        return json(
          {
            error: {
              code: "METHOD_NOT_ALLOWED",
              message: "Solo se permite el método GET."
            }
          },
          405,
          { Allow: "GET" }
        );
      }

      const inventoryIds = url.searchParams.getAll("inventory_id");

      if (inventoryIds.length === 0) {
        return json(
          {
            error: {
              code: "INVENTORY_ID_REQUIRED",
              message: "El parámetro inventory_id es obligatorio."
            }
          },
          400
        );
      }

      if (
        inventoryIds.length !== 1 ||
        inventoryIds[0].trim().length === 0
      ) {
        return json(
          {
            error: {
              code: "INVALID_INVENTORY_ID",
              message:
                "El parámetro inventory_id debe aparecer exactamente una vez y no estar vacío."
            }
          },
          400
        );
      }

      const inventoryId = inventoryIds[0];

      try {
        const access = await requireInventoryAccess(env, identity, inventoryId, "read");
        if (access.error) return access.error;
        const inventory = await env.DB.prepare(`
          SELECT id, name, created_at, updated_at
          FROM inventories
          WHERE id = ?1
        `).bind(inventoryId).first();

        if (!inventory) {
          return json(
            {
              error: {
                code: "INVENTORY_NOT_FOUND",
                message: "El inventario no existe."
              }
            },
            404
          );
        }

        const queries = [
          `
            SELECT id, inventory_id, name, created_at, updated_at, version
            FROM locations
            WHERE inventory_id = ?1
          `,
          `
            SELECT
              z.id, z.location_id, z.name, z.created_at, z.updated_at, z.version
            FROM zones AS z
            JOIN locations AS l ON l.id = z.location_id
            WHERE l.inventory_id = ?1
          `,
          `
            SELECT
              c.number, c.id, c.uid, c.location_id, c.zone_id,
              c.name, c.type, c.note, c.created_at, c.updated_at, c.version
            FROM containers AS c
            JOIN locations AS l ON l.id = c.location_id
            WHERE l.inventory_id = ?1
            ORDER BY c.number
          `,
          `
            SELECT
              i.id, i.container_id, i.name, i.note,
              i.position, i.created_at, i.updated_at, i.version
            FROM items AS i
            JOIN containers AS c ON c.id = i.container_id
            JOIN locations AS l ON l.id = c.location_id
            WHERE l.inventory_id = ?1
            ORDER BY i.container_id, i.position, i.id
          `,
          `
            SELECT
              p.id, p.item_id, p.object_key, p.position,
              p.mime_type, p.size_bytes, p.width, p.height,
              p.created_at
            FROM item_photos AS p
            JOIN items AS i ON i.id = p.item_id
            JOIN containers AS c ON c.id = i.container_id
            JOIN locations AS l ON l.id = c.location_id
            WHERE l.inventory_id = ?1
            ORDER BY p.item_id, p.position, p.id
          `
        ];

        const results = await env.DB.batch(
          queries.map(sql => env.DB.prepare(sql).bind(inventoryId))
        );

        if (results.some(result => !result.success)) {
          throw new Error("D1 read failed");
        }

        const [
          locationsResult,
          zonesResult,
          containersResult,
          itemsResult,
          photosResult
        ] = results;

        const collator = new Intl.Collator("es");
        const compareByName = (a, b) =>
          collator.compare(a.name, b.name) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

        return json({
          inventory,
          locations: locationsResult.results.sort(compareByName),
          zones: zonesResult.results.sort(compareByName),
          containers: containersResult.results,
          items: itemsResult.results,
          item_photos: photosResult.results
        });
      } catch {
        return json(
          {
            error: {
              code: "INTERNAL_ERROR",
              message: "No se pudieron obtener los datos del inventario."
            }
          },
          500
        );
      }
    }

    return env.ASSETS.fetch(request);
  }
  };
}

export default createWorker(getCloudflareAccessIdentity);
