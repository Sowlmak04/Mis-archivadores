const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p));
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const sri = p => 'sha256-' + crypto.createHash('sha256').update(read(p)).digest('base64');
const version = JSON.parse(read('version.json')).version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid application version');
const assets = {
  'app.js': 'javascript', 'styles.css': 'text/css', 'manifest.webmanifest': 'application/manifest+json',
  'assets/icon.svg': 'image/svg+xml', 'assets/icon-180.png': 'image/png',
  'assets/icon-192.png': 'image/png', 'assets/icon-512.png': 'image/png'
};
const networkOnly = ['public/reauth/index.html', 'public/_headers'];
for (const file of ['public/index.html', 'public/app.js', 'public/styles.css', 'public/sw.js', 'public/manifest.webmanifest', 'public/assets/icon.svg', ...networkOnly, 'scripts/release.cjs', 'version.json']) {
  if (read(file).includes(13)) throw Error(`${file}: expected LF line endings`);
}
function replaceOne(source, pattern, replacement, label) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw Error(`Missing or duplicate ${label} marker`);
  return source.replace(pattern, replacement);
}
let html = read('public/index.html').toString('utf8');
let sw = read('public/sw.js').toString('utf8');
const releaseMarkers = [...sw.matchAll(/^const RELEASE = (.+);$/gm)];
if (releaseMarkers.length !== 1) throw Error('Missing or duplicate service worker release marker');
let previous;
try { previous = JSON.parse(releaseMarkers[0][1]); } catch { throw Error('Invalid service worker release marker'); }
if (!/^\d+\.\d+\.\d+$/.test(previous.version) || !/^[0-9a-f]{64}$/.test(previous.build) || !previous.assets || typeof previous.assets !== 'object') throw Error('Invalid service worker release metadata');
const buttonMarkers = [...html.matchAll(/<button class="app-version" id="appVersion" type="button" role="menuitem" data-build="([0-9a-f]{64})">Mis Archivadores · v(\d+\.\d+\.\d+)<\/button>/g)];
if (buttonMarkers.length !== 1 || buttonMarkers[0][1] !== previous.build || buttonMarkers[0][2] !== previous.version) throw Error('Invalid or inconsistent HTML version/build marker');
html = replaceOne(html, /(<link rel="stylesheet" href="\.\/styles\.css" integrity=")sha256-[A-Za-z0-9+/]{43}=(" \/>)/g, '$1' + sri('public/styles.css') + '$2', 'stylesheet integrity');
html = replaceOne(html, /(<script src="\.\/app\.js" integrity=")sha256-[A-Za-z0-9+/]{43}=("><\/script>)/g, '$1' + sri('public/app.js') + '$2', 'script integrity');
const normalized = html.replace(buttonMarkers[0][0], buttonMarkers[0][0].replace(previous.build, 'BUILD').replace(`v${previous.version}`, 'vVERSION'));
const swTemplate = sw.replace(releaseMarkers[0][0], 'const RELEASE = RELEASE_METADATA;');
const build = hash(JSON.stringify({version, html: hash(normalized), sw: hash(swTemplate), assets: Object.fromEntries(Object.keys(assets).map(p => [p, hash(read('public/' + p))])), networkOnly: Object.fromEntries(networkOnly.map(p => [p, hash(read(p))]))}));
html = normalized.replace('data-build="BUILD"', `data-build="${build}"`).replace('Mis Archivadores · vVERSION', `Mis Archivadores · v${version}`);
const metadata = Object.fromEntries(Object.entries(assets).map(([p, type]) => [p, {hash: hash(read('public/' + p)), type}]));
metadata['index.html'] = {hash: hash(html), type: 'text/html'};
sw = swTemplate.replace('const RELEASE = RELEASE_METADATA;', 'const RELEASE = ' + JSON.stringify({version, build, assets: metadata}) + ';');
const outputs = {'public/index.html': html, 'public/sw.js': sw};
let bad = false;
for (const [file, value] of Object.entries(outputs)) {
  if (read(file).toString('utf8') !== value) {
    if (process.argv.includes('--check')) { console.error(`${file}: generated content is stale`); bad = true; }
    else fs.writeFileSync(path.join(root, file), value);
  }
}
if (bad) process.exitCode = 1;
else console.log(`Release v${version} ${build} ${process.argv.includes('--check') ? 'verified' : 'generated'}`);
