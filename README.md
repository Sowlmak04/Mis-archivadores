# Mis Archivadores — v0.11.4

PWA personal para localizar objetos guardados en casa mediante una estructura sencilla y configurable. El objetivo es poder saber rápidamente **qué hay guardado y dónde está**, con preparación para sincronización entre dispositivos, fotografías y acceso mediante NFC.

## Estado actual

La aplicación funciona actualmente de forma local en el dispositivo y está preparada para iniciar la migración a Cloudflare.

La estructura física es:

`Ubicación → Zona opcional → Contenedor → Elemento`

- Una ubicación puede tener zonas, contenedores directos o ambas cosas.
- Los contenedores pueden moverse entre ubicaciones y zonas sin perder su identidad.
- Cada contenedor tiene un código visible (`C001`, `C002`...) y un UID permanente interno.
- Cada elemento del índice tiene también un ID permanente, nombre, nota opcional y una referencia preparada para fotografía futura.

## Funcionalidades

- Creación, edición y eliminación de ubicaciones y zonas.
- Las zonas se muestran automáticamente en orden alfabético ascendente (A–Z), tanto en edición como en navegación.
- Creación, edición, traslado y eliminación de contenedores.
- Contenedores con o sin zona.
- Índice editable mediante una entrada por línea.
- Ficha individual y nota opcional para cada elemento del índice.
- Búsqueda global por contenedores, elementos y notas.
- Importación y exportación completa de los datos estructurados en JSON.
- Temas Automático, Claro y Oscuro.
- Seis colores de acento.
- PWA instalable con Service Worker.
- Rutas internas permanentes de contenedor basadas en UID, preparadas para futuros enlaces NFC.

## Almacenamiento actual

Los datos estructurados se guardan temporalmente en `localStorage`. Las preferencias visuales se guardan por separado en `misArchivadores.settings.v1`.

Importar/Exportar se mantiene como mecanismo de copia de seguridad y resulta especialmente útil durante el desarrollo, ya que permite reinstalar la PWA y restaurar después los datos.

Las fotografías **todavía no se almacenan**. La interfaz y el modelo están preparados para asociar una fotografía a un elemento, pero la subida real se implementará con almacenamiento remoto.

## Próxima fase: Cloudflare

v0.11.4 cierra la fase puramente local. La siguiente etapa prevista es migrar la persistencia y habilitar sincronización entre dispositivos mediante:

- **Cloudflare D1** para los datos estructurados.
- **Worker/API** para las operaciones de lectura y escritura.
- **Cloudflare R2** para fotografías.
- **Subdominio propio** como dirección estable de la aplicación y base de los enlaces NFC definitivos.

La función «Copiar enlace» permanece retirada hasta disponer de una URL pública permanente. Las etiquetas NFC no deben grabarse todavía.

## Dirección arquitectónica: inventarios e instancias

El código de Mis Archivadores se mantendrá preferentemente en un único
repositorio. El sistema deberá quedar preparado para soportar varios
inventarios independientes, con la siguiente jerarquía funcional prevista:

Inventario → Ubicación → Zona opcional → Contenedor → Índice

El índice contiene los elementos descritos en el modelo actual. Las zonas
seguirán siendo opcionales: un contenedor podrá pertenecer directamente
a una ubicación.

Una instancia podrá utilizar inicialmente un único inventario, pero el
backend no deberá asumir que siempre existirá exactamente uno. Inventario
e instancia son conceptos distintos: una instancia podrá alojar uno o
varios inventarios independientes.

En el futuro, el mismo repositorio podrá desplegarse en varias instancias
independientes de Cloudflare, cada una con su propio subdominio y, cuando
convenga, su propia base de datos D1 y su propio almacenamiento R2.

La previsión actual contempla una instancia principal, otra para un
trastero familiar y una instancia familiar independiente, todas
administradas desde la misma cuenta de Cloudflare. La decisión definitiva
sobre qué inventarios compartirán instancia y cuáles tendrán D1 y R2
separadas se tomará cuando la aplicación base esté estable.

Esta sección documenta la dirección arquitectónica prevista; no implica
que el soporte para varios inventarios esté implementado. Por ahora no
se implementarán usuarios, permisos, múltiples despliegues ni selectores
de inventario.

## Identidad y copias de seguridad

La exportación actual utiliza el formato JSON v3 y conserva los UID permanentes de contenedores y los IDs de los elementos. Restaurar una copia no debe cambiar la identidad de esos registros.

Las preferencias de apariencia no forman parte del JSON de datos.

## Archivos principales

- `index.html` — estructura base de la interfaz.
- `styles.css` — diseño, temas y adaptación móvil.
- `app.js` — modelo local, navegación, búsqueda, edición e importación/exportación.
- `manifest.webmanifest` — configuración de la PWA.
- `sw.js` — Service Worker y caché de la aplicación.
- `assets/icon.svg` — icono de la PWA.

## Despliegue actual

Durante esta fase el código se publica mediante GitHub Pages. Para probar un despliegue desde cero puede exportarse primero una copia JSON, reinstalar la PWA y volver a importar los datos.

El número de versión actual aparece también en el menú `•••`, lo que permite comprobar rápidamente qué versión está ejecutando el dispositivo.

## Historial resumido

- **v0.1–v0.3** — prototipo PWA, ubicaciones iniciales, índice y búsqueda.
- **v0.4–v0.7** — evolución y simplificación de la jerarquía física; creación de contenedores e Importar/Exportar.
- **v0.8** — estructura completamente configurable por el usuario.
- **v0.9** — reorganización de contenedores, zonas opcionales y eliminación explícita.
- **v0.10** — personalización, temas, colores de acento e iconografía SVG.
- **v0.11** — IDs permanentes, elementos enriquecidos con notas y preparación para fotografías/NFC.
- **v0.11.1** — navegación superior más accesible, versión visible y documentación consolidada.
- **v0.11.2** — retirada completa de la reordenación manual y ordenación alfabética automática de zonas.
- **v0.11.3** — ubicaciones plegables en Editar zonas y acciones compactas mediante iconos de edición y eliminación.
- **v0.11.4** — ubicaciones ordenadas automáticamente de A a Z con comparación adaptada al español.

## Nota de desarrollo

Hasta completar la migración a Cloudflare, la información local no se sincroniza automáticamente entre dispositivos. Importar/Exportar debe seguir considerándose el respaldo manual de referencia.


### Ajustes de interfaz de v0.11.4

En **Editar zonas**, las ubicaciones aparecen plegadas por defecto para facilitar la navegación cuando la estructura crece. Cada cabecera permite desplegar o plegar sus zonas sin modificar los datos. Las acciones Renombrar y Eliminar de ubicaciones y zonas se representan mediante iconos SVG compactos, conservando etiquetas accesibles y las mismas confirmaciones de borrado.


### Orden alfabético de ubicaciones

Las ubicaciones se presentan automáticamente de A a Z, con comparación adaptada al español. El orden se calcula a partir del nombre y no añade ninguna propiedad de orden al modelo de datos.

## Versionado y publicación con Wrangler

La única versión editable de la aplicación está en `version.json`. Tras modificar la aplicación o esa versión, ejecuta `npm run version:generate` y revisa los archivos generados `public/index.html` y `public/sw.js`. Ejecuta `npm run version:check` y `npm test` antes de publicar. Los archivos de texto que participan en la compilación usan finales LF mediante `.gitattributes`; la comprobación detecta CRLF en copias existentes. Para publicar con autorización, `npm run publish:test` utiliza explícitamente `wrangler.test.jsonc` y `npm run publish:production` utiliza `wrangler.jsonc`; ambos ejecutan primero la comprobación y las pruebas. Un `wrangler deploy` directo omite esas comprobaciones.

La compilación incorpora identificadores de contenido, valida todos los recursos antes de instalar el service worker y mantiene la actualización en espera hasta que se cierren las ventanas anteriores. El HTML se descarga desde la raíz canónica. Un recurso ausente de la caché solo se recupera si la respuesta coincide con el contenido de la compilación; en caso contrario falla sin mezclar versiones. Cuando hay una actualización pendiente se indica en la aplicación: guarda los cambios y cierra todas sus ventanas antes de volver a abrirla. La versión y el identificador de compilación están disponibles pulsando la versión del menú. El inventario se solicita sin utilizar la caché HTTP, requiere acceso confirmado y no se muestra automáticamente la copia local si la conexión o la autenticación fallan.
