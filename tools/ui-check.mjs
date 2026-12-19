// Vérification de l'interface dans Chromium (Playwright), sans réseau : à lancer à la main, hors CI.
//
//   npm install --no-save --no-package-lock maplibre-gl@4.7.1   (une fois : MapLibre servi depuis node_modules)
//   node tools/ui-check.mjs                                     (captures dans tools/ui-shots/, ignoré par git)
//
// unpkg et les fonds de carte sont bloqués depuis le conteneur : MapLibre vient du paquet npm, les styles sont
// minimaux (fond uni jour / nuit), les tuiles IGN sont une image rouge unie, ORS et Pelias répondent avec les
// fixtures de tests/fixtures, Overpass avec tests/fixtures/overpass-aires.json (phase 9), data/zfe.json avec une
// ZFE de test (phase 5). Aucune vraie API n'est
// appelée (toute autre requête externe est refusée).

import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { deflateSync, crc32 } from 'node:zlib';

import { emptyDriving, trackDriving } from '../src/lib/driving-time.js';
import { buildCoverage, convertAreas, parsePoly, parseGeojsonLine } from '../src/lib/areas-osm-data.js';
import { accessElementFromFeature, convertAccess } from '../src/lib/access-convert.js';
import { parseXlsxSheet } from '../src/lib/areas-official.js';
import { parseCommuneList, buildTiles, buildIndex } from '../src/lib/winter-convert.js';
import { tollWayFromFeature } from '../src/lib/hgv-tolls-geo.js';
import { convertTollNetwork } from '../src/lib/hgv-tolls-convert.js';
import { parseTollData } from '../src/lib/hgv-tolls.js';
import { bridgeFromFeature, clearanceFromFeature, convertBridges } from '../src/lib/bridges-convert.js';
import { BRIDGE } from '../src/lib/bridge-check.js';
import { buildSensitivePoints } from '../src/lib/sensitive-points.js';
import { weightFromFeature, convertWeights } from '../src/lib/weight-convert.js';
import { convertDialog } from './dialog-convert.mjs';
import { speedFromFeature, convertSpeeds } from '../src/lib/speed-convert.js';
import { directionFromFeature, convertDirections } from '../src/lib/directions-convert.js';
import { placeFromFeature, convertPlaces } from '../src/lib/places-convert.js';
import { lanesFromFeature, convertLanes } from '../src/lib/lanes-convert.js';
import { sunTimes } from '../src/lib/sun.js';
import { MAP_PALETTE, NIGHT_PALETTES, NIGHT_LEVELS, SATELLITE_NIGHT_BRIGHTNESS } from '../src/lib/map-palette.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// v94 : UI_SHOTS_DIR=dossier pour écrire les captures ailleurs (avant / après d'une PR).
const SHOTS = process.env.UI_SHOTS_DIR ? resolve(process.env.UI_SHOTS_DIR) : join(ROOT, 'tools', 'ui-shots');
const ML = join(ROOT, 'node_modules', 'maplibre-gl', 'dist');
if (!existsSync(join(ML, 'maplibre-gl.js'))) {
  console.error('MapLibre absent : npm install --no-save --no-package-lock maplibre-gl@4.7.1');
  process.exit(2);
}
mkdirSync(SHOTS, { recursive: true });

const fixture = (name) => JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', name), 'utf8'));

// ───────── Petits outils ─────────

/** PNG uni (couleur [r, g, b]) de 256 × 256. */
function solidPng([r, g, b]) {
  const w = 256;
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x += 1) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: w }, () => row));
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(w, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const RED_TILE = solidPng([220, 0, 0]);
/** Phase 7d : une couleur de tuile par source de photos (hôte → [id, couleur]), pour savoir laquelle est montrée. */
const SAT_TILE_COLORS = [
  ['wmts.geoportail.lu', 'lu', [0, 0, 220]], ['geoservices-grid.irisnet.be', 'be-bru', [0, 200, 0]],
  ['wmts.geo.admin.ch', 'ch', [200, 0, 200]], ['www.ign.es', 'es', [0, 200, 200]],
  ['www.wms.nrw.de', 'de-nw', [200, 200, 0]], ['geo4.service24.rlp.de', 'de-rp', [220, 110, 0]],
  // v58 : Bade-Wurtemberg, Bavière, Hesse.
  ['owsproxy.lgl-bw.de', 'de-bw', [110, 0, 220]], ['geoservices.bayern.de', 'de-by', [0, 200, 100]],
  ['www.gds-srv.hessen.de', 'de-he', [220, 0, 110]],
];
const SAT_TILES = new Map(SAT_TILE_COLORS.map(([host, id, rgb]) => [host, { id, png: solidPng(rgb), rgb }]));

// Fond des faux styles : recoloré au chargement par src/lib/map-palette.js (2c-a) en crème le jour ; la nuit, fond du
// niveau de luminosité (phase 2d : #22252F en Normal, par défaut).
const DAY_BG = '#dcdcdc';
const NIGHT_BG = '#305070';
const style = (bg, streets = false) => (streets ? {
  // Phase 2c : une couche de noms de rues (schéma OpenMapTiles) pour les bulles du guidage ; tuiles et polices
  // refusées (rien à dessiner, seuls les réglages de la couche sont vérifiés).
  version: 8, glyphs: 'https://streets.test/fonts/{fontstack}/{range}.pbf',
  sources: { streets: { type: 'vector', tiles: ['https://streets.test/{z}/{x}/{y}.pbf'], maxzoom: 14,
    attribution: '© OpenFreeMap © OpenStreetMap' } },
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': bg } },
    { id: 'highway-name-minor', type: 'symbol', source: 'streets', 'source-layer': 'transportation_name',
      layout: { 'symbol-placement': 'line', 'text-field': '{name}', 'text-font': ['Noto Sans Regular'] },
      paint: { 'text-color': '#666' } }],
} : { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': bg } }] });
/**
 * Style avec une source de tuiles lentes (comme le vrai fond vectoriel sur la tablette) : tant qu'une tuile se
 * charge, map.isStyleLoaded() est faux alors que le style est prêt depuis longtemps (régression v17 : tracé absent).
 */
const slowStyle = (bg) => ({
  version: 8,
  sources: { slow: { type: 'raster', tiles: ['https://slow-tiles.test/{z}/{x}/{y}.png'], tileSize: 256 } },
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': bg } },
    { id: 'slow', type: 'raster', source: 'slow', paint: { 'raster-opacity': 0 } }],
});
const SLOW_TILE_MS = 6000;
/**
 * v65 : ordre des couches d'OpenFreeMap liberty / dark (bâtiments après le premier libellé, donc au-dessus des photos
 * glissées avant ce libellé). Bâtiments factices verts (fill) et bleus (fill-extrusion) sur toute la zone de l'écran :
 * photos montrées → ils doivent être masqués (couleur des photos), plan → de nouveau visibles.
 */
const BUILDING_FILL = '#00a000';
const BUILDING_3D = '#0000c0';
const buildingStyle = (bg) => {
  const box = [[[-20, 30], [30, 30], [30, 60], [-20, 60], [-20, 30]]];
  const area = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: box } };
  const dot = { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [4.8, 45.7] } };
  return {
    version: 8,
    sources: { bati: { type: 'geojson', data: area }, dot: { type: 'geojson', data: dot } },
    layers: [{ id: 'bg', type: 'background', paint: { 'background-color': bg } },
      { id: 'road_one_way_arrow', type: 'symbol', source: 'dot', layout: {} },
      { id: 'building', type: 'fill', source: 'bati', paint: { 'fill-color': BUILDING_FILL } },
      { id: 'building-3d', type: 'fill-extrusion', source: 'bati',
        paint: { 'fill-extrusion-color': BUILDING_3D, 'fill-extrusion-height': 0, 'fill-extrusion-opacity': 0.8 } }],
  };
};

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };

function serve() {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    let file = join(ROOT, path);
    if (path.endsWith('/')) file = join(file, 'index.html');
    if (!file.startsWith(ROOT) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let failures = 0;
function check(ok, label, detail = '') {
  console.log(`${ok ? '✔' : '✘'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

// ───────── Page ─────────

const START = [4.8357, 45.764]; // départ des fixtures (Lyon)

/**
 * Ouvre l'appli. opts.directions(body) → JSON ORS ; opts.theme : 'day' | 'night' ;
 * opts.overpass(url) → JSON Overpass ou null (serveur en échec) ; opts.official : contenu de data/aires-pl.json ;
 * opts.zfe : contenu de data/zfe.json (aucune ZFE par défaut : les couleurs de la carte mesurées restent celles du
 * fond) ; opts.now : heure de la tablette (ms) ; opts.wind(lonlat, ms) → rafale (km/h) de la réponse Open-Meteo
 * (null : requête en échec) ; opts.driving : décompte du temps de conduite déjà enregistré sur la tablette.
 * Renvoie { page, ctx, stats, errors } (stats.tiles : tuiles IGN demandées ; stats.overpass : serveurs appelés ;
 * stats.wind : requêtes Open-Meteo).
 */
async function open(browser, base, {
  width, height, theme = 'day', layer = 'plan', directions = null, overpass = null, official = null,
  zfe = { zones: [], voies: [] }, now = null, wind = null, driving = null, vehicle = null, tunnels = undefined,
  slowTiles = false, osmCopy = 'fixture', voice = false, countryFiles = null, accessCopy = 'fixture', winterCopy = null,
  tollsFile = undefined, tollsNetwork = null, sw = false, streets = false, nightLevel = undefined, buildings = false,
  bridgesCopy = null, settings = null, restrictions = null, weightsCopy = null, dialogCopy = null, speedsCopy = null, directionsCopy = null, placesCopy = null, lanesCopy = null,
  start = START, fuel = null, pelias = null, reports = null, axesCopy = 'repo', sensitiveCopy = 'repo', traffic = null,
  vehicles = null, activeVehicleId = 'v1',
} = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1, hasTouch: true, isMobile: width < 700,
    geolocation: { latitude: start[1], longitude: start[0], accuracy: 8 }, permissions: ['geolocation'],
    serviceWorkers: sw ? 'allow' : 'block', locale: 'fr-FR', timezoneId: 'Europe/Paris',
  });
  // Heure de la tablette (phase 5 : interdictions PL) : Date décalée, les minuteries restent réelles.
  if (now) {
    await ctx.addInitScript((target) => {
      const Real = Date;
      const off = target - Real.now();
      class Shifted extends Real {
        constructor(...a) { if (a.length) super(...a); else super(Real.now() + off); }
        static now() { return Real.now() + off; }
      }
      window.Date = Shifted;
    }, now);
  }
  const stats = { tiles: 0, directions: 0, pelias: 0, peliasSearch: 0, peliasTexts: [], overpass: [], wind: 0, copy: [], satTiles: {}, fuel: [], traffic: [] };
  if (driving) await ctx.addInitScript((d) => { if (!sessionStorage.getItem('ui-check-init')) localStorage.setItem('gabarit.driving', d); }, JSON.stringify(driving));
  await ctx.addInitScript(() => {
    window.__raf = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => { window.__raf += 1; return raf(cb); };
  });
  // Phase 5c : voix de l'appli captée (window.__spoken) au lieu d'être jouée.
  if (voice) {
    await ctx.addInitScript(() => {
      window.__spoken = [];
      const synth = window.speechSynthesis;
      if (synth) {
        synth.speak = (u) => { window.__spoken.push(u.text); };
        synth.cancel = () => {};
      }
    });
  }
  // v95 : opts.vehicles (plusieurs profils) et opts.activeVehicleId ; sinon un seul profil (opts.vehicle ou le semi).
  await ctx.addInitScript(({ theme: t, layer: l, vehicle: v, vehicles: vs, active, voice: on, nightLevel: nl, extra, restr, rep }) => {
    if (sessionStorage.getItem('ui-check-init')) return;
    sessionStorage.setItem('ui-check-init', '1');
    localStorage.setItem('gabarit.orsKey', 'cle-factice-de-test');
    localStorage.setItem('gabarit.data', JSON.stringify({
      version: 1, vehicles: vs ?? [v ?? { id: 'v1', name: 'Semi-remorque frigorifique 44 t', height: 4, width: 2.55, length: 16.5,
        weight: 44, axleload: 11.5, maxSpeed: 90 }],
      activeVehicleId: active, settings: { theme: t, mapLayer: l, voice: on, ...(nl ? { nightMapLevel: nl } : {}), ...(extra ?? {}) },
      ...(restr ? { restrictions: restr } : {}),
      ...(rep ? { reports: rep } : {}),
    }));
  }, { theme, layer, vehicle, vehicles, active: activeVehicleId, voice, nightLevel, extra: settings, restr: restrictions, rep: reports });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, async (route) => {
    const url = route.request().url();
    if (url.includes('unpkg.com/maplibre-gl')) {
      const name = url.endsWith('.css') ? 'maplibre-gl.css' : 'maplibre-gl.js';
      // Cartes créées gardées dans window.__maps (vérification de la source et des couches du tracé).
      const tail = name.endsWith('.js')
        ? '\n;(() => { const M = maplibregl.Map; window.__maps = []; maplibregl.Map = class extends M { constructor(o) { super(o); window.__maps.push(this); } }; })();'
        : '';
      return route.fulfill({ body: Buffer.concat([readFileSync(join(ML, name)), Buffer.from(tail)]), contentType: TYPES[extname(name)] });
    }
    if (url.includes('tiles.openfreemap.org/styles/') || url.includes('tiles.versatiles.org')) {
      const bg = url.includes('/dark') || url.includes('eclipse') ? NIGHT_BG : DAY_BG;
      return route.fulfill({ json: slowTiles ? slowStyle(bg) : buildings ? buildingStyle(bg) : style(bg, streets) });
    }
    if (url.startsWith('https://slow-tiles.test/')) {
      await new Promise((r) => setTimeout(r, SLOW_TILE_MS));
      return route.fulfill({ body: RED_TILE, contentType: 'image/png' }).catch(() => {});
    }
    if (url.includes('data.geopf.fr')) {
      stats.tiles += 1;
      return route.fulfill({ body: RED_TILE, contentType: 'image/png' });
    }
    const sat = SAT_TILES.get(new URL(url).host);
    if (sat) {
      stats.satTiles[sat.id] = (stats.satTiles[sat.id] ?? 0) + 1;
      return route.fulfill({ body: sat.png, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' } });
    }
    if (url.includes('/api/interpreter')) {
      stats.overpass.push(new URL(url).host);
      const json = overpass ? overpass(url) : null;
      return json ? route.fulfill({ json }) : route.abort();
    }
    if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
      stats.wind += 1;
      if (!wind) return route.abort();
      // Réponse au format de la doc Open-Meteo : une structure par point, heures UNIX depuis minuit GMT, 72 h.
      const u = new URL(url);
      const lats = u.searchParams.get('latitude').split(',').map(Number);
      const lons = u.searchParams.get('longitude').split(',').map(Number);
      const day0 = Math.floor((now ?? Date.now()) / 86400000) * 86400;
      const list = lats.map((lat, i) => {
        const time = Array.from({ length: 72 }, (_, h) => day0 + h * 3600);
        const gusts = time.map((t) => wind([lons[i], lat], t * 1000));
        return { latitude: lat, longitude: lons[i], timezone: 'GMT', hourly_units: { time: 'unixtime', wind_gusts_10m: 'km/h' },
          hourly: { time, wind_speed_10m: gusts.map((g) => Math.round(g * 0.5)), wind_gusts_10m: gusts } };
      });
      return route.fulfill({ json: lats.length === 1 ? list[0] : list });
    }
    // Phase 4 : prix des carburants (data.economie.gouv.fr) ; fuel(url) → JSON, { __status } ou null (réseau coupé).
    if (url.startsWith('https://data.economie.gouv.fr/')) {
      stats.fuel.push(url);
      const json = fuel ? fuel(url) : null;
      if (!json) return route.abort('internetdisconnected');
      if (json.__status) return route.fulfill({ status: json.__status, json: {}, headers: { 'access-control-allow-origin': '*' } });
      return route.fulfill({ json, headers: { 'access-control-allow-origin': '*' } });
    }
    // Phase 10 A : fichier national du trafic (raw.githubusercontent.com, branche trafic-data) ; traffic(url) → JSON,
    // { __status } ou null (réseau coupé). Servi en text/plain comme raw.githubusercontent.com, CORS « * ».
    if (url.startsWith('https://raw.githubusercontent.com/')) {
      stats.traffic.push(url);
      const json = traffic ? traffic(url) : null;
      if (!json) return route.abort('internetdisconnected');
      if (json.__status) return route.fulfill({ status: json.__status, body: '', headers: { 'access-control-allow-origin': '*' } });
      return route.fulfill({ body: JSON.stringify(json), contentType: 'text/plain; charset=utf-8', headers: { 'access-control-allow-origin': '*', 'cache-control': 'max-age=300' } });
    }
    // v62 : pelias(url, kind) → JSON, ou null (réseau coupé) ; /search (texte validé sans choix) compté à part.
    if (url.includes('/pelias/v1/autocomplete') || url.includes('/pelias/v1/search')) {
      const kind = url.includes('/pelias/v1/search') ? 'search' : 'autocomplete';
      if (kind === 'search') stats.peliasSearch += 1; else stats.pelias += 1;
      stats.peliasTexts.push(`${kind}:${new URL(url).searchParams.get('text')}`);
      const json = pelias ? pelias(url, kind) : fixture('pelias-autocomplete.json');
      if (!json) return route.abort('internetdisconnected');
      return route.fulfill({ json });
    }
    if (url.includes('/openrouteservice/v2/directions/')) {
      stats.directions += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      const json = directions ? await directions(body) : (body.alternative_routes
        ? fixture('ors-directions-alternatives.json') : fixture('ors-directions-nav.json'));
      // Phase 5h bis : { __status, ...corps } simule une réponse d'erreur d'ORS (statut HTTP et corps).
      if (json && json.__status) { const { __status, ...rest } = json; return route.fulfill({ status: __status, json: rest }); }
      return route.fulfill({ json });
    }
    return route.abort();
  });
  if (official) await ctx.route(/\/data\/aires-pl\.json$/, (route) => route.fulfill({ json: official }));
  if (zfe) await ctx.route(/\/data\/zfe\.json$/, (route) => route.fulfill({ json: zfe }));
  // Phase 5b : data/tunnels-adr.json (null : fichier absent, réponse 404 ; undefined : fichier du dépôt).
  if (tunnels !== undefined) {
    await ctx.route(/\/data\/tunnels-adr\.json$/, (route) => (tunnels ? route.fulfill({ json: tunnels }) : route.fulfill({ status: 404, body: '' })));
  }
  // Phase 5c : data/pays/XX.json (code → null : fichier absent, réponse 404 ; sinon fichier du dépôt).
  if (countryFiles) {
    await ctx.route(/\/data\/pays\/[A-Z]{2}\.json(\?.*)?$/, (route) => {
      const code = new URL(route.request().url()).pathname.split('/').pop().slice(0, 2);
      return countryFiles[code] === null ? route.fulfill({ status: 404, body: '' }) : route.continue();
    });
  }
  // Phase 9b : copie data/aires-osm/ (null : absente, 404). 'fixture' : aires de tests/fixtures/overpass-aires.json,
  // zone couverte autour du trajet ; 'uncovered' : mêmes cases, zone couverte loin du trajet (Overpass demandé).
  const copy = osmCopyFiles(osmCopy);
  await ctx.route(/\/data\/aires-osm\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.copy.push(name);
    const json = copy?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 5d : copie data/acces-osm/ (null : absente, 404). 'fixture' : voies de tests/fixtures/osm-access.geojsonseq
  // passées par convertAccess (comme l'Action), zone couverte autour des trajets de test.
  const access = accessCopyFiles(accessCopy);
  await ctx.route(/\/data\/acces-osm\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.access = [...(stats.access ?? []), name];
    const json = access?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 5f : copie data/hiver/ (null, par défaut : absente, 404). 'fixture' : liste et contours de tests/fixtures
  // passés par les fonctions de l'Action.
  const winter = winterCopyFiles(winterCopy);
  await ctx.route(/\/data\/hiver\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.winter = [...(stats.winter ?? []), name];
    const json = winter?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 5h : data/taxes-pl.json (null : fichier absent, réponse 404 ; undefined : fichier du dépôt).
  if (tollsFile === null) await ctx.route(/\/data\/taxes-pl\.json(\?.*)?$/, (route) => route.fulfill({ status: 404, body: '' }));
  // Phase 5h ter : data/taxes-pl-osm.json (null, par défaut : absent, 404 ; 'fixture' : voies de
  // tests/fixtures/osm-tolls.geojsonseq passées par les fonctions de l'Action).
  const tollNet = tollsNetwork === 'fixture' ? tollNetworkFixture() : null;
  await ctx.route(/\/data\/taxes-pl-osm\.json(\?.*)?$/, (route) => {
    stats.tollsNetwork = (stats.tollsNetwork ?? 0) + 1;
    return tollNet ? route.fulfill({ json: tollNet }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 12a : copie data/ponts-osm/ (null, par défaut : absente, 404 ; 'fixture' : ponts de
  // tests/fixtures/osm-ponts-colombier.geojsonseq passés par les fonctions de l'Action).
  const bridgeFiles = bridgesCopyFiles(bridgesCopy);
  await ctx.route(/\/data\/ponts-osm\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.bridges = [...(stats.bridges ?? []), name];
    const json = bridgeFiles?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 12a bis : copie data/poids-osm/ (null, par défaut : absente, 404, même quand l'Action a écrit la vraie copie
  // dans le dépôt ; 'fixture' : tronçons de tests/fixtures/osm-poids-colombier.geojsonseq passés par les fonctions de
  // l'Action).
  const weightFiles = weightsCopyFiles(weightsCopy);
  await ctx.route(/\/data\/poids-osm\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.weights = [...(stats.weights ?? []), name];
    const json = weightFiles?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 12c : copie data/dialog/ (null, par défaut : absente, 404, même quand l'Action a écrit la vraie copie dans le
  // dépôt ; 'fixture' : mesures synthétiques le long du trajet de Colombier passées par les fonctions de l'Action).
  const dialogFiles = dialogCopyFiles(dialogCopy);
  await ctx.route(/\/data\/dialog\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.dialog = [...(stats.dialog ?? []), name];
    const json = dialogFiles?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 11a : copie data/vitesses-osm/ (null, par défaut : absente, 404 ; 'fixture' : voies de
  // tests/fixtures/osm-vitesses-colombier.geojsonseq passées par les fonctions de l'Action).
  const speedFiles = speedsCopyFiles(speedsCopy);
  await ctx.route(/\/data\/vitesses-osm\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.speeds = [...(stats.speeds ?? []), name];
    const json = speedFiles?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 11b : copie data/directions-osm/ (null : absente, 404 ; 'fixture', 'proche', 'ambigu' : bretelles de
  // tests/fixtures/osm-directions-sortie.geojsonseq passées par les fonctions de l'Action).
  const dirFiles = directionsCopyFiles(directionsCopy);
  await ctx.route(/\/data\/directions-osm\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.dirCopy = [...(stats.dirCopy ?? []), name];
    const json = dirFiles?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 11c : copie data/lieux-osm/ (null : absente, 404 ; 'fixture', 'egalite' : lieux de
  // tests/fixtures/osm-lieux-sortie.geojsonseq passés par les fonctions de l'Action).
  const placeFiles = placesCopyFiles(placesCopy);
  await ctx.route(/\/data\/lieux-osm\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.placeCopy = [...(stats.placeCopy ?? []), name];
    const json = placeFiles?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // Phase 11d : copie data/voies-osm/ (null : absente, 404 ; 'fixture', 'ambigu', 'nombre' : voies de
  // tests/fixtures/osm-voies.geojsonseq passées par les fonctions de l'Action).
  const laneFiles = lanesCopyFiles(lanesCopy);
  await ctx.route(/\/data\/voies-osm\/[^/]+\.json(\?.*)?$/, (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    stats.laneCopy = [...(stats.laneCopy ?? []), name];
    const json = laneFiles?.get(name);
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
  });
  // PR 3a : copie data/axes-osm/ ('repo', par défaut : celle du dépôt ; 'fixture' : tests/fixtures/axes-osm-joigny/ ;
  // v94 : 'a31-a6', 'rcea'… : tests/fixtures/axes-osm-<nom>/ ; null : absente, 404).
  if (axesCopy !== 'repo') {
    await ctx.route(/\/data\/axes-osm\/[^/]+\.json(\?.*)?$/, (route) => {
      const name = new URL(route.request().url()).pathname.split('/').pop();
      stats.axes = [...(stats.axes ?? []), name];
      // v94 : autre nom → tests/fixtures/axes-osm-<nom>/ (ex. 'a31-a6', 'rcea').
      const dir = axesCopy === 'fixture' ? 'axes-osm-joigny' : `axes-osm-${axesCopy}`;
      const file = join(ROOT, 'tests', 'fixtures', dir, name);
      return axesCopy !== null && existsSync(file) ? route.fulfill({ body: readFileSync(file), contentType: 'application/json' })
        : route.fulfill({ status: 404, body: '' });
    });
  }
  // PR 3b : copie data/points-sensibles/ ('repo', par défaut : celle du dépôt ; 'fixture' : points posés sur
  // ors-directions-nav.json par buildSensitivePoints ; null : absente, 404).
  if (sensitiveCopy !== 'repo') {
    const files = sensitiveCopy === 'fixture' ? sensitiveCopyFiles() : null;
    await ctx.route(/\/data\/points-sensibles\/[^/]+\.json(\?.*)?$/, (route) => {
      const name = new URL(route.request().url()).pathname.split('/').pop();
      stats.sensitive = [...(stats.sensitive ?? []), name];
      const json = files?.get(name);
      return json ? route.fulfill({ json }) : route.fulfill({ status: 404, body: '' });
    });
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(base);
  if (sw) {
    // Vrai service worker (sw.js) : la page doit être contrôlée, comme sur la tablette après la première ouverture.
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
  }
  await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
  await page.waitForTimeout(800);
  return { page, ctx, stats, errors };
}

/** Fichiers de la copie des aires simulée (nom → JSON), d'après les fonctions de l'Action. */
/** kind : 'fixture', 'uncovered', null (pas de copie) ou une liste d'éléments Overpass (copie couvrant la France). */
function osmCopyFiles(kind) {
  if (!kind) return null;
  const box = kind === 'uncovered' ? [20, 55, 22, 57] : [-5, 42, 8.3, 51.2];
  const elements = Array.isArray(kind) ? kind : fixture('overpass-aires.json').elements;
  const poly = parsePoly(`zone\n1\n   ${box[0]} ${box[1]}\n   ${box[2]} ${box[1]}\n   ${box[2]} ${box[3]}\n   ${box[0]} ${box[3]}\nEND\nEND\n`);
  const { index, tiles } = convertAreas(elements, { updated: '2026-12-01', grid: buildCoverage([poly]), countries: ['france'] });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/** Fichiers de la copie des voies à accès conditionnel simulée (nom → JSON), d'après les fonctions de l'Action. */
function accessCopyFiles(kind) {
  if (!kind) return null;
  const poly = parsePoly('zone\n1\n   -5 42\n   8.3 42\n   8.3 51.2\n   -5 51.2\nEND\nEND\n');
  const ways = readFileSync(join(ROOT, 'tests', 'fixtures', 'osm-access.geojsonseq'), 'utf8').split('\n')
    .map(parseGeojsonLine).filter(Boolean).map(accessElementFromFeature).filter(Boolean);
  const { index, tiles } = convertAccess(ways, { updated: '2026-12-01', grid: buildCoverage([poly]), countries: ['france'] });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/** Fichiers de la copie des ponts simulée (nom → JSON), d'après les fonctions de l'Action (phase 12a). */
function bridgesCopyFiles(kind) {
  if (!kind) return null;
  const poly = parsePoly('zone\n1\n   -5 42\n   8.3 42\n   8.3 51.2\n   -5 51.2\nEND\nEND\n');
  const feats = readFileSync(join(ROOT, 'tests', 'fixtures', 'osm-ponts-colombier.geojsonseq'), 'utf8').split('\n')
    .map(parseGeojsonLine).filter(Boolean);
  const { index, tiles } = convertBridges(feats.map(bridgeFromFeature).filter(Boolean), feats.map(clearanceFromFeature).filter(Boolean),
    { updated: '2026-12-01', grid: buildCoverage([poly]), countries: ['france'] });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/** Fichiers de la copie des limites de poids simulée (nom → JSON), d'après les fonctions de l'Action (phase 12a bis). */
function weightsCopyFiles(kind) {
  if (!kind) return null;
  const poly = parsePoly('zone\n1\n   -5 42\n   8.3 42\n   8.3 51.2\n   -5 51.2\nEND\nEND\n');
  const feats = readFileSync(join(ROOT, 'tests', 'fixtures', 'osm-poids-colombier.geojsonseq'), 'utf8').split('\n')
    .map(parseGeojsonLine).filter(Boolean);
  const { index, tiles } = convertWeights(feats.map(weightFromFeature).filter(Boolean),
    { updated: '2026-12-01', grid: buildCoverage([poly]), countries: ['france'] });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/**
 * Fichiers de la copie DiaLog simulée (phase 12c, nom → JSON), d'après les fonctions de l'Action : sur le trajet de
 * Colombier (plein nord, lon 6,2105), poids 3,5 t sur la Rue du Viaduc (même passage que la limite OSM → une ligne),
 * hauteur 3,4 m (titre avec « <b> », jamais interprété), mesure terminée et route qui croise (jamais montrées).
 */
function dialogCopyFiles(kind) {
  if (!kind) return null;
  const poly = parsePoly('zone\n1\n   -5 42\n   8.3 42\n   8.3 51.2\n   -5 51.2\nEND\nEND\n');
  const m = (o) => ({ rec: false, negate: false, start: '2024-02-02', end: null, ...o });
  const { index, tiles } = convertDialog([
    m({ k: 'w', value: 3.5, title: 'PONT FRAGILE (essai)', org: 'Commune D', lines: [[[6.2105, 47.658], [6.2105, 47.66], [6.2105, 47.662]]] }),
    m({ k: 'h', value: 3.4, title: '<b>Passage sous le beffroi</b> (essai)', org: 'Commune C', lines: [[[6.2105, 47.665], [6.2105, 47.668]]] }),
    m({ k: 'w', value: 7.5, title: 'Travaux terminés (essai)', org: 'Commune F', start: '2025-03-01', end: '2026-01-01', lines: [[[6.2105, 47.651], [6.2105, 47.654]]] }),
    m({ k: 'h', value: 3, title: 'Route qui croise (essai)', org: 'Commune G', lines: [[[6.205, 47.67], [6.216, 47.67]]] }),
  ], { publication: '2026-11-26T13:14:00+00:00', updated: '2026-11-26', grid: buildCoverage([poly]) });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/**
 * Phase 12c : limites officielles DiaLog. Fiche à l'arrêt : 2 lignes (poids 3,5 t fusionné avec la limite OSM de la
 * Rue du Viaduc, hauteur 3,4 m au titre affiché tel quel), repères au bord pointillé, ligne technique, panneau et
 * « Éviter ce passage » ; mesure terminée et croisement ignorés ; guidage : aucun repère, rien à l'écran ni à voix
 * haute ; réglage désactivé ; copie absente = rien, aucun message. Portrait et paysage, jour et nuit.
 */
async function dialogCheck(browser, base) {
  const col = fixture('ors-directions-colombier.json');
  const line = col.features[0].geometry.coordinates;
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [412, 900, 'night'], [900, 412, 'day']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, directions: () => col, overpass: () => ({ elements: [] }), weightsCopy: 'fixture', dialogCopy: 'fixture',
    });
    await computeRoute(page);
    await page.waitForFunction(() => (document.querySelector('#route-notes')?.textContent ?? '').includes('(DiaLog'), null, { timeout: 10000 }).catch(() => {});
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
    const dl = notes.filter((n) => /\(DiaLog/.test(n.text));
    check(dl.length === 2 && dl.every((l) => l.cls === 'warn'), `${tag} : 2 limites officielles sur la fiche`, dl.map((l) => l.text).join(' | '));
    check(/^Poids limité à 3,5 t \(DiaLog et OpenStreetMap\) — « PONT FRAGILE \(essai\) » — Commune D — permanent\. À vérifier — seul l'arrêté fait foi — la signalisation fait foi\. \(km 1\)$/.test(dl[0]?.text ?? ''),
      `${tag} : poids 3,5 t, une ligne avec les deux sources`, dl[0]?.text);
    check(!notes.some((n) => n.text.startsWith('Limite de poids de 3,5 t')), `${tag} : ligne OSM de la Rue du Viaduc absorbée`);
    check(notes.some((n) => /12 t d'après OpenStreetMap/.test(n.text)), `${tag} : autre limite OSM gardée`);
    check(dl[1]?.text.includes('« <b>Passage sous le beffroi</b> (essai) »') && await page.locator('#route-notes b').count() === 0,
      `${tag} : titre affiché en texte, jamais interprété`, dl[1]?.text);
    check(!notes.some((n) => /Travaux terminés|Route qui croise/.test(n.text)), `${tag} : mesure terminée et croisement ignorés`);
    const marks = page.locator('.bridge-marker.dialog-marker');
    check(await marks.count() === 2, `${tag} : 2 repères DiaLog à l'arrêt`, String(await marks.count()));
    const glyphs = (await marks.allTextContents()).map((t) => t.trim()).sort();
    check(glyphs.join(',') === '3,4 m,3,5 t', `${tag} : repères « 3,4 m » et « 3,5 t »`, glyphs.join(','));
    check(await marks.first().evaluate((n) => getComputedStyle(n).borderTopStyle) === 'dashed', `${tag} : bord pointillé`);
    check((stats.dialog ?? []).includes('index.json') && (stats.dialog ?? []).includes('6_47.json'), `${tag} : copie data/dialog/ lue`, (stats.dialog ?? []).join(','));
    await openTripInfo(page);
    await page.locator('.route-diag summary').click();
    await page.waitForFunction(() => /Limites DiaLog : /.test(document.querySelector('.route-diag-text')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
    check(/Limites DiaLog : 2 \(hauteur 1, poids 1\) ; copie du 26\/11\/2026/.test(await page.textContent('.route-diag-text')), `${tag} : ligne technique DiaLog`);
    const weightMark = marks.filter({ hasText: '3,5 t' });
    await weightMark.click({ force: true });
    await page.waitForSelector('#bridge-panel:not([hidden])', { timeout: 5000 }).catch(() => {});
    check(/^Poids limité à 3,5 t \(DiaLog et OpenStreetMap\) — « PONT FRAGILE \(essai\) » .* \(km 1\)$/.test(await page.textContent('#bridge-panel-text')), `${tag} : repère touché → texte de la mesure`);
    check(/Seul l'arrêté fait foi/.test(await page.textContent('#bridge-panel-help')), `${tag} : aide « Éviter ce passage » (DiaLog)`);
    await page.click('#btn-bridge-avoid');
    await page.waitForTimeout(200);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).restrictions);
    check(stored.length === 1 && stored[0].type === 'weight' && stored[0].value === 3.5 && stored[0].origin === 'dialog'
      && Math.abs(stored[0].lon - line[0][0]) < 1e-6, `${tag} : restriction de poids enregistrée au point du tracé`, JSON.stringify(stored));
    await noHorizontalScroll(page, `${tag} limites DiaLog`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-dialog.png`) });
    await page.click('#btn-bridge-close');
    if (width === 412 && theme === 'day') {
      await openSettings(page);
      await page.waitForSelector('#dialog-warnings');
      check(await page.isChecked('#dialog-warnings'), `${tag} : case « Afficher les limites officielles (DiaLog) » cochée par défaut`);
      await page.waitForFunction(() => /Copie du 26\/11\/2026/.test(document.querySelector('#dialog-credit')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
      check(/Base nationale de la réglementation de circulation \(DiaLog\),\s+Licence Ouverte 2\.0\.\s*Copie du 26\/11\/2026\./.test(await page.textContent('#dialog-credit')),
        `${tag} : crédit DiaLog avec la date de la copie`, await page.textContent('#dialog-credit'));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await page.waitForTimeout(1200);
      check(await page.locator('.dialog-marker').count() === 0, `${tag} : aucun repère DiaLog pendant le guidage`);
      check(!/DiaLog|3,4 m|arrêté/i.test(await page.textContent('#nav')), `${tag} : rien de DiaLog dans l'écran de guidage`);
      await drive(ctx, page, line, 50, 85);
      check(await page.locator('.dialog-marker').count() === 0, `${tag} : toujours aucun repère en roulant`);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((t) => /DiaLog|hauteur limitée|poids limité|arrêté/i.test(t)), `${tag} : rien dit à voix haute`, spoken.join(' | '));
    }
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  const off = await open(browser, base, { width: 412, height: 900, directions: () => col, overpass: () => ({ elements: [] }), dialogCopy: 'fixture', settings: { dialogWarnings: false } });
  await computeRoute(off.page);
  await off.page.waitForTimeout(800);
  const offNotes = await off.page.$$eval('.rules-notes li', (n) => n.map((li) => li.textContent));
  check(!offNotes.some((t) => /DiaLog|officielle/.test(t)) && await off.page.locator('.dialog-marker').count() === 0, 'réglage désactivé : aucune limite DiaLog', offNotes.join(' | '));
  await off.ctx.close();
  const none = await open(browser, base, { width: 412, height: 900, directions: () => col, overpass: () => ({ elements: [] }) });
  await computeRoute(none.page);
  await none.page.waitForTimeout(800);
  check(!/DiaLog|officielle/.test(await none.page.textContent('#route-notes')) && await none.page.locator('.dialog-marker').count() === 0, 'copie absente : rien, aucun message');
  await none.ctx.close();
}

/** Fichiers de la copie des communes soumises aux équipements d'hiver simulée (nom → JSON). */
function winterCopyFiles(kind) {
  if (!kind) return null;
  const list = parseCommuneList(parseXlsxSheet(readFileSync(join(ROOT, 'tests', 'fixtures', 'hiver-liste-sheet.xml'), 'utf8')));
  const gj = fixture('hiver-contours.geojson');
  const contours = new Map(gj.features.map((f) => [f.properties.code, { name: f.properties.nom, geometry: f.geometry }]));
  const built = buildTiles(list.communes, contours);
  const index = buildIndex({ updated: '2026-10-15', communes: list.communes, ...built });
  return new Map([['index.json', index], ...Object.entries(built.tiles).map(([k, t]) => [`${k}.json`, { communes: t }])]);
}

/** Copie du réseau des taxes PL construite comme dans l'Action, à partir de la fixture osm-tolls.geojsonseq. */
function tollNetworkFixture() {
  const data = parseTollData(JSON.parse(readFileSync(join(ROOT, 'data', 'taxes-pl.json'), 'utf8')));
  const ways = readFileSync(join(ROOT, 'tests', 'fixtures', 'osm-tolls.geojsonseq'), 'utf8').split('\n')
    .map(parseGeojsonLine).map(tollWayFromFeature).filter(Boolean);
  return convertTollNetwork(ways, data, { updated: '2026-12-01' }).json;
}

async function computeRoute(page) {
  await page.fill('#to-input', 'Lyon');
  await page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 });
  await page.dispatchEvent('#to-list li.suggest-row', 'click');
  await page.click('#btn-route');
  await page.waitForSelector('.route-card', { timeout: 10000 });
  await page.waitForTimeout(1200);
}

/** v53 : place de la pastille de la rue par rapport au repère du véhicule ; écusson et nom (v94 : 2 lignes au plus). */
async function pillUnderVehicle(page) {
  return page.evaluate(() => {
    const road = document.querySelector('#nav-road');
    const me = document.querySelector('.me-marker');
    if (!road || road.hidden || !me) return { ok: false, why: 'absente' };
    const r = road.getBoundingClientRect();
    const m = me.getBoundingClientRect();
    const badge = road.querySelector('.nav-badge');
    const text = road.querySelector('.nav-road-text');
    const below = r.top >= m.top + m.height / 2;
    const centered = Math.abs((r.left + r.right) / 2 - (m.left + m.right) / 2) <= 2;
    const fs = parseFloat(getComputedStyle(road).fontSize);
    // v94 : une ligne, ou deux (.two) pour un nom long.
    const two = road.classList.contains('two');
    const oneLine = two ? r.height <= fs * 1.2 * 2 + 16 + 2 : getComputedStyle(road).whiteSpace === 'nowrap' && r.height <= fs * 1.6 + 16;
    const badgeLeft = !badge || !text || badge.getBoundingClientRect().right <= text.getBoundingClientRect().left + 1;
    return {
      ok: below && centered && oneLine && badgeLeft, below, centered, oneLine, two, badgeLeft,
      badge: badge?.textContent ?? null, text: text?.textContent ?? null, top: Math.round(r.top), meCenter: Math.round(m.top + m.height / 2),
    };
  });
}

async function noHorizontalScroll(page, label) {
  const r = await page.evaluate(() => {
    const w = window.innerWidth;
    const wide = [...document.querySelectorAll('body *')].filter((n) => {
      if (!n.getClientRects().length || n.closest('.maplibregl-canvas-container, dialog:not([open])')) return false;
      const b = n.getBoundingClientRect();
      return b.right > w + 0.5 || b.left < -0.5;
    }).slice(0, 5).map((n) => `${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : ''}.${[...n.classList].join('.')} « ${n.textContent.trim().slice(0, 25)} »`);
    return { sw: document.documentElement.scrollWidth, w, wide };
  });
  // Téléphone : un contenu trop large agrandit la fenêtre de mise en page (innerWidth) et Chrome dézoome la page.
  const device = page.viewportSize().width;
  check(r.sw <= r.w && r.w <= device && r.wide.length === 0, `${label} : pas de défilement horizontal`,
    `scrollWidth ${r.sw} / innerWidth ${r.w} / écran ${device}${r.wide.length ? ` ; dépassent : ${r.wide.join(', ')}` : ''}`);
}

/** Couleur moyenne d'une zone de la carte (capture d'écran décodée dans la page). */
async function mapColor(page) {
  const box = await page.locator('#map').boundingBox();
  // Zone à gauche, à mi-hauteur : hors du bandeau, de la barre du bas et (fixtures orientées nord-sud) du tracé.
  const clip = { x: box.x + box.width * 0.12, y: box.y + box.height * 0.5, width: 12, height: 12 };
  const png = await page.screenshot({ clip });
  return page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const c = new OffscreenCanvas(img.width, img.height);
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, img.width, img.height).data;
    let r = 0; let gg = 0; let bb = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; gg += d[i + 1]; bb += d[i + 2]; }
    const n = d.length / 4;
    return [Math.round(r / n), Math.round(gg / n), Math.round(bb / n)];
  }, png.toString('base64'));
}
const isRed = ([r, g, b]) => r > 150 && g < 90 && b < 90;
/** Photos IGN factices (rouges), assombries ou non (la nuit : raster-brightness-max 0,6 à 0,9 selon le niveau, 2d). */
const isPhoto = ([r, g, b]) => r > 90 && g < 60 && b < 60;
/**
 * Fond de carte nuit recoloré (niveau Normal par défaut, phase 2d) ; le scénario « context » peint .map en magenta
 * pour voir un canevas vide.
 */
const isNight = (c) => near(c, MAP_PALETTE.night.background);
const near = ([r, g, b], hex, tol = 6) => {
  const n = parseInt(hex.slice(1), 16);
  return Math.abs(r - (n >> 16)) < tol && Math.abs(g - ((n >> 8) & 255)) < tol && Math.abs(b - (n & 255)) < tol;
};
const isDay = ([r, g, b]) => r > 190 && g > 190 && b > 190;

/**
 * v84 : ouvre Réglages et déplie toutes les sections sauf « Sources et licences » (repliées par défaut), pour que les
 * scénarios d'avant touchent leurs réglages comme avant. Scénario `reglages` : sections repliées vérifiées à part.
 */
async function openSettings(page) {
  await page.click('#btn-settings');
  await page.evaluate(() => {
    for (const b of document.querySelectorAll('#dlg-settings section[data-section]:not([data-section="credits"]) .section-toggle[aria-expanded="false"]')) b.click();
  });
}

/**
 * v95 : 🚚 actif à l'arrêt seulement (relevés GPS toutes les 2 s, < 5 km/h pendant 3 s, vitesse inconnue = en
 * mouvement) : attend qu'il le soit (4 à 6 s après l'ouverture avec la position fixe du contexte), puis ouvre la fenêtre.
 */
async function openVehicles(page) {
  await page.waitForSelector('#btn-vehicles:not([aria-disabled="true"])', { timeout: 20000 });
  await page.click('#btn-vehicles');
  await page.waitForSelector('#dlg-vehicles[open]', { timeout: 5000 });
}

async function setTheme(page, mode) {
  await openSettings(page);
  await page.check(`input[name="theme"][value="${mode}"]`);
  await page.click('#dlg-settings [data-close]');
  await page.waitForTimeout(1500);
}

async function startSim(page) {
  await openSettings(page);
  await page.click('#btn-simulate');
  await page.waitForSelector('#nav:not([hidden])');
  await page.waitForTimeout(2500);
}

/** Position GPS émulée avec vitesse et cap (CDP : Playwright setGeolocation ne donne pas la vitesse). */
const cdps = new WeakMap();
async function setGeo(page, { lon, lat, accuracy = 5, speed = null, heading = null }) {
  if (!cdps.has(page)) cdps.set(page, await page.context().newCDPSession(page));
  const o = { latitude: lat, longitude: lon, accuracy };
  if (speed !== null) o.speed = speed;
  if (heading !== null) o.heading = heading;
  await cdps.get(page).send('Emulation.setGeolocationOverride', o);
}

/**
 * v97 : position renvoyée chaque seconde jusqu'à l'appel de la fonction rendue, comme le vrai GPS. En guidage, une
 * position de plus de 4 s = en mouvement (src/lib/fix-age.js), et l'émulation ne donne une position au watchPosition
 * qu'à chaque setGeo : un scénario qui agit à l'arrêt doit donc continuer d'envoyer des positions.
 */
function feedGeo(page, pos) {
  let on = true;
  const loop = (async () => {
    while (on) { await setGeo(page, pos).catch(() => {}); await page.waitForTimeout(1000).catch(() => {}); }
  })();
  return async () => { on = false; await loop; };
}

/** Pousse des positions GPS (vrai guidage) le long d'une ligne, à la vitesse donnée. */
async function drive(ctx, page, coords, kmh, seconds) {
  const step = kmh / 3.6;
  let seg = 0; let t = 0;
  const lens = coords.slice(1).map((c, i) => {
    const [a, b] = [coords[i], c];
    const dx = (b[0] - a[0]) * 111320 * Math.cos((a[1] * Math.PI) / 180);
    const dy = (b[1] - a[1]) * 110540;
    return Math.hypot(dx, dy);
  });
  for (let s = 0; s < seconds; s += 1) {
    t += step;
    while (seg < lens.length - 1 && t > lens[seg]) { t -= lens[seg]; seg += 1; }
    const f = Math.min(1, t / (lens[seg] || 1));
    const [a, b] = [coords[seg], coords[seg + 1]];
    await setGeo(page, { lon: a[0] + (b[0] - a[0]) * f, lat: a[1] + (b[1] - a[1]) * f, accuracy: 5, speed: step, heading: 90 });
    await page.waitForTimeout(1000);
  }
}

/** Guidage (phase 2c) : « Aires PL » et « Plan / Satellite » sont dans la rangée de la loupe. */
async function navSearchChip(page, sel) {
  if (!(await page.isVisible(sel))) await page.click('#btn-nav-search');
  await page.click(sel);
}
const navAreas = (page) => navSearchChip(page, '#btn-nav-areas');

/**
 * Phase 2d : état de la liste « Aires et parkings PL » du guidage : lignes, hauteur, défilement, textes coupés, place
 * par rapport à la pile du bandeau (« Puis », alertes) ; scroll : essaie de la faire défiler.
 */
async function areaListState(page, { scroll = false } = {}) {
  return page.evaluate(async (doScroll) => {
    const list = document.querySelector('#nav-areas');
    const open = !!list && !list.hidden && getComputedStyle(list).visibility !== 'hidden';
    if (!open) return { open };
    const r = list.getBoundingClientRect();
    const rows = [...list.querySelectorAll('#nav-areas-list .nav-area')];
    const cut = [];
    for (const n of list.querySelectorAll('.nav-area-name, .nav-area-facts > span, .nav-area-card p, .btn')) {
      if (n.closest('[hidden]')) continue;
      const cs = getComputedStyle(n);
      if (n.scrollWidth > n.clientWidth + 1 || cs.textOverflow === 'ellipsis' || cs.wordBreak === 'break-all'
        || cs.overflowWrap === 'anywhere' || cs.hyphens === 'auto') cut.push(n.className || n.id);
    }
    // Pile du bandeau au-dessus de la liste : bas du dernier élément visible (bandeau, « Puis », alertes, « +N »)
    // dans la même bande verticale que la liste.
    let stackBottom = 0;
    for (const n of document.querySelectorAll('#nav .nav-top > *, #nav .nav-alerts > *')) {
      if (n.hidden || !n.getClientRects().length || getComputedStyle(n).visibility === 'hidden') continue;
      const b = n.getBoundingClientRect();
      if (b.right <= r.left + 0.5 || b.left >= r.right - 0.5) continue;
      stackBottom = Math.max(stackBottom, b.bottom);
    }
    const scrollable = list.scrollHeight > list.clientHeight + 1;
    let scrolled = false;
    if (doScroll && scrollable) {
      const before = list.scrollTop;
      list.scrollTop = before + 120;
      await new Promise((res) => setTimeout(res, 50));
      scrolled = list.scrollTop > before;
      list.scrollTop = before;
    }
    const style = getComputedStyle(list);
    return {
      open, rows: rows.length, minRow: rows.length ? Math.round(Math.min(...rows.map((b) => b.getBoundingClientRect().height))) : 0,
      heights: rows.map((b) => Math.round(b.getBoundingClientRect().height)).join(','),
      ratio: r.height / window.innerHeight, top: r.top, bottom: r.bottom, stackBottom,
      scrollable, scrolled, overflowY: style.overflowY, touch: style.touchAction, cut,
      inputs: list.querySelectorAll('input, textarea, select, [contenteditable]').length,
      card: !document.querySelector('#nav-area-card').hidden,
      selected: document.querySelectorAll('.area-marker.selected').length,
      go: document.querySelector('#btn-nav-area-go').getAttribute('aria-disabled'),
      sheet: document.querySelector('#btn-nav-area-sheet').getAttribute('aria-disabled'),
      closeH: Math.round(document.querySelector('#btn-nav-areas-close').getBoundingClientRect().height),
    };
  }, scroll);
}

/**
 * Phase 2d : aires de la fixture Overpass + 9 aires de repos posées sur le tracé (tous les 3 points, noms longs pour
 * vérifier le retour à la ligne entre les mots) : la liste dépasse sa hauteur et doit défiler.
 */
function manyAreas(line) {
  const base = fixture('overpass-aires.json');
  const extra = [];
  for (let i = 8, n = 1; i < line.length; i += 3, n += 1) {
    extra.push({ type: 'node', id: 9100 + n, lat: line[i][1], lon: line[i][0],
      tags: { highway: 'rest_area', name: `Aire poids lourds de la Vallée-de-Saint-Bonnet-les-Oules n° ${n}`, 'capacity:hgv': String(10 + n) } });
  }
  return { ...base, elements: [...base.elements, ...extra] };
}

/** Phase 2d : contrôles de la liste des aires ouverte (en roulant ou à l'arrêt). */
async function checkAreaList(page, label, land) {
  const al = await areaListState(page, { scroll: true });
  check(al.open && al.rows >= 8, `${label} : liste des aires ouverte (aires du trajet, 15 au plus)`, `${al.rows} ligne(s)`);
  check(al.minRow >= 56 && al.closeH >= 56, `${label} : lignes et « Fermer » d'au moins 56 px`, `${al.heights} ; Fermer ${al.closeH}`);
  check(al.cut.length === 0, `${label} : aucun texte coupé dans la liste`, al.cut.join(', '));
  check(al.inputs === 0, `${label} : liste sans saisie`);
  check(al.top >= al.stackBottom - 0.5, `${label} : liste jamais au-dessus du bandeau, de « Puis » ni des alertes`,
    `haut ${Math.round(al.top)} < pile ${Math.round(al.stackBottom)}`);
  if (!land) check(al.ratio <= 0.4 + 0.003, `${label} : portrait, liste ≤ 40 % de la hauteur`, `${Math.round(al.ratio * 100)} %`);
  check(al.overflowY === 'auto' && al.touch === 'pan-y' && al.scrollable && al.scrolled,
    `${label} : défilement au doigt possible`, `${al.overflowY} ${al.touch} débordement ${al.scrollable} défilée ${al.scrolled}`);
  const foot = await footOverlaps(page);
  check(foot.out.length === 0, `${label} : liste ouverte, rien ne se chevauche`, foot.out.join(' ; '));
  return al;
}

/** Centre de la caméra (lon, lat) de la carte en cours. */
async function cameraCenter(page) {
  return page.evaluate(() => {
    const c = window.__maps?.at(-1)?.getCenter();
    return c ? [c.lng, c.lat] : null;
  });
}
/** Même centre à quelques mètres près (fin d'animation de la flèche). */
const sameCenter = (a, b) => !!a && !!b && Math.abs(a[0] - b[0]) < 2e-4 && Math.abs(a[1] - b[1]) < 2e-4;

/** Couleur de la carte : sombre (aucun éclair clair) — moyenne des composantes sous 90. */
const isDark = ([r, g, b]) => (r + g + b) / 3 < 90;

const navLayer = (page) => navSearchChip(page, '#btn-nav-layer');
/** Texte du bouton Plan / Satellite (rangée de la loupe ouverte puis refermée). */
async function navLayerText(page) {
  if (!(await page.isVisible('#btn-nav-layer'))) await page.click('#btn-nav-search');
  const t = await page.textContent('#btn-nav-layer');
  await page.click('#btn-nav-search');
  return t;
}
/**
 * Temps de conduite (phase 2c) : carte d'alerte quand il reste une des deux places, sinon dans les détails du trajet
 * (panneau du bas déplié). Ouvre les détails si besoin ; closeDetails les referme.
 */
async function showDriving(page) {
  if (!(await page.isVisible('#nav-drive')) && await page.getAttribute('#btn-nav-sheet', 'aria-expanded') !== 'true') {
    await page.click('#btn-nav-sheet');
    await page.waitForTimeout(200);
  }
}
async function closeDetails(page) {
  if (await page.getAttribute('#btn-nav-sheet', 'aria-expanded') === 'true') await page.click('#btn-nav-sheet');
  await page.waitForTimeout(200);
}

/** Quitter le guidage : ✕ puis « Quitter » (confirmation), ou fin directe à l'arrivée. */
async function stopGuidance(page) {
  await page.click('#btn-nav-stop');
  if (await page.isVisible('#btn-nav-quit')) await page.click('#btn-nav-quit');
}

/** Éléments du guidage dont le texte sort de la case. */
async function overflowingNavText(page) {
  return page.evaluate(() => [...document.querySelectorAll('#nav .nav-top *, #nav .nav-bottom *')]
    .filter((n) => n.getClientRects().length && n.childElementCount === 0 && n.textContent.trim()
      // Largeur : rien ne doit dépasser. Hauteur : seulement si le texte est coupé (overflow non visible).
      && (n.scrollWidth > n.clientWidth + 1
        || (getComputedStyle(n).overflowY !== 'visible' && n.scrollHeight > n.clientHeight + 2)))
    .map((n) => `${n.id || n.className}: « ${n.textContent.trim().slice(0, 30)} » ${n.scrollWidth}>${n.clientWidth}`));
}

// ───────── Scénarios ─────────

async function layoutChecks(browser, base) {
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800]]) {
    const { page, ctx, errors } = await open(browser, base, { width, height });
    await noHorizontalScroll(page, `${width} px accueil`);
    await page.screenshot({ path: join(SHOTS, `${width}-accueil.png`) });
    await computeRoute(page);
    await noHorizontalScroll(page, `${width} px fiches`);
    await page.screenshot({ path: join(SHOTS, `${width}-fiches.png`) });
    await page.locator('.panel').evaluate((n) => n.scrollTo(0, n.scrollHeight));
    await page.screenshot({ path: join(SHOTS, `${width}-fiches-bas.png`) });
    await startSim(page);
    await noHorizontalScroll(page, `${width} px guidage`);
    const over = await overflowingNavText(page);
    check(over.length === 0, `${width} px guidage : textes dans leurs cases`, over.join(' ; '));
    await page.screenshot({ path: join(SHOTS, `${width}-guidage.png`) });
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

async function longTextCheck(browser, base) {
  const long = 'Prenez la sortie 34 en direction de Villefranche-sur-Saône, Bourg-en-Bresse, Mâcon-Centre, '
    + 'Zone industrielle des Grandes Terres et Parc d’activités de la Plaine de l’Ain';
  const nav = fixture('ors-directions-nav.json');
  // Ligne droite de 20 km plein est : 110 km/h tenus sans sortir du tracé.
  const line = [START, [START[0] + 0.26, START[1]]];
  nav.features[0].geometry.coordinates = Array.from({ length: 41 }, (_, i) => [START[0] + (0.26 * i) / 40, START[1]]);
  const steps = nav.features[0].properties.segments[0].steps;
  nav.features[0].properties.segments[0].steps = [
    { ...steps[0], distance: 15000, way_points: [0, 30] },
    { ...steps[1], distance: 5000, way_points: [30, 40], instruction: long, type: 1 },
    { distance: 0, duration: 0, type: 10, instruction: 'Arrivée', name: '', way_points: [40, 40] },
  ];
  const { page, ctx } = await open(browser, base, { width: 360, height: 760, directions: () => nav });
  await page.fill('#to-input', 'Lyon');
  await page.waitForSelector('#to-list li.suggest-row');
  await page.dispatchEvent('#to-list li.suggest-row', 'click');
  await page.click('#btn-route');
  await page.waitForSelector('#btn-nav-start:not([hidden])');
  await page.click('#btn-nav-start');
  await drive(ctx, page, line, 110, 8);
  const speed = await page.textContent('.nav-speed-pill');
  check(/110\s*km\/h/.test(speed ?? ''), '360 px : « 110 km/h » affiché', speed);
  const instr = await page.textContent('#nav-instr');
  check(instr?.includes('Villefranche'), '360 px : consigne longue affichée', instr?.slice(0, 40));
  const over = await overflowingNavText(page);
  check(over.length === 0, '360 px : « 110 km/h » et consigne longue dans leurs cases', over.join(' ; '));
  await noHorizontalScroll(page, '360 px guidage 110 km/h');
  await page.screenshot({ path: join(SHOTS, '360-guidage-110.png') });
  await ctx.close();
}

async function satelliteThemeCheck(browser, base) {
  const { page, ctx, stats } = await open(browser, base, { width: 412, height: 900, theme: 'day', layer: 'satellite' });
  // Carte au-dessus de Lyon (France) : photos attendues.
  await page.evaluate(() => {}); // la carte se centre sur la position GPS au démarrage
  await page.waitForTimeout(2500);
  let c = await mapColor(page);
  check(isRed(c), 'satellite, jour : photos affichées', `couleur ${c}`);
  await setTheme(page, 'night');
  // Phase 2c : la nuit, mêmes photos assombries (raster-brightness-max 0,8 au niveau Normal, phase 2d).
  const dayRed = c;
  c = await mapColor(page);
  check(c[0] > 90 && c[1] < 60 && c[2] < 60 && c[0] < dayRed[0] - 25, 'satellite, jour → nuit : photos affichées, assombries', `couleur ${c} (jour ${dayRed})`);
  await page.screenshot({ path: join(SHOTS, 'satellite-nuit.png') });
  await setTheme(page, 'day');
  c = await mapColor(page);
  check(isRed(c), 'satellite, nuit → jour : photos affichées', `couleur ${c}`);
  check(stats.tiles > 0, 'tuiles IGN demandées', String(stats.tiles));
  await page.click('[data-layer="plan"]');
  await page.waitForTimeout(800);
  c = await mapColor(page);
  check(isDay(c), 'retour au plan : fond jour', `couleur ${c}`);
  await ctx.close();
}

/**
 * v65 : bâtiments du plan (fill + fill-extrusion placés après le premier libellé, comme dans OpenFreeMap) masqués
 * quand les photos sont montrées, jour et nuit (setStyle), aux trois niveaux de la nuit, en France et en Espagne
 * (zoom 17 ≈ 100 m), en guidage ; rendus en plan et hors de toute source (Turin). 412 × 900.
 */
async function satelliteBuildingsCheck(browser, base) {
  const W = 412; const H = 900;
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const near = (c, rgb, tol = 40) => c.every((x, i) => Math.abs(x - rgb[i]) <= tol);
  const isBuilding = (c) => near(c, hex(BUILDING_FILL), 60) || near(c, hex(BUILDING_3D), 60);
  const hidden = (page) => page.evaluate(() => {
    const m = window.__maps.at(-1);
    return ['building', 'building-3d'].map((id) => m.getLayoutProperty(id, 'visibility') ?? 'visible');
  });
  const lyon = [4.8357, 45.764];
  {
    const { page, ctx, errors } = await open(browser, base, { width: W, height: H, theme: 'day', layer: 'satellite', buildings: true });
    await moveMap(page, lyon, 17);
    let c = await mapColor(page);
    check(isRed(c), 'bâtiments, satellite jour : photo visible, aucun aplat dessus', `couleur ${c}`);
    check(JSON.stringify(await hidden(page)) === '["none","none"]', 'bâtiments, satellite jour : building et building-3d masqués', JSON.stringify(await hidden(page)));
    await page.screenshot({ path: join(SHOTS, 'v65-satellite-jour-z17.png') });
    await page.click('[data-layer="plan"]');
    await page.waitForTimeout(800);
    c = await mapColor(page);
    check(isBuilding(c), 'bâtiments, retour au plan : bâtiments de nouveau visibles', `couleur ${c}`);
    check(JSON.stringify(await hidden(page)) === '["visible","visible"]', 'bâtiments, retour au plan : visibilité rendue', JSON.stringify(await hidden(page)));
    await page.screenshot({ path: join(SHOTS, 'v65-plan-jour-z17.png') });
    await page.click('[data-layer="satellite"]');
    await page.waitForTimeout(800);
    await setTheme(page, 'night');
    c = await mapColor(page);
    check(isPhoto(c) && !isBuilding(c), 'bâtiments, jour → nuit (nouveau style) : photo visible, bâtiments masqués', `couleur ${c}`);
    await page.screenshot({ path: join(SHOTS, 'v65-satellite-nuit-z17.png') });
    // Zone sans photos : plan et bâtiments rendus.
    await moveMap(page, [7.6869, 45.0703], 17);
    c = await mapColor(page);
    check(isBuilding(c), 'bâtiments, Turin (aucune source) : plan avec ses bâtiments', `couleur ${c}`);
    await moveMap(page, lyon, 17);
    c = await mapColor(page);
    check(isPhoto(c) && !isBuilding(c), 'bâtiments, retour en France : photos et bâtiments masqués', `couleur ${c}`);
    check(errors.length === 0, 'bâtiments : aucune erreur JavaScript', errors.join(' | '));
    await ctx.close();
  }
  for (const level of ['dark', 'normal', 'light']) {
    const { page, ctx } = await open(browser, base, { width: W, height: H, theme: 'night', nightLevel: level, layer: 'satellite', buildings: true });
    await moveMap(page, lyon, 17);
    const c = await mapColor(page);
    const want = Math.round(220 * SATELLITE_NIGHT_BRIGHTNESS[level]);
    check(isPhoto(c) && Math.abs(c[0] - want) <= 20, `bâtiments, nuit ${level} : photo visible à ${SATELLITE_NIGHT_BRIGHTNESS[level]}`, `couleur ${c}, attendu ≈ ${want}`);
    if (level !== 'normal') await page.screenshot({ path: join(SHOTS, `v65-satellite-nuit-${level === 'light' ? 'clair' : 'sombre'}-z17.png`) });
    await ctx.close();
  }
  {
    const madrid = [-3.7038, 40.4168];
    const { page, ctx } = await open(browser, base, { width: W, height: H, theme: 'night', nightLevel: 'light', layer: 'satellite', buildings: true, start: madrid });
    for (const z of [17, 19]) {
      await moveMap(page, madrid, z);
      const c = await mapColor(page);
      check(near(c, [0, 200, 200], 40), `bâtiments, Madrid nuit Clair zoom ${z} : photo PNOA visible, aucun aplat`, `couleur ${c}`);
      await page.screenshot({ path: join(SHOTS, `v65-espagne-nuit-z${z}.png`) });
    }
    await ctx.close();
  }
}

/**
 * Phase 7d : orthophotos hors de France. Une position par source codée (carte centrée sur la position GPS au
 * démarrage), jour et nuit, portrait et paysage : couleur de la tuile de cette source (une couleur par hôte),
 * assombrie la nuit, attribution sur la carte ; Turin (aucune source) : plan et message, jamais une couche vide.
 */
/** Carte posée sur un point (window.__maps, carte créée par la page), puis rendu. */
async function moveMap(page, [lon, lat], zoom = 14) {
  await page.waitForTimeout(1500);
  await page.evaluate(([x, y, z]) => window.__maps.at(-1).jumpTo({ center: [x, y], zoom: z }), [lon, lat, zoom]);
  await page.waitForTimeout(2000);
}

async function satelliteAbroadCheck(browser, base) {
  const places = [
    ['lu', 'Luxembourg', [6.1296, 49.6116], /ACT Luxembourg/], ['be-bru', 'Bruxelles', [4.3517, 50.8503], /UrbIS/],
    ['ch', 'Berne', [7.4474, 46.948], /swisstopo/], ['es', 'Madrid', [-3.7038, 40.4168], /Instituto Geográfico Nacional/],
    ['de-nw', 'Cologne', [6.958, 50.941], /Geobasis NRW/], ['de-rp', 'Trèves', [6.641, 49.756], /LVermGeoRP/],
    ['de-bw', 'Fribourg-en-Brisgau', [7.85, 47.995], /LGL-BW \(2026\)/], ['de-by', 'Munich', [11.575, 48.137], /Bayerische Vermessungsverwaltung/],
    ['de-he', 'Francfort', [8.682, 50.11], /Hessische Verwaltung für Bodenmanagement/],
  ];
  const norm = (c) => { const m = Math.max(1, ...c); return c.map((x) => x / m); };
  const nearest = (c) => {
    const n = norm(c);
    let best = null; let dist = Infinity;
    for (const [, id, rgb] of [['', 'ign', [220, 0, 0]], ...SAT_TILE_COLORS]) {
      const d = norm(rgb).reduce((a, x, i) => a + (x - n[i]) ** 2, 0);
      if (d < dist) { dist = d; best = id; }
    }
    return Math.max(...c) > 60 && dist < 0.15 ? best : null;
  };
  for (const [width, height] of [[412, 900], [900, 412]]) {
    for (const [id, name, start, attrib] of places) {
      const tag = `${name} ${width}×${height}`;
      const { page, ctx, stats, errors } = await open(browser, base, { width, height, theme: 'day', layer: 'satellite', start });
      await moveMap(page, start);
      let c = await mapColor(page);
      check(nearest(c) === id, `${tag} jour : photos de la source ${id}`, `couleur ${c}, tuiles ${JSON.stringify(stats.satTiles)}`);
      const text = await page.evaluate(() => document.querySelector('.maplibregl-ctrl-attrib')?.textContent ?? '');
      check(attrib.test(text), `${tag} : attribution sur la carte`, text.slice(0, 160));
      check(await page.evaluate(() => document.querySelector('#layer-message')?.hidden !== false), `${tag} : aucun message`);
      const day = c;
      await setTheme(page, 'night');
      c = await mapColor(page);
      check(nearest(c) === id && Math.max(...c) < Math.max(...day) - 20, `${tag} nuit : mêmes photos, assombries`, `couleur ${c} (jour ${day})`);
      await page.screenshot({ path: join(SHOTS, `7d-${id}-${width}x${height}-nuit.png`) });
      check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
      await ctx.close();
    }
    // Frontière France → Suisse (Jougne → Vallorbe) : la nouvelle couche s'affiche avant que l'ancienne soit masquée.
    {
      const { page, ctx } = await open(browser, base, { width, height, theme: 'day', layer: 'satellite' });
      await moveMap(page, [6.3417, 46.782]);
      const seen = await page.evaluate(() => new Promise((resolve) => {
        const m = window.__maps.at(-1);
        const vis = () => ['ign-ortho', 'sat-ch'].filter((id) => m.getLayoutProperty(id, 'visibility') === 'visible');
        const states = [vis()];
        m.jumpTo({ center: [6.3786, 46.7123] });
        states.push(vis());
        m.once('idle', () => setTimeout(() => { states.push(vis()); resolve(states); }, 50));
      }));
      check(JSON.stringify(seen) === JSON.stringify([['ign-ortho'], ['ign-ortho', 'sat-ch'], ['sat-ch']]),
        `frontière ${width}×${height} : IGN puis IGN + swisstopo pendant le chargement, puis swisstopo seul (pas de trou)`, JSON.stringify(seen));
      await ctx.close();
    }
    // Aucune source codée (Turin) : plan et message.
    const { page, ctx } = await open(browser, base, { width, height, theme: 'day', layer: 'satellite', start: [7.6869, 45.0703] });
    await moveMap(page, [7.6869, 45.0703]);
    const c = await mapColor(page);
    const msg = await page.evaluate(() => { const m = document.querySelector('#layer-message'); return m && !m.hidden ? m.textContent : ''; });
    check(isDay(c) && /Vue satellite indisponible à cet endroit/.test(msg), `Turin ${width}×${height} : plan gardé et message`, `couleur ${c}, « ${msg} »`);
    await ctx.close();
  }
}

/**
 * v53 : mémoire de l'itinéraire en arrière-plan. Guidage GPS lancé, page cachée (visibilitychange) puis rechargée
 * (appli tuée par le système) : guidage repris tel quel (« Guidage repris. »), progression gardée. Sauvegarde vieillie
 * de 13 h : en mouvement ou vitesse inconnue, aucune question ; à l'arrêt, « Reprendre l'itinéraire ? » ; « Reprendre »
 * relance le guidage. ✕ puis « Quitter » : sauvegarde effacée, rien de repris au rechargement. Itinéraire en
 * préparation (non lancé) : fiches reprises sans nouveau calcul. 412×900 jour, 900×412 nuit.
 */
async function repriseCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const readSave = (page) => page.evaluate(() => new Promise((resolve) => {
    const req = indexedDB.open('gabarit-route', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('save');
    req.onsuccess = () => {
      const g = req.result.transaction('save').objectStore('save').get('current');
      g.onsuccess = () => { resolve(g.result ?? null); req.result.close(); };
      g.onerror = () => resolve(null);
    };
    req.onerror = () => resolve(null);
  }));
  const ageSave = (page, ms) => page.evaluate((age) => new Promise((resolve) => {
    const req = indexedDB.open('gabarit-route', 1);
    req.onsuccess = () => {
      const st = req.result.transaction('save', 'readwrite').objectStore('save');
      const g = st.get('current');
      g.onsuccess = () => { const v = g.result; v.savedAt -= age; st.put(v, 'current').onsuccess = () => { req.result.close(); resolve(true); }; };
    };
  }), ms);
  const hide = (page) => page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, stats } = await open(browser, base, { width, height, theme, voice: true, directions: () => nav });
    // Itinéraire en préparation : gardé, repris sans calcul après rechargement.
    await computeRoute(page);
    await hide(page);
    await page.waitForTimeout(500);
    let save = await readSave(page);
    check(save?.kind === 'plan' && save.format === 1 && save.vehicleId === 'v1' && !JSON.stringify(save).includes('cle-factice'),
      `${tag} : itinéraire en préparation gardé (profil par identifiant, aucune clé)`, JSON.stringify({ kind: save?.kind, vehicleId: save?.vehicleId }));
    const calls = stats.directions;
    await page.reload();
    await page.waitForSelector('.route-card', { timeout: 10000 });
    check(stats.directions === calls, `${tag} : fiches reprises sans nouveau calcul`, `${calls} → ${stats.directions}`);
    check(await page.isVisible('#btn-nav-start'), `${tag} : « Démarrer » proposé après reprise`);

    // Guidage GPS, puis page cachée et appli tuée : guidage repris.
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    await drive(ctx, page, line, 50, 6);
    await hide(page);
    await page.waitForTimeout(500);
    save = await readSave(page);
    check(save?.kind === 'nav' && save.progress?.along > 0, `${tag} : guidage gardé avec sa progression`, JSON.stringify(save?.progress));
    const along = save?.progress?.along ?? 0;
    await page.reload();
    await page.waitForSelector('#nav:not([hidden])', { timeout: 10000 });
    await page.waitForTimeout(800);
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(spoken.includes('Guidage repris.') && !spoken.includes('Guidage démarré.'), `${tag} : guidage repris tout seul (moins de 12 h)`, spoken.join(' | '));
    const resumed = await readSave(page);
    check(resumed?.kind === 'nav' && Math.abs((resumed.progress?.along ?? -1) - along) < 1, `${tag} : progression gardée`, `${along} → ${resumed?.progress?.along}`);
    await page.screenshot({ path: join(SHOTS, `reprise-${width}x${height}-guidage.png`) });

    // Sauvegarde de plus de 12 h : en mouvement (vitesse inconnue), aucune question ; à l'arrêt, la question.
    await ageSave(page, 13 * 3600 * 1000);
    await setGeo(page, { lon: line[5][0], lat: line[5][1], accuracy: 5 });
    await page.reload();
    await page.waitForTimeout(2500);
    check(!(await page.isVisible('#nav')) && !(await page.isVisible('#resume-panel')), `${tag} : plus de 12 h, vitesse inconnue → rien repris, rien demandé`);
    for (let i = 0; i < 4; i += 1) {
      await setGeo(page, { lon: line[5][0], lat: line[5][1], accuracy: 5, speed: 0 });
      await page.waitForTimeout(2000);
    }
    check(await page.isVisible('#resume-panel') && /Reprendre l'itinéraire \?/.test(await page.textContent('#resume-panel')),
      `${tag} : à l'arrêt, « Reprendre l'itinéraire ? »`);
    await page.screenshot({ path: join(SHOTS, `reprise-${width}x${height}-question.png`) });
    await noHorizontalScroll(page, `${tag} question de reprise`);
    // En roulant : la question disparaît, la sauvegarde reste.
    await setGeo(page, { lon: line[6][0], lat: line[6][1], accuracy: 5, speed: 15 });
    await page.waitForTimeout(4500);
    check(!(await page.isVisible('#resume-panel')) && !!(await readSave(page)), `${tag} : en roulant, question cachée, sauvegarde gardée`);
    for (let i = 0; i < 4; i += 1) {
      await setGeo(page, { lon: line[6][0], lat: line[6][1], accuracy: 5, speed: 0 });
      await page.waitForTimeout(2000);
    }
    await page.click('#btn-resume-yes');
    await page.waitForSelector('#nav:not([hidden])', { timeout: 10000 });
    check(true, `${tag} : « Reprendre » relance le guidage`);

    // ✕ puis « Quitter » : sauvegarde effacée, rien de repris.
    await page.click('#btn-nav-stop');
    await page.click('#btn-nav-quit');
    await page.waitForTimeout(500);
    check((await readSave(page)) === null, `${tag} : « Quitter » efface la sauvegarde`);
    await hide(page);
    await page.waitForTimeout(300);
    check((await readSave(page)) === null, `${tag} : rien de regardé après « Quitter » (même en arrière-plan)`);
    await page.reload();
    await page.waitForTimeout(2000);
    check(!(await page.isVisible('#nav')) && !(await page.isVisible('#resume-panel')), `${tag} : rechargement après « Quitter » : rien de repris`);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // IndexedDB refusé (navigation privée) ou plein (QuotaExceededError) : guidage normal, aucune erreur.
  for (const mode of ['refusé', 'plein']) {
    const tag = `IndexedDB ${mode}`;
    const { page, ctx, errors } = await open(browser, base, { width: 412, height: 900, theme: 'day', voice: true, directions: () => nav });
    await ctx.addInitScript((m) => {
      if (m === 'refusé') indexedDB.open = () => { throw new DOMException('refusé', 'SecurityError'); };
      else IDBObjectStore.prototype.put = () => { throw new DOMException('plein', 'QuotaExceededError'); };
    }, mode);
    await page.reload();
    await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
    await computeRoute(page);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    await drive(ctx, page, line, 50, 4);
    await hide(page);
    await page.waitForTimeout(500);
    const instr = await page.textContent('#nav-instr');
    check(await page.isVisible('#nav') && !!instr && !/Recherche du signal/.test(instr), `${tag} : guidage normal`, instr);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

async function contextLossCheck(browser, base) {
  const { page, ctx } = await open(browser, base, { width: 412, height: 900, theme: 'night' });
  // Canevas vide = magenta (le fond de la carte nuit, #14161C, se confondrait avec celui de la page).
  await page.addStyleTag({ content: '.map { background: #ff00ff !important; }' });
  await computeRoute(page);
  await startSim(page);
  const before = await mapColor(page);
  check(isNight(before), 'guidage : carte dessinée avant la perte', `couleur ${before}`);

  // 1. Perte puis restauration du contexte WebGL.
  await page.evaluate(() => {
    const cv = document.querySelector('.maplibregl-canvas');
    const gl = cv.getContext('webgl2') || cv.getContext('webgl');
    window.__lose = gl.getExtension('WEBGL_lose_context');
    window.__lose.loseContext();
  });
  await page.waitForTimeout(800);
  await page.evaluate(() => window.__lose.restoreContext());
  await page.waitForTimeout(2500);
  let after = await mapColor(page);
  check(isNight(after), 'contexte WebGL perdu puis restauré : carte redessinée', `couleur ${after}`);
  check(await page.isVisible('#nav'), 'guidage toujours actif après restauration');

  // 2. Perte sans restauration, puis retour au premier plan : carte recréée.
  await page.evaluate(() => {
    const cv = document.querySelector('.maplibregl-canvas');
    const gl = cv.getContext('webgl2') || cv.getContext('webgl');
    gl.getExtension('WEBGL_lose_context').loseContext();
  });
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(4500);
  after = await mapColor(page);
  check(isNight(after), 'contexte perdu sans restauration + retour visible : carte recréée', `couleur ${after}`);
  const instr = await page.textContent('#nav-instr');
  check(await page.isVisible('#nav') && !!instr, 'guidage toujours actif après recréation', instr ?? '');
  const routeShown = await page.evaluate(() => document.querySelectorAll('.maplibregl-canvas').length);
  check(routeShown === 1, 'une seule carte dans la page', String(routeShown));
  const me = await page.evaluate(() => document.querySelectorAll('.me-marker').length);
  check(me === 1, 'repère du véhicule remis sur la nouvelle carte', String(me));
  await page.screenshot({ path: join(SHOTS, 'contexte-recree.png') });
  await ctx.close();
}

async function parkedCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  // Avec les aires de la copie simulée (repères sur la carte, encart « Prochaines aires » ouvert) : avant le correctif
  // (v20), chaque position déplaçait flèche et caméra et MapLibre remettait à jour chaque repère → 144 images pour 8
  // positions.
  const { page, ctx, stats } = await open(browser, base, { width: 360, height: 760, directions: () => nav });
  await page.fill('#to-input', 'Lyon');
  await page.waitForSelector('#to-list li.suggest-row');
  await page.dispatchEvent('#to-list li.suggest-row', 'click');
  await page.click('#btn-route');
  await page.waitForSelector('#btn-nav-start:not([hidden])');
  const [lon, lat] = nav.features[0].geometry.coordinates[3];
  await setGeo(page, { lon, lat, accuracy: 10, speed: 0 });
  await page.click('#btn-nav-start');
  await page.waitForTimeout(1500);
  const before = stats.directions;
  await navAreas(page);
  await page.waitForTimeout(300);
  // Aire à ≈ 150 m au nord du tracé, GPS qui dérive (jusqu'à 60 m), précision 15 m, camion arrêté.
  for (let i = 0; i < 14; i += 1) {
    if (i === 6) {
      Object.assign(stats, { rafAt6: await page.evaluate(() => {
        window.__areaRow = document.querySelector('#nav-areas-list li');
        return window.__raf;
      }) });
    }
    const r = 60 * Math.abs(Math.sin(i * 0.9));
    const a = (i * 137 * Math.PI) / 180;
    await setGeo(page, { lat: lat + (150 + r * Math.cos(a)) / 110540,
      lon: lon + (r * Math.sin(a)) / (111320 * Math.cos((lat * Math.PI) / 180)), accuracy: 15, speed: 0 });
    await page.waitForTimeout(1000);
  }
  // Camion arrêté (vitesse GPS 0) : une image par position, pas d'interpolation d'1 s en continu. MapLibre ajoute
  // quelques images après chaque déplacement de caméra (fondu) ; avec l'interpolation continue, Chromium sans écran
  // en comptait plusieurs centaines par position (≈ 600 / position mesurées avant ce correctif).
  const parkedRaf = (await page.evaluate(() => window.__raf)) - stats.rafAt6;
  const shown = await page.evaluate(() => ({
    markers: document.querySelectorAll('.area-marker').length,
    rows: document.querySelectorAll('#nav-areas-list li').length,
    same: !!window.__areaRow && window.__areaRow === document.querySelector('#nav-areas-list li'),
  }));
  check(shown.markers > 0 && shown.rows > 0, 'aires affichées (repères et encart ouvert)', `${shown.markers} repère(s), ${shown.rows} ligne(s)`);
  // Seuil strict : au plus une image par position (0 mesurée après le correctif, 144 avant).
  check(parkedRaf <= 8, 'camion arrêté, GPS qui dérive, aires affichées : rien à redessiner', `${parkedRaf} rAF pour 8 positions`);
  check(shown.same, 'encart « Prochaines aires » inchangé : lignes non reconstruites');
  check(stats.directions === before, 'arrêté sur une aire, GPS qui dérive : aucun recalcul', `${stats.directions - before} requête(s)`);
  check(await page.isVisible('#btn-nav-reroute'), 'bouton « Recalculer d\'ici » proposé');
  await noHorizontalScroll(page, '360 px guidage, proposition de recalcul');
  await page.screenshot({ path: join(SHOTS, '360-arret-hors-trace.png') });
  await page.click('#btn-nav-reroute');
  await page.waitForTimeout(1500);
  check(stats.directions === before + 1, 'recalcul seulement après l\'appui', `${stats.directions - before} requête(s)`);
  await ctx.close();
}

/** Nombre d'appels à requestAnimationFrame pendant ms (compteur posé par open()). */
async function rafCalls(page, ms) {
  const a = await page.evaluate(() => window.__raf);
  await page.waitForTimeout(ms);
  return (await page.evaluate(() => window.__raf)) - a;
}

async function comfortCheck(browser, base) {
  for (const [width, height] of [[360, 760], [1280, 800]]) {
    const nav = fixture('ors-directions-nav.json');
    const { page, ctx, stats, errors } = await open(browser, base, { width, height, directions: () => nav });
    // Réglages : couleur de la flèche, voix, musique.
    await openSettings(page);
    await page.check('input[name="arrow-color"][value="violet"]');
    const fill = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--arrow-fill').trim());
    check(fill === '#7b2fbf', `${width} px : couleur de la flèche appliquée`, fill);
    check(await page.isVisible('#voice-name') && await page.isVisible('#voice-rate') && await page.isVisible('#voice-volume'),
      `${width} px : réglages de la voix (liste, vitesse, volume)`);
    const music = await page.textContent('#voice-music');
    check(/Musique/.test(music ?? ''), `${width} px : phrase sur la musique`, music?.slice(0, 50));
    await noHorizontalScroll(page, `${width} px Réglages`);
    // Version en bas de Réglages : sans service worker actif (bloqué ici) → « version inconnue ».
    const ver = await page.evaluate(() => {
      const line = document.querySelector('#app-version');
      const body = line.closest('.dialog-body');
      const b = line.getBoundingClientRect(); const d = body.getBoundingClientRect();
      return { text: line.textContent, last: body.lastElementChild === line, inside: b.left >= d.left && b.right <= d.right,
        small: parseFloat(getComputedStyle(line).fontSize) < parseFloat(getComputedStyle(document.body).fontSize) };
    });
    check(ver.text === 'version inconnue' && ver.last && ver.inside && ver.small,
      `${width} px : « version inconnue » en petit tout en bas de Réglages (pas de service worker)`, JSON.stringify(ver));
    await page.screenshot({ path: join(SHOTS, `${width}-reglages.png`), fullPage: true });
    await page.click('#dlg-settings [data-close]');
    // Service worker actif qui répond (faux contrôleur, même message que sw.js) → « Gabarit vN ».
    const swVersion = readFileSync(join(ROOT, 'sw.js'), 'utf8').match(/const VERSION = '([^']+)';/)[1];
    await page.evaluate((v) => {
      const controller = { postMessage: (m, [port]) => { if (m.type === 'GET_VERSION') port.postMessage({ type: 'VERSION', version: v }); } };
      Object.defineProperty(navigator.serviceWorker, 'controller', { configurable: true, get: () => controller });
    }, swVersion);
    await openSettings(page);
    await page.waitForTimeout(200);
    const verOk = await page.textContent('#app-version');
    check(verOk === `Gabarit ${swVersion}`, `${width} px : version du service worker actif affichée`, verOk);
    await noHorizontalScroll(page, `${width} px Réglages avec version`);
    await page.click('#dlg-settings [data-close]');
    // Partager Gabarit : guide pas à pas.
    await page.click('#btn-share');
    const steps = await page.locator('#install-steps li').count();
    check(steps === 4, `${width} px : guide d'installation (4 étapes)`, String(steps));
    await noHorizontalScroll(page, `${width} px Partager`);
    await page.click('#dlg-share [data-close]');

    // Guidage réel (GPS émulé) : boutons de carte, nom de la route, satellite, jour plus clair.
    await page.fill('#to-input', 'Lyon');
    await page.waitForSelector('#to-list li.suggest-row');
    await page.dispatchEvent('#to-list li.suggest-row', 'click');
    await page.click('#btn-route');
    await page.waitForSelector('#btn-nav-start:not([hidden])');
    const line = nav.features[0].geometry.coordinates;
    await setGeo(page, { lon: line[0][0], lat: line[0][1], speed: 0 });
    await page.click('#btn-nav-start');
    await drive(ctx, page, line, 50, 6);
    check(await page.isVisible('#btn-nav-overview') && await page.isVisible('#btn-nav-compass') && await page.isVisible('#btn-nav-search')
      && await page.isVisible('#btn-nav-voice') && !(await page.isVisible('#btn-nav-recenter')),
    `${width} px : boutons ronds en guidage (Recentrer seulement si la carte a bougé)`);
    const road = await page.textContent('#nav-road');
    check(await page.isVisible('#nav-road') && /Route de Lyon|D 306/.test(road ?? ''), `${width} px : nom de la route en cours`, road);
    // v53 : pastille SOUS le camion, centrée sur lui, écusson du numéro à gauche, une ligne.
    const pill = await pillUnderVehicle(page);
    check(pill.ok, `${width} px : pastille de la rue sous le camion, centrée, écusson à gauche`, JSON.stringify(pill));
    const bg = await page.evaluate(() => getComputedStyle(document.querySelector('.nav-maneuver')).backgroundColor);
    check(bg === 'rgb(20, 22, 28)', `${width} px : bandeau noir Panier Perdu, même de jour (2c-a)`, bg);
    // v53 : colonne de droite ≥ 40 px (environ 25 % plus petite), boutons du panneau du bas ≥ 56 px.
    const round = await page.$$eval('#nav .nav-mapbtns .nav-round', (n) => n.filter((b) => b.getClientRects().length)
      .map((b) => Math.round(Math.min(b.getBoundingClientRect().width, b.getBoundingClientRect().height))));
    check(round.length >= 4 && round.every((x) => x >= 40), `${width} px : boutons ronds de la colonne d'au moins 40 px`, round.join(', '));
    const low = await page.$$eval('#nav .nav-bottom .nav-round', (n) => n.filter((b) => b.getClientRects().length)
      .map((b) => Math.round(Math.min(b.getBoundingClientRect().width, b.getBoundingClientRect().height))));
    check(low.length >= 1 && low.every((x) => x >= 56), `${width} px : boutons du panneau du bas d'au moins 56 px`, low.join(', '));
    await noHorizontalScroll(page, `${width} px guidage (boutons de carte)`);
    const over = await overflowingNavText(page);
    check(over.length === 0, `${width} px guidage : textes dans leurs cases`, over.join(' ; '));
    await page.screenshot({ path: join(SHOTS, `${width}-guidage-7c.png`) });

    await page.click('#btn-nav-overview');
    await page.waitForTimeout(900);
    check(await page.getAttribute('#btn-nav-overview', 'aria-pressed') === 'true'
      && await page.getAttribute('#btn-nav-recenter', 'aria-pressed') === 'false', `${width} px : vue d'ensemble en un appui`);
    await page.screenshot({ path: join(SHOTS, `${width}-vue-ensemble.png`) });
    await page.click('#btn-nav-recenter');
    check(await page.getAttribute('#btn-nav-recenter', 'aria-pressed') === 'true', `${width} px : recentrer en un appui`);

    const tiles = stats.tiles;
    await navLayer(page);
    await drive(ctx, page, line.slice(1), 50, 2);
    await page.waitForTimeout(800);
    check(stats.tiles > tiles && isRed(await mapColor(page)), `${width} px : satellite en guidage en un appui`, `${stats.tiles - tiles} tuiles`);
    check(/Plan/.test(await navLayerText(page)), `${width} px : le bouton propose ensuite le plan`);
    await page.screenshot({ path: join(SHOTS, `${width}-guidage-satellite.png`) });

    // Flèche fluide : plus de requestAnimationFrame quand aucune position n'arrive.
    await navLayer(page); // retour au plan (pas de tuiles qui se chargent)
    await page.waitForTimeout(2000);
    const calls = await rafCalls(page, 2000);
    check(calls <= 2, `${width} px : aucun rendu continu sans nouvelle position`, `${calls} rAF en 2 s`);
    const moving = page.evaluate(() => window.__raf);
    await setGeo(page, { lon: line[2][0], lat: line[2][1], speed: 14, heading: 90 });
    await page.waitForTimeout(500);
    const during = (await page.evaluate(() => window.__raf)) - await moving;
    check(during >= 10, `${width} px : flèche animée entre deux positions`, `${during} rAF en 0,5 s`);

    await stopGuidance(page);
    await page.waitForTimeout(800);
    check(isDay(await mapColor(page)), `${width} px : après le guidage, retour au plan mémorisé`);
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

async function destinationsCheck(browser, base) {
  const { page, ctx, stats } = await open(browser, base, { width: 360, height: 760 });
  // Coordonnées saisies : proposées sans appel Pelias.
  const before = stats.pelias;
  await page.fill('#to-input', '48°41\'31.6"N 6°11\'03.8"E');
  await page.waitForSelector('#to-list li.suggest-row');
  const label = await page.textContent('#to-list li.suggest-row');
  check(label === '48,69211, 6,18439', 'coordonnées DMS reconnues', label);
  await page.dispatchEvent('#to-list li.suggest-row', 'click');
  check(stats.pelias === before, 'aucun appel au géocodage pour des coordonnées', String(stats.pelias - before));
  await page.fill('#from-input', '48.6921, 6.1844');
  await page.waitForSelector('#from-list li.suggest-row');
  check(await page.textContent('#from-list li.suggest-row') === '48,69210, 6,18440', 'coordonnées décimales reconnues');
  await page.dispatchEvent('#from-list li.suggest-row', 'click');
  await page.click('#btn-route');
  await page.waitForSelector('.route-card', { timeout: 10000 });
  check(true, 'itinéraire calculé depuis des coordonnées');

  // Appui long (doigt, 800 ms) sur la carte : « Aller ici ».
  const box = await page.locator('#map').boundingBox();
  const x = box.x + box.width * 0.3;
  const y = box.y + box.height * 0.55;
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await page.waitForTimeout(800);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForSelector('#press-sheet:not([hidden])', { timeout: 3000 });
  await noHorizontalScroll(page, '360 px appui long');
  check(await page.isVisible('#btn-press-to') && await page.isVisible('#btn-press-from'), 'appui long : « Aller ici » et « Partir d\'ici » visibles');
  await page.screenshot({ path: join(SHOTS, '360-appui-long.png') });
  const popupText = await page.textContent('#press-coords');
  await page.click('#btn-press-to');
  const to = await page.inputValue('#to-input');
  check(/^\d+,\d{5}, \d+,\d{5}$/.test(to) && popupText.endsWith(to), '« Aller ici » remplit l\'arrivée', to);
  check(!(await page.isVisible('#press-sheet')), 'choix fermé après l\'appui');
  // Appui court : rien.
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await page.waitForTimeout(150);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(800);
  check(!(await page.isVisible('#press-sheet')), 'appui court : rien');
  // Clic droit (souris) : « Partir d'ici ».
  await page.mouse.click(x + 20, y, { button: 'right' });
  await page.waitForSelector('#press-sheet:not([hidden])');
  await page.click('#btn-press-from');
  check(/^\d+,\d{5}, \d+,\d{5}$/.test(await page.inputValue('#from-input')), '« Partir d\'ici » remplit le départ');
  // Pendant le guidage : pas d'appui long.
  await startSim(page);
  await page.mouse.click(x, y, { button: 'right' });
  await page.waitForTimeout(500);
  check(!(await page.isVisible('#press-sheet')), 'guidage : pas d\'appui long');
  await ctx.close();
}

/** État de la caméra vu de l'écran : échelle (zoom) et position de la flèche du camion. */
async function cameraView(page) {
  return page.evaluate(() => {
    const b = document.querySelector('.me-marker')?.getBoundingClientRect();
    return {
      scale: document.querySelector('.maplibregl-ctrl-scale')?.textContent ?? '',
      me: b ? [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)] : null,
    };
  });
}

/**
 * Vue d'ensemble avec des positions envoyées comme le vrai GPS (une par seconde, vitesse fournie), en plan puis en
 * satellite : la caméra doit quitter le camion et y rester jusqu'à « Recentrer » (ou 15 s en roulant).
 */
async function overviewGpsCheck(browser, base) {
  for (const layer of ['plan', 'satellite']) {
    const nav = fixture('ors-directions-nav.json');
    const { page, ctx, errors } = await open(browser, base, { width: 412, height: 900, directions: () => nav });
    await page.fill('#to-input', 'Lyon');
    await page.waitForSelector('#to-list li.suggest-row');
    await page.dispatchEvent('#to-list li.suggest-row', 'click');
    await page.click('#btn-route');
    await page.waitForSelector('#btn-nav-start:not([hidden])');
    const line = nav.features[0].geometry.coordinates;
    await setGeo(page, { lon: line[0][0], lat: line[0][1], speed: 0 });
    await page.click('#btn-nav-start');
    if (layer === 'satellite') await navLayer(page);
    // Positions GPS le long du tracé, une par seconde, à 50 km/h, sans s'arrêter pendant les vérifications.
    const step = 50 / 3.6;
    const cum = [0];
    for (let i = 1; i < line.length; i += 1) {
      const [a, b] = [line[i - 1], line[i]];
      cum.push(cum[i - 1] + Math.hypot((b[0] - a[0]) * 111320 * Math.cos((a[1] * Math.PI) / 180), (b[1] - a[1]) * 110540));
    }
    let t = 0;
    let driving = true;
    const feeder = (async () => {
      while (driving) {
        t += step;
        let i = cum.findIndex((c) => c > t);
        if (i < 1) i = cum.length - 1;
        const f = Math.min(1, (t - cum[i - 1]) / (cum[i] - cum[i - 1] || 1));
        const [a, b] = [line[i - 1], line[i]];
        await setGeo(page, { lon: a[0] + (b[0] - a[0]) * f, lat: a[1] + (b[1] - a[1]) * f, accuracy: 5, speed: step, heading: 90 });
        await page.waitForTimeout(1000);
      }
    })();
    await page.waitForTimeout(5000);
    const followed = await cameraView(page);
    await page.click('#btn-nav-overview');
    await page.waitForTimeout(1500);
    const ov1 = await cameraView(page);
    check(ov1.scale !== followed.scale, `${layer} : vue d'ensemble, la carte dézoome (vrai GPS)`, `${followed.scale} → ${ov1.scale}`);
    await page.waitForTimeout(5000);
    const ov2 = await cameraView(page);
    check(ov2.scale === ov1.scale, `${layer} : vue d'ensemble gardée pendant que les positions arrivent`, `${ov1.scale} → ${ov2.scale}`);
    check(!!ov1.me && !!ov2.me && (ov1.me[0] !== ov2.me[0] || ov1.me[1] !== ov2.me[1]),
      `${layer} : en vue d'ensemble, la carte ne suit plus le camion`, `${ov1.me} → ${ov2.me}`);
    await page.screenshot({ path: join(SHOTS, `412-vue-ensemble-gps-${layer}.png`) });
    await page.click('#btn-nav-recenter');
    await page.waitForTimeout(2500);
    const back = await cameraView(page);
    check(back.scale === followed.scale, `${layer} : « Recentrer » revient sur le camion`, `${ov2.scale} → ${back.scale}`);
    // 15 s en roulant : retour automatique au suivi.
    await page.click('#btn-nav-overview');
    await page.waitForTimeout(10000);
    check((await cameraView(page)).scale !== followed.scale, `${layer} : vue d'ensemble encore là après 10 s`);
    await page.waitForTimeout(6500);
    const auto = await cameraView(page);
    check(auto.scale === followed.scale && await page.getAttribute('#btn-nav-recenter', 'aria-pressed') === 'true',
      `${layer} : retour au suivi après 15 s en roulant`, auto.scale);
    driving = false;
    await feeder;
    check(errors.length === 0, `${layer} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Appui long puis saisie : effacer le champ et taper une autre adresse doit oublier le point de la carte
 * (arrivée et départ), comme une suggestion choisie puis effacée.
 */
async function pressThenTypeCheck(browser, base) {
  const bodies = [];
  const { page, ctx } = await open(browser, base, { width: 360, height: 760, directions: (body) => {
    bodies.push(body);
    return fixture('ors-directions-nav.json');
  } });
  const cdp = await ctx.newCDPSession(page);
  const longPress = async (dx) => {
    const box = await page.locator('#map').boundingBox();
    const x = box.x + box.width * 0.3 + dx;
    const y = box.y + box.height * 0.55;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page.waitForTimeout(800);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForSelector('#press-sheet:not([hidden])', { timeout: 3000 });
  };
  const pins = () => page.evaluate(() => [...document.querySelectorAll('.maplibregl-marker')]
    .filter((m) => m.querySelector('[fill="#7b2fbf"]')).length);
  const typeAndPick = async (sel, list) => {
    // Comme au doigt : toucher le milieu du texte, effacer touche par touche, taper, puis toucher la première
    // suggestion affichée dès qu'il y en a une.
    await page.click(sel);
    const n = (await page.inputValue(sel)).length;
    for (let i = 0; i < n; i += 1) await page.keyboard.press('Backspace', { delay: 15 });
    await page.keyboard.type('Lyon', { delay: 30 });
    await page.waitForSelector(`${list} li.suggest-row`);
    await page.dispatchEvent(`${list} li.suggest-row`, 'click');
  };
  // Arrivée.
  await longPress(0);
  await page.click('#btn-press-to');
  const pressed = await page.inputValue('#to-input');
  check(await pins() === 1, '« Aller ici » : repère du point choisi sur la carte');
  await typeAndPick('#to-input', '#to-list');
  check(await pins() === 0, 'saisie après « Aller ici » : repère de la carte retiré');
  // Départ.
  await longPress(30);
  await page.click('#btn-press-from');
  check(await pins() === 1, '« Partir d\'ici » : repère du point choisi sur la carte');
  await typeAndPick('#from-input', '#from-list');
  check(await page.inputValue('#from-input') === 'Lyon, France', 'départ : suggestion de l\'adresse tapée choisie',
    await page.inputValue('#from-input'));
  check(await pins() === 0, 'saisie après « Partir d\'ici » : repère de la carte retiré');
  await page.click('#btn-route');
  await page.waitForSelector('.route-card', { timeout: 10000 });
  const lyon = fixture('pelias-autocomplete.json').features[0].geometry.coordinates;
  const [start, end] = bodies.at(-1).coordinates;
  check(end[0] === lyon[0] && end[1] === lyon[1], 'arrivée = adresse tapée, pas le point de l\'appui long',
    `${end} (appui long ${pressed})`);
  check(start[0] === lyon[0] && start[1] === lyon[1], 'départ = adresse tapée, pas le point de l\'appui long', `${start}`);
  await ctx.close();
}

// ───────── Phase 9 : aires et parkings PL ─────────

/**
 * Liste, repères, fiche + « Mon avis », encart en guidage avec un GPS émulé comme le vrai : aires lues dans la copie
 * data/aires-osm/ sans Overpass (phase 9b). Puis trajet hors de la zone couverte (Overpass, serveur de secours,
 * cache), deux serveurs en échec, copie absente.
 */
async function areasCheck(browser, base) {
  for (const [width, height] of [[360, 760], [1280, 800]]) {
    const nav = fixture('ors-directions-nav.json');
    const line = nav.features[0].geometry.coordinates;
    const { page, ctx, stats, errors } = await open(browser, base, {
      width, height, directions: () => nav, official: fixture('aires-pl.json'),
      overpass: () => fixture('overpass-aires.json'),
    });
    await computeRoute(page);
    await page.waitForSelector('#areas-list li', { timeout: 10000 });
    const rows = await page.$$eval('#areas-list .area-row', (n) => n.map((b) => ({ text: b.textContent, other: b.classList.contains('other-side') })));
    check(rows.length === 5, `${width} px : liste des aires du trajet`, `${rows.length} aires`);
    check(rows.filter((r) => r.other).length === 1 && rows.find((r) => r.other)?.text.includes('autre sens ?'),
      `${width} px : aire de l'autre côté en gris « autre sens ? »`);
    check(rows[0].text.includes('km 1') && rows[0].text.includes('40 places PL') && /\d\d:\d\d/.test(rows[0].text),
      `${width} px : km, heure d'arrivée et places PL`, rows[0].text);
    check(stats.overpass.length === 0 && stats.copy.includes('index.json') && stats.copy.length >= 2,
      `${width} px : aires lues dans la copie, aucune requête Overpass`, `${stats.overpass.length} requêtes ; ${stats.copy.join(', ')}`);
    check((await page.textContent('.areas-credit')).includes('ODbL, copie du 01/12/2026'), `${width} px : date de la copie dans la note de source`,
      await page.textContent('.areas-credit'));
    const markers = await page.$$eval('.area-marker', (n) => n.map((m) => m.classList.contains('other-side')));
    check(markers.length === 5 && markers.filter(Boolean).length === 1, `${width} px : repères des aires sur la carte`,
      `${markers.length} repères`);
    await noHorizontalScroll(page, `${width} px liste des aires`);
    await page.locator('#areas').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}-aires-liste.png`) });

    // Toucher un repère = sa fiche ; « Mon avis » hors guidage.
    await page.locator('.area-marker:not(.other-side)').first().click();
    await page.waitForSelector('#dlg-area[open]');
    check((await page.textContent('#area-title')) === 'Aire PL de Test-Est', `${width} px : toucher un repère ouvre sa fiche`,
      await page.textContent('#area-title'));
    check((await page.textContent('#area-sources')).includes('copie du 01/12/2026'), `${width} px : fiche, date de la copie OSM`,
      await page.textContent('#area-sources'));
    check(await page.isEnabled('[data-avis="full"]'), `${width} px : « Mon avis » possible à l'arrêt`);
    await noHorizontalScroll(page, `${width} px fiche d'une aire`);
    await page.screenshot({ path: join(SHOTS, `${width}-aire-fiche.png`) });
    await page.click('[data-avis="full"]');
    check((await page.textContent('#area-last')).includes('Plein à l\'instant'), `${width} px : avis affiché sur la fiche`);
    await page.click('#dlg-area [data-close]');
    check((await page.textContent('#areas-list')).includes('Plein à l\'instant'), `${width} px : avis affiché dans la liste`);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).areaReports?.length ?? 0);
    check(saved === 1, `${width} px : avis gardé sur l'appareil (données exportées)`, `${saved}`);

    // Même trajet recalculé : mêmes aires, aucune requête Overpass.
    await page.click('#btn-route');
    await page.waitForTimeout(1500);
    check(stats.overpass.length === 0 && (await page.$$('#areas-list li')).length === 5,
      `${width} px : même trajet recalculé sans requête Overpass`, `${stats.overpass.length} requêtes`);

    // Guidage avec le GPS émulé (une position par seconde, vitesse fournie).
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForTimeout(1500);
    check(await page.isHidden('#nav-areas'), `${width} px : encart fermé au départ`);
    await navAreas(page);
    const navRows = async () => page.$$eval('#nav-areas-list .nav-area', (n) => n.map((b) => ({
      name: b.querySelector('.nav-area-name').textContent, dist: b.querySelector('.nav-area-dist').textContent,
      eta: b.querySelector('.nav-area-eta').textContent, places: b.querySelector('.nav-area-places').textContent,
    })));
    await drive(ctx, page, line, 50, 4);
    const r1 = await navRows();
    // Phase 2d : toutes les aires du sens de circulation (15 au plus), dans l'ordre de la route.
    check(r1.length >= 3 && r1.length <= 15 && r1[0].name === 'Aire PL de Test-Est' && /\d\d:\d\d/.test(r1[0].eta) && r1[0].places === '40 places PL',
      `${width} px : liste des aires (nom, distance, heure, places)`, `${r1.length} ligne(s) ; ${JSON.stringify(r1[0])}`);
    check(r1.every((r) => r.name !== 'Aire de l\'Autre-Sens'), `${width} px : aire de l'autre sens hors de l'encart`);
    await noHorizontalScroll(page, `${width} px guidage, encart des aires`);
    const over = await page.evaluate(() => [...document.querySelectorAll('#nav-areas *')]
      .filter((n) => n.getClientRects().length && n.childElementCount === 0 && n.scrollWidth > n.clientWidth + 1)
      .map((n) => n.textContent));
    check(over.length === 0, `${width} px : textes de l'encart dans leurs cases`, over.join(' ; '));
    const overNav = await overflowingNavText(page);
    check(overNav.length === 0, `${width} px : guidage, textes dans leurs cases avec l'encart`, overNav.join(' ; '));
    await page.screenshot({ path: join(SHOTS, `${width}-aires-guidage.png`) });
    await drive(ctx, page, line, 50, 12); // repart du début : 110 m plus loin qu'avant, au-delà de l'arrondi à 50 m
    const r2 = await navRows();
    const km = (t) => (t === 'Ici' ? 0 : Number.parseFloat(t.replace(',', '.')) * (t.endsWith(' km') ? 1000 : 1));
    check(km(r2[0].dist) < km(r1[0].dist), `${width} px : distance mise à jour à chaque position`, `${r1[0].dist} → ${r2[0].dist}`);
    // Toucher une aire en roulant : fiche courte seulement (phase 2d), « Fiche complète » grisée, rien ne s'ouvre.
    await page.locator('#nav-areas-list .nav-area').first().click();
    await page.waitForTimeout(300);
    check(await page.isVisible('#nav-area-card') && await page.getAttribute('#btn-nav-area-sheet', 'aria-disabled') === 'true',
      `${width} px : en roulant, fiche courte et « Fiche complète » grisée`);
    await page.click('#btn-nav-area-sheet', { force: true });
    check(!(await page.isVisible('#dlg-area')), `${width} px : en roulant, aucune fiche complète ouverte`);
    // Repère d'aire touché sur la carte en roulant : liste et fiche courte, jamais la fiche complète (R412-6-2).
    const firstId = await page.getAttribute('#nav-areas-list .nav-area', 'data-id');
    await navAreas(page); // liste fermée
    const marker = page.locator(`.area-marker[data-id="${firstId}"]`);
    await marker.dispatchEvent('click');
    await page.waitForTimeout(300);
    check(await page.isVisible('#nav-areas') && await page.isVisible('#nav-area-card') && !(await page.isVisible('#dlg-area')),
      `${width} px : en roulant, repère touché → liste et fiche courte, pas de fiche complète`);
    // À l'arrêt (moins de 5 km/h pendant 3 s) : fiche complète, avis possible.
    const here = r2.length ? line[6] : line[0];
    for (let i = 0; i < 9; i += 1) {
      await setGeo(page, { lon: here[0], lat: here[1], accuracy: 5, speed: 0 });
      await page.waitForTimeout(1000);
    }
    // À l'arrêt : repère touché → fiche courte seulement ; fiche complète par « Fiche complète ». Repère de la première
    // aire de la liste à cette position (celle d'avant a pu être dépassée).
    if (!(await page.isVisible('#nav-areas'))) await navAreas(page);
    const hereId = await page.getAttribute('#nav-areas-list .nav-area', 'data-id');
    await page.locator(`.area-marker[data-id="${hereId}"]`).dispatchEvent('click');
    await page.waitForTimeout(300);
    check(await page.isVisible('#nav-area-card') && !(await page.isVisible('#dlg-area')),
      `${width} px : à l'arrêt, repère touché → fiche courte seulement`);
    await page.click('#btn-nav-area-sheet');
    await page.waitForSelector('#dlg-area[open]');
    check(await page.isEnabled('[data-avis="ok"]'), `${width} px : « Mon avis » possible à l'arrêt en guidage`);
    await page.click('#dlg-area [data-close]');
    await navAreas(page);
    check(await page.isHidden('#nav-areas'), `${width} px : encart fermé d'un appui`);
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  const nav = fixture('ors-directions-nav.json');
  // Trajet hors de la zone couverte : une requête Overpass, serveur de secours après un échec, résultat gardé.
  {
    const { page, ctx, stats, errors } = await open(browser, base, {
      width: 360, height: 760, directions: () => nav, official: fixture('aires-pl.json'), osmCopy: 'uncovered',
      overpass: (url) => (url.includes('overpass-api.de') ? null : fixture('overpass-aires.json')),
    });
    await computeRoute(page);
    await page.waitForSelector('#areas-list li', { timeout: 10000 });
    check((await page.$$('#areas-list li')).length === 5, 'hors zone couverte : aires trouvées par Overpass');
    check(stats.overpass.length === 2 && stats.overpass[0] === 'overpass-api.de' && stats.overpass[1] !== 'overpass-api.de',
      'hors zone couverte : une requête Overpass, serveur de secours après un échec', stats.overpass.join(' → '));
    check(await page.evaluate(() => !!localStorage.getItem('gabarit.areasCache')), 'hors zone couverte : aires gardées sur l\'appareil');
    await page.click('#btn-route');
    await page.waitForTimeout(1500);
    check(stats.overpass.length === 2 && (await page.$$('#areas-list li')).length === 5,
      'hors zone couverte : même trajet recalculé sans requête Overpass', `${stats.overpass.length} requêtes`);
    check(errors.length === 0, 'hors zone couverte : aucune erreur JavaScript', errors.join(' | '));
    await ctx.close();
  }
  // Les deux serveurs Overpass en échec : « Aires indisponibles », itinéraire utilisable.
  {
    const { page, ctx, stats } = await open(browser, base, { width: 360, height: 760, directions: () => nav, overpass: () => null, osmCopy: 'uncovered' });
    await computeRoute(page);
    await page.waitForFunction(() => /indisponibles/.test(document.querySelector('#areas-status')?.textContent ?? ''), null, { timeout: 10000 });
    check(stats.overpass.length === 2 && await page.isVisible('#btn-nav-start'),
      'deux serveurs en échec : « Aires indisponibles », itinéraire utilisable', await page.textContent('#areas-status'));
    await ctx.close();
  }
  // Copie absente : message clair, aucune requête Overpass, aires officielles gardées, itinéraire utilisable.
  {
    const { page, ctx, stats } = await open(browser, base, {
      width: 360, height: 760, directions: () => nav, official: fixture('aires-pl.json'), osmCopy: null, overpass: () => fixture('overpass-aires.json'),
    });
    await computeRoute(page);
    await page.waitForFunction(() => /données non chargées/.test(document.querySelector('#areas-status')?.textContent ?? ''), null, { timeout: 10000 });
    const text = await page.textContent('#areas-status');
    check(text.startsWith('Aires indisponibles sur ce trajet (données non chargées).') && stats.overpass.length === 0
      && await page.isVisible('#btn-nav-start'), 'copie absente : « Aires indisponibles sur ce trajet (données non chargées) »', text);
    await noHorizontalScroll(page, '360 px copie des aires absente');
    await page.locator('#areas').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, '360-aires-copie-absente.png') });
    await ctx.close();
  }
}

/** Recouvrements entre boutons de carte, bandeau, encart des aires, nom de la route et barre du bas du guidage. */
async function footOverlaps(page) {
  return page.evaluate(() => {
    const vis = (n) => n && !n.hidden && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
    const box = (n) => n.getBoundingClientRect();
    const name = (n) => n.id || n.className.split(' ')[0];
    // Phase 2c : bandeau (avec « Puis » et alertes), pastille de rue, boutons ronds, rangée de la loupe, encart des
    // aires, compteur, message, panneau du bas : aucun ne recouvre un autre.
    const banner = [...document.querySelectorAll('#nav .nav-top > *, #nav .nav-alerts > *')].filter(vis)
      .filter((n) => !n.classList.contains('nav-alerts'));
    const buttons = [...document.querySelectorAll('#nav .nav-mapbtns > button')].filter(vis);
    const singles = ['#nav-road', '#nav-search', '#nav-areas', '#nav-speedo', '#nav-toast', '#nav .nav-bottom']
      .map((q) => document.querySelector(q)).filter(vis);
    const groups = [banner, buttons, ...singles.map((n) => [n])];
    const hit = (a, b) => {
      const p = box(a); const q = box(b);
      return p.left < q.right - 0.5 && q.left < p.right - 0.5 && p.top < q.bottom - 0.5 && q.top < p.bottom - 0.5;
    };
    const out = [];
    for (let i = 0; i < groups.length; i += 1) {
      for (let j = i + 1; j < groups.length; j += 1) {
        for (const a of groups[i]) for (const b of groups[j]) if (hit(a, b)) out.push(`${name(a)} × ${name(b)}`);
      }
    }
    for (let i = 0; i < buttons.length; i += 1) for (let j = i + 1; j < buttons.length; j += 1) {
      if (hit(buttons[i], buttons[j])) out.push(`${name(buttons[i])} × ${name(buttons[j])}`);
    }
    for (const a of [...banner, ...buttons, ...singles]) {
      const r = box(a);
      if (r.top < -0.5 || r.bottom > window.innerHeight + 0.5 || r.left < -0.5 || r.right > window.innerWidth + 0.5) {
        out.push(`${name(a)} hors de l'écran (${Math.round(r.left)},${Math.round(r.top)} – ${Math.round(r.right)},${Math.round(r.bottom)})`);
      }
    }
    const sizes = buttons.map((b) => Math.round(Math.min(box(b).height, box(b).width)));
    const areas = document.querySelector('#nav-areas');
    return { out, sizes, areasHeight: vis(areas) ? Math.round(box(areas).height) : 0 };
  });
}

/**
 * Boutons de carte (vue d'ensemble, recentrer, satellite, aires) et encart des aires : jamais sur le bandeau du haut
 * (consigne longue) ni sur la barre du bas, encart ouvert ou fermé ; téléphone en portrait (360, 412 px), téléphone
 * en paysage (760 × 360, 900 × 412) et tablette.
 */
async function footCheck(browser, base) {
  const long = 'Prenez la sortie 34 en direction de Villefranche-sur-Saône, Bourg-en-Bresse, Mâcon-Centre, '
    + 'Zone industrielle des Grandes Terres et Parc d’activités de la Plaine de l’Ain';
  for (const [width, height] of [[360, 760], [412, 900], [760, 360], [900, 412], [1280, 800]]) {
    const nav = fixture('ors-directions-nav.json');
    const steps = nav.features[0].properties.segments[0].steps;
    const first = steps.findIndex((st, i) => i > 0 && st.type !== 11);
    steps[first] = { ...steps[first], instruction: long };
    const line = nav.features[0].geometry.coordinates;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, directions: () => nav, overpass: () => fixture('overpass-aires.json'),
    });
    await computeRoute(page);
    await page.waitForSelector('#areas-list li', { timeout: 10000 });
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await drive(ctx, page, line, 40, 3);
    const label = `${width}×${height}`;
    const closed = await footOverlaps(page);
    check(closed.out.length === 0, `${label} guidage, encart fermé : boutons hors du bandeau et de la barre du bas`, closed.out.join(' ; '));
    check(closed.sizes.length === 5 && closed.sizes.every((h) => h >= 40), `${label} : boutons ronds d'au moins 40 px (v53)`,
      closed.sizes.join(', '));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-pied-ferme.png`) });
    await navAreas(page);
    await drive(ctx, page, line, 40, 2);
    const opened = await footOverlaps(page);
    check(opened.out.length === 0, `${label} guidage, encart ouvert : aucun recouvrement bouton / bandeau / encart`, opened.out.join(' ; '));
    check(opened.areasHeight >= 100, `${label} : encart des aires lisible`, `${opened.areasHeight} px`);
    check((await page.textContent('#nav-instr')).includes('Villefranche'), `${label} : consigne longue affichée`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-pied-encart.png`) });
    check(errors.length === 0, `${label} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Phase 5 : réglementation. Une ZFE de test (Crit'Air 3 et plus interdits) posée sur le milieu du trajet des fixtures,
 * tablette réglée un samedi à 21 h 57 (interdiction PL à 22 h pendant le trajet) ; profil sans vignette (non classé).
 * Fiches, notes, « Éviter la ZFE » (requête ORS avec avoid_polygons), puis guidage avec le GPS émulé : bandeau de
 * réglementation dans sa case, sans recouvrir les boutons de carte ; 360, 412, 800 et 1280 px.
 */
async function rulesCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const [cx, cy] = line[Math.floor(line.length / 2)];
  const d = 0.006;
  const zfe = {
    updated: '2026-03-26',
    zones: [{
      id: 'TEST-ZFE-001', name: 'Testville', start: '2025-01-01', end: null,
      pl: { critair: 'V3', hours: '24/7' }, vul: { critair: 'V3', hours: '24/7' },
      url: 'https://example.org/arrete-zfe.pdf',
      polygons: [[[[cx - d, cy - d], [cx + d, cy - d], [cx + d, cy + d], [cx - d, cy + d], [cx - d, cy - d]]]],
    }],
    voies: [],
  };
  const now = new Date('2026-11-21T21:57:00+01:00').getTime(); // samedi 21 h 57 à Paris
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800]]) {
    const avoid = [];
    const { page, ctx, errors } = await open(browser, base, {
      width, height, zfe, now, overpass: () => fixture('overpass-aires.json'),
      directions: (body) => {
        if (body.options?.avoid_polygons) avoid.push(body.options.avoid_polygons);
        return nav;
      },
    });
    await computeRoute(page);
    await page.waitForSelector('.route-card-rules', { timeout: 10000 });
    const cardRules = await page.textContent('.route-card[aria-checked="true"] .route-card-rules');
    check(/ZFE Testville interdite/.test(cardRules) && /Interdiction PL à partir de samedi 22 h/.test(cardRules),
      `${width} px : fiche, ZFE interdite et interdiction PL`, cardRules);
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent, link: li.querySelector('a')?.href ?? '' })));
    check(notes.some((n) => n.cls === 'warn' && /^ZFE Testville interdite : Crit'Air 3, 4, 5 et non classés interdits/.test(n.text)
      && n.link === 'https://example.org/arrete-zfe.pdf'), `${width} px : note ZFE avec lien vers l'arrêté`, notes.map((n) => n.text).join(' | '));
    check(notes.some((n) => n.cls === 'warn' && /Interdiction PL samedi 22 h → dimanche 22 h/.test(n.text)),
      `${width} px : note interdiction samedi 22 h → dimanche 22 h`);
    check(/Base nationale des ZFE.*ODbL.*copie du 26\/03\/2026/.test(await page.textContent('.rules-source')),
      `${width} px : source et date des données ZFE`);
    check(await page.isVisible('.btn-avoid-zfe'), `${width} px : bouton « Éviter la ZFE » à l'arrêt`);
    await noHorizontalScroll(page, `${width} px fiches et réglementation`);
    await openTripInfo(page);
    await page.locator('#route-notes').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}-reglementation.png`) });

    await page.click('.btn-avoid-zfe');
    await page.waitForSelector('.route-card:has-text("Sans ZFE")', { timeout: 10000 });
    check(avoid.length === 1 && avoid[0].type === 'MultiPolygon' && avoid[0].coordinates.length === 1,
      `${width} px : « Éviter la ZFE » = une requête ORS avec avoid_polygons`, JSON.stringify(avoid[0] ?? null).slice(0, 80));
    check((await page.textContent('.route-card[aria-checked="true"]')).includes('Sans ZFE'), `${width} px : itinéraire « Sans ZFE » choisi`);
    check(/passe encore par : Testville/.test(await page.textContent('#message')),
      `${width} px : prévient si l'itinéraire sans ZFE y passe encore`);
    await noHorizontalScroll(page, `${width} px après « Éviter la ZFE »`);

    // Guidage avec le GPS émulé (une position par seconde, vitesse fournie) : bandeau, aucune saisie.
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await drive(ctx, page, line, 50, 4);
    const rule = await page.textContent('#nav-rule');
    check(await page.isVisible('#nav-rule') && /ZFE Testville dans [\d,]+ (km|m) : interdite à ce véhicule/.test(rule)
      && /Interdiction PL dans \d+ min \(samedi 22 h\)/.test(rule), `${width} px : bandeau ZFE et interdiction en guidage`, rule);
    check((await page.$$('#nav-rule button, #nav-rule input')).length === 0, `${width} px : bandeau sans bouton ni saisie`);
    const over = await overflowingNavText(page);
    check(over.length === 0, `${width} px : textes du guidage dans leurs cases`, over.join(' ; '));
    const foot = await footOverlaps(page);
    check(foot.out.length === 0, `${width} px : boutons de carte hors du bandeau de réglementation`, foot.out.join(' ; '));
    await noHorizontalScroll(page, `${width} px guidage, réglementation`);
    await page.screenshot({ path: join(SHOTS, `${width}-reglementation-guidage.png`) });
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Phase 5b : matières dangereuses. Profil ADR code C ; un tunnel de catégorie D (copie OSM simulée) posé sur le
 * milieu du trajet des fixtures. Fiche (« interdit »), notes (« la signalisation fait foi » sur chaque ligne de
 * tunnel, phrase ORS, rappel ADR, source OSM), « Éviter le tunnel » (requête ORS avec avoid_polygons), guidage avec
 * le GPS émulé (bandeau dans sa case), puis fichier absent (« Alerte tunnels indisponible »), code vide (aucune
 * alerte), profil enregistré avant la v19 repris dans Réglages (section ADR, profil sans champs ADR, nouveau calcul) ;
 * 360, 412, 800 et 1280 px. Enfin le vrai
 * service worker : « Gabarit v21 » en bas de Réglages.
 */
async function adrCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const tunnels = {
    source: 'test', license: 'ODbL', updated: '2026-11-17',
    tunnels: [{ id: 'w1', name: 'Tunnel de Test', cat: 'D', g: line.slice(10, 15) }],
  };
  const vehicle = (tunnelCode) => ({
    id: 'v1', name: 'Citerne ADR', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 90,
    hazmat: true, tunnelCode, adrClass: '3', unNumber: '1202', critair: '1',
  });
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800]]) {
    const avoid = [];
    const { page, ctx, errors } = await open(browser, base, {
      width, height, tunnels, vehicle: vehicle('C'), overpass: () => fixture('overpass-aires.json'),
      directions: (body) => {
        if (body.options?.avoid_polygons) avoid.push(body.options.avoid_polygons);
        return nav;
      },
    });
    await computeRoute(page);
    await page.waitForSelector('.route-card-rules', { timeout: 10000 });
    const card = await page.textContent('.route-card[aria-checked="true"] .route-card-rules');
    check(/Tunnel de Test interdit/.test(card), `${width} px : fiche, tunnel interdit`, card);
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
    const tun = notes.filter((n) => /^Tunnel de Test/.test(n.text));
    check(tun.length === 1 && tun[0].cls === 'warn'
      && /^Tunnel de Test \(catégorie D\) interdit au code C : vous y seriez vers km \d+ \(vers \d+ h \d\d\)\. La signalisation fait foi\.$/.test(tun[0].text),
    `${width} px : note du tunnel avec « la signalisation fait foi »`, notes.map((n) => n.text).join(' | '));
    check(notes.some((n) => /^ADR : mêmes interdictions de circulation/.test(n.text)), `${width} px : rappel ADR`);
    check(!notes.some((n) => /sans tunnel interdit/i.test(n.text)), `${width} px : jamais « sans tunnel interdit »`);
    const summary = await page.$$eval('.summary-notes li', (n) => n.map((li) => li.textContent));
    check(summary.some((t) => /OpenRouteService évite tous les tunnels.*plus long que nécessaire/.test(t)),
      `${width} px : phrase ORS (itinéraire peut être plus long)`, summary.join(' | '));
    check(summary.some((t) => /matières dangereuses, code C, classe 3, UN 1202/.test(t)), `${width} px : profil ADR dans les notes`);
    check(/OpenStreetMap \(ODbL\).*Copie OSM du 17\/11\/2026/.test(await page.textContent('.rules-source')), `${width} px : source des tunnels`);
    check(await page.isVisible('.btn-avoid-tunnel'), `${width} px : bouton « Éviter le tunnel » à l'arrêt`);
    // v48 : bouton actif seulement à l'arrêt confirmé (GPS émulé à 0 km/h ; vitesse inconnue = en mouvement).
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.waitForSelector('.btn-avoid-tunnel:not([disabled])', { timeout: 20000 });
    await noHorizontalScroll(page, `${width} px fiches ADR`);
    await openTripInfo(page);
    await page.locator('#route-notes').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}-adr.png`) });

    await page.click('.btn-avoid-tunnel');
    await page.waitForSelector('.route-card:has-text("Contournement")', { timeout: 10000 });
    check(avoid.length === 1 && avoid[0].type === 'MultiPolygon' && avoid[0].coordinates.length === 1
      && avoid[0].coordinates[0][0].length === 5, `${width} px : « Éviter le tunnel » = une requête ORS, un carré`, JSON.stringify(avoid[0] ?? null).slice(0, 90));
    check(/Le contournement passe encore par : Tunnel de Test\. La signalisation fait foi\./.test(await page.textContent('#message')),
      `${width} px : prévient si le contournement y passe encore (fixture identique)`);
    await noHorizontalScroll(page, `${width} px après « Éviter le tunnel »`);

    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await drive(ctx, page, line, 50, 4);
    const rule = await page.textContent('#nav-rule');
    check(await page.isVisible('#nav-rule') && /Tunnel de Test dans [\d,]+ (km|m) : interdit \(code C\) · la signalisation fait foi/.test(rule),
      `${width} px : bandeau du tunnel en guidage`, rule);
    const over = await overflowingNavText(page);
    check(over.length === 0, `${width} px : textes du guidage dans leurs cases`, over.join(' ; '));
    const foot = await footOverlaps(page);
    check(foot.out.length === 0, `${width} px : boutons de carte hors du bandeau`, foot.out.join(' ; '));
    await noHorizontalScroll(page, `${width} px guidage ADR`);
    await page.screenshot({ path: join(SHOTS, `${width}-adr-guidage.png`) });
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();

    // Fichier absent : jamais un silence.
    const missing = await open(browser, base, { width, height, tunnels: null, vehicle: vehicle('C'), overpass: () => fixture('overpass-aires.json') });
    await computeRoute(missing.page);
    await missing.page.waitForFunction(() => /Alerte tunnels indisponible/.test(document.querySelector('#route-notes')?.textContent ?? ''), null, { timeout: 10000 });
    const mnotes = await missing.page.$$eval('.rules-notes li', (n) => n.map((li) => li.textContent));
    check(mnotes.some((t) => /^Alerte tunnels indisponible \(données non chargées\)/.test(t)), `${width} px : fichier absent → « Alerte tunnels indisponible »`, mnotes.join(' | '));
    await missing.ctx.close();

    // Code tunnel vide : aucune alerte. Profil enregistré avant la v19 (ADR dans le véhicule) : repris dans Réglages.
    const empty = await open(browser, base, { width, height, tunnels, vehicle: vehicle(''), overpass: () => fixture('overpass-aires.json') });
    await computeRoute(empty.page);
    await empty.page.waitForTimeout(500);
    const enotes = await empty.page.$$eval('.rules-notes li', (n) => n.map((li) => li.textContent));
    check(!enotes.some((t) => /^Tunnel de Test/.test(t)) && enotes.some((t) => /^Code tunnel non renseigné/.test(t)),
      `${width} px : code vide, aucune alerte tunnel`, enotes.join(' | '));
    // Formulaire du véhicule : plus aucun champ ADR.
    await openVehicles(empty.page);
    await empty.page.click('#vehicles-body .btn:has-text("Modifier")');
    check(await empty.page.locator('.vehicle-form [name="hazmat"], .vehicle-form [name="tunnelCode"], .vehicle-form [name="adrClass"], .vehicle-form [name="unNumber"]').count() === 0
      && /Matières dangereuses \(ADR\) : dans Réglages/.test(await empty.page.textContent('.vehicle-form')), `${width} px : profil sans champs ADR (renvoi vers Réglages)`);
    await empty.page.click('#dlg-vehicles [data-close]');
    // Réglages : section « Matières dangereuses (ADR) », reprise de l'ancien profil (classe 3, UN 1202, code vide).
    await openSettings(empty.page);
    await empty.page.locator('#adr-enabled').scrollIntoViewIfNeeded();
    const adrUi = await empty.page.evaluate(() => ({
      on: document.querySelector('#adr-enabled').checked, cls: document.querySelector('#adr-class').value,
      un: document.querySelector('#adr-un').value, code: document.querySelector('#adr-tunnel').value,
      codes: [...document.querySelectorAll('#adr-tunnel option')].map((o) => o.value),
      classes: [...document.querySelectorAll('#adr-class option')].map((o) => o.textContent),
      help: document.querySelector('#adr-tunnel-help').textContent,
    }));
    check(adrUi.on && adrUi.cls === '3' && adrUi.un === '1202' && adrUi.code === '', `${width} px : Réglages ADR repris de l'ancien profil`, JSON.stringify(adrUi).slice(0, 120));
    check(JSON.stringify(adrUi.codes) === JSON.stringify(['', 'B', 'C', 'D', 'E']) && adrUi.classes.length === 14
      && adrUi.classes.includes('3 — Liquides inflammables (gazole, essence…)') && /la classe seule ne la donne pas/.test(adrUi.help),
    `${width} px : code tunnel vide / B–E, classes en clair, aide`, adrUi.codes.join(','));
    await empty.page.fill('#adr-un', '12');
    await empty.page.locator('#adr-un').blur();
    check(/4 chiffres/.test(await empty.page.textContent('#adr-status')), `${width} px : numéro ONU mal saisi refusé`);
    await empty.page.fill('#adr-un', 'UN 1202');
    await empty.page.locator('#adr-un').blur();
    await empty.page.selectOption('#adr-tunnel', 'E');
    await noHorizontalScroll(empty.page, `${width} px Réglages ADR`);
    await empty.page.locator('#adr-enabled').scrollIntoViewIfNeeded();
    await empty.page.screenshot({ path: join(SHOTS, `${width}-adr-reglages.png`) });
    await empty.page.uncheck('#adr-enabled');
    check(!(await empty.page.isVisible('#adr-fields')), `${width} px : champs ADR masqués (case décochée)`);
    await empty.page.check('#adr-enabled');
    check(await empty.page.isVisible('#adr-tunnel'), `${width} px : champs ADR affichés (case cochée)`);
    await empty.page.click('#dlg-settings [data-close]');
    await openVehicles(empty.page);
    check(/ADR \(code E, classe 3, UN 1202\)/.test(await empty.page.textContent('.vehicle-card.active .dims')), `${width} px : résumé du profil lu dans Réglages (code E)`);
    await empty.page.click('#dlg-vehicles [data-close]');
    await empty.page.click('#btn-route');
    await empty.page.waitForFunction(() => /code E, classe 3, UN 1202/.test(document.querySelector('.summary-notes')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
    const s2 = await empty.page.$$eval('.summary-notes li', (n) => n.map((li) => li.textContent));
    check(s2.some((t) => /matières dangereuses, code E, classe 3, UN 1202/.test(t)), `${width} px : nouveau calcul avec le code des Réglages`, s2.join(' | '));
    const stored = await empty.page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')));
    check(stored.settings.adr?.tunnelCode === 'E' && !('hazmat' in stored.vehicles[0]), `${width} px : enregistré dans settings.adr, plus dans le profil`);
    check(empty.errors.length === 0, `${width} px : aucune erreur JavaScript (Réglages ADR)`, empty.errors.join(' | '));
    await empty.ctx.close();
  }

  // Vrai service worker : la ligne du bas de Réglages affiche VERSION de sw.js.
  const swVersion = readFileSync(join(ROOT, 'sw.js'), 'utf8').match(/const VERSION = '([^']+)';/)[1];
  const ctx = await browser.newContext({ viewport: { width: 800, height: 1280 }, serviceWorkers: 'allow', locale: 'fr-FR' });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
  const page = await ctx.newPage();
  await page.goto(base);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
  await openSettings(page);
  await page.waitForFunction(() => /^Gabarit v/.test(document.querySelector('#app-version')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
  const ver = await page.textContent('#app-version');
  check(ver === `Gabarit ${swVersion}`, `vrai service worker : « Gabarit ${swVersion} » en bas de Réglages (VERSION de sw.js)`, ver);
  await ctx.close();
}

/**
 * Phase 5c : passage de frontière. Fiches des pays traversés (France → Suisse → Italie, mercredi 21 h 50 : nuit en
 * Suisse), sources nommées, « à vérifier », « la signalisation fait foi » ; countryinfo absent ; fichier absent ;
 * guidage avec le GPS émulé comme le vrai (une position par seconde, vitesse fournie) : bandeau et une annonce
 * vers 3 km avec les seules règles confirmées, aucune saisie.
 */
async function borderCheck(browser, base) {
  const frChIt = fixture('ors-directions-fr-ch-it.json');
  const line = frChIt.features[0].geometry.coordinates;
  const now = new Date('2026-11-18T21:50:00+01:00').getTime(); // mercredi 21 h 50 à Paris
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800]]) {
    const { page, ctx, errors } = await open(browser, base, {
      width, height, now, voice: true, directions: () => frChIt, overpass: () => ({ elements: [] }),
    });
    await computeRoute(page);
    await page.waitForSelector('.country-card', { state: 'attached', timeout: 10000 });
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
    check(notes.some((n) => /^Pays traversés : France → Suisse \(km 4, vers mercredi 21 h 5\d\) → Italie \(km 152, vers (mercredi|jeudi) \d+ h \d\d\)\./.test(n.text)),
      `${width} px : pays traversés, km et heure de chaque frontière`, notes.map((n) => n.text).slice(0, 3).join(' | '));
    const cards = await page.$$eval('.country-card', (n) => n.map((c) => ({
      name: c.querySelector('summary strong').textContent, open: c.open, text: c.textContent,
      footer: c.querySelector('.country-footer')?.textContent, links: c.querySelectorAll('a[href^="https://"]').length,
      badges: [...c.querySelectorAll('.cbadge')].map((b) => b.textContent),
      sections: [...c.querySelectorAll('h4')].map((h) => h.textContent),
    })));
    check(cards.length === 2 && cards[0].name === 'Suisse' && cards[1].name === 'Italie', `${width} px : une fiche par pays (Suisse, Italie)`, cards.map((c) => c.name).join(','));
    check(cards.every((c) => c.footer === 'La signalisation fait foi.'), `${width} px : chaque fiche finit par « la signalisation fait foi »`);
    const ch = cards[0];
    check(/PL de 44 t : autoroute 80 km\/h/.test(ch.text) && /source officielle : Ordonnance sur les règles de la circulation routière/.test(ch.text),
      `${width} px : vitesses selon le PTAC, source nationale nommée`);
    check(ch.badges.includes('En vigueur') && ch.open && /Oui : mercredi 22 h → jeudi 5 h/.test(ch.text), `${width} px : nuit suisse « en vigueur à votre passage »`, ch.badges.join(','));
    check(['Vitesses', 'Interdictions', 'Péage PL', 'ZFE et vignettes'].every((x) => ch.sections.includes(x)), `${width} px : rubriques vitesses, interdictions, péage, ZFE`, ch.sections.join(','));
    check(/RPLP/.test(ch.text) && /Vignette autoroutière : pas due pour les véhicules soumis à la RPLP/.test(ch.text), `${width} px : RPLP et vignette suisse`);
    check(/à vérifier/.test(ch.text) && ch.links >= 3, `${width} px : « à vérifier » et liens des sources`);
    check(/source officielle : Codice della strada/.test(cards[1].text) && /Décret du ministère des infrastructures/.test(cards[1].text),
      `${width} px : Italie, sources officielles nommées (vitesses, calendrier 2026)`);
    check(notes.some((n) => n.cls === 'warn' && /^Suisse, interdiction PL \(Nuit\) mercredi 22 h → jeudi 5 h pendant votre passage.*La signalisation fait foi\.$/.test(n.text)),
      `${width} px : alerte de la nuit suisse dans les notes`);
    check(/Interdiction PL Suisse/.test(await page.textContent('.route-card[aria-checked="true"]')), `${width} px : fiche d'itinéraire, interdiction PL Suisse`);
    // Phase 5e : profil de 44 t sur un trajet international → alerte avant le départ ; poids et hauteur sur la fiche.
    check(notes.some((n) => n.cls === 'warn' && /^Votre profil indique 44 t \(PTAC, pas le poids réel\) : en international, poids réel limité à 40 t sauf transport combiné.*La signalisation fait foi\.$/.test(n.text)),
      `${width} px : alerte 40 t en international`, notes.map((n) => n.text).join(' | '));
    check(/International : 40 t/.test(await page.textContent('.route-card[aria-checked="true"]')), `${width} px : fiche d'itinéraire, « International : 40 t »`);
    check(ch.sections.includes('Poids et hauteur') && /Poids total maximal : 40 t, ou 44 t en transport combiné/.test(ch.text)
      && /Votre profil indique 44 t : au-delà du maximum national \(40 t\)/.test(ch.text) && /Hauteur maximale : 4 m\./.test(ch.text)
      && /source officielle : Loi sur la circulation routière/.test(ch.text), `${width} px : Suisse, poids et hauteur avec la source`);
    check(/Poids total maximal national : 44 t pour un ensemble de 5 essieux/.test(cards[1].text), `${width} px : Italie, 44 t en national`);
    if (width === 360) {
      // Case « Transport combiné » du profil : enregistrée, l'alerte devient une information.
      await openVehicles(page);
      await page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
      check(await page.isVisible('#veh-combined'), '360 px : case « Transport combiné » dans le profil');
      await noHorizontalScroll(page, '360 px profil avec la case transport combiné');
      await page.check('#veh-combined');
      await page.click('#vehicles-body button[type="submit"]');
      check(/transport combiné/.test(await page.textContent('#vehicles-body .vehicle-card.active .dims')), '360 px : profil « transport combiné »');
      await page.keyboard.press('Escape');
      await computeRoute(page);
      await page.waitForSelector('.country-card', { state: 'attached', timeout: 10000 });
      const n2 = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
      check(n2.some((n) => n.cls !== 'warn' && /transport combiné : en international, 44 t seulement avec un tracteur à 3 essieux/.test(n.text))
        && !n2.some((n) => /limité à 40 t sauf transport combiné/.test(n.text)), '360 px : transport combiné → information, plus d\'alerte 40 t',
        n2.map((n) => n.text).join(' | '));
      await openVehicles(page);
      await page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
      await page.uncheck('#veh-combined');
      await page.click('#vehicles-body button[type="submit"]');
      await page.keyboard.press('Escape');
      await computeRoute(page);
      await page.waitForSelector('.country-card', { state: 'attached', timeout: 10000 });
    }
    await noHorizontalScroll(page, `${width} px fiches des pays`);
    await openTripInfo(page);
    await page.locator('.country-card').first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}-pays.png`) });

    // Guidage, GPS émulé : frontière à 3,8 km du départ, annonce vers 3 km.
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    await page.waitForTimeout(1500);
    const first = await page.textContent('#nav-rule');
    check(await page.isVisible('#nav-rule') && /^Suisse dans 4 km · PL 80 km\/h · Dimanche et jours fériés · Nuit \(en vigueur\)/.test(first),
      `${width} px : bandeau de la frontière`, first);
    check(await page.locator('#nav input, #nav textarea, #nav select').count() === 0, `${width} px : aucune saisie pendant le guidage`);
    await drive(ctx, page, line, 90, 45);
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    const border = spoken.filter((t) => /entrée en Suisse/.test(t));
    check(border.length === 1 && /^Dans 3 kilomètres, entrée en Suisse\. Poids lourds : 80 kilomètres heure\..*La signalisation fait foi\.$/.test(border[0])
      && !/vérifier|vignette|ZFE/i.test(border[0]), `${width} px : une annonce vers 3 km, règles confirmées seulement`, border.join(' | ') || spoken.join(' | '));
    check(!spoken.some((t) => /40 tonnes|poids réel|hauteur/i.test(t)), `${width} px : poids et hauteur jamais dits`, spoken.join(' | '));
    const over = await overflowingNavText(page);
    check(over.length === 0, `${width} px : textes du guidage dans leurs cases`, over.join(' ; '));
    const foot = await footOverlaps(page);
    check(foot.out.length === 0, `${width} px : boutons de carte hors du bandeau`, foot.out.join(' ; '));
    await noHorizontalScroll(page, `${width} px guidage frontière`);
    await page.screenshot({ path: join(SHOTS, `${width}-frontiere.png`) });
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }

  // countryinfo absent (réponse sans l'extra) : message, jamais un silence. Fichier suisse absent : « à vérifier ».
  const noInfo = await open(browser, base, { width: 412, height: 900, now, overpass: () => ({ elements: [] }) });
  await computeRoute(noInfo.page);
  await noInfo.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
  check(/Pays traversés indisponibles/.test(await noInfo.page.textContent('#route-notes')), 'countryinfo absent → « Pays traversés indisponibles »');
  await noInfo.ctx.close();
  const noFile = await open(browser, base, { width: 412, height: 900, now, directions: () => frChIt, countryFiles: { CH: null }, overpass: () => ({ elements: [] }) });
  await computeRoute(noFile.page);
  await noFile.page.waitForSelector('.country-card', { state: 'attached', timeout: 10000 });
  check(/Règles PL en Suisse non chargées : à vérifier\./.test(await noFile.page.textContent('.country-card')), 'fichier data/pays/CH.json absent → « à vérifier »');
  check(noFile.errors.length === 0, 'fichier absent : aucune erreur JavaScript', noFile.errors.join(' | '));
  await noFile.ctx.close();
  // Phase 5h : München → Innsbruck (Allemagne puis Autriche), fiche Autriche « à vérifier ».
  const mi = await open(browser, base, { width: 412, height: 900, now, directions: () => fixture('ors-directions-muenchen-innsbruck.json'), overpass: () => ({ elements: [] }) });
  await computeRoute(mi.page);
  await mi.page.waitForSelector('.country-card', { state: 'attached', timeout: 10000 });
  const cards = await mi.page.$$eval('.country-card', (d) => d.map((x) => { x.open = true; return x.textContent; }));
  const at = cards.find((t) => /Autriche/.test(t));
  check(cards.some((t) => /Allemagne/.test(t)) && at && /à vérifier/.test(at), 'München → Innsbruck : fiches Allemagne et Autriche, Autriche « à vérifier »', cards.map((t) => t.slice(0, 120)).join(' | '));
  await noHorizontalScroll(mi.page, '412 px fiche Autriche');
  // v49 : GO-Maut (tarifs ASFINAG 2026) : ligne grise d'information, jamais une alerte ni la fiche courte ; A 12
  // (tarif propre) traversée → aucune estimation. Champ « Essieux » du profil (non précisé par défaut).
  const maut = await mi.page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })).filter((x) => /^GO-Maut \(Autriche\) :/.test(x.text)));
  check(maut.length === 1 && maut[0].cls === 'info' && /€\/km HT pour votre profil \(essieux non précisés/.test(maut[0].text)
    && /estimation non calculée/.test(maut[0].text) && /Montants à vérifier\. La signalisation fait foi\.Tarifs$/.test(maut[0].text),
  'München → Innsbruck : ligne GO-Maut grise, « à vérifier », A 12 sans estimation', maut.map((x) => `${x.cls}: ${x.text}`).join(' | '));
  check(!/GO-Maut|€\/km/.test(await mi.page.textContent('.route-card[aria-checked="true"]')), 'GO-Maut jamais sur la fiche d\'itinéraire');
  await openVehicles(mi.page);
  await mi.page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
  const axles = await mi.page.$$eval('#veh-axles option', (o) => o.map((x) => x.textContent));
  check(axles.join('|') === 'Non précisé|2 essieux|3 essieux|4 essieux|5 essieux et plus', 'profil : champ « Essieux » (non précisé par défaut)', axles.join('|'));
  await noHorizontalScroll(mi.page, '412 px profil avec « Essieux »');
  await mi.page.selectOption('#veh-axles', '5+');
  await mi.page.click('#vehicles-body button[type="submit"]');
  check(/5 essieux et plus/.test(await mi.page.textContent('#vehicles-body .vehicle-card.active .dims')), 'profil « 5 essieux et plus » enregistré');
  await mi.page.keyboard.press('Escape');
  await computeRoute(mi.page);
  await mi.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
  check(/4 essieux et plus/.test(await mi.page.textContent('#route-notes')), 'GO-Maut : catégorie 4+ pour 5 essieux');
  check(mi.errors.length === 0, 'München → Innsbruck : aucune erreur JavaScript', mi.errors.join(' | '));
  await mi.ctx.close();
}

/**
 * Phase 5f : équipements d'hiver. Trajet de tests/fixtures/ors-directions-nav.json un mercredi de novembre 8 h, copie
 * data/hiver/ simulée (liste réelle + contours de test) : alerte dans les notes, fiche d'itinéraire, rappel B26, date
 * de la liste, profil « Remorque » (3 états), juillet (rien), copie absente, crédits de Réglages, fiche Suisse
 * (« Équipements d'hiver » toute l'année), guidage avec le GPS émulé à 360 et 1280 px : rien d'hiver dit ni affiché.
 */
async function winterCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const now = new Date('2026-11-18T08:00:00+01:00').getTime(); // mercredi 8 h
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800]]) {
    const { page, ctx, stats, errors } = await open(browser, base, {
      width, height, now, voice: true, directions: () => nav, overpass: () => ({ elements: [] }), winterCopy: 'fixture',
    });
    await computeRoute(page);
    await page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
    await page.waitForTimeout(500);
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
    const w = notes.filter((n) => /^Équipements d'hiver exigés du 1er novembre au 31 mars/.test(n.text));
    check(w.length >= 1 && w.every((n) => n.cls === 'warn' && /Liste nationale du 22\/10\/2022/.test(n.text) && /La signalisation fait foi\.Liste des communes$/.test(n.text)),
      `${width} px : alerte équipements d'hiver, date de la liste, signalisation`, notes.map((n) => n.text).join(' | '));
    check(/Avec remorque ou semi-remorque : chaînes à neige .* ; sans remorque : chaînes à bord ou pneus hiver \(3PMSF\)/.test(w[0]?.text ?? ''),
      `${width} px : remorque non précisée → les deux consignes`);
    check(notes.some((n) => /^Panneau B26 :/.test(n.text)) && notes.some((n) => /^Sanctions du défaut d'équipement d'hiver/.test(n.text)),
      `${width} px : rappel B26 et sanctions « à vérifier »`);
    check(/Équipements d'hiver/.test(await page.textContent('.route-card[aria-checked="true"]')), `${width} px : fiche d'itinéraire « Équipements d'hiver »`);
    check((stats.winter ?? []).includes('index.json') && (stats.winter ?? []).includes('4_45.json') && !(stats.winter ?? []).includes('6_45.json'),
      `${width} px : copie data/hiver/ lue (index + case du trajet seulement)`, (stats.winter ?? []).join(','));
    await noHorizontalScroll(page, `${width} px notes équipements d'hiver`);
    await openTripInfo(page);
    await page.locator('.rules-notes').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}-hiver.png`) });
    if (width === 360) {
      // Profil : « Remorque » à 3 états, enregistré, consigne unique.
      await openVehicles(page);
      await page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
      const opts = await page.$$eval('#veh-trailer option', (o) => o.map((x) => x.textContent));
      check(opts.join('|') === 'Non précisé|Sans remorque|Avec remorque ou semi-remorque', '360 px : « Remorque » à 3 états', opts.join('|'));
      await noHorizontalScroll(page, '360 px profil avec « Remorque »');
      await page.selectOption('#veh-trailer', 'with');
      await page.click('#vehicles-body button[type="submit"]');
      check(/avec remorque/.test(await page.textContent('#vehicles-body .vehicle-card.active .dims')), '360 px : profil « avec remorque » enregistré');
      await page.keyboard.press('Escape');
      await page.reload();
      await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
      await computeRoute(page);
      await page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
      await page.waitForTimeout(500);
      const t = await page.textContent('#route-notes');
      check(/PL avec remorque ou semi-remorque : chaînes à neige pour au moins deux roues motrices à bord, même avec des pneus hiver\./.test(t) && !/sans remorque : chaînes/.test(t),
        '360 px : après rechargement, consigne « avec remorque » seule');
      // Crédits de Réglages : liste du 22/10/2022, contours ODbL.
      await openSettings(page);
      await openCredits(page); // v64 : section repliée par défaut
      const credit = await page.textContent('#winter-credit');
      check(/22\/10\/2022/.test(credit) && /Contours administratifs/.test(credit) && /ODbL/.test(credit), '360 px : crédits ODbL des contours et date de la liste', credit);
      await page.click('#dlg-settings [data-close]');
    }
    // Guidage, GPS émulé : rien d'hiver ni dit ni affiché.
    if (width === 360 || width === 1280) {
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await drive(ctx, page, line, 50, 40);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((x) => /hiver|chaîne|pneu/i.test(x)), `${width} px : guidage, rien d'hiver dit`, spoken.join(' | '));
      const banner = (await page.isVisible('#nav-rule')) ? await page.textContent('#nav-rule') : '';
      check(!/hiver|chaîne|pneu/i.test(banner), `${width} px : guidage, rien d'hiver dans le bandeau`, banner);
      const over = await overflowingNavText(page);
      check(over.length === 0, `${width} px : textes du guidage dans leurs cases`, over.join(' ; '));
    }
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Juillet : rien.
  const july = await open(browser, base, { width: 412, height: 900, now: new Date('2026-07-08T08:00:00+02:00').getTime(), directions: () => nav, overpass: () => ({ elements: [] }), winterCopy: 'fixture' });
  await computeRoute(july.page);
  await july.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
  check(!/Équipements d'hiver|Panneau B26/.test(await july.page.textContent('#route-notes')), 'juillet : aucune ligne d\'hiver');
  await july.ctx.close();
  // Copie absente en novembre : « indisponibles », jamais un silence.
  const none = await open(browser, base, { width: 412, height: 900, now, directions: () => nav, overpass: () => ({ elements: [] }), winterCopy: null });
  await computeRoute(none.page);
  await none.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
  await none.page.waitForTimeout(500);
  check(/Équipements d'hiver indisponibles \(données non chargées\)/.test(await none.page.textContent('#route-notes')), 'copie absente → « Équipements d\'hiver indisponibles »');
  check(none.errors.length === 0, 'copie absente : aucune erreur JavaScript', none.errors.join(' | '));
  await none.ctx.close();
  // Fiche Suisse en juillet : rubrique « Équipements d'hiver » affichée toute l'année.
  const ch = await open(browser, base, { width: 412, height: 900, now: new Date('2026-07-08T08:00:00+02:00').getTime(), directions: () => fixture('ors-directions-fr-ch-it.json'), overpass: () => ({ elements: [] }) });
  await computeRoute(ch.page);
  await ch.page.waitForSelector('.country-card', { state: 'attached', timeout: 10000 });
  const cards = await ch.page.$$eval('.country-card', (n) => n.map((c) => ({ sections: [...c.querySelectorAll('h4')].map((h) => h.textContent), text: c.textContent })));
  check(cards[0].sections.includes("Équipements d'hiver") && /Chaînes à neige obligatoires.*Selon la météo \/ les panneaux, pas de période légale\./.test(cards[0].text),
    'fiche Suisse : « Équipements d\'hiver » en juillet, sans période légale');
  check(/15 novembre au 15 avril.*à vérifier/.test(cards[1].text), 'fiche Italie : période 15/11 – 15/04 « à vérifier »');
  await noHorizontalScroll(ch.page, '412 px fiches pays avec équipements d\'hiver');
  await ch.ctx.close();
}

/**
 * Phase 5g : normes Euro. Tunnel du Mont-Blanc (tests/fixtures/ors-directions-mont-blanc.json) avec un profil Euro 3
 * (alerte, fiche d'itinéraire), Euro 6 (admis), non précisé (les deux cas) ; profil enregistré puis rechargé ; Fréjus
 * Euro 4 (confirmé par l'exploitant) ; fiches Suisse (RPLP) et Allemagne (Maut, vignette verte) ; 360 / 412 / 800 /
 * 1280 px ; guidage avec le GPS émulé dans le tunnel à 360 et 1280 px : rien d'Euro dit ni affiché.
 */
async function euroCheck(browser, base) {
  const mb = fixture('ors-directions-mont-blanc.json');
  const line = mb.features[0].geometry.coordinates;
  const now = new Date('2026-11-18T10:00:00+01:00').getTime(); // mercredi 10 h
  const veh = (euroClass) => ({ id: 'v1', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 90, critair: '2', euroClass });
  const notesOf = (page) => page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800]]) {
    const avoid = [];
    const { page, ctx, errors } = await open(browser, base, {
      width, height, now, voice: true, vehicle: veh('3'), overpass: () => ({ elements: [] }),
      directions: (body) => { if (body.options?.avoid_polygons) avoid.push(body.options.avoid_polygons); return mb; },
    });
    await computeRoute(page);
    await page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
    const notes = await notesOf(page);
    check(notes.some((n) => n.cls === 'warn' && /^Tunnel du Mont-Blanc interdit à votre véhicule \(Euro 3\), vers km 13 : PL de marchandises de plus de 3,5 t Euro 0 à 4 interdits depuis le 1er juillet 2020 \(arrêté préfectoral n° 2020-0825 du 18 juin 2020\).*lu le 21\/11\/2026\. La signalisation fait foi\.Texte$/.test(n.text)),
      `${width} px : alerte Mont-Blanc Euro 3, source et date, lien`, notes.map((n) => n.text).join(' | '));
    check(/Mont-Blanc interdit \(Euro 3\)/.test(await page.textContent('.route-card[aria-checked="true"]')), `${width} px : fiche d'itinéraire « Mont-Blanc interdit (Euro 3) »`);
    await noHorizontalScroll(page, `${width} px notes Euro`);
    await openTripInfo(page);
    await page.locator('.rules-notes').first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}-euro.png`) });
    // v48 : « Éviter le tunnel » (classe Euro interdite) : à l'arrêt seulement (grisé en roulant ou vitesse inconnue),
    // une requête ORS, un carré de 80 m ; jamais dit à voix haute.
    check(await page.isVisible('.btn-avoid-tunnel'), `${width} px : bouton « Éviter le tunnel » pour Euro 3`);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 15 });
    await page.waitForSelector('.btn-avoid-tunnel[disabled]', { timeout: 15000 });
    check(/à l'arrêt/.test(await page.textContent('.btn-avoid-tunnel')), `${width} px : en roulant, bouton grisé « (à l'arrêt) »`);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.waitForSelector('.btn-avoid-tunnel:not([disabled])', { timeout: 20000 });
    await noHorizontalScroll(page, `${width} px bouton Euro`);
    await page.click('.btn-avoid-tunnel');
    await page.waitForSelector('.route-card:has-text("Contournement")', { timeout: 10000 });
    check(avoid.length === 1 && avoid[0].type === 'MultiPolygon' && avoid[0].coordinates.length === 1
      && avoid[0].coordinates[0][0].length === 5, `${width} px : Euro, une requête ORS, un carré`, JSON.stringify(avoid[0] ?? null).slice(0, 90));
    check(/Le contournement passe encore par : Tunnel du Mont-Blanc\. La signalisation fait foi\./.test(await page.textContent('#message')),
      `${width} px : Euro, prévient si le contournement y passe encore (fixture identique)`);
    const said = await page.evaluate(() => window.__spoken ?? []);
    check(!said.some((x) => /tunnel|contourn/i.test(x)), `${width} px : « Éviter le tunnel » jamais dit`, said.join(' | '));
    if (width === 360) {
      await openVehicles(page);
      await page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
      const opts = await page.$$eval('#veh-euro option', (o) => o.map((x) => x.textContent));
      check(opts[0] === 'Non précisé' && opts.includes('EEV') && opts.length === 9, '360 px : liste « Classe Euro » (non précisé, 0 à 6, EEV)', opts.join('|'));
      await noHorizontalScroll(page, '360 px profil avec « Classe Euro »');
      await page.selectOption('#veh-euro', '6');
      await page.click('#vehicles-body button[type="submit"]');
      check(/Euro 6/.test(await page.textContent('#vehicles-body .vehicle-card.active .dims')), '360 px : profil « Euro 6 » enregistré');
      await page.keyboard.press('Escape');
      await page.reload();
      await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
      await computeRoute(page);
      await page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
      const n6 = await notesOf(page);
      check(n6.some((n) => n.cls !== 'warn' && /^Tunnel du Mont-Blanc, vers km 13 : votre classe \(Euro 6\) est admise/.test(n.text)) && !n6.some((n) => /interdit à votre véhicule/.test(n.text)),
        '360 px : après rechargement, Euro 6 admis', n6.map((n) => n.text).join(' | '));
      check(!/Mont-Blanc/.test(await page.textContent('.route-card[aria-checked="true"]')), '360 px : Euro 6, rien sur la fiche d\'itinéraire');
      await openVehicles(page);
      await page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
      await page.selectOption('#veh-euro', '');
      await page.click('#vehicles-body button[type="submit"]');
      await page.keyboard.press('Escape');
      await computeRoute(page);
      await page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
      const n0 = await notesOf(page);
      check(n0.some((n) => n.cls === 'warn' && /Classe Euro non précisée dans le profil : vérifiez-la\./.test(n.text))
        && n0.some((n) => /^Tunnel du Mont-Blanc : Euro 5, EEV et Euro 6 admis/.test(n.text)), '360 px : non précisé, les deux cas affichés', n0.map((n) => n.text).join(' | '));
      check(/Mont-Blanc : Euro 0 à 4 interdits, classe Euro \?/.test(await page.textContent('.route-card[aria-checked="true"]')), '360 px : fiche « classe Euro ? »');
    }
    if (width === 360 || width === 1280) {
      // Guidage, GPS émulé : départ à l'entrée du tunnel, traversée en partie ; rien d'Euro dit ni affiché.
      const entry = line.findIndex((c) => c[0] >= 6.86);
      await setGeo(page, { lon: line[entry][0], lat: line[entry][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await drive(ctx, page, line.slice(entry), 70, 25);
      const remaining = await page.textContent('#nav');
      check(/Tunnel du Mont-Blanc|SS 26/.test(remaining), `${width} px : guidage dans le tunnel (consigne du tunnel ou de la sortie)`, remaining.replace(/\s+/g, " ").trim().slice(0, 200));
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((x) => /euro|Mont-Blanc interdit/i.test(x.replace(/europ/gi, ''))), `${width} px : guidage, rien d'Euro dit`, spoken.join(' | '));
      const navText = await page.textContent('#nav');
      check(!/Euro [0-6]|classe Euro/.test(navText), `${width} px : guidage, rien d'Euro affiché`);
      const over = await overflowingNavText(page);
      check(over.length === 0, `${width} px : textes du guidage dans leurs cases`, over.join(' ; '));
    }
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Fréjus, Euro 4 : confirmé par l'exploitant (nom, date), sur la fiche d'itinéraire.
  const fr = await open(browser, base, { width: 412, height: 900, now, vehicle: veh('4'), directions: () => fixture('ors-directions-frejus.json'), overpass: () => ({ elements: [] }) });
  await computeRoute(fr.page);
  await fr.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
  const fn = await notesOf(fr.page);
  check(fn.some((n) => n.cls === 'warn' && /^Tunnel du Fréjus interdit à votre véhicule \(Euro 4\).*Confirmé par l'exploitant : SFTRF .*lu le 21\/11\/2026 ; arrêté préfectoral non retrouvé\. La signalisation fait foi\./.test(n.text)),
    'Fréjus Euro 4 : confirmé par l\'exploitant, arrêté non retrouvé', fn.map((n) => n.text).join(' | '));
  check(/Fréjus interdit \(Euro 4, exploitant\)/.test(await fr.page.textContent('.route-card[aria-checked="true"]')), 'Fréjus Euro 4 : ligne sur la fiche d\'itinéraire');
  check(fr.errors.length === 0, 'Fréjus : aucune erreur JavaScript', fr.errors.join(' | '));
  await fr.ctx.close();
  // Fiches Suisse (RPLP) et Allemagne (Maut, vignette verte) : rubrique « Normes Euro », catégorie de la classe.
  const frChIt = fixture('ors-directions-fr-ch-it.json');
  const asDe = JSON.parse(JSON.stringify(frChIt));
  asDe.features[0].properties.extras.countryinfo.values = asDe.features[0].properties.extras.countryinfo.values.map(([a, b, v]) => [a, b, v === 193 ? 74 : v]);
  asDe.features[0].properties.extras.countryinfo.summary = asDe.features[0].properties.extras.countryinfo.summary.map((x) => ({ ...x, value: x.value === 193 ? 74 : x.value }));
  for (const [label, json, re] of [
    ['Suisse', frChIt, /Normes Euro.*RPLP selon la classe Euro.*Votre profil \(Euro 3\) : catégorie de redevance 1 \(3,26 centimes par tonne et par km\)\..*source officielle : Ordonnance relative à une redevance sur le trafic des poids lourds/],
    ['Allemagne', asDe, /Normes Euro.*Votre profil \(Euro 3\) : catégorie D\..*Votre profil \(Euro 3\) : groupe 3, pas de vignette verte\..*Euro VI.*à vérifier/],
  ]) {
    for (const [width, height] of [[360, 760], [1280, 800]]) {
      const c = await open(browser, base, { width, height, now, vehicle: veh('3'), directions: () => json, overpass: () => ({ elements: [] }) });
      await computeRoute(c.page);
      await c.page.waitForSelector('.country-card', { state: 'attached', timeout: 10000 });
      const text = await c.page.$eval('.country-card', (d) => { d.open = true; return d.textContent; });
      const sections = await c.page.$$eval('.country-card:first-child h4', (h) => h.map((x) => x.textContent));
      check(sections.includes('Normes Euro') && re.test(text), `${width} px : fiche ${label}, rubrique « Normes Euro »`, text.slice(0, 300));
      await noHorizontalScroll(c.page, `${width} px fiche ${label} Normes Euro`);
      if (width === 360) await c.page.screenshot({ path: join(SHOTS, `${width}-euro-${label}.png`) });
      check(c.errors.length === 0, `${width} px fiche ${label} : aucune erreur JavaScript`, c.errors.join(' | '));
      await c.ctx.close();
    }
  }
}

/**
 * Phase 5h : taxes PL régionales. Mulhouse → Strasbourg par l'A36 et l'A35 (tests/fixtures/ors-directions-alsace.json,
 * fin sur la M35 de l'Eurométropole, non taxée) et Metz → Nancy par l'A31 : R-Pass et écocontribution du Grand Est
 * « prévue à partir du … » (information, jamais sur la fiche d'itinéraire), taux R-Pass de la classe du profil
 * (dépliant officiel, aucun total), un mercredi de novembre 2026 puis en janvier 2027, profil Euro 6 puis classe non
 * précisée, fichier absent, 360 / 412 / 800 / 1280 px ; guidage avec le GPS émulé : rien de dit ni affiché ; fiche
 * Belgique « Changements au 1er janvier 2027 ».
 */
async function tollsCheck(browser, base) {
  const als = fixture('ors-directions-alsace.json');
  const line = als.features[0].geometry.coordinates;
  const nov = new Date('2026-11-25T10:00:00+01:00').getTime(); // mercredi 10 h
  const jan = new Date('2027-01-06T10:00:00+01:00').getTime(); // mercredi 10 h
  const veh = (euroClass) => ({ id: 'v1', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 90, critair: '2', euroClass });
  const notesOf = (page) => page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
  const rpass = (n) => n.find((x) => /R-Pass/.test(x.text));
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800]]) {
    const { page, ctx, errors } = await open(browser, base, {
      width, height, now: nov, voice: true, vehicle: veh('6'), directions: () => als, overpass: () => ({ elements: [] }),
    });
    await computeRoute(page);
    await page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
    const notes = await notesOf(page);
    const r = rpass(notes);
    check(r && r.cls !== 'warn' && /^R-Pass \(taxe PL de la Collectivité européenne d'Alsace\) prévue à partir du 1er janvier 2027, au moins de km 0 à km 9\d \(A36, A35 ; repérage par les noms d'étape, carte OpenStreetMap du réseau non chargée\)\..*Recours en cours devant le tribunal administratif de Strasbourg \(effet suspensif non établi\)\. Tarif annoncé, poids du profil 44 t, Euro VI \(classe D \(PTRA de plus de 32 t\)\) : 14,6 centimes par km .*Aucun total calculé pour le trajet\..*lue le 21\/11\/2026\. La signalisation fait foi\.Site officiel$/.test(r.text) && !/€/.test(r.text),
      `${width} px : R-Pass « prévue à partir du 1er janvier 2027 », information, taux de la classe, lien`, notes.map((n) => n.text).join(' | '));
    check(!/R-Pass|Taxe|taxe/.test(await page.textContent('.route-card[aria-checked="true"]')), `${width} px : rien sur la fiche d'itinéraire`);
    await noHorizontalScroll(page, `${width} px notes taxes PL`);
    await openTripInfo(page);
    await page.locator('.rules-notes').first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}-tolls.png`) });
    if (width === 360 || width === 1280) {
      // Guidage, GPS émulé sur l'A35 : rien de la taxe dit ni affiché.
      await setGeo(page, { lon: line[3][0], lat: line[3][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await drive(ctx, page, line.slice(3, 12), 80, 20);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((x) => /taxe|R-Pass|écocontribution|ECPL/i.test(x)), `${width} px : guidage, rien de la taxe dit`, spoken.join(' | '));
      check(!/taxe|R-Pass|écocontribution|ECPL/i.test(await page.textContent('#nav')), `${width} px : guidage, rien de la taxe affiché`);
      const over = await overflowingNavText(page);
      check(over.length === 0, `${width} px : textes du guidage dans leurs cases`, over.join(' ; '));
    }
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Janvier 2027 : « prévue depuis », information ; classe Euro non précisée : fourchette de la classe D.
  for (const [label, now, euro, re] of [
    ['janvier 2027', jan, '6', /prévue depuis le 1er janvier 2027.*: 14,6 centimes par km/],
    ['classe non précisée', nov, '', /prévue à partir du 1er janvier 2027.*classe Euro non précisée : de 13,8 à 34,5 centimes par km/],
  ]) {
    const c = await open(browser, base, { width: 412, height: 900, now, vehicle: veh(euro), directions: () => als, overpass: () => ({ elements: [] }) });
    await computeRoute(c.page);
    await c.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
    const r = rpass(await notesOf(c.page));
    check(r && r.cls !== 'warn' && re.test(r.text), `${label} : R-Pass en information`, r?.text);
    check(!/R-Pass/.test(await c.page.textContent('.route-card[aria-checked="true"]')), `${label} : rien sur la fiche d'itinéraire`);
    check(c.errors.length === 0, `${label} : aucune erreur JavaScript`, c.errors.join(' | '));
    await c.ctx.close();
  }
  // Phase 5h bis : diagnostic du trajet (replié, texte à copier), 360 et 1280 px.
  for (const [width, height] of [[360, 760], [1280, 800]]) {
    const dg = await open(browser, base, { width, height, now: nov, vehicle: veh('6'), directions: () => als, overpass: () => ({ elements: [] }) });
    await computeRoute(dg.page);
    await dg.page.waitForSelector('.route-diag', { state: 'attached', timeout: 10000 });
    check(!(await dg.page.$eval('.route-diag', (d) => d.open)), `${width} px : diagnostic replié par défaut`);
    await openTripInfo(dg.page);
    await dg.page.click('.route-diag summary');
    await dg.page.click('.btn-diag-copy');
    await dg.page.waitForTimeout(300);
    const txt = await dg.page.textContent('.route-diag-text');
    check(/— diagnostic du trajet/.test(txt) && /Étapes ORS/.test(txt) && /\| A 35, E 25 \| A35, E25 \|/.test(txt) && /R-Pass : km 0,0–9\d,\d \(A36, A35\)/.test(txt) && /\| M 35, E 25 \| M35, E25 \|/.test(txt) && /^Gabarit, version inconnue — diagnostic du trajet/.test(txt),
      `${width} px : diagnostic (étapes, références, R-Pass, ZFE)`, JSON.stringify(txt.slice(0, 1500)));
    check(/Copié\.|Texte sélectionné/.test(await dg.page.textContent('.route-diag-status')), `${width} px : bouton Copier`);
    await noHorizontalScroll(dg.page, `${width} px diagnostic ouvert`);
    if (width === 360) await dg.page.screenshot({ path: join(SHOTS, `${width}-diag.png`) });
    check(dg.errors.length === 0, `${width} px diagnostic : aucune erreur JavaScript`, dg.errors.join(' | '));
    await dg.ctx.close();
  }
  // Phase 5h ter : vrai service worker, Réglages jamais ouverts : le diagnostic commence par VERSION de sw.js
  // (constat tablette v30 : « Gabarit, version inconnue »).
  {
    const swVersion = readFileSync(join(ROOT, 'sw.js'), 'utf8').match(/const VERSION = '([^']+)';/)[1];
    const sv = await open(browser, base, { width: 412, height: 900, now: nov, vehicle: veh('6'), directions: () => als, overpass: () => ({ elements: [] }), sw: true });
    await computeRoute(sv.page);
    await sv.page.waitForSelector('.route-diag', { state: 'attached', timeout: 10000 });
    await openTripInfo(sv.page);
    await sv.page.click('.route-diag summary');
    await sv.page.click('.btn-diag-copy');
    await sv.page.waitForTimeout(500);
    const txt = await sv.page.textContent('.route-diag-text');
    check(txt.startsWith(`Gabarit ${swVersion} — diagnostic du trajet`), `vrai service worker : diagnostic « Gabarit ${swVersion} » sans ouvrir Réglages`, txt.slice(0, 80));
    await openSettings(sv.page);
    await sv.page.waitForFunction(() => /^Gabarit v/.test(document.querySelector('#app-version')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
    check(await sv.page.textContent('#app-version') === `Gabarit ${swVersion}`, 'vrai service worker : même version en bas de Réglages');
    check(sv.errors.length === 0, 'vrai service worker : aucune erreur JavaScript', sv.errors.join(' | '));
    await sv.ctx.close();
  }
  // Phase 5h bis : échec d'ORS (404, code 2009) : message clair et, en petit, code et message du service.
  const er = await open(browser, base, { width: 360, height: 760, now: nov, vehicle: veh('6'),
    directions: () => ({ __status: 404, error: { code: 2009, message: 'Route could not be found - Unable to find a route between points 1 and 2.' } }) });
  await er.page.fill('#to-input', 'Lyon');
  await er.page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 });
  await er.page.dispatchEvent('#to-list li.suggest-row', 'click');
  await er.page.click('#btn-route');
  await er.page.waitForSelector('#message:not([hidden]) .message-detail', { timeout: 10000 });
  const msg = await er.page.textContent('#message');
  check(/^Aucun itinéraire autorisé pour ce gabarit\..*Réponse du service d'itinéraire : HTTP 404, code 2009 — « Route could not be found/.test(msg), '360 px : échec 2009, message et code du service', msg);
  await noHorizontalScroll(er.page, '360 px message d\'erreur');
  check(er.errors.length === 0, 'échec 2009 : aucune erreur JavaScript', er.errors.join(' | '));
  await er.ctx.close();
  // Phase 5h ter : étapes sans nom ni référence (diagnostics v30) + copie OSM du réseau : R-Pass trouvé sur l'A35
  // par la géométrie, « de km X à km Y », méthode et attributions, information seulement ; diagnostic : méthode et
  // points tous les 10 km sur l'étape sans nom.
  const blind = JSON.parse(JSON.stringify(als));
  for (const seg of blind.features[0].properties.segments) for (const st of seg.steps) st.name = '-';
  for (const [width, height] of [[360, 760], [1280, 800]]) {
    const g = await open(browser, base, { width, height, now: nov, vehicle: veh('6'), directions: () => blind, overpass: () => ({ elements: [] }), tollsNetwork: 'fixture' });
    await computeRoute(g.page);
    await g.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
    const r = rpass(await notesOf(g.page));
    check(r && r.cls !== 'warn' && /prévue à partir du 1er janvier 2027, de km 0 à km [89]\d \(A3[56], A3[56] ; repérage sur la carte OpenStreetMap du 01\/12\/2026 \(ODbL\) et les contours IGN Admin Express \(Licence Ouverte\), limites exactes à vérifier\)\..*La signalisation fait foi\./.test(r.text) && !/au moins/.test(r.text),
      `${width} px : étapes sans nom, R-Pass repéré par la géométrie (information)`, r?.text);
    await openTripInfo(g.page);
    await g.page.click('.route-diag summary');
    await g.page.click('.btn-diag-copy');
    await g.page.waitForTimeout(300);
    const txt = await g.page.textContent('.route-diag-text');
    check(/Méthode taxes PL : R-Pass : géométrie OSM \(copie du 01\/12\/2026\)/.test(txt) && /R-Pass : km 0,0–[89]\d,\d .*— géométrie OSM/.test(txt) && /\n {4}point km 14,5 : 4\d\.\d{3}, 7\.\d{3}\n/.test(txt),
      `${width} px : diagnostic, méthode et points tous les 10 km`, JSON.stringify(txt.slice(0, 1500)));
    await noHorizontalScroll(g.page, `${width} px R-Pass par la géométrie`);
    if (width === 360) {
      await openTripInfo(g.page);
    await g.page.locator('.rules-notes').first().scrollIntoViewIfNeeded();
      await g.page.screenshot({ path: join(SHOTS, `${width}-tolls-geo.png`) });
    }
    check(g.errors.length === 0, `${width} px géométrie : aucune erreur JavaScript`, g.errors.join(' | '));
    await g.ctx.close();
  }
  // A36 et D 83 de Belfort (Besançon → Belfort, faux positif v28) : hors du réseau R-Pass, aucune ligne.
  const bb = await open(browser, base, { width: 412, height: 900, now: nov, vehicle: veh('6'), directions: () => fixture('ors-directions-besancon-belfort.json'), overpass: () => ({ elements: [] }) });
  await computeRoute(bb.page);
  await bb.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
  const bn = await notesOf(bb.page);
  check(!rpass(bn) && !bn.some((n) => /Taxe possible|Écocontribution/.test(n.text)), 'Besançon → Belfort (A36, puis D 83 dans Belfort) : aucune ligne R-Pass', bn.map((n) => n.text).join(' | '));
  await bb.ctx.close();
  // Grand Est : A31, 2 avril 2027, réseau officiel, aucun montant ; fichier absent.
  const ge = await open(browser, base, { width: 412, height: 900, now: nov, vehicle: veh('6'), directions: () => fixture('ors-directions-metz-nancy.json'), overpass: () => ({ elements: [] }) });
  await computeRoute(ge.page);
  await ge.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
  const gn = await notesOf(ge.page);
  check(gn.some((n) => n.cls !== 'warn' && /^Écocontribution poids lourds \(ECPL\) de la Région Grand Est prévue à partir du 2 avril 2027, au moins de km 0 à km \d+ \(A31 ; repérage par les noms d'étape, carte OpenStreetMap du réseau non chargée\)\..*Aucun montant calculé\./.test(n.text) && !/centimes|€/.test(n.text)) && !rpass(gn),
    'Grand Est : écocontribution sur l\'A31, réseau officiel, aucun montant, pas de R-Pass', gn.map((n) => n.text).join(' | '));
  await ge.ctx.close();
  const ab = await open(browser, base, { width: 412, height: 900, now: nov, vehicle: veh('6'), directions: () => als, overpass: () => ({ elements: [] }), tollsFile: null });
  await computeRoute(ab.page);
  await ab.page.waitForSelector('.rules-notes', { state: 'attached', timeout: 10000 });
  const an = await notesOf(ab.page);
  check(an.some((n) => /^Taxes PL régionales indisponibles \(données non chargées\)/.test(n.text)), 'fichier absent : « Taxes PL régionales indisponibles »', an.map((n) => n.text).join(' | '));
  check(ab.errors.length === 0, 'fichier absent : aucune erreur JavaScript', ab.errors.join(' | '));
  await ab.ctx.close();
  // Fiche Belgique (Saint-Julien → … relu comme FR → BE) : changements Viapass au 1er janvier 2027, source nommée.
  const be = JSON.parse(JSON.stringify(fixture('ors-directions-fr-ch-it.json')));
  const ci = be.features[0].properties.extras.countryinfo;
  ci.values = ci.values.map(([a, b, v]) => [a, b, v === 70 ? 70 : 17]);
  ci.summary = [{ value: 70, distance: 3803.5, amount: 2 }, { value: 17, distance: 165515.9, amount: 98 }];
  const bp = await open(browser, base, { width: 360, height: 760, now: nov, vehicle: veh('6'), directions: () => be, overpass: () => ({ elements: [] }) });
  await computeRoute(bp.page);
  await bp.page.waitForSelector('.country-card', { state: 'attached', timeout: 10000 });
  const bt = await bp.page.$eval('.country-card', (d) => { d.open = true; return d.textContent; });
  check(/Belgique/.test(bt) && /Changements au 1er janvier 2027 : nouveaux tarifs.*aucune route ajoutée.*Viapass, Prélèvement kilométrique : les modifications prévues à partir du 1er janvier 2027/.test(bt),
    '360 px : fiche Belgique, changements Viapass au 1er janvier 2027 avec la source', bt.slice(0, 400));
  await noHorizontalScroll(bp.page, '360 px fiche Belgique');
  check(bp.errors.length === 0, 'fiche Belgique : aucune erreur JavaScript', bp.errors.join(' | '));
  await bp.ctx.close();
}

/**
 * Phase 5d : accès. Trajet de 31 km (tests/fixtures/ors-directions-access.json) un mercredi à 8 h : desserte locale
 * traversée vers km 16 (extra roadaccessrestrictions), Rue des Écoles interdite aux PL de 7 h à 19 h, condition non
 * lue, « Éviter la desserte locale » (une requête ORS), guidage avec le GPS émulé (bandeau, une annonce vers 3 km),
 * copie absente.
 */
async function accessCheck(browser, base) {
  const acc = fixture('ors-directions-access.json');
  const line = acc.features[0].geometry.coordinates;
  const now = new Date('2026-11-18T08:00:00+01:00').getTime(); // mercredi 8 h à Paris
  const bodies = [];
  const directions = (body) => {
    bodies.push(body);
    if (!body.options?.avoid_polygons) return acc;
    const alt = JSON.parse(JSON.stringify(acc));
    alt.features[0].properties.extras.roadaccessrestrictions.values = alt.features[0].properties.extras.roadaccessrestrictions.values
      .map((v) => (v[0] === 20 ? [20, 21, 0] : v));
    return alt;
  };
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800]]) {
    bodies.length = 0;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, now, voice: true, directions, overpass: () => ({ elements: [] }),
    });
    await computeRoute(page);
    await page.waitForFunction(() => /Rue des Écoles/.test(document.querySelector('#route-notes')?.textContent ?? ''), null, { timeout: 10000 });
    check(bodies.every((b) => b.extra_info?.includes('roadaccessrestrictions')), `${width} px : roadaccessrestrictions dans chaque requête ORS (${bodies.length})`);
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
    check(notes.some((n) => n.cls === 'warn' && n.text === 'Route réservée à la desserte locale vers km 16 (D 306) : vous la traversez. La signalisation fait foi.'),
      `${width} px : desserte locale traversée vers km 16`, notes.map((n) => n.text).join(' | '));
    check(notes.some((n) => n.cls === 'warn' && /^Rue des Écoles interdite aux PL .*7 h–19 h : vous y seriez vers km 8 \(vers 8 h 06\), en vigueur à votre passage\. La signalisation fait foi\.$/.test(n.text)),
      `${width} px : voie interdite à l'heure de passage`);
    check(notes.some((n) => n.cls === 'info' && /^Avenue du Port interdite aux PL tous les jours 22 h–6 h : .*pas en vigueur à votre passage\. La signalisation fait foi\.$/.test(n.text)),
      `${width} px : voie autorisée à l'heure de passage (22 h → 6 h)`);
    check(notes.some((n) => n.text === '1 voie avec conditions non lues, à vérifier.') && !notes.some((n) => /Route des Crues|Rue Parallèle|Pont de la Gare|Autre Chaussée/.test(n.text)),
      `${width} px : condition non lue sur une seule ligne, route parallèle / pont / autre chaussée absents`);
    check(notes.some((n) => /près du départ : acceptée/.test(n.text)) && notes.some((n) => /près de l'arrivée : acceptée/.test(n.text)),
      `${width} px : desserte près du départ et de l'arrivée acceptée`);
    check(/Desserte locale km 16/.test(await page.textContent('.route-card[aria-checked="true"]')), `${width} px : fiche d'itinéraire, desserte locale`);
    check(/R411-8/.test(await page.textContent('.rules-source')), `${width} px : source, pouvoir de police R411-8`);
    check((stats.access ?? []).includes('index.json') && (stats.access ?? []).includes('4_45.json') && stats.overpass.every((h) => !/acces/.test(h)),
      `${width} px : copie data/acces-osm/ lue (index + case du trajet)`, (stats.access ?? []).join(','));
    await noHorizontalScroll(page, `${width} px notes d'accès`);
    await page.locator('.btn-avoid-local').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}-acces.png`) });
    // « Éviter la desserte locale » : une seule requête ORS, avec avoid_polygons.
    const before = stats.directions;
    await page.click('.btn-avoid-local');
    await page.waitForFunction(() => /Sans desserte/.test(document.querySelector('.route-card[aria-checked="true"]')?.textContent ?? ''), null, { timeout: 10000 });
    check(stats.directions - before === 1 && bodies.at(-1).options?.avoid_polygons?.type === 'MultiPolygon', `${width} px : « Éviter » = une requête ORS avec avoid_polygons`, `${stats.directions - before}`);
    const after = await page.$$eval('.rules-notes li', (n) => n.map((li) => li.textContent));
    check(!after.some((t) => /vous la traversez/.test(t)) && !(await page.isVisible('.btn-avoid-local')), `${width} px : « Sans desserte » ne traverse plus la desserte`);
    await noHorizontalScroll(page, `${width} px après « Éviter »`);

    if (width === 360 || width === 1280) {
      // Guidage, GPS émulé depuis le km 3,1 : bandeau sous 10 km, annonce une fois vers 3 km (Rue des Écoles, km 8).
      await page.click('.route-card >> nth=0');
      await page.waitForTimeout(500);
      await setGeo(page, { lon: line[4][0], lat: line[4][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await page.waitForTimeout(1500);
      const first = await page.textContent('#nav-rule');
      check(await page.isVisible('#nav-rule') && /Rue des Écoles dans [\d,]+ km : interdite à votre passage · la signalisation fait foi/.test(first),
        `${width} px : bandeau de la voie interdite à l'heure de passage (sous 10 km)`, first);
      check(await page.locator('#nav input, #nav textarea, #nav select').count() === 0, `${width} px : aucune saisie pendant le guidage`);
      await drive(ctx, page, line.slice(4), 90, 85);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      const ann = spoken.filter((t) => /interdite aux poids lourds à cette heure/.test(t));
      check(ann.length === 1 && ann[0] === 'Attention, dans 3 kilomètres, rue des écoles interdite aux poids lourds à cette heure. Suivez la signalisation.',
        `${width} px : une annonce vers 3 km`, ann.join(' | ') || spoken.join(' | '));
      const rule = await page.textContent('#nav-rule');
      check(/Rue des Écoles dans [\d,]+ (km|m) : interdite à votre passage · la signalisation fait foi/.test(rule), `${width} px : bandeau « interdite à votre passage »`, rule);
      const over = await overflowingNavText(page);
      check(over.length === 0, `${width} px : textes du guidage dans leurs cases`, over.join(' ; '));
      const foot = await footOverlaps(page);
      check(foot.out.length === 0, `${width} px : boutons de carte hors du bandeau`, foot.out.join(' ; '));
      await noHorizontalScroll(page, `${width} px guidage accès`);
      await page.screenshot({ path: join(SHOTS, `${width}-acces-guidage.png`) });
    }
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }

  // Copie absente : message, jamais un silence ; aucune alerte horaire.
  const none = await open(browser, base, { width: 412, height: 900, now, directions: () => acc, accessCopy: null, overpass: () => ({ elements: [] }) });
  await computeRoute(none.page);
  await none.page.waitForFunction(() => /Restrictions horaires indisponibles/.test(document.querySelector('#route-notes')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
  const text = await none.page.textContent('#route-notes');
  check(/Restrictions horaires indisponibles \(données non chargées\)\./.test(text) && !/Rue des Écoles/.test(text), 'copie absente → « Restrictions horaires indisponibles (données non chargées) »');
  check(/vous la traversez/.test(text), 'copie absente : desserte locale (ORS) toujours signalée');
  check(none.errors.length === 0, 'copie absente : aucune erreur JavaScript', none.errors.join(' | '));
  await none.ctx.close();
}

/**
 * Phase 12a : ponts sans hauteur connue (itinéraire synthétique sous le viaduc de Colombier). Fiche et repères à
 * l'arrêt, jour et nuit, portrait et paysage ; rien en guidage ni à voix haute ; réglage désactivé → rien.
 */
async function bridgesCheck(browser, base) {
  const col = fixture('ors-directions-colombier.json');
  const line = col.features[0].geometry.coordinates;
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'day'], [412, 900, 'night'], [360, 760, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, directions: () => col, overpass: () => ({ elements: [] }), bridgesCopy: 'fixture',
    });
    await computeRoute(page);
    await page.waitForFunction((t) => (document.querySelector('#route-notes')?.textContent ?? '').includes(t), BRIDGE.TEXT, { timeout: 10000 }).catch(() => {});
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
    const lines = notes.filter((n) => n.text.startsWith(BRIDGE.TEXT));
    check(lines.length === 1 && lines[0].cls === 'warn' && /Viaduc de Colombier, pont ferroviaire ; priorité haute\)$/.test(lines[0].text),
      `${tag} : viaduc de Colombier signalé (priorité haute)`, notes.map((n) => n.text).join(' | '));
    check(notes.some((n) => /3,5 m dans OpenStreetMap/.test(n.text)), `${tag} : pont bas portant sa hauteur signalé`);
    check(!notes.some((n) => /D 9/.test(n.text)), `${tag} : pont au-dessus d'un passage à hauteur connue ignoré`);
    check(/pont.? à vérifier/.test(await page.textContent('.route-card[aria-checked="true"]')), `${tag} : résumé de la fiche`);
    check(/Autoroute et nationale : \d+ %/.test(await page.textContent('.route-card[aria-checked="true"]')), `${tag} : part A/N sur la fiche`);
    const markers = await page.locator('.bridge-marker').count();
    check(markers === 2, `${tag} : 2 repères de pont sur la carte à l'arrêt`, String(markers));
    check((stats.bridges ?? []).includes('index.json') && (stats.bridges ?? []).includes('6_47.json'), `${tag} : copie data/ponts-osm/ lue`, (stats.bridges ?? []).join(','));
    // Diagnostic du trajet : ligne technique.
    await openTripInfo(page);
    await page.locator('.route-diag summary').click();
    await page.waitForFunction(() => /Ponts sans hauteur : /.test(document.querySelector('.route-diag-text')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
    const diag = await page.textContent('.route-diag-text');
    check(/Ponts sans hauteur : 2 \(haute 2, moyenne 0, autoroutes en zone 0, autoroutes ignorées 1\)/.test(diag), `${tag} : ligne technique des ponts`, (diag.match(/Ponts sans hauteur[^\n]*/) ?? [''])[0]);
    // Repère touché : texte en message, jamais dit.
    await page.locator('.bridge-marker.high').first().click({ force: true });
    await page.waitForTimeout(300);
    // Phase 12b : le repère ouvre le panneau du pont (texte, aide, « Éviter ce passage »).
    check(await page.isVisible('#bridge-panel') && /à vérifier\. La signalisation fait foi\./.test(await page.textContent('#bridge-panel-text')),
      `${tag} : repère touché → texte du pont`);
    await page.click('#btn-bridge-close');
    await noHorizontalScroll(page, `${tag} ponts`);
    const notesNode = page.locator('.rules-notes').first();
    await notesNode.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-ponts.png`) });
    if (width === 412 && theme === 'day') {
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await page.waitForTimeout(1200);
      check(await page.locator('.bridge-marker').count() === 0, `${tag} : aucun repère de pont pendant le guidage`);
      const navText = await page.textContent('#nav');
      check(!/pont/i.test(navText), `${tag} : rien sur les ponts dans l'écran de guidage`);
      await drive(ctx, page, line, 50, 85);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((t) => /pont/i.test(t)), `${tag} : aucun pont dit à voix haute`, spoken.join(' | '));
    }
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Réglage désactivé : rien sur la fiche ni sur la carte.
  const off = await open(browser, base, { width: 412, height: 900, directions: () => col, overpass: () => ({ elements: [] }), bridgesCopy: 'fixture', settings: { bridgeWarnings: false } });
  await computeRoute(off.page);
  await off.page.waitForTimeout(800);
  check(!(await off.page.textContent('#route-notes')).includes(BRIDGE.TEXT) && await off.page.locator('.bridge-marker').count() === 0, 'réglage désactivé : aucun pont signalé');
  check(await off.page.isChecked('#bridge-warnings') === false, 'réglage désactivé : case décochée');
  await off.ctx.close();
  // Copie absente : message, jamais un silence.
  const none = await open(browser, base, { width: 412, height: 900, directions: () => col, overpass: () => ({ elements: [] }) });
  await computeRoute(none.page);
  await none.page.waitForTimeout(800);
  check(/Ponts sans hauteur : données non chargées/.test(await none.page.textContent('#route-notes')), 'copie absente → « données non chargées »');
  await none.ctx.close();
}

/**
 * v45 : repère camion (vu de dessus, dessin maison), camion par défaut. Guidage avec le GPS émulé, portrait et
 * paysage, jour, nuit et satellite : repère `data-icon="truck"`, 60 px comme la flèche, tourné au cap, centré au
 * même point que la flèche ; Réglages › Affichage « Flèche » → flèche à la même place, sans rechargement ; réglage
 * gardé au rechargement.
 */
async function truckIconCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  for (const [width, height] of [[412, 900], [900, 412]]) {
    for (const mode of ['jour', 'nuit', 'satellite']) {
      const tag = `${width}×${height} ${mode}`;
      const { page, ctx, errors } = await open(browser, base, {
        width, height, theme: mode === 'jour' ? 'day' : 'night',
        directions: () => nav, overpass: () => ({ elements: [] }),
      });
      await computeRoute(page);
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      for (let i = 1; i <= 4; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
      if (mode === 'satellite') {
        await navLayer(page); // guidage démarré en plan : un toucher passe en satellite
        await page.waitForTimeout(800);
      }
      await page.waitForTimeout(1500);
      const info = () => page.evaluate(() => {
        const m = document.querySelector('.me-marker');
        if (!m) return null;
        const r = m.getBoundingClientRect();
        const icon = m.querySelector('.me-icon')?.getBoundingClientRect();
        return {
          icon: m.dataset.icon, w: Math.round(m.offsetWidth), h: Math.round(m.offsetHeight), cx: r.left + r.width / 2, cy: r.top + r.height / 2,
          rot: /rotate[XYZ]?\((-?[\d.]+)deg\)/.exec(m.style.transform)?.[1] ?? null, noHeading: m.classList.contains('no-heading'),
          iconW: icon ? Math.round(icon.width) : 0, glass: !!m.querySelector('.me-glass'),
        };
      });
      const t = await info();
      check(t?.icon === 'truck' && t.glass && !t.noHeading && t.iconW > 0, `${tag} : repère camion au cap`, JSON.stringify(t));
      check(t?.w === 60 && t?.h === 60, `${tag} : 60 px comme la flèche`, `${t?.w}×${t?.h}`);
      check(t?.rot !== null && Math.abs(Number(t.rot)) > 1, `${tag} : tourné au cap de la route`, String(t?.rot));
      await page.screenshot({ path: join(SHOTS, `v45-camion-${mode}-${width}x${height}.png`) });
      if (mode === 'jour') {
        // Réglages › Affichage : « Flèche », appliqué sans rechargement, à la même place.
        await page.evaluate(() => { const r = document.querySelector('input[name="vehicle-icon"][value="arrow"]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); });
        await page.waitForTimeout(400);
        const a = await info();
        check(a?.icon === 'arrow' && Math.abs(a.cx - t.cx) < 40 && Math.abs(a.cy - t.cy) < 40 && a.w === 60, `${tag} : « Flèche » → flèche à la même place`, JSON.stringify(a));
        const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).settings.vehicleIcon);
        check(saved === 'arrow', `${tag} : réglage mémorisé`, String(saved));
        await page.screenshot({ path: join(SHOTS, `v45-fleche-${mode}-${width}x${height}.png`) });
      }
      await stopGuidance(page);
      check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
      await ctx.close();
    }
  }
}

/**
 * v44 : « Autres itinéraires » depuis la vue d'ensemble, à l'arrêt seulement. GPS émulé : en roulant, bouton grisé et
 * « Disponible à l'arrêt », aucun calcul ; à l'arrêt (3 s), vue d'ensemble + panneau, calcul depuis la position reçue
 * vers la même arrivée (3 requêtes au plus), fiches comme au départ, choix d'une autre fiche, « Guider par cet
 * itinéraire » → le guidage repart sur cet itinéraire ; panneau fermé dès que le véhicule roule ; échec 2009 →
 * message du départ, aucun tracé guidé. 412×900 jour, 900×412 nuit, 1280×800 jour.
 */
async function otherRoutesCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const alt3 = fixture('ors-directions-alternatives.json');
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [1280, 800, 'day']]) {
    const tag = `${width}×${height} ${theme}`;
    const bodies = [];
    let mode = 'nav';
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, voice: true, overpass: () => ({ elements: [] }),
      directions: (b) => {
        bodies.push(b);
        if (mode === 'fail') return { __status: 404, error: { code: 2009, message: 'Route could not be found - Unable to find a route between points 1 (4.8 45.7) and 2 (4.9 45.8).' } };
        return mode === 'alts' ? alt3 : nav;
      },
    });
    await computeRoute(page);
    const end = bodies[0].coordinates.at(-1);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    // En roulant : grisé, message, aucun calcul.
    for (let i = 1; i <= 3; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
    check(await page.getAttribute('#btn-nav-alt', 'aria-disabled') === 'true', `${tag} : « Autres itinéraires » grisé en roulant`);
    const n0 = bodies.length;
    await page.click('#btn-nav-alt', { force: true }); // aria-disabled : le doigt peut quand même le toucher
    await page.waitForTimeout(400);
    check(/Disponible à l'arrêt/.test(await page.textContent('#nav-toast')) && await page.isHidden('#nav-alts') && bodies.length === n0,
      `${tag} : en roulant → « Disponible à l'arrêt », aucun calcul`);
    // À l'arrêt depuis 3 s : panneau, calcul depuis la position reçue.
    const stopAt = line[3];
    for (let i = 0; i < 5; i += 1) { await setGeo(page, { lon: stopAt[0], lat: stopAt[1], accuracy: 5, speed: 0 }); await page.waitForTimeout(1000); }
    check(await page.getAttribute('#btn-nav-alt', 'aria-disabled') === 'false', `${tag} : actif à l'arrêt`);
    mode = 'alts';
    await page.click('#btn-nav-alt');
    await page.waitForSelector('#nav-alts .route-card', { timeout: 10000 }).catch(() => {});
    const sent = bodies.slice(n0);
    check(await page.getAttribute('#btn-nav-overview', 'aria-pressed') === 'true', `${tag} : vue d'ensemble`);
    check(sent.length >= 1 && sent.length <= 3 && sent.every((b) => Math.abs(b.coordinates[0][0] - stopAt[0]) < 1e-6
      && Math.abs(b.coordinates[0][1] - stopAt[1]) < 1e-6 && String(b.coordinates.at(-1)) === String(end)),
    `${tag} : 1 à 3 requêtes, de la position reçue vers la même arrivée`, JSON.stringify(sent.map((b) => b.coordinates)));
    check(sent.every((b) => b.options?.vehicle_type === 'hgv'), `${tag} : profil camion`);
    const cards = await page.locator('#nav-alts .route-card').count();
    check(cards === 3 && /^Recommandé/.test((await page.locator('#nav-alts .route-card').first().textContent()).trim()), `${tag} : 3 fiches, « Recommandé » en tête`, String(cards));
    check(await page.isVisible('#btn-alts-go') && /Réglementation|Véhicule/.test(await page.textContent('#nav-alts')), `${tag} : fiche et notes comme au départ`);
    await noHorizontalScroll(page, `${tag} autres itinéraires`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-autres-itineraires.png`) });
    await page.locator('#nav-alts .route-card').nth(1).click();
    await page.waitForTimeout(300);
    check(await page.getAttribute('#nav-alts .route-card >> nth=1', 'aria-checked') === 'true', `${tag} : 2e fiche choisie`);
    const chosen = alt3.features[1].geometry.coordinates;
    await page.click('#btn-alts-go');
    await page.waitForTimeout(1200);
    const routeNow = await page.evaluate(() => window.__maps.at(-1).getSource('route')?._data?.features?.[0]?.geometry?.coordinates?.length ?? null);
    check(await page.isHidden('#nav-alts') && await page.isVisible('#nav') && routeNow === chosen.length,
      `${tag} : « Guider par cet itinéraire » → guidage reparti sur la 2e fiche`, `${routeNow} / ${chosen.length}`);
    // Panneau ouvert puis le véhicule roule : fermé, aucun changement.
    for (let i = 0; i < 5; i += 1) { await setGeo(page, { lon: chosen[0][0], lat: chosen[0][1], accuracy: 5, speed: 0 }); await page.waitForTimeout(1000); }
    await page.click('#btn-nav-alt');
    await page.waitForSelector('#nav-alts .route-card', { timeout: 10000 }).catch(() => {});
    for (let i = 1; i <= 3; i += 1) { await setGeo(page, { lon: chosen[i][0], lat: chosen[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
    check(await page.isHidden('#nav-alts') && /disponible à l'arrêt/.test(await page.textContent('#nav-toast')), `${tag} : panneau fermé dès que le véhicule roule, message`);
    // Échec : message du calcul de départ, rien d'affiché ni guidé.
    for (let i = 0; i < 5; i += 1) { await setGeo(page, { lon: chosen[3][0], lat: chosen[3][1], accuracy: 5, speed: 0 }); await page.waitForTimeout(1000); }
    mode = 'fail';
    await page.click('#btn-nav-alt');
    await page.waitForFunction(() => /itinéraire|camion|départ|arrivée/i.test(document.querySelector('#nav-alts-status')?.textContent ?? '') && !/Calcul des/.test(document.querySelector('#nav-alts-status').textContent), null, { timeout: 15000 }).catch(() => {});
    const failText = await page.textContent('#nav-alts-status');
    check(!/Calcul des/.test(failText) && await page.locator('#nav-alts .route-card').count() === 0 && await page.isHidden('#btn-alts-go'),
      `${tag} : échec → message, aucune fiche ni guidage`, failText);
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(!spoken.some((t) => /autres itinéraires|aucun itinéraire/i.test(t)), `${tag} : rien dit à voix haute sur le choix ni l'échec`, spoken.join(' | '));
    await page.click('#btn-alts-close');
    await stopGuidance(page);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * v43 : « Recommandé » jamais par un tunnel interdit confirmé. Deux itinéraires (Mont-Blanc, préférence d'ORS ;
 * contournement SYNTHÉTIQUE décalé de 0,2° vers l'ouest, deux fois plus long) : Euro 3 → contournement en tête avec la
 * ligne, Mont-Blanc en « Préférence ORS » ; Euro 6 → ordre d'ORS ; ADR code E → contournement ; un seul itinéraire
 * (Mont-Blanc) en Euro 3 → « Tous les itinéraires… ». Aucune requête de plus. 412×900 jour, 900×412 nuit.
 */
async function recommendedTunnelCheck(browser, base) {
  const mb = fixture('ors-directions-mont-blanc.json');
  const detour = JSON.parse(JSON.stringify(mb.features[0]));
  detour.geometry.coordinates = detour.geometry.coordinates.map(([x, y]) => [x - 0.2, y]);
  detour.properties.summary = { distance: 60000, duration: 3000 };
  Object.assign(detour.properties.segments[0], { distance: 60000, duration: 3000 });
  const two = { ...mb, features: [mb.features[0], detour] };
  const veh = (euroClass) => ({ id: 'v1', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 90, critair: '2', euroClass });
  const AVOIDED = /Recommandé parce qu'il ne traverse pas de tunnel interdit à ton profil, contrairement à un autre itinéraire calculé\. La signalisation fait foi\./;
  const cards = (page) => page.$$eval('.route-card', (n) => n.map((c) => c.textContent));
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    let calls = 0;
    const run = async (opts) => {
      calls = 0;
      const o = await open(browser, base, { width, height, theme, voice: true, overpass: () => ({ elements: [] }), ...opts, directions: () => { calls += 1; return opts.directions(); } });
      await computeRoute(o.page);
      return o;
    };
    let o = await run({ vehicle: veh('3'), directions: () => two });
    let c = await cards(o.page);
    check(c.length === 2 && AVOIDED.test(c[0]) && /^Recommandé/.test(c[0].trim()) && /Préférence ORS/.test(c[1]) && /Mont-Blanc interdit/.test(c[1]),
      `${tag} : Euro 3 → contournement recommandé, Mont-Blanc en « Préférence ORS »`, c.join(' || '));
    check(calls === 1, `${tag} : aucune requête de plus`, String(calls));
    const spoken = await o.page.evaluate(() => window.__spoken ?? []);
    check(!spoken.some((t) => /tunnel/i.test(t)), `${tag} : rien dit à voix haute`);
    await noHorizontalScroll(o.page, `${tag} recommandé`);
    await o.page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-recommande-tunnel.png`) });
    check(o.errors.length === 0, `${tag} : aucune erreur JavaScript`, o.errors.join(' | '));
    await o.ctx.close();
    if (theme !== 'day') continue;
    o = await run({ vehicle: veh('6'), directions: () => two });
    c = await cards(o.page);
    check(!AVOIDED.test(c.join(' ')) && /Tunnel|Mont-Blanc|admise/.test(await o.page.textContent('#route-notes')) && !/Préférence ORS/.test(c.join(' ')),
      `${tag} : Euro 6 → ordre d'ORS`, c.join(' || '));
    await o.ctx.close();
    o = await run({ vehicle: veh('6'), settings: { adr: { enabled: true, adrClass: '', unNumber: '', tunnelCode: 'E' } }, directions: () => two });
    c = await cards(o.page);
    check(AVOIDED.test(c[0] ?? ''), `${tag} : ADR code E → contournement recommandé`, c.join(' || '));
    await o.ctx.close();
    o = await run({ vehicle: veh('3'), directions: () => mb });
    c = await cards(o.page);
    check(/Tous les itinéraires calculés traversent un tunnel interdit à ton profil : choix habituel gardé, à vérifier avant le départ\. La signalisation fait foi\./.test(c[0] ?? ''),
      `${tag} : tous par le tunnel → la fiche le dit`, c.join(' || '));
    await o.ctx.close();
  }
}

/**
 * Phase 12a bis : limites de poids d'OSM sur l'itinéraire synthétique de Colombier (fixture osm-poids-colombier,
 * SYNTHÉTIQUE). Fiche (3 lignes « à vérifier », desserte possible), résumé, repères « 3,5 t », ligne technique,
 * repère touché → panneau et « Éviter ce passage » (restriction de poids), guidage : aucun repère, rien à l'écran ni à
 * voix haute ; réglage désactivé ; copie absente. 412×900 jour, 900×412 nuit, 360×760 nuit.
 */
async function weightsCheck(browser, base) {
  const col = fixture('ors-directions-colombier.json');
  const line = col.features[0].geometry.coordinates;
  const T35 = "Limite de poids de 3,5 t d'après OpenStreetMap, que le calcul n'a peut-être pas prise en compte : à vérifier. La signalisation fait foi.";
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [360, 760, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, directions: () => col, overpass: () => ({ elements: [] }), weightsCopy: 'fixture',
    });
    await computeRoute(page);
    await page.waitForFunction((t) => (document.querySelector('#route-notes')?.textContent ?? '').includes(t), T35, { timeout: 10000 }).catch(() => {});
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => ({ cls: li.className, text: li.textContent })));
    const lines = notes.filter((n) => n.text.startsWith('Limite de poids de '));
    check(lines.length === 3 && lines.every((l) => l.cls === 'warn'), `${tag} : 3 limites de poids sur la fiche`, lines.map((l) => l.text).join(' | '));
    check(lines[0]?.text === `${T35} (km 1)`, `${tag} : Rue du Viaduc 3,5 t, texte exact`, lines[0]?.text);
    check(/12 t d'après OpenStreetMap \(desserte locale possible\)/.test(lines[1]?.text ?? ''), `${tag} : variante « desserte locale possible »`);
    check(!notes.some((n) => /7,5 t|50 t/.test(n.text)), `${tag} : route qui croise et limite au-dessus du PTAC ignorées`);
    check(/3 limites de poids à vérifier/.test(await page.textContent('.route-card[aria-checked="true"]')), `${tag} : résumé de la fiche`);
    const markers = await page.locator('.bridge-marker.weight-marker').count();
    check(markers === 3, `${tag} : 3 repères de limite de poids à l'arrêt`, String(markers));
    check(/^3,5 t$/.test((await page.locator('.weight-marker').first().textContent()).trim()), `${tag} : repère « 3,5 t »`);
    check((stats.weights ?? []).includes('index.json') && (stats.weights ?? []).includes('6_47.json'), `${tag} : copie data/poids-osm/ lue`, (stats.weights ?? []).join(','));
    await openTripInfo(page);
    await page.locator('.route-diag summary').click();
    await page.waitForFunction(() => /Limites de poids : /.test(document.querySelector('.route-diag-text')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
    check(/Limites de poids : 3/.test(await page.textContent('.route-diag-text')), `${tag} : ligne technique « Limites de poids : 3 »`);
    // Repère touché : panneau (texte, aide), « Éviter ce passage » → restriction de poids au point du tracé.
    await page.locator('.weight-marker').first().click({ force: true });
    await page.waitForSelector('#bridge-panel:not([hidden])', { timeout: 5000 }).catch(() => {});
    check(/^Limite de poids de 3,5 t .*La signalisation fait foi\. \(km 1\)$/.test(await page.textContent('#bridge-panel-text')), `${tag} : repère touché → texte de la limite`);
    check(/restriction de poids/.test(await page.textContent('#bridge-panel-help')), `${tag} : aide « Éviter ce passage » (poids)`);
    await page.click('#btn-bridge-avoid');
    await page.waitForTimeout(200);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).restrictions);
    check(stored.length === 1 && stored[0].type === 'weight' && stored[0].value === 3.5 && stored[0].origin === 'osm-weight'
      && stored[0].osmId === 190520091 && Math.abs(stored[0].lon - line[0][0]) < 1e-6,
    `${tag} : restriction de poids enregistrée au point du tracé`, JSON.stringify(stored));
    await noHorizontalScroll(page, `${tag} limites de poids`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-poids.png`) });
    await page.click('#btn-bridge-close');
    if (width === 412) {
      await openSettings(page);
      await page.waitForSelector('#weight-warnings');
      check(await page.isChecked('#weight-warnings'), `${tag} : case « Signaler les limites de poids » cochée par défaut`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await page.waitForTimeout(1200);
      check(await page.locator('.bridge-marker').count() === 0, `${tag} : aucun repère pendant le guidage`);
      check(!/poids|\d t\b/i.test(await page.textContent('#nav')), `${tag} : rien sur les limites de poids dans l'écran de guidage`);
      await drive(ctx, page, line, 50, 85);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((t) => /poids|tonne/i.test(t)), `${tag} : aucune limite de poids dite à voix haute`, spoken.join(' | '));
    }
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  const off = await open(browser, base, { width: 412, height: 900, directions: () => col, overpass: () => ({ elements: [] }), weightsCopy: 'fixture', settings: { weightWarnings: false } });
  await computeRoute(off.page);
  await off.page.waitForTimeout(800);
  check(!/Limite de poids de/.test(await off.page.textContent('#route-notes')) && await off.page.locator('.weight-marker').count() === 0, 'réglage désactivé : aucune limite de poids signalée');
  await off.ctx.close();
  const none = await open(browser, base, { width: 412, height: 900, directions: () => col, overpass: () => ({ elements: [] }) });
  await computeRoute(none.page);
  await none.page.waitForTimeout(800);
  check(/Limites de poids : données non chargées/.test(await none.page.textContent('#route-notes')), 'copie absente → « données non chargées »');
  await none.ctx.close();
}

/** Fichiers de la copie des limitations de vitesse simulée (nom → JSON), d'après les fonctions de l'Action (phase 11a). */
function speedsCopyFiles(kind) {
  if (!kind) return null;
  const poly = parsePoly('zone\n1\n   -5 42\n   8.3 42\n   8.3 51.2\n   -5 51.2\nEND\nEND\n');
  const feats = readFileSync(join(ROOT, 'tests', 'fixtures', 'osm-vitesses-colombier.geojsonseq'), 'utf8').split('\n')
    .map(parseGeojsonLine).filter(Boolean);
  const { index, tiles } = convertSpeeds(feats.map(speedFromFeature).filter(Boolean),
    { updated: '2026-12-01', grid: buildCoverage([poly]), countries: ['france'] });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/**
 * Phase 11a : limitations de vitesse. Itinéraire synthétique de Colombier, copie data/vitesses-osm/ construite par les
 * fonctions de l'Action (Rue du Viaduc à 50, puis 90, voie rapide maxspeed:hgv 70 avec condition, A 36 à 130).
 * Fourgon de 3,5 t (étiquettes maxspeed sans plafond, indépendant des règles françaises) : fiche « Limites de vitesse
 * connues », réglage et texte fixe, guidage avec le GPS émulé à 40 km/h (panneau 50) puis 70 km/h (dépassement :
 * compteur en alerte, rien dit par défaut), réglage activé → « Limite 50 » une fois. Sans copie : aucun panneau,
 * « inconnues ». 412×900 jour, 900×412 nuit, 360×760 nuit, 1280×800 jour.
 */
async function speedsCheck(browser, base) {
  const col = fixture('ors-directions-colombier.json');
  const line = col.features[0].geometry.coordinates;
  const van = { id: 'v1', name: 'Fourgon 3,5 t', height: 2.8, width: 2.1, length: 6, weight: 3.5, axleload: 2, maxSpeed: 110 };
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [360, 760, 'night'], [1280, 800, 'day']]) {
    const tag = `${width}×${height} ${theme}`;
    for (const voiceOn of width === 412 ? [false, true] : [false]) {
      const { page, ctx, errors, stats } = await open(browser, base, {
        width, height, theme, voice: true, vehicle: van, directions: () => col, overpass: () => ({ elements: [] }),
        speedsCopy: 'fixture', settings: voiceOn ? { speedVoice: true } : null,
      });
      await computeRoute(page);
      await page.waitForFunction(() => /Limites de vitesse connues : \d+ %/.test(document.querySelector('.route-card[aria-checked="true"]')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
      const cardText = (await page.textContent('.route-card[aria-checked="true"] .route-card-speed').catch(() => '')) ?? '';
      check(/^Limites de vitesse connues : \d+ % du trajet$/.test(cardText.trim()), `${tag} : ligne « Limites de vitesse connues » sur la fiche`, cardText);
      check((stats.speeds ?? []).includes('index.json') && (stats.speeds ?? []).includes('6_47.json'), `${tag} : copie data/vitesses-osm/ lue`, (stats.speeds ?? []).join(','));
      await openTripInfo(page);
    await page.locator('.route-diag summary').click();
      await page.waitForFunction(() => /Limites de vitesse : \d+ %/.test(document.querySelector('.route-diag-text')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
      check(/Limites de vitesse : \d+ % \(OSM \d+ %/.test(await page.textContent('.route-diag-text')), `${tag} : ligne technique des limites de vitesse`);
      await noHorizontalScroll(page, `${tag} limites de vitesse`);
      if (!voiceOn) {
        await openSettings(page);
        await page.waitForSelector('#speed-voice');
        check(!(await page.isChecked('#speed-voice')), `${tag} : « Annoncer les dépassements de limite » désactivé par défaut`);
        check((await page.textContent('#speed-hint')).trim() === "Limites d'après OpenStreetMap et règles générales : la signalisation fait foi.", `${tag} : texte fixe dans Réglages`);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(300);
      }
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await page.waitForTimeout(800);
      await drive(ctx, page, line, 40, 4);
      const lim = await page.evaluate(() => ({ hidden: document.querySelector('#nav-limit').hidden, text: document.querySelector('#nav-limit').textContent, over: document.querySelector('#nav-speedo').classList.contains('over') }));
      check(!lim.hidden && lim.text === '50' && !lim.over, `${tag} : panneau 50 à 40 km/h, pas de dépassement`, JSON.stringify(lim));
      const colors = await page.evaluate(() => { const cs = getComputedStyle(document.querySelector('#nav-limit')); return [cs.backgroundColor, cs.borderTopColor, cs.color]; });
      check(colors.join() === 'rgb(255, 255, 255),rgb(200, 16, 46),rgb(0, 0, 0)', `${tag} : couleurs réglementaires du panneau`, colors.join(' '));
      await drive(ctx, page, line.slice(2), 70, 4);
      const ov = await page.evaluate(() => ({ text: document.querySelector('#nav-limit').textContent, over: document.querySelector('#nav-speedo').classList.contains('over'), border: getComputedStyle(document.querySelector('.nav-speed-pill')).borderTopWidth }));
      check(ov.text === '50' && ov.over && ov.border === '4px', `${tag} : dépassement à 70 km/h (compteur en alerte)`, JSON.stringify(ov));
      await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-vitesse${voiceOn ? '-voix' : ''}.png`) });
      const spoken = (await page.evaluate(() => window.__spoken ?? [])).filter((t) => /^Limite/.test(t));
      if (voiceOn) check(spoken.length === 1 && spoken[0] === 'Limite 50.', `${tag} : réglage activé → « Limite 50 » dit une fois`, spoken.join(' | '));
      else check(spoken.length === 0, `${tag} : rien dit par défaut`, spoken.join(' | '));
      check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
      await ctx.close();
    }
  }
  // v51 : semi de 44 t, limites OSM au-dessus de la règle PL (90, 130) plafonnées par la règle générale : mention
  // « règle » sous le panneau (couleur neutre), jamais pour une limite écrite dans OSM (50) ; panneau inchangé, rien dit.
  const semi44 = { id: 'v1', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 90 };
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night']]) {
    const tag = `${width}×${height} ${theme} semi 44 t`;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, voice: true, vehicle: semi44, directions: () => col, overpass: () => ({ elements: [] }), speedsCopy: 'fixture',
    });
    await computeRoute(page);
    await page.waitForTimeout(800);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    const seen = [];
    for (const c of line) {
      await setGeo(page, { lon: c[0], lat: c[1], accuracy: 5, speed: 14, heading: 90 });
      await page.waitForTimeout(900);
      seen.push(await page.evaluate(() => ({
        limit: document.querySelector('#nav-limit').hidden ? null : document.querySelector('#nav-limit').textContent,
        rule: !document.querySelector('#nav-limit-src').hidden, src: document.querySelector('#nav-limit-src').textContent,
        colors: (() => { const cs = getComputedStyle(document.querySelector('#nav-limit')); return [cs.backgroundColor, cs.borderTopColor, cs.color].join(); })(),
      })));
    }
    const ruled = seen.filter((x) => x.rule);
    check(ruled.length > 0 && ruled.every((x) => x.limit !== null && x.src === 'règle'), `${tag} : limite d'une règle générale → mention « règle » sous le panneau`, JSON.stringify(seen.map((x) => `${x.limit}${x.rule ? 'R' : ''}`)));
    check(seen.filter((x) => x.limit === '50').every((x) => !x.rule), `${tag} : limite écrite dans OSM (50) → pas de mention`);
    check(seen.every((x) => x.limit === null ? !x.rule : true), `${tag} : sans panneau, pas de mention`);
    check(seen.filter((x) => x.limit !== null).every((x) => x.colors === 'rgb(255, 255, 255),rgb(200, 16, 46),rgb(0, 0, 0)'), `${tag} : couleurs réglementaires du panneau inchangées`);
    const srcColor = await page.evaluate(() => { const n = document.querySelector('#nav-limit-src'); const cs = getComputedStyle(n); return { c: cs.color, muted: getComputedStyle(document.documentElement).getPropertyValue('--muted').trim() }; });
    check(!/200, 16, 46/.test(srcColor.c), `${tag} : mention en couleur neutre (jamais le rouge du panneau)`, JSON.stringify(srcColor));
    const foot = await footOverlaps(page);
    check(foot.out.length === 0, `${tag} : mention « règle » sans chevauchement`, foot.out.join(' ; '));
    const spoken = (await page.evaluate(() => window.__spoken ?? [])).filter((t) => /Limite|règle/i.test(t));
    check(spoken.length === 0, `${tag} : rien dit (voix inchangée)`, spoken.join(' | '));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-vitesse-regle.png`) });
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }

  // Sans copie : fiche « inconnues », aucun panneau en guidage.
  const none = await open(browser, base, { width: 412, height: 900, vehicle: van, directions: () => col, overpass: () => ({ elements: [] }) });
  await computeRoute(none.page);
  await none.page.waitForTimeout(800);
  check(/inconnues \(copie OpenStreetMap absente\)/.test(await none.page.textContent('.route-card[aria-checked="true"]')), 'copie absente → « inconnues » sur la fiche');
  await setGeo(none.page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
  await none.page.click('#btn-nav-start');
  await none.page.waitForSelector('#nav:not([hidden])');
  await drive(none.ctx, none.page, line, 70, 3);
  check(await none.page.evaluate(() => document.querySelector('#nav-limit').hidden), 'copie absente → aucun panneau de limitation');
  await none.ctx.close();
}

/** Fichiers de la copie des directions simulée (nom → JSON), d'après les fonctions de l'Action (phase 11b). */
function directionsCopyFiles(kind) {
  if (!kind) return null;
  const ids = kind === 'ambigu' ? ['w4001', 'w4002'] : kind === 'proche' ? ['w4001', 'w4003'] : ['w4001'];
  const poly = parsePoly('zone\n1\n   -5 42\n   8.3 42\n   8.3 51.2\n   -5 51.2\nEND\nEND\n');
  // v53 : nœud de sortie n5001 (12, Vallorbe) au début de w4001 dans la copie « fixture ».
  if (kind === 'fixture') ids.push('n5001');
  const feats = ['osm-directions-sortie.geojsonseq', 'osm-sorties.geojsonseq']
    .flatMap((f) => readFileSync(join(ROOT, 'tests', 'fixtures', f), 'utf8').split('\n'))
    .map(parseGeojsonLine).filter((f) => f && ids.includes(f.id));
  const { index, tiles } = convertDirections(feats.map(directionFromFeature).filter(Boolean),
    { updated: '2026-12-01', grid: buildCoverage([poly]), countries: ['france'] });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/** Fichiers de la copie des lieux simulée (nom → JSON), d'après les fonctions de l'Action (phase 11c). */
function placesCopyFiles(kind) {
  if (!kind) return null;
  const ids = kind === 'egalite' ? ['n8101', 'n8103'] : ['n8101', 'n8102', 'n8104'];
  const poly = parsePoly('zone\n1\n   -5 42\n   8.3 42\n   8.3 51.2\n   -5 51.2\nEND\nEND\n');
  const feats = readFileSync(join(ROOT, 'tests', 'fixtures', 'osm-lieux-sortie.geojsonseq'), 'utf8').split('\n')
    .map(parseGeojsonLine).filter((f) => f && ids.includes(f.id));
  const { index, tiles } = convertPlaces(feats.map(placeFromFeature).filter(Boolean),
    { updated: '2026-12-01', grid: buildCoverage([poly]), countries: ['france'] });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/**
 * Fichiers de la copie des voies simulée (nom → JSON), d'après les fonctions de l'Action (phase 11d) : 'fixture' =
 * w7001 (through|through|slight_right jusqu'au point 20 de ors-directions-sortie.json) ; 'ambigu' = w7001 et un
 * chemin juste avant aux flèches différentes ; 'nombre' = w7001 avec un nombre de voies faux (refusé par l'Action).
 */
function lanesCopyFiles(kind) {
  if (!kind) return null;
  const poly = parsePoly('zone\n1\n   -5 42\n   8.3 42\n   8.3 51.2\n   -5 51.2\nEND\nEND\n');
  const f = readFileSync(join(ROOT, 'tests', 'fixtures', 'osm-voies.geojsonseq'), 'utf8').split('\n')
    .map(parseGeojsonLine).find((x) => x?.id === 'w7001');
  const feats = [f];
  if (kind === 'ambigu') {
    feats.push({ ...f, id: 'w7101', properties: { ...f.properties, 'turn:lanes': 'through|slight_right|slight_right' },
      geometry: { type: 'LineString', coordinates: [[6.1, 49.016], [6.1, 49.0197]] } });
  }
  if (kind === 'nombre') feats[0] = { ...f, properties: { ...f.properties, lanes: '4' } };
  // v63 : voie sans flèche au milieu (autoroute : gardée) ; toutes sans flèche (ignorée par l'Action).
  if (kind === 'none') feats[0] = { ...f, properties: { ...f.properties, 'turn:lanes': 'through|none|slight_right' } };
  if (kind === 'toutnone') feats[0] = { ...f, properties: { ...f.properties, 'turn:lanes': 'none|none|none' } };
  const lines = feats.flatMap((x) => lanesFromFeature(x)?.lines ?? []);
  if (!lines.length) return new Map([['index.json', { tiles: {} }]]);
  const { index, tiles } = convertLanes(lines, { updated: '2026-12-01', grid: buildCoverage([poly]), countries: ['france'] });
  return new Map([['index.json', index], ...[...tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/**
 * Phase 11d : voies à prendre. Itinéraire synthétique ors-directions-sortie.json, copie data/voies-osm/ construite par
 * les fonctions de l'Action, GPS émulé à 90 km/h (une position par seconde, comme le vrai) : à plus de 1 km de
 * « Restez à droite », pas de rangée ; à moins de 1 km, rangée sous le bandeau (3 voies, la droite en clair, les deux
 * autres grisées), dans la pile du haut, sans chevaucher la colonne de boutons ; jamais dite ; après la manœuvre (D 1,
 * sans voies) : cachée. Copie ambiguë, nombre faux ou absente : jamais de rangée, aucune erreur. v63 : voie sans flèche
 * (« none » sur autoroute) grisée, pictogramme neutre ; rangée toute sans flèche : jamais de rangée.
 * 412×900 jour, 900×412 nuit, 360×760 nuit, 1280×800 jour, 760×360 jour.
 */
async function lanesCheck(browser, base) {
  const sortie = fixture('ors-directions-sortie.json');
  const line = sortie.features[0].geometry.coordinates;
  const cases = [
    [412, 900, 'day', 'fixture'], [900, 412, 'night', 'fixture'], [360, 760, 'night', 'fixture'], [1280, 800, 'day', 'fixture'],
    [760, 360, 'day', 'fixture'], [412, 900, 'day', 'ambigu'], [412, 900, 'night', 'nombre'], [900, 412, 'day', null],
    // v63 : voie sans flèche sur autoroute (gardée, grisée, pictogramme neutre) ; rangée toute sans flèche (rien).
    [412, 900, 'day', 'none'], [900, 412, 'night', 'none'], [412, 900, 'day', 'toutnone'],
  ];
  const row = (page) => page.evaluate(() => {
    const el = document.querySelector('#nav-lanes');
    const shown = !el.hidden && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none';
    const r = el.getBoundingClientRect();
    const lanes = [...el.querySelectorAll('.nav-lane')].map((l) => (l.classList.contains('ok') ? 'ok' : l.classList.contains('none') ? 'none' : 'off'));
    const noneArrow = [...el.querySelectorAll('.nav-lane.none')].some((l) => l.querySelector('polygon'));
    const cols = [...document.querySelectorAll('.nav-round')].filter((b) => b.getClientRects().length && !b.hidden).map((b) => b.getBoundingClientRect());
    const hit = cols.some((c) => r.left < c.right && r.right > c.left && r.top < c.bottom && r.bottom > c.top);
    const top = document.querySelector('.nav-top').getBoundingClientRect();
    const inTop = r.top >= top.top - 1 && r.bottom <= top.bottom + 1;
    const vis = r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1;
    const tight = document.querySelector('#nav').classList.contains('nav-tight') || document.querySelector('.app')?.classList.contains('nav-tight');
    return { shown, lanes, hit, inTop, vis, tight, noneArrow, label: el.getAttribute('aria-label') };
  });
  for (const [width, height, theme, kind] of cases) {
    const tag = `${width}×${height} ${theme} (${kind ?? 'copie absente'})`;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, directions: () => sortie, overpass: () => ({ elements: [] }), lanesCopy: kind,
    });
    await computeRoute(page);
    await page.waitForTimeout(800);
    if (kind) check((stats.laneCopy ?? []).includes('index.json'), `${tag} : copie data/voies-osm/ lue`, (stats.laneCopy ?? []).join(','));
    // Point 9 : ≈ 1,2 km de la manœuvre (plus de 1 km) → pas de rangée.
    await setGeo(page, { lon: line[9][0], lat: line[9][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    await page.waitForTimeout(800);
    await drive(ctx, page, line.slice(9, 12), 90, 2);
    const far = await row(page);
    check(!far.shown, `${tag} : à plus de 1 km, pas de rangée de voies`, JSON.stringify(far));
    // Vers la sortie, à 90 km/h : à moins de 1 km.
    await drive(ctx, page, line.slice(11, 21), 90, 10);
    const near = await row(page);
    if (kind === 'fixture') {
      if (near.tight) check(!near.shown, `${tag} : écran bas (nav-tight) → rangée cachée comme « Puis »`, JSON.stringify(near));
      else {
        check(near.shown && near.lanes.join(',') === 'off,off,ok', `${tag} : 3 voies sous le bandeau, la droite en clair`, JSON.stringify(near));
        check(near.inTop && near.vis && !near.hit, `${tag} : rangée dans la pile du haut, visible, sans chevaucher les boutons`, JSON.stringify(near));
        check(/la signalisation fait foi/i.test(near.label ?? ''), `${tag} : « la signalisation fait foi » dans l'étiquette`, near.label);
        const colors = await page.evaluate(() => [...document.querySelectorAll('#nav-lanes .nav-lane')].map((l) => getComputedStyle(l).color));
        check(colors[2] !== colors[0], `${tag} : voie valide d'une autre couleur que les voies grisées`, colors.join(' | '));
      }
    } else if (kind === 'none') {
      if (near.tight) check(!near.shown, `${tag} : écran bas (nav-tight) → rangée cachée`, JSON.stringify(near));
      else {
        check(near.shown && near.lanes.join(',') === 'off,none,ok', `${tag} : voie sans flèche gardée, grisée, la droite en clair`, JSON.stringify(near));
        check(!near.noneArrow, `${tag} : voie sans flèche → pictogramme neutre (aucune pointe)`, JSON.stringify(near));
        check(near.inTop && near.vis && !near.hit, `${tag} : rangée dans la pile du haut, sans chevaucher les boutons`, JSON.stringify(near));
        const colors = await page.evaluate(() => [...document.querySelectorAll('#nav-lanes .nav-lane')].map((l) => getComputedStyle(l).color));
        check(colors[1] === colors[0] && colors[1] !== colors[2], `${tag} : voie sans flèche de la couleur des voies grisées`, colors.join(' | '));
        check(/1 sur 3/.test(near.label ?? ''), `${tag} : une seule voie conseillée sur trois`, near.label);
      }
    } else check(!near.shown, `${tag} : jamais de rangée`, JSON.stringify(near));
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(spoken.every((t) => !/\bvoie/i.test(t)), `${tag} : voies jamais dites`, spoken.join(' | '));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-voies-${kind ?? 'absente'}.png`) });
    // Après la manœuvre : « Tournez à droite sur D 1 », sans voies.
    await drive(ctx, page, line.slice(20, 26), 60, 4);
    const after = await row(page);
    check(!after.shown, `${tag} : après la manœuvre, rangée cachée`, JSON.stringify(after));
    await noHorizontalScroll(page, `${tag} voies`);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Phase 11b : directions des panneaux. Itinéraire synthétique (autoroute puis bretelle, « Restez à droite » au km 2,2),
 * copie data/directions-osm/ construite par les fonctions de l'Action. GPS émulé à 90 km/h vers la sortie : bandeau
 * « Restez à droite, direction Metz, Nancy (A 31) » en entier dans le bandeau, dit à voix haute ; bretelle proche au
 * cap opposé → affiché, pas dit ; deux bretelles au même cap ou copie absente → consigne inchangée.
 * 412×900 jour, 900×412 nuit, 360×760 nuit, 1280×800 jour.
 */
async function directionsCheck(browser, base) {
  const sortie = fixture('ors-directions-sortie.json');
  const line = sortie.features[0].geometry.coordinates;
  const FULL = 'Restez à droite, direction Metz, Nancy (A 31)';
  const cases = [
    [412, 900, 'day', 'fixture'], [900, 412, 'night', 'fixture'], [360, 760, 'night', 'fixture'], [1280, 800, 'day', 'fixture'],
    [412, 900, 'day', 'proche'], [412, 900, 'day', 'ambigu'], [900, 412, 'night', null],
    // Phase 11c : lieux « vers X » (copie data/lieux-osm/) quand aucune bretelle sûre ne donne la direction.
    [412, 900, 'day', 'ambigu', 'fixture'], [900, 412, 'night', null, 'fixture'], [360, 760, 'night', null, 'fixture'],
    [1280, 800, 'day', 'fixture', 'fixture'], [412, 900, 'day', null, 'egalite'],
  ];
  const VERS = 'Restez à droite, vers Ennery-Test';
  for (const [width, height, theme, kind, placesKind = null] of cases) {
    const tag = `${width}×${height} ${theme} (${kind ?? 'copie absente'}${placesKind ? `, lieux ${placesKind}` : ''})`;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, directions: () => sortie, overpass: () => ({ elements: [] }), directionsCopy: kind,
      placesCopy: placesKind,
    });
    await computeRoute(page);
    await page.waitForTimeout(800);
    if (kind) check((stats.dirCopy ?? []).includes('index.json') && (stats.dirCopy ?? []).includes('6_49.json'), `${tag} : copie data/directions-osm/ lue`, (stats.dirCopy ?? []).join(','));
    if (placesKind) check((stats.placeCopy ?? []).includes('index.json') && (stats.placeCopy ?? []).includes('6_49.json'), `${tag} : copie data/lieux-osm/ lue`, (stats.placeCopy ?? []).join(','));
    await setGeo(page, { lon: line[10][0], lat: line[10][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    await page.waitForTimeout(800);
    // À 1,1 km de la sortie (point 10 du tracé), à 90 km/h : bandeau de la prochaine manœuvre, annonce « loin ».
    await drive(ctx, page, line.slice(10, 21), 90, 6);
    const instr = (await page.textContent('#nav-instr')).replace(/ /g, ' ').trim();
    const spoken = (await page.evaluate(() => window.__spoken ?? [])).filter((t) => /restez à droite/i.test(t));
    // v53 : ligne « Sortie 12 · Vallorbe » sous la consigne (copie « fixture » seulement), une ligne, jamais dite.
    const exit = await page.evaluate(() => {
      const el = document.querySelector('#nav-exit');
      const r = el.getBoundingClientRect();
      const lh = parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.3;
      return { hidden: el.hidden || !el.getClientRects().length, text: el.textContent.replace(/\u00a0/g, ' '), oneLine: r.height <= lh * 1.6 + 8 };
    });
    if (kind === 'fixture') {
      check(!exit.hidden && /Sortie 12 · Vallorbe$/.test(exit.text) && exit.oneLine, `${tag} : ligne de sortie sous la consigne (une ligne)`, JSON.stringify(exit));
      check(spoken.every((t) => !/Sortie 12|Vallorbe/.test(t)), `${tag} : sortie jamais dite`, spoken.join(' | '));
      const pill = await pillUnderVehicle(page);
      if (pill.why !== 'absente') check(pill.ok && /^A.31$/.test(pill.badge ?? ''), `${tag} : écusson « A 31 » dans la pastille de la rue`, JSON.stringify(pill));
    } else check(exit.hidden, `${tag} : pas de sortie connue → pas de ligne`, JSON.stringify(exit));
    check(spoken.every((t) => !/\bvers\b|Ennery|Trémery|Proche-Test/.test(t)), `${tag} : lieu jamais dit`, spoken.join(' | '));
    if (placesKind === 'fixture' && kind !== 'fixture') {
      check(instr === VERS, `${tag} : aucune bretelle sûre → « vers » le premier lieu à plus de 300 m`, instr);
      const fits = await page.evaluate(() => { const el = document.querySelector('#nav-instr'); return el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1; });
      check(fits, `${tag} : consigne « vers » entière dans le bandeau`);
    } else if (placesKind === 'egalite') {
      check(instr === 'Restez à droite', `${tag} : deux lieux à moins de 300 m → consigne inchangée`, instr);
    } else if (kind === 'fixture') {
      check(instr === FULL, `${tag} : bandeau avec la direction`, instr);
      const fits = await page.evaluate(() => { const el = document.querySelector('#nav-instr'); return el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1; });
      check(fits, `${tag} : consigne entière dans le bandeau`);
      check(spoken.length > 0 && spoken.every((t) => /direction Metz, Nancy \(A 31\)/.test(t)), `${tag} : direction dite à voix haute`, spoken.join(' | '));
    } else if (kind === 'proche') {
      check(instr === FULL, `${tag} : bretelle au cap opposé ignorée, direction affichée`, instr);
      check(spoken.length > 0 && spoken.every((t) => !/direction/.test(t)), `${tag} : ambiguïté → direction non dite`, spoken.join(' | '));
    } else {
      check(instr === 'Restez à droite', `${tag} : consigne inchangée`, instr);
      check(spoken.every((t) => !/direction/.test(t)), `${tag} : rien de plus à voix haute`, spoken.join(' | '));
    }
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-directions-${kind ?? 'absente'}.png`) });
    await noHorizontalScroll(page, `${tag} directions`);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Phase 12b : Mes restrictions. « Éviter ce passage » depuis le repère du viaduc de Colombier (point de croisement),
 * liste dans Réglages, recalcul avec avoid_polygons et « Évite 1 restriction saisie par toi », échec 2009 avec la
 * phrase au conditionnel, rien en guidage, boutons refusés en roulant ; jour / nuit, portrait / paysage.
 */
async function restrictionsCheck(browser, base) {
  const col = fixture('ors-directions-colombier.json');
  const line = col.features[0].geometry.coordinates;
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const bodies = [];
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, voice: true, overpass: () => ({ elements: [] }), bridgesCopy: 'fixture',
      directions: (b) => { bodies.push(b); return col; },
    });
    // Départ et arrivée saisis en coordonnées autour du viaduc (zone du trajet), sans géocodage.
    const coordsRoute = async () => {
      for (const [field, p] of [['from', line[0]], ['to', line.at(-1)]]) {
        await page.fill(`#${field}-input`, `${p[1]}, ${p[0]}`);
        await page.waitForSelector(`#${field}-list li.suggest-row`);
        await page.dispatchEvent(`#${field}-list li.suggest-row`, 'click');
      }
      await page.click('#btn-route');
      await page.waitForSelector('.route-card', { timeout: 10000 });
      await page.waitForTimeout(1200);
    };
    await coordsRoute();
    check(bodies.every((b) => !b.options?.avoid_polygons), `${tag} : sans restriction, aucun avoid_polygons`);
    await page.locator('.bridge-marker.high').first().click({ force: true });
    await page.waitForSelector('#bridge-panel:not([hidden])', { timeout: 5000 });
    check(/bloque aussi la route du dessus/.test(await page.textContent('#bridge-panel-help')), `${tag} : aide « Éviter ce passage » (pont routier)`);
    await page.click('#btn-bridge-avoid');
    await page.waitForTimeout(200);
    check(/évité au prochain calcul/.test(await page.textContent('#bridge-panel-status')), `${tag} : passage enregistré`);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).restrictions);
    check(stored.length === 1 && stored[0].type === 'avoid' && stored[0].origin === 'osm-bridge', `${tag} : restriction enregistrée (origine pont OSM)`, JSON.stringify(stored));
    await noHorizontalScroll(page, `${tag} panneau du pont`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-pont-eviter.png`) });
    // Nouveau calcul : polygone autour du point de croisement, ligne « Évite 1 restriction saisie par toi ».
    bodies.length = 0;
    await page.click('#btn-route');
    await page.waitForTimeout(1500);
    const poly = bodies[0]?.options?.avoid_polygons;
    const ring = poly?.coordinates?.[0]?.[0] ?? [];
    const cx = ring.slice(0, -1).reduce((a, p) => a + p[0], 0) / Math.max(1, ring.length - 1);
    const cy = ring.slice(0, -1).reduce((a, p) => a + p[1], 0) / Math.max(1, ring.length - 1);
    check(poly?.type === 'MultiPolygon' && bodies.every((b) => b.options?.avoid_polygons) && Math.abs(cx - line[0][0]) < 0.0001,
      `${tag} : recalcul avec avoid_polygons au point de croisement`, `${cx.toFixed(5)}, ${cy.toFixed(5)}`);
    check((await page.textContent('#route-notes')).includes('Évite 1 restriction saisie par toi.'), `${tag} : « Évite 1 restriction saisie par toi »`);
    // Réglages › Mes restrictions : liste.
    await openSettings(page);
    await page.waitForSelector('#restr-list li.restr-item', { timeout: 5000 });
    check(/À éviter/.test(await page.textContent('#restr-list')) && /150 km/.test(await page.textContent('#restrictions-help')), `${tag} : liste et aide de Mes restrictions`);
    check(!(await page.isDisabled('#btn-restr-add')), `${tag} : « Ajouter » actif à l'arrêt`);
    await page.locator('#restrictions-card').scrollIntoViewIfNeeded();
    await noHorizontalScroll(page, `${tag} Mes restrictions`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-mes-restrictions.png`) });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    if (theme === 'day') {
      // Guidage en roulant : rien sur les restrictions, ajout refusé.
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      check(await page.isHidden('#bridge-panel'), `${tag} : panneau du pont fermé en guidage`);
      await setGeo(page, { lon: line[3][0], lat: line[3][1], accuracy: 5, speed: 14 });
      await page.waitForTimeout(800);
      await page.evaluate(() => document.querySelector('#btn-restr-add').click());
      const after = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).restrictions.length);
      check(after === 1 && /arrêt seulement/.test(await page.textContent('#restr-status')), `${tag} : ajout refusé en roulant`);
      check(!/restriction/i.test(await page.textContent('#nav')), `${tag} : rien sur les restrictions dans le guidage`);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((t) => /restriction|pont/i.test(t)), `${tag} : rien à voix haute`, spoken.join(' | '));
    }
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // 2009 avec une restriction dans la zone : phrase au conditionnel.
  const r = [{ id: 'r1', lat: 45.7618, lon: 4.84, type: 'avoid', date: '2026-11-22', origin: 'manual' }];
  const err = { __status: 404, error: { code: 2009, message: 'Route could not be found - Unable to find a route between points 1 (4.8357000 45.7640000) and 2 (4.8467000 45.7597000).' } };
  const f = await open(browser, base, { width: 412, height: 900, directions: () => err, restrictions: r });
  await computeRoute(f.page).catch(() => {});
  await f.page.waitForSelector('#message:not([hidden])', { timeout: 10000 }).catch(() => {});
  const msg = await f.page.textContent('#message');
  check(/Une restriction saisie bloque peut-être le seul passage\./.test(msg), 'échec 2009 avec restriction : phrase au conditionnel', msg);
  await f.ctx.close();
}

/** Éléments visibles du bandeau du haut qui passent sous la barre du bas (ou sortent du bandeau borné). */
async function bannerOverBottom(page) {
  return page.evaluate(() => {
    const bottom = document.querySelector('#nav .nav-bottom').getBoundingClientRect().top;
    const top = document.querySelector('#nav .nav-top').getBoundingClientRect();
    return [...document.querySelectorAll('#nav .nav-top > *')]
      .filter((n) => !n.hidden && n.getClientRects().length && getComputedStyle(n).display !== 'none')
      .filter((n) => { const b = n.getBoundingClientRect(); return b.bottom > bottom + 0.5 || b.bottom > top.bottom + 0.5; })
      .map((n) => `${n.id || n.className} (bas ${Math.round(n.getBoundingClientRect().bottom)} > ${Math.round(Math.min(bottom, top.bottom))})`);
  });
}

/** Décompte enregistré : `seconds` de conduite à 90 km/h finissant maintenant (guidages précédents). */
function drivenFor(seconds, end = Date.now()) {
  let d = emptyDriving();
  for (let t = end - seconds * 1000; t <= end; t += 1000) d = trackDriving(d, t, 90);
  return d;
}

/**
 * Phase 5 (PR B) : temps de conduite et vent fort. 4 h 25 de conduite déjà comptées, rafales de 95 km/h partout
 * (Open-Meteo simulé). Fiches (vent, pause conseillée, attribution Open-Meteo, une seule requête par calcul), guidage
 * avec le GPS émulé : ligne du temps de conduite, bandeau vent, bouton « Pas une pause (travail) » seulement à
 * l'arrêt, sans recouvrir les boutons de carte ; 360, 412 px, tablette et paysage. Puis Réglages, copie sur
 * l'appareil (pas de seconde requête) et Open-Meteo en échec (« Météo indisponible », guidage normal).
 */
async function driveWindCheck(browser, base) {
  const line = fixture('ors-directions-nav.json').features[0].geometry.coordinates;
  for (const [width, height] of [[360, 760], [412, 900], [800, 1280], [1280, 800], [760, 360], [900, 412]]) {
    const label = `${width}×${height}`;
    const { page, ctx, stats, errors } = await open(browser, base, {
      width, height, wind: () => 95, driving: drivenFor(4 * 3600 + 25 * 60), overpass: () => fixture('overpass-aires.json'),
    });
    await computeRoute(page);
    await page.waitForSelector('.wind-credit', { state: 'attached', timeout: 10000 });
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => li.textContent));
    check(notes.some((t) => /^Vent fort : rafales jusqu'à 95 km\/h/.test(t)), `${label} : fiche, vent fort à l'heure de passage`, notes.join(' | '));
    check(notes.some((t) => /^Pause de 45 min conseillée après \d+ min de route/.test(t))
      && notes.some((t) => /^Temps de conduite : 4 h 2\d depuis la dernière pause.*chronotachygraphe fait foi/.test(t)),
    `${label} : fiche, pause conseillée et rappel « le chronotachygraphe fait foi »`);
    check(/Pause conseillée/.test(await page.textContent('.route-card[aria-checked="true"] .route-card-rules')), `${label} : résumé « Pause conseillée »`);
    check(/Rafales 95 km\/h/.test(await page.textContent('.route-card[aria-checked="true"] .route-card-rules')), `${label} : résumé sur la fiche`);
    check(await page.getAttribute('.wind-credit a', 'href') === 'https://open-meteo.com/'
      && /Weather data by Open-Meteo\.com \(CC BY 4\.0\)/.test(await page.textContent('.wind-credit'))
      && await page.getAttribute('.wind-credit a:last-child', 'href') === 'https://creativecommons.org/licenses/by/4.0/',
    `${label} : attribution Open-Meteo (CC BY 4.0) avec liens`);
    const cards = await page.locator('.route-card').count();
    if (cards > 1) { await page.locator('.route-card').nth(1).click(); await page.waitForTimeout(400); }
    check(stats.wind === 1, `${label} : une seule requête Open-Meteo pour le calcul (choix d'itinéraire compris)`, `${stats.wind}`);
    await noHorizontalScroll(page, `${label} fiches, vent et conduite`);
    await openTripInfo(page);
    await page.locator('#route-notes').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-conduite-fiche.png`) });

    // Guidage, GPS émulé (une position par seconde, vitesse fournie).
    if (cards > 1) await page.locator('.route-card').nth(0).click();
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await drive(ctx, page, line, 50, 4);
    await showDriving(page);
    const main = await page.textContent('#nav-drive-main');
    check(await page.isVisible('#nav-drive') && /^Conduite 4 h 2\d · pause 45 min conseillée dans \d+ min$/.test(main)
      && await page.getAttribute('#nav-drive', 'data-level') === 'soon', `${label} : temps de conduite en guidage (orange)`, main);
    check(!(await page.isVisible('#btn-nav-work')), `${label} : pas de bouton « travail » en roulant`);
    await closeDetails(page);
    const windText = `${await page.textContent('#nav-rule')} ${await page.textContent('#nav-more-list')}`;
    check(/Rafales (jusqu'à )?95 km\/h.*\(Open-Meteo\)/.test(windText), `${label} : bandeau vent fort avec Open-Meteo`, windText);
    check(!/obligatoire/i.test(await page.textContent('body')), `${label} : jamais « obligatoire »`);
    let foot = await footOverlaps(page);
    check(foot.out.length === 0, `${label} : boutons de carte hors du bandeau (conduite, vent)`, foot.out.join(' ; '));
    let under = await bannerOverBottom(page);
    check(under.length === 0, `${label} : bandeau au-dessus de la barre du bas`, under.join(' ; '));
    let over = await overflowingNavText(page);
    check(over.length === 0, `${label} : textes du guidage dans leurs cases`, over.join(' ; '));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-conduite-guidage.png`) });

    // À l'arrêt (vitesse 0) : bouton d'un seul appui, l'arrêt compte comme travail.
    const last = line[Math.min(line.length - 1, 3)];
    for (let i = 0; i < 6; i += 1) {
      // Position qui bouge d'un mètre : un vrai GPS envoie une position par seconde même à l'arrêt.
      await setGeo(page, { lon: last[0] + (i % 2) * 1e-5, lat: last[1], accuracy: 5, speed: 0 });
      await page.waitForTimeout(1000);
    }
    foot = await footOverlaps(page);
    check(foot.out.length === 0 && foot.sizes.every((h) => h >= 40), `${label} : à l'arrêt, boutons de carte toujours libres`, foot.out.join(' ; '));
    under = await bannerOverBottom(page);
    check(under.length === 0, `${label} : à l'arrêt, bandeau au-dessus de la barre du bas`, under.join(' ; '));
    check(!/Signal GPS perdu/.test(await page.textContent('#nav-alert')), `${label} : GPS émulé reçu à l'arrêt`);
    await showDriving(page);
    check(await page.isVisible('#btn-nav-work') && (await page.textContent('#btn-nav-work')) === 'Pas une pause (travail)',
      `${label} : bouton « Pas une pause (travail) » à l'arrêt`);
    const work = await page.locator('#btn-nav-work').boundingBox();
    check(work.height >= 56, `${label} : bouton « travail » d'au moins 56 px`, `${Math.round(work.height)} px`);
    await page.click('#btn-nav-work');
    check(/compté comme travail/.test(await page.textContent('#nav-drive-main'))
      && (await page.textContent('#btn-nav-work')) === 'Compter comme pause', `${label} : arrêt retiré du décompte`);
    over = await overflowingNavText(page);
    check(over.length === 0, `${label} : textes dans leurs cases à l'arrêt`, over.join(' ; '));
    await noHorizontalScroll(page, `${label} guidage, temps de conduite`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-conduite-arret.png`) });
    await stopGuidance(page);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.driving')));
    check(saved?.v === 1 && saved.sinceBreak >= 4 * 3600 + 25 * 60, `${label} : décompte enregistré sur la tablette`, `${saved?.sinceBreak}`);
    check(errors.length === 0, `${label} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }

  // Réglages, copie sur l'appareil, Open-Meteo en échec.
  {
    const { page, ctx, stats, errors } = await open(browser, base, { width: 412, height: 900, wind: () => 60 });
    await openSettings(page);
    check(await page.isChecked('#drive-voice') && await page.isChecked('#wind-voice') && (await page.inputValue('#wind-gust')) === '70',
      'Réglages : voix des pauses et du vent activées, seuil 70 km/h par défaut');
    await page.fill('#wind-gust', '55');
    await page.click('#btn-wind-save');
    check(/55 km\/h/.test(await page.textContent('#wind-status')), 'Réglages : seuil enregistré (55 km/h)');
    await page.uncheck('#wind-voice');
    await page.click('#dlg-settings [data-close]');
    const set = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).settings);
    check(set.windGust === 55 && set.windVoice === false && set.driveVoice === true, 'Réglages : seuil et voix gardés', JSON.stringify(set).slice(0, 60));
    await computeRoute(page);
    await page.waitForSelector('.wind-credit', { state: 'attached', timeout: 10000 });
    check((await page.$$eval('.rules-notes li', (n) => n.map((li) => li.textContent))).some((t) => /rafales jusqu'à 60 km\/h/.test(t)),
      'seuil de Réglages appliqué (rafales de 60 km/h signalées)');
    await page.click('#btn-route');
    await page.waitForTimeout(1500);
    check(stats.wind === 1, 'même trajet recalculé : prévisions reprises sur l\'appareil, pas de seconde requête', `${stats.wind}`);
    check(errors.length === 0, 'Réglages : aucune erreur JavaScript', errors.join(' | '));
    await ctx.close();
  }
  {
    const { page, ctx, errors } = await open(browser, base, { width: 360, height: 760, wind: null });
    await computeRoute(page);
    await page.waitForTimeout(800);
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => li.textContent));
    check(notes.includes('Météo indisponible : vent non vérifié sur ce trajet.') && !(await page.$('.wind-credit')),
      'Open-Meteo en échec : « Météo indisponible », sans bloquer', notes.join(' | '));
    check(await page.isVisible('#btn-nav-start'), 'Open-Meteo en échec : guidage possible');
    check(errors.length === 0, 'Open-Meteo en échec : aucune erreur JavaScript', errors.join(' | '));
    await ctx.close();
  }
}

/** Alertes empilées sous le bandeau (cartes visibles) : 2 au plus. */
async function stackedAlerts(page) {
  return page.evaluate(() => [...document.querySelectorAll('#nav-alerts > #nav-alert, #nav-alerts > #nav-drive, #nav-rule > span')]
    .filter((n) => !n.hidden && n.getClientRects().length && !n.closest('[hidden]')).length);
}

/** Carte du guidage : tracé, partie parcourue, bulles des rues, photos, cap (window.__maps, posé par open()). */
async function guidanceMap(page) {
  return page.evaluate(() => {
    const map = window.__maps?.at(-1);
    const style = map?.getStyle();
    const has = (id) => !!map?.getLayer(id);
    return {
      route: has('route-line') && has('route-casing'),
      doneLayers: has('route-done-line') && has('route-done-casing'),
      done: (map?.getSource('route-done')?._data ?? style?.sources?.['route-done']?.data)?.features?.[0]?.geometry?.coordinates?.length ?? 0,
      doneRaw: JSON.stringify(map?.getSource('route-done')?._data ?? null).slice(0, 120),
      width: has('route-line') ? map.getPaintProperty('route-line', 'line-width') : null,
      bubble: has('highway-name-minor') ? map.getLayoutProperty('highway-name-minor', 'icon-image') : null,
      bubbleFit: has('highway-name-minor') ? map.getLayoutProperty('highway-name-minor', 'icon-text-fit') : null,
      bubbleImage: !!map?.hasImage('gabarit-bubble'),
      brightness: has('ign-ortho') ? map.getPaintProperty('ign-ortho', 'raster-brightness-max') : null,
      bearing: map ? Math.round(map.getBearing()) : null,
      marker: !!document.querySelector('.maplibregl-marker.me-marker'),
      theme: document.documentElement.dataset.theme,
      disclaimer: (() => {
        const d = document.querySelector('.disclaimer');
        const b = d.getBoundingClientRect();
        return getComputedStyle(d).display !== 'none' && b.height > 0 && b.bottom <= window.innerHeight + 0.5;
      })(),
    };
  });
}

/**
 * Phase 2c : écran de guidage façon GPS de téléphone. Téléphone (412×900, 900×412, et 760×360 de jour), tablette
 * (800×1280, 1280×800) ; jour, nuit (412×900 : mode auto, le soleil se couche à Lyon pendant le guidage, un 21
 * décembre ; ailleurs nuit choisie) et satellite de nuit ; GPS émulé (une position par seconde, vitesse fournie), 4 h 25 de conduite et rafales (alertes,
 * « +N »). Rien ne se chevauche, boutons ronds de la colonne ≥ 40 px (v53), texte jamais coupé, 2 alertes au plus, « Autres itinéraires »
 * grisé en roulant et actif après 3 s à l'arrêt, boussole (nord en haut), Recentrer après un glissé seulement,
 * confirmation pour quitter, tracé épais et partie parcourue, bulles des rues ; nuit : voile sombre pendant le
 * changement de style, tracé, partie parcourue, marqueur et bulles remis ; satellite de nuit assombri (0,6) ;
 * « la signalisation fait foi » toujours visible.
 */
async function guidanceCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const runs = [];
  for (const size of [[412, 900], [900, 412], [800, 1280], [1280, 800]]) for (const mode of ['jour', 'nuit', 'satellite']) runs.push([size, mode]);
  runs.push([[760, 360], 'jour']);
  // Filtre facultatif : node tools/ui-check.mjs guidage 412x900 (ou « nuit »).
  const only = process.argv[3];
  for (const [[width, height], mode] of runs) {
    if (only && only !== `${width}x${height}` && only !== mode) continue;
    const label = `${width}×${height} ${mode}`;
    const night = mode === 'nuit';
    // Mode auto, une fois : tablette réglée 8 s avant le coucher du soleil à Lyon ; la nuit tombe pendant le guidage
    // (réévaluation chaque minute).
    const auto = night && width === 412;
    const sunset = sunTimes(Date.parse('2026-12-21T12:00:00Z'), START[1], START[0]).sunset;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, streets: true, directions: () => nav,
      theme: auto ? 'auto' : night || mode === 'satellite' ? 'night' : 'day',
      now: auto ? sunset - 8000 : null,
      wind: () => 95, driving: night ? null : drivenFor(4 * 3600 + 25 * 60), overpass: () => manyAreas(line),
      osmCopy: manyAreas(line).elements,
    });
    await computeRoute(page);
    await page.waitForTimeout(400);
    if (auto) {
      check((await guidanceMap(page)).theme === 'day', `${label} : mode auto, soleil encore levé → jour`);
      // Voile de la carte pendant le changement de style : sa couleur à chaque apparition.
      await page.evaluate(() => {
        window.__veil = [];
        const v = document.querySelector('.map-veil');
        new MutationObserver(() => { if (v.classList.contains('on')) window.__veil.push(getComputedStyle(v).backgroundColor); })
          .observe(v, { attributes: true, attributeFilter: ['class'] });
      });
    }
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    if (mode === 'satellite') await navLayer(page);
    await drive(ctx, page, line, 50, 6);
    await page.waitForTimeout(400);

    if (auto) await page.waitForFunction(() => document.documentElement.dataset.theme === 'night', null, { timeout: 75000 }).catch(() => {});
    if (auto) await drive(ctx, page, line.slice(1), 50, 3);
    let m = await guidanceMap(page);
    if (auto) {
      const veil = await page.evaluate(() => window.__veil);
      check(m.theme === 'night', `${label} : la nuit tombe pendant le guidage (soleil couché à la position)`, m.theme);
      check(veil.length > 0 && veil.every((c) => c === 'rgb(20, 22, 28)'), `${label} : voile sombre pendant le changement de style, jamais de blanc`, veil.join(', '));
      check(!isDay(await mapColor(page)), `${label} : fond de carte jamais clair après la bascule`);
    }
    check(m.route && m.doneLayers && m.done >= 2 && m.width === 12, `${label} : tracé épais et partie parcourue (grise)`, JSON.stringify(m));
    check(m.bubble === 'gabarit-bubble' && m.bubbleFit === 'both' && m.bubbleImage, `${label} : noms des rues en bulles`, `${m.bubble} ${m.bubbleFit} ${m.bubbleImage}`);
    check(m.marker && m.disclaimer, `${label} : marqueur et « la signalisation fait foi » visibles`);
    if (mode === 'satellite') check(m.brightness === SATELLITE_NIGHT_BRIGHTNESS.normal, `${label} : photos IGN assombries la nuit (Normal : 0,85, v65)`, String(m.brightness));
    let foot = await footOverlaps(page);
    check(foot.out.length === 0, `${label} : en roulant, rien ne se chevauche`, foot.out.join(' ; '));
    check(foot.sizes.length >= 4 && foot.sizes.every((x) => x >= 40), `${label} : boutons ronds d'au moins 40 px (v53)`, foot.sizes.join(', '));
    const under = await bannerOverBottom(page);
    check(under.length === 0, `${label} : bandeau au-dessus du panneau du bas`, under.join(' ; '));
    const over = await overflowingNavText(page);
    check(over.length === 0, `${label} : textes dans leurs cases`, over.join(' ; '));
    check(await stackedAlerts(page) <= 2, `${label} : 2 alertes au plus sous le bandeau`);
    check(await page.getAttribute('#btn-nav-alt', 'aria-disabled') === 'true', `${label} : « Autres itinéraires » grisé en roulant`);
    // aria-disabled : Playwright le tient pour désactivé, le doigt peut quand même le toucher.
    await page.click('#btn-nav-alt', { force: true });
    check(/Disponible à l'arrêt/.test(await page.textContent('#nav-toast')), `${label} : message « Disponible à l'arrêt »`);
    check(!(await page.isVisible('#btn-nav-recenter')), `${label} : pas de « Recentrer » tant que la carte suit`);
    await noHorizontalScroll(page, label);
    const tag = `${width}x${height}`;
    await page.screenshot({ path: join(SHOTS, `2c-${mode}-${tag}-route.png`) });

    // Boussole : nord en haut, puis cap en haut.
    await page.click('#btn-nav-compass');
    await drive(ctx, page, line.slice(2), 50, 2);
    m = await guidanceMap(page);
    check(m.bearing === 0 && await page.getAttribute('#btn-nav-compass', 'aria-pressed') === 'true', `${label} : boussole → nord en haut`, String(m.bearing));
    await page.click('#btn-nav-compass');

    // Carte déplacée au doigt : « Recentrer » apparaît dans la colonne, sous la boussole.
    const mapBox = await page.locator('#map').boundingBox();
    await page.mouse.move(mapBox.x + mapBox.width * 0.6, mapBox.y + mapBox.height * 0.55);
    await page.mouse.down();
    await page.mouse.move(mapBox.x + mapBox.width * 0.4, mapBox.y + mapBox.height * 0.45, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const order = await page.evaluate(() => {
      const c = document.querySelector('#btn-nav-compass').getBoundingClientRect();
      const r = document.querySelector('#btn-nav-recenter').getBoundingClientRect();
      return r.top >= c.bottom - 0.5 || r.left >= c.right - 0.5;
    });
    check(await page.isVisible('#btn-nav-recenter') && order, `${label} : « Recentrer » après un glissé, sous la boussole`);
    foot = await footOverlaps(page);
    check(foot.out.length === 0, `${label} : Recentrer visible, rien ne se chevauche`, foot.out.join(' ; '));
    await page.click('#btn-nav-recenter');
    check(!(await page.isVisible('#btn-nav-recenter')), `${label} : recentré, bouton masqué`);

    // Loupe : rangée de catégories (aucune saisie).
    await page.click('#btn-nav-search');
    check(await page.isVisible('#btn-nav-areas') && await page.isVisible('#btn-nav-layer')
      && (await page.$$('#nav input, #nav textarea')).length === 0, `${label} : loupe → Aires PL, Plan/Satellite, sans saisie`);
    foot = await footOverlaps(page);
    check(foot.out.length === 0, `${label} : rangée de la loupe libre`, foot.out.join(' ; '));
    await page.click('#btn-nav-search');

    // Phase 2d : liste défilante des aires et parkings PL, en roulant (50 km/h).
    const land = width > height;
    const reqBefore = stats.directions;
    await navAreas(page);
    await drive(ctx, page, line.slice(3), 50, 2);
    await checkAreaList(page, `${label} en roulant`, land);
    const camBefore = await cameraCenter(page);
    await page.locator('#nav-areas-list .nav-area').first().click();
    await page.waitForTimeout(400);
    let al = await areaListState(page);
    check(al.card && al.selected === 1, `${label} : appui sur une aire → fiche courte et repère mis en évidence`, `fiche ${al.card}, repère ${al.selected}`);
    check(!(await page.isVisible('#btn-nav-recenter')) && sameCenter(camBefore, await cameraCenter(page)),
      `${label} : en roulant, la caméra ne bouge pas vers l'aire`);
    check(al.go === 'true' && al.sheet === 'true', `${label} : « Y aller » et « Fiche complète » grisés à 50 km/h`, `${al.go} ${al.sheet}`);
    await page.click('#btn-nav-area-go', { force: true });
    check(/Disponible à l'arrêt/.test(await page.textContent('#nav-toast')), `${label} : « Y aller » en roulant → « Disponible à l'arrêt »`);
    await page.click('#btn-nav-area-sheet', { force: true });
    check(!(await page.isVisible('#dlg-area')), `${label} : « Fiche complète » en roulant n'ouvre rien`);
    await checkAreaList(page, `${label} fiche courte ouverte`, land);
    await page.screenshot({ path: join(SHOTS, `2d-${mode}-${width}x${height}-aires-roulant.png`) });

    // À l'arrêt (vitesse 0 pendant plus de 3 s) : « Autres itinéraires » actif (vue d'ensemble pour l'instant).
    const stopAt = line[Math.min(line.length - 1, 4)];
    // Vitesse lissée par le moteur (50 → 25 → 12 → 6 → 3 km/h), puis 3 s sous 5 km/h.
    for (let i = 0; i < 9; i += 1) {
      await setGeo(page, { lon: stopAt[0] + (i % 2) * 1e-5, lat: stopAt[1], accuracy: 5, speed: 0 });
      await page.waitForTimeout(1000);
    }
    // v97 : position renvoyée chaque seconde pendant l'arrêt, comme le vrai GPS (plus de 4 s sans position = en mouvement).
    const stopFeed = feedGeo(page, { lon: stopAt[0], lat: stopAt[1], accuracy: 5, speed: 0 });
    check(await page.getAttribute('#btn-nav-alt', 'aria-disabled') === 'false', `${label} : « Autres itinéraires » actif à l'arrêt`);
    foot = await footOverlaps(page);
    check(foot.out.length === 0, `${label} : à l'arrêt, rien ne se chevauche`, foot.out.join(' ; '));
    check((await overflowingNavText(page)).length === 0 && (await bannerOverBottom(page)).length === 0, `${label} : à l'arrêt, textes et bandeau à leur place`);
    await page.screenshot({ path: join(SHOTS, `2c-${mode}-${tag}-arret.png`) });
    const altBefore = stats.directions;
    await page.click('#btn-nav-alt');
    await page.waitForSelector('#nav-alts .route-card', { timeout: 10000 }).catch(() => {});
    // v44 : vue d'ensemble et panneau « Autres itinéraires » (scénario « autres » pour le détail) : 1 à 3 requêtes
    // voulues par l'appui, hors du compte « aucun recalcul » de la liste des aires.
    const altReq = stats.directions - altBefore;
    check(await page.getAttribute('#btn-nav-overview', 'aria-pressed') === 'true' && await page.isVisible('#nav-alts') && altReq >= 1 && altReq <= 3,
      `${label} : à l'arrêt, « Autres itinéraires » ouvre la vue d'ensemble et le choix (1 à 3 requêtes)`, String(altReq));
    await page.click('#btn-alts-close');
    await page.click('#btn-nav-recenter');

    // Phase 2d : à l'arrêt, « Y aller » et « Fiche complète » actifs ; l'aire touchée est montrée sur la carte.
    if (!(await page.isVisible('#nav-areas'))) await navAreas(page);
    await page.waitForTimeout(300);
    al = await areaListState(page);
    check(al.go === 'false' && al.sheet === 'false', `${label} : « Y aller » et « Fiche complète » actifs après 3 s d'arrêt`, `${al.go} ${al.sheet}`);
    await checkAreaList(page, `${label} à l'arrêt`, land);
    await page.locator('#nav-areas-list .nav-area').nth(1).click();
    await page.waitForTimeout(900);
    check(await page.isVisible('#btn-nav-recenter'), `${label} : à l'arrêt, la carte montre l'aire touchée (Recentrer proposé)`);
    await page.screenshot({ path: join(SHOTS, `2d-${mode}-${width}x${height}-aires-arret.png`) });
    await page.click('#btn-nav-area-go');
    await page.waitForTimeout(700);
    check(await page.getAttribute('#btn-nav-overview', 'aria-pressed') === 'true' && /bientôt/.test(await page.textContent('#nav-toast')),
      `${label} : « Y aller » à l'arrêt → vue d'ensemble, « Y aller : bientôt »`);
    check(stats.directions - altReq === reqBefore, `${label} : liste des aires, aucun recalcul`, `${stats.directions - altReq - reqBefore} requête(s)`);
    await stopFeed();
    await page.click('#btn-nav-recenter');
    if (!(await page.isVisible('#nav-areas'))) await navAreas(page);
    await page.click('#btn-nav-areas-close');
    check(!(await page.isVisible('#nav-areas')) && (await page.$$('.area-marker.selected')).length === 0,
      `${label} : « Fermer » ferme la liste, repère remis`);
    if (width === 412 && mode === 'jour') {
      await navAreas(page);
      await page.waitForTimeout(20_600);
      check(!(await page.isVisible('#nav-areas')), `${label} : liste fermée seule après 20 s sans toucher`);
    }

    // Panneau du bas : détails du trajet (lecture seule), puis « +N » s'il y a plus de 2 alertes.
    await page.click('#btn-nav-sheet');
    check(await page.isVisible('#nav-details') && (await page.$$('#nav-details input, #nav-details textarea')).length === 0,
      `${label} : détails du trajet en lecture seule`);
    await page.screenshot({ path: join(SHOTS, `2c-${mode}-${tag}-details.png`) });
    await page.click('#btn-nav-sheet');
    if (await page.isVisible('#btn-nav-more')) {
      const b = await page.locator('#btn-nav-more').boundingBox();
      check(b.width >= 56 && b.height >= 56, `${label} : « +N » d'au moins 56 px`, `${Math.round(b.width)}×${Math.round(b.height)}`);
      await page.click('#btn-nav-more');
      check(await page.isVisible('#nav-details') && (await page.isVisible('#nav-more-list') || await page.isVisible('#nav-drive-slot #nav-drive')),
        `${label} : « +N » ouvre les détails avec les autres alertes`);
      await page.click('#btn-nav-sheet');
    }

    // ✕ : confirmation, « Continuer » garde le guidage.
    await page.click('#btn-nav-stop');
    check(await page.isVisible('#nav-confirm'), `${label} : ✕ demande confirmation`);
    await page.click('#btn-nav-keep');
    check(!(await page.isVisible('#nav-confirm')) && await page.isVisible('#nav'), `${label} : « Continuer » garde le guidage`);
    await stopGuidance(page);
    check(!(await page.isVisible('#nav')), `${label} : « Quitter » termine le guidage`);
    check(errors.length === 0, `${label} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Phase 2d : nuit aux trois niveaux de luminosité (filtre facultatif : node tools/ui-check.mjs guidage niveaux).
  if (!only || only === 'niveaux') await nightLevelsCheck(browser, base);
}

/**
 * Phase 2d : luminosité de la carte la nuit (Sombre, Normal, Clair) choisie dans Réglages › Affichage, appliquée sans
 * rechargement ni éclair clair (voile sombre, fond toujours sombre), fond de plus en plus clair ; guidage de nuit à
 * chaque niveau (captures de l'interface, satellite 0,6 / 0,8 / 0,9). Téléphone 412×900 et tablette 1280×800.
 */
async function nightLevelsCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  for (const [width, height] of [[412, 900], [1280, 800]]) {
    const tag = `${width}×${height} nuit`;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme: 'night', nightLevel: 'dark', streets: true, directions: () => nav,
      overpass: () => fixture('overpass-aires.json'),
    });
    await page.waitForTimeout(800);
    await page.evaluate(() => {
      window.__veil = [];
      const v = document.querySelector('.map-veil');
      new MutationObserver(() => { if (v.classList.contains('on')) window.__veil.push(getComputedStyle(v).backgroundColor); })
        .observe(v, { attributes: true, attributeFilter: ['class'] });
    });
    const lum = ([r, g, b]) => r + g + b;
    const colors = {};
    for (const level of NIGHT_LEVELS) {
      if (level !== 'dark') {
        await openSettings(page);
        await page.check(`input[name="night-level"][value="${level}"]`);
        await page.click('#dlg-settings [data-close]');
        // Pendant le changement : le fond reste sombre à chaque mesure (jamais d'éclair clair).
        const samples = [];
        for (let i = 0; i < 6; i += 1) { samples.push(await mapColor(page)); await page.waitForTimeout(120); }
        check(samples.every(isDark), `${tag} → ${level} : fond jamais clair pendant le changement`, samples.map((c) => c.join('/')).join(' '));
        await page.waitForTimeout(900);
      }
      colors[level] = await mapColor(page);
      check(near(colors[level], NIGHT_PALETTES[level].background, 8), `${tag} ${level} : fond de carte ${NIGHT_PALETTES[level].background}`,
        `couleur ${colors[level]}`);
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).settings.nightMapLevel);
      check(stored === level, `${tag} ${level} : réglage mémorisé sur l'appareil`, String(stored));
    }
    const veil = await page.evaluate(() => window.__veil);
    check(veil.length >= 2 && veil.every((c) => c === 'rgb(20, 22, 28)'), `${tag} : voile sombre à chaque changement de luminosité`, veil.join(', '));
    check(lum(colors.dark) < lum(colors.normal) && lum(colors.normal) < lum(colors.light), `${tag} : Sombre < Normal < Clair`,
      NIGHT_LEVELS.map((l) => colors[l].join('/')).join(' < '));
    check(await page.evaluate(() => performance.getEntriesByType('navigation').length === 1 && !!window.__maps && window.__maps.length === 1),
      `${tag} : appliqué sans rechargement ni nouvelle carte`);

    // Guidage de nuit à chaque niveau : captures (panneau du bas, boutons ronds, alertes), satellite assombri.
    for (const level of ['light', 'normal', 'dark']) {
      if (level !== 'light') {
        await openSettings(page);
        await page.check(`input[name="night-level"][value="${level}"]`);
        await page.click('#dlg-settings [data-close]');
        await page.waitForTimeout(1200);
      }
      await computeRoute(page);
      await page.waitForTimeout(300);
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await drive(ctx, page, line, 50, 4);
      await page.waitForTimeout(400);
      const foot = await footOverlaps(page);
      check(foot.out.length === 0, `${tag} ${level} : guidage, rien ne se chevauche`, foot.out.join(' ; '));
      await page.screenshot({ path: join(SHOTS, `2d-nuit-${level}-${width}x${height}-plan.png`) });
      await navLayer(page);
      await page.waitForTimeout(800);
      const m = await guidanceMap(page);
      check(m.brightness === SATELLITE_NIGHT_BRIGHTNESS[level], `${tag} ${level} : photos IGN à ${SATELLITE_NIGHT_BRIGHTNESS[level]}`, String(m.brightness));
      await page.screenshot({ path: join(SHOTS, `2d-nuit-${level}-${width}x${height}-satellite.png`) });
      await stopGuidance(page);
      await page.waitForTimeout(400);
    }
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

const server = await serve();
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
/** Tracés dessinés sur la carte : features de la source 'route', couche 'route-line' présente et visible. */
async function drawnRoutes(page) {
  return page.evaluate(() => {
    const map = window.__maps?.at(-1);
    if (!map) return { maps: 0 };
    const src = map.getSource('route');
    const features = src?._data?.features?.length ?? 0;
    const layer = map.getLayer('route-line');
    const visible = !!layer && map.getLayoutProperty('route-line', 'visibility') !== 'none';
    const order = (map.getStyle()?.layers ?? []).map((l) => l.id);
    const c = map.getCenter();
    const b = map.getBounds();
    const pts = src?._data?.features?.flatMap((f) => f.geometry?.coordinates ?? []) ?? [];
    const inView = pts.filter((p) => b.contains(p)).length;
    return { maps: window.__maps.length, features, layer: !!layer, visible, top: order.at(-1), loaded: map.isStyleLoaded(),
      view: `centre ${c.lng.toFixed(3)},${c.lat.toFixed(3)} zoom ${map.getZoom().toFixed(2)}, ${inView}/${pts.length} points dans la vue` };
  });
}

/** Pixels ambre du tracé choisi (--route #E8A93B, 2c-a) dans la carte : le tracé est vraiment rendu. */
async function bluePixels(page) {
  const png = await page.locator('#map').screenshot();
  return page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const c = new OffscreenCanvas(img.width, img.height);
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, img.width, img.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 205 && d[i + 1] > 150 && d[i + 1] < 190 && d[i + 2] < 95) n += 1;
    return n;
  }, png.toString('base64'));
}

/**
 * Régression v17 : tuiles encore en chargement (map.isStyleLoaded() faux) au moment du calcul → aucun tracé.
 * Calcul, autre fiche, Plan / Satellite, rechargement puis nouveau calcul : tracés toujours dessinés.
 */
async function drawCheck(browser, base) {
  const { page, ctx, errors } = await open(browser, base, { width: 1280, height: 800, theme: 'day', layer: 'plan', slowTiles: true });
  // Pixels ambre déjà là sans tracé (titre, point GPS) : le tracé doit en ajouter nettement.
  let baseline = await bluePixels(page);
  const empty = baseline;
  const expect = async (label, n) => {
    await page.waitForTimeout(1500);
    const d = await drawnRoutes(page);
    const blue = (await bluePixels(page)) - baseline;
    check(d.features === n && d.layer && d.visible && blue > 2000, `${label} : tracés dessinés`,
      `source ${d.features}/${n}, couche ${d.layer ? (d.visible ? 'visible' : 'masquée') : 'absente'}, +${blue} px ambre, tuiles chargées : ${d.loaded}, ${d.view}`);
  };
  // Fond qui bouge encore (tuiles lentes en cours) au moment du calcul, comme sur la tablette.
  await page.evaluate(() => window.__maps.at(-1).panBy([200, 120], { duration: 0 }));
  await computeRoute(page);
  const cards = await page.locator('.route-card').count();
  await expect('après « Calculer l\'itinéraire »', cards);
  await page.screenshot({ path: join(SHOTS, 'draw-calcul.png') });
  if (cards > 1) {
    await page.locator('.route-card').nth(1).click();
    await expect('autre fiche touchée', cards);
  }
  await page.click('[data-layer="satellite"]');
  await expect('satellite', cards);
  await page.click('[data-layer="plan"]');
  await expect('retour au plan', cards);
  // v53 : l'itinéraire en préparation est gardé (IndexedDB gabarit-route) et repris au rechargement : déjà dessiné.
  await page.reload();
  await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
  await page.waitForSelector('.route-card', { timeout: 10000 });
  // v85 : itinéraire repris, même si la reprise finit avant la création de la carte (style en asynchrone) : dessiné,
  // cadré (tous les points dans la vue, zoom de l'itinéraire, pas la vue France au zoom 5), repères départ / arrivée
  // une seule fois. 10 rechargements, 0 échec attendu (avant v85 : vue France environ 1 fois sur 8).
  baseline = empty;
  let resumedOk = 0;
  const RELOADS = 10;
  for (let i = 1; i <= RELOADS; i += 1) {
    if (i > 1) {
      await page.reload();
      await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
      await page.waitForSelector('.route-card', { timeout: 10000 });
    }
    await page.waitForTimeout(1500);
    const r = await drawnRoutes(page);
    const nCards = await page.locator('.route-card').count();
    const blue = (await bluePixels(page)) - baseline;
    const framed = await page.evaluate(() => {
      const m = window.__maps.at(-1);
      const pts = m.getSource('route')?._data?.features?.flatMap((f) => f.geometry?.coordinates ?? []) ?? [];
      const b = m.getBounds();
      return { all: pts.length > 0 && pts.every((p) => b.contains(p)), zoom: m.getZoom(),
        start: document.querySelectorAll('#map .maplibregl-marker').length };
    });
    const marks = await page.evaluate(() => [...document.querySelectorAll('#map .maplibregl-marker')]
      .filter((n) => !n.matches('.me-marker, .area-marker, .bridge-marker, .sensitive-marker, .stop-marker, .report-marker, [class*="area"]')).length);
    const ok = r.features === nCards && r.layer && r.visible && blue > 2000 && framed.all && framed.zoom > 8 && marks === 2;
    if (ok) resumedOk += 1;
    else check(false, `rechargement ${i} : itinéraire repris dessiné et cadré`,
      `source ${r.features}/${nCards}, +${blue} px ambre, ${r.view}, repères départ / arrivée ${marks}`);
  }
  check(resumedOk === RELOADS, `page rechargée : itinéraire repris dessiné et cadré, ${RELOADS} rechargements`, `${resumedOk}/${RELOADS}`);
  // Régression v17 : rechargement sans itinéraire gardé, puis nouveau calcul (mémoire effacée avant, sinon la
  // référence contient déjà le tracé repris).
  await page.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase('gabarit-route'); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
  await page.reload();
  await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
  await page.waitForTimeout(800);
  check(await page.locator('.route-card').count() === 0, 'page rechargée sans mémoire : aucun tracé avant le calcul');
  baseline = await bluePixels(page);
  await page.evaluate(() => window.__maps.at(-1).panBy([-200, 80], { duration: 0 }));
  await computeRoute(page);
  await expect('page rechargée puis nouveau calcul', await page.locator('.route-card').count());
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
  await ctx.close();
}

/**
 * Phase 5h ter : un calcul réussi puis un calcul en échec (404, code 2009) : ancien tracé et repères de départ /
 * d'arrivée effacés ; même trajet possible sans les restrictions du profil (requête de diagnostic) → message
 * « peut-être joignable seulement en franchissant une limite », rien en voix, aucun tracé.
 */
async function failedCheck(browser, base) {
  const err2009 = (points) => ({ __status: 404, error: { code: 2009, message: `Route could not be found - Unable to find a route between points ${points}.` } });
  for (const [width, height] of [[360, 760], [1280, 800]]) {
    let failing = false;
    let first = null; // premier point du calcul en échec : repère le trajet inverse (phase 2f)
    const sent = [];
    const { page, errors } = await open(browser, base, {
      width, height, voice: true, overpass: () => ({ elements: [] }),
      directions: (body) => {
        sent.push(body);
        if (!failing) return body.alternative_routes ? fixture('ors-directions-alternatives.json') : fixture('ors-directions-nav.json');
        first ??= body.coordinates[0];
        const reverse = body.coordinates.length === 2 && String(body.coordinates[1]) === String(first);
        // Metz → Nancy (tablette v35 à v37) : l'aller échoue, le trajet inverse passe.
        if (failing === 'start') return reverse ? fixture('ors-directions.json') : err2009('1 (6.1796300 49.1151600) and 2 (6.1782900 48.6903000)');
        // Arrivée non routable : aller et retour en échec, point de passage en échec sur le 2e tronçon.
        return body.coordinates.length === 3 ? err2009('2 (6.1789600 48.9027300) and 3 (6.1782900 48.6903000)') : err2009('1 (6.1796300 49.1151600) and 2 (6.1782900 48.6903000)');
      },
    });
    await computeRoute(page);
    const routeShown = () => page.evaluate(() => {
      const m = window.__maps.at(-1);
      return { source: !!m.getSource('route'), layer: !!m.getLayer('route-line') };
    });
    const markersOf = () => page.evaluate(() => document.querySelectorAll('.maplibregl-marker:not(.me-marker)').length);
    const before = await routeShown();
    const mBefore = await markersOf();
    check(before.source && before.layer && mBefore >= 2, `${width} px : premier calcul, tracé et repères affichés`, JSON.stringify({ before, mBefore }));
    failing = 'start';
    sent.length = 0;
    await page.click('#btn-route');
    await page.waitForSelector('#message:not([hidden]) .message-detail', { timeout: 10000 });
    await page.waitForTimeout(500);
    const after = await routeShown();
    const mAfter = await markersOf();
    check(!after.source && !after.layer, `${width} px : calcul en échec, ancien tracé effacé (trajet inverse jamais affiché)`, JSON.stringify(after));
    check(mAfter <= mBefore - 2, `${width} px : repères de départ et d'arrivée retirés`, `${mBefore} → ${mAfter}`);
    check(await page.locator('.route-card:visible').count() === 0, `${width} px : aucune fiche d'itinéraire visible`);
    const msg = await page.textContent('#message');
    check(/^Aucun itinéraire autorisé pour ce gabarit\..*Le départ semble sans sortie pour un camion \(sens unique, zone piétonne, sortie interdite\) : le trajet inverse passe\. Pose le départ sur une route voisine plus large \(appui long\)\. La signalisation fait foi\..*code 2009/.test(msg),
      `${width} px : 2009, trajet inverse possible → message « départ sans sortie »`, msg);
    check(sent.length === 2 && sent[1].coordinates.length === 2, `${width} px : aller + trajet inverse, budget de 3`, String(sent.length));
    // Aller et retour impossibles, point de passage en échec sur le 2e tronçon → arrivée en cause.
    failing = 'end';
    first = null;
    sent.length = 0;
    await page.click('#btn-route');
    await page.waitForFunction(() => /L'arrivée semble/.test(document.querySelector('#message')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
    const dead = await page.textContent('#message');
    check(/^Aucun itinéraire autorisé pour ce gabarit\..*L'arrivée semble inaccessible à ton camion \(sens unique, zone piétonne, accès interdit ou limite de gabarit\)\. Pose l'arrivée sur une route voisine plus large \(appui long\)\. La signalisation fait foi\..*code 2009/.test(dead) && !/Le départ semble/.test(dead),
      `${width} px : point de passage en échec au 2e tronçon, message « arrivée »`, dead);
    check(sent.length <= 3 && sent.filter((b) => b.coordinates.length === 3 && Array.isArray(b.radiuses) && b.radiuses.length === 3 && !b.alternative_routes).length === 1,
      `${width} px : une requête avec point de passage (un rayon par point), budget de 3`, String(sent.length));
    check(!(await routeShown()).source, `${width} px : toujours aucun tracé`);
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(!spoken.some((x) => /joignable|limite|semble/.test(x)), `${width} px : rien en voix`, spoken.join(' | '));
    await noHorizontalScroll(page, `${width} px message 2009`);
    if (width === 360) await page.screenshot({ path: join(SHOTS, `${width}-failed.png`) });
    check(errors.length === 0, `${width} px : aucune erreur JavaScript`, errors.join(' | '));
    await page.context().close();
  }
}

/**
 * Phase 2c-a — couleurs Panier Perdu : jour, nuit et satellite ; accueil, itinéraire, guidage (GPS émulé), Réglages ;
 * portrait 412 × 900 et paysage 900 × 412. Tracé au-dessus des ZFE (aussi après changement de thème), bord du tracé
 * de 2 px de chaque côté, flèche « Auto » cochée par défaut, pastilles lisibles, capture de jour zoomée sur le tracé.
 */
async function paletteCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const [cx, cy] = line[Math.floor(line.length / 2)];
  const d = 0.006;
  const zfe = {
    updated: '2026-03-26',
    zones: [{
      id: 'TEST-ZFE-001', name: 'Testville', start: '2025-01-01', end: null,
      pl: { critair: 'V3', hours: '24/7' }, vul: { critair: 'V3', hours: '24/7' }, url: 'https://example.org/arrete-zfe.pdf',
      polygons: [[[[cx - d, cy - d], [cx + d, cy - d], [cx + d, cy + d], [cx - d, cy + d], [cx - d, cy - d]]]],
    }],
    voies: [],
  };
  const css = (sel, prop) => (pg) => pg.evaluate(([q, k]) => {
    const n = document.querySelector(q);
    return n ? getComputedStyle(n)[k] : null;
  }, [sel, prop]);
  const layerInfo = (pg) => pg.evaluate(() => {
    const map = window.__maps?.at(-1);
    const ids = (map?.getStyle()?.layers ?? []).map((l) => l.id);
    const paint = (id, k) => (map?.getLayer(id) ? map.getPaintProperty(id, k) : null);
    return {
      ids, bg: paint(ids[0], 'background-color'),
      casing: paint('route-casing', 'line-color'), line: paint('route-line', 'line-color'),
      wCasing: paint('route-casing', 'line-width'), wLine: paint('route-line', 'line-width'),
    };
  });
  const above = (info) => {
    const top = Math.max(info.ids.indexOf('zfe-fill'), info.ids.indexOf('zfe-line'));
    const low = Math.min(...['route-alt-casing', 'route-alt-line', 'route-casing', 'route-line'].map((id) => info.ids.indexOf(id)));
    return top >= 0 && low > top;
  };
  for (const theme of ['day', 'night']) {
    const tname = theme === 'day' ? 'jour' : 'nuit';
    const bgHex = theme === 'day' ? '#EDEAE3' : MAP_PALETTE.night.background;
    for (const [width, height] of [[412, 900], [900, 412]]) {
      const tag = `${tname} ${width}×${height}`;
      const file = (what) => join(SHOTS, `2ca-${tname}-${width}x${height}-${what}.png`);
      const { page, ctx, errors } = await open(browser, base, { width, height, theme, zfe, directions: () => nav });
      await page.waitForTimeout(600);
      // Accueil : barre du haut noire, titre ambre, fond de carte recoloré.
      check(await css('.topbar', 'backgroundColor')(page) === 'rgb(20, 22, 28)', `${tag} : barre du haut #14161C`);
      check(await css('.brand', 'color')(page) === 'rgb(232, 169, 59)', `${tag} : titre « Gabarit » ambre`);
      const c = await mapColor(page);
      check(near(c, bgHex), `${tag} : fond de carte recoloré ${bgHex}`, `couleur ${c}`);
      await page.screenshot({ path: file('accueil') });

      // Réglages : « Auto (noir le jour, ambre la nuit) » cochée par défaut, pastilles lisibles.
      await openSettings(page);
      const auto = await page.evaluate(() => {
        const r = document.querySelector('input[name="arrow-color"][value="auto"]');
        return { checked: r.checked, text: r.closest('label').textContent.trim() };
      });
      check(auto.checked && auto.text === 'Auto (noir le jour, ambre la nuit)', `${tag} : flèche « Auto » cochée par défaut`, JSON.stringify(auto));
      const sw = await page.$$eval('.swatch', (n) => n.map((e) => {
        const st = getComputedStyle(e);
        return { border: st.borderTopColor, width: st.borderTopWidth, w: e.getBoundingClientRect().width };
      }));
      const fg = theme === 'day' ? 'rgb(20, 22, 28)' : 'rgb(237, 234, 227)';
      check(sw.length === 4 && sw.every((x) => x.border === fg && x.width === '2px' && x.w >= 28),
        `${tag} : 4 pastilles de couleur bordées de la couleur du texte`, JSON.stringify(sw[0]));
      await page.screenshot({ path: file('reglages'), fullPage: true });
      await page.click('#dlg-settings [data-close]');

      // Itinéraire : tracé ambre bordé de noir, 2 px de bord de chaque côté, au-dessus de la ZFE.
      await computeRoute(page);
      await page.waitForTimeout(800);
      let info = await layerInfo(page);
      check(above(info), `${tag} : tracé au-dessus des contours ZFE`, info.ids.filter((i) => /route|zfe/.test(i)).join(' < '));
      check(/^#e8a93b$/i.test(info.line) && /^#(14161c|000000)$/i.test(info.casing), `${tag} : tracé ambre bordé de noir`, `${info.line} / ${info.casing}`);
      check((info.wCasing - info.wLine) / 2 >= 2, `${tag} : bord du tracé ≥ 2 px de chaque côté`, `${info.wLine} / ${info.wCasing}`);
      await page.screenshot({ path: file('itineraire') });

      if (theme === 'day' && width === 412) {
        // Capture zoomée (z 17) sur le tracé, fond crème.
        await page.evaluate(([x, y]) => window.__maps.at(-1).jumpTo({ center: [x, y], zoom: 17 }), line[3]);
        await page.waitForTimeout(700);
        await page.locator('#map').screenshot({ path: file('trace-zoom17') });
      }

      // Guidage, GPS émulé comme le vrai.
      await setGeo(page, { lon: line[0][0], lat: line[0][1], speed: 0 });
      await page.click('#btn-nav-start');
      await drive(ctx, page, line, 50, 6);
      check(await css('.nav-maneuver', 'backgroundColor')(page) === 'rgb(20, 22, 28)', `${tag} : bandeau de manœuvre noir`);
      check(await css('.nav-icon', 'color')(page) === 'rgb(232, 169, 59)', `${tag} : pictogramme ambre`);
      check(await css('.nav-dist', 'color')(page) === 'rgb(237, 234, 227)', `${tag} : texte du bandeau crème`);
      const ok = theme === 'day' ? 'rgb(39, 107, 62)' : 'rgb(143, 214, 164)';
      // Phase 2c : temps restant en vert, « km • heure d'arrivée » en gris (--muted).
      const muted = theme === 'day' ? 'rgb(92, 95, 105)' : 'rgb(169, 167, 158)';
      check(await css('#nav-time', 'color')(page) === ok && await css('#nav-eta', 'color')(page) === muted, `${tag} : temps restant en vert, arrivée en gris`);
      const arrow = await page.evaluate(() => {
        const st = getComputedStyle(document.documentElement);
        return [st.getPropertyValue('--arrow-fill').trim(), st.getPropertyValue('--arrow-stroke').trim()];
      });
      const want = theme === 'day' ? ['#14161c', '#e8a93b'] : ['#e8a93b', '#14161c'];
      check(arrow.join() === want.join(), `${tag} : flèche auto`, arrow.join(' / '));
      const over = await overflowingNavText(page);
      check(over.length === 0, `${tag} guidage : textes dans leurs cases`, over.join(' ; '));
      await page.screenshot({ path: file('guidage') });

      // Satellite (photos IGN factices rouges) : tracé ambre bordé de #14161C.
      await navLayer(page);
      await drive(ctx, page, line.slice(1), 50, 2);
      await page.waitForTimeout(800);
      info = await layerInfo(page);
      check(isPhoto(await mapColor(page)) && /^#14161c$/i.test(info.casing), `${tag} : satellite, bord du tracé #14161C`, info.casing);
      await page.screenshot({ path: file('guidage-satellite') });
      await navLayer(page);
      await stopGuidance(page);
      await page.waitForTimeout(600);

      // Satellite à l'arrêt (accueil avec itinéraire).
      await page.click('[data-layer="satellite"]');
      await page.waitForTimeout(800);
      await page.screenshot({ path: file('satellite') });
      await page.click('[data-layer="plan"]');

      if (width === 412) {
        // Changement de thème (setStyle + transformStyle) : fond recoloré, tracé toujours au-dessus des ZFE.
        const other = theme === 'day' ? 'night' : 'day';
        await setTheme(page, other);
        await page.waitForTimeout(1200);
        info = await layerInfo(page);
        const otherHex = other === 'day' ? '#EDEAE3' : MAP_PALETTE.night.background;
        check(String(info.bg).toUpperCase() === otherHex && above(info), `${tag} → ${other} : fond recoloré, tracé au-dessus des ZFE`,
          `${info.bg} ; ${info.ids.filter((i) => /route|zfe/.test(i)).join(' < ')}`);
      }
      await noHorizontalScroll(page, tag);
      check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
      await ctx.close();
    }
  }
}

// ───────── Phase 2e : bandeau de manœuvre, échelle, bouton grisé ─────────

/**
 * Bandeau : la consigne entière est visible (ni coupée par le bandeau, ni par la pile du haut), sa taille reste
 * ≥ 70 % de la taille d'origine ; références de route sur une seule ligne.
 */
async function bannerClip(page) {
  return page.evaluate(() => {
    const instr = document.querySelector('#nav-instr');
    const top = instr.closest('.nav-top');
    const r = instr.getBoundingClientRect();
    const out = [];
    for (let n = instr.parentElement; n && n !== document.body; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const b = n.getBoundingClientRect();
      if (r.bottom > b.bottom + 1 || r.top < b.top - 1 || r.right > b.right + 1) out.push(`consigne coupée par ${n.id || n.className} (${Math.round(r.bottom)} > ${Math.round(b.bottom)})`);
    }
    const m = instr.closest('.nav-maneuver').getBoundingClientRect();
    if (r.bottom > m.bottom + 1) out.push(`consigne sous le bandeau (${Math.round(r.bottom)} > ${Math.round(m.bottom)})`);
    if (instr.scrollHeight > instr.clientHeight + 2 || instr.scrollWidth > instr.clientWidth + 1) out.push('consigne plus grande que sa case');
    const inline = instr.style.fontSize;
    const used = parseFloat(getComputedStyle(instr).fontSize);
    instr.style.fontSize = '';
    const base = parseFloat(getComputedStyle(instr).fontSize);
    instr.style.fontSize = inline;
    for (const b of instr.querySelectorAll('.nav-badge')) if (b.getClientRects().length !== 1) out.push(`badge « ${b.textContent} » sur deux lignes`);
    // Référence sans badge : jamais de retour à la ligne à l'intérieur (espaces insécables).
    if (/\b[ADN] \d/.test(instr.textContent)) out.push(`référence avec espace sécable : « ${instr.textContent} »`);
    return { out, scale: used / base, scrolled: top.scrollHeight > top.clientHeight + 1, text: instr.textContent,
      badges: [...instr.querySelectorAll('.nav-badge')].map((b) => b.textContent) };
  });
}

async function scaleShown(page) {
  return page.evaluate(() => {
    const vis = (sel) => { const n = document.querySelector(sel); return !!n && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden'; };
    return { scale: vis('.maplibregl-ctrl-scale'), attrib: vis('.maplibregl-ctrl-attrib') };
  });
}

async function bannerCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const variants = {
    rue: { name: 'Rue de Tortelet, D 120 E', instruction: 'Tournez à droite sur Rue de Tortelet, D 120 E' },
    longue: { name: 'D 120 E', instruction: 'Tournez à droite sur la D 120 E en direction de Saint-Martin-de-Belleville, Moûtiers, Courchevel' },
  };
  // Police agrandie (Android : Réglages › Affichage › Taille de la police) : les rem grossissent.
  const runs = [];
  for (const size of [[412, 900], [900, 412], [760, 360], [1280, 800]]) for (const kind of Object.keys(variants)) runs.push([size, kind, 1]);
  for (const size of [[900, 412], [1280, 800]]) for (const kind of Object.keys(variants)) runs.push([size, kind, 1.3]);
  // Écran bas et police très grande : la consigne est réduite (70 % au plus bas), puis la pile du haut défile.
  for (const kind of Object.keys(variants)) runs.push([[760, 360], kind, 1.6]);
  for (const [[width, height], kind, font] of runs) {
    {
      const v = variants[kind];
      const label = `${width}×${height} consigne ${kind}${font !== 1 ? ` police ${Math.round(font * 100)} %` : ''}`;
      const data = JSON.parse(JSON.stringify(nav));
      Object.assign(data.features[0].properties.segments[0].steps[1], v);
      // Deux alertes : 4 h 25 de conduite déjà comptées et rafales.
      const { page, ctx, errors } = await open(browser, base, {
        width, height, streets: true, directions: () => data, wind: () => 95, driving: drivenFor(4 * 3600 + 25 * 60),
      });
      if (font !== 1) await page.addStyleTag({ content: `html { font-size: ${font * 100}% }` });
      await computeRoute(page);
      await page.waitForTimeout(300);
      let sc = await scaleShown(page);
      check(sc.scale && sc.attrib, `${label} : échelle et attribution visibles hors guidage`, JSON.stringify(sc));
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await drive(ctx, page, line, 50, 4);
      await page.waitForTimeout(400);
      sc = await scaleShown(page);
      check(!sc.scale && sc.attrib, `${label} : échelle cachée en guidage, attribution visible`, JSON.stringify(sc));
      const b = await bannerClip(page);
      check(b.out.length === 0, `${label} : aucun texte du bandeau coupé`, `${b.out.join(' ; ')} « ${b.text} »`);
      check(b.scale >= 0.69, `${label} : consigne à 70 % de sa taille au moins`, b.scale.toFixed(2));
      if (kind === 'rue') check(b.badges.includes('D 120 E'), `${label} : badge « D 120 E »`, b.badges.join(', '));
      if (kind === 'longue') check(/D 120 E/.test(b.text), `${label} : « D 120 E » d'un seul tenant dans la consigne`, b.text);
      const alerts = await stackedAlerts(page);
      check(alerts === 2, `${label} : 2 alertes actives`, String(alerts));
      const over = await overflowingNavText(page);
      check(over.length === 0, `${label} : textes dans leurs cases`, over.join(' ; '));
      // v53 : pastille de la rue (si montrée) sous le camion, centrée, écusson à gauche.
      const pill = await pillUnderVehicle(page);
      if (pill.why !== 'absente') check(pill.ok, `${label} : pastille de la rue sous le camion`, JSON.stringify(pill));
      if (b.scrolled) {
        // Pile du haut qui défile (dernier recours) : son cadre reste au-dessus du panneau du bas.
        const gap = await page.evaluate(() => {
          const t = document.querySelector('#nav .nav-top').getBoundingClientRect();
          const bt = document.querySelector('#nav .nav-bottom').getBoundingClientRect();
          const sp = document.querySelector('#nav .nav-speedo')?.getBoundingClientRect();
          const hit = (o) => o && o.width && t.left < o.right && o.left < t.right && t.bottom > o.top + 0.5;
          return [hit(bt) && 'panneau du bas', hit(sp) && 'compteur'].filter(Boolean);
        });
        check(gap.length === 0, `${label} : pile du haut défilante, rien dessous`, gap.join(', '));
      } else {
        const foot = await footOverlaps(page);
        check(foot.out.length === 0, `${label} : rien ne se chevauche`, foot.out.join(' ; '));
      }
      const alt = await page.evaluate(() => {
        const n = document.querySelector('#btn-nav-alt');
        const cs = getComputedStyle(n);
        return { dis: n.getAttribute('aria-disabled'), opacity: cs.opacity, bg: cs.backgroundColor };
      });
      check(alt.dis === 'true' && alt.opacity === '1' && /^rgb\(/.test(alt.bg),
        `${label} : « Autres itinéraires » grisé opaque`, JSON.stringify(alt));
      await page.screenshot({ path: join(SHOTS, `2e-${kind}-${width}x${height}-${Math.round(font * 100)}.png`) });
      await stopGuidance(page);
      sc = await scaleShown(page);
      check(sc.scale, `${label} : échelle de retour après le guidage`);
      await noHorizontalScroll(page, label);
      check(errors.length === 0, `${label} : aucune erreur JavaScript`, errors.join(' | '));
      await ctx.close();
    }
  }
}

/**
 * Phase 4 : « Carburant sur le trajet ». Réponse de data.economie.gouv.fr simulée (forme de /exports/json lue par
 * l'Action « Textes officiels » le 23/11/2026) avec des stations placées près du tracé de ors-directions-nav.json.
 * À l'arrêt seulement (préparation : relevés GPS ; guidage : parkedState), une requête par itinéraire, tri par prix,
 * « ancien », filtre « Piste PL », coût du trajet, ★ OK camion gardée, fermé en roulant, module refusé hors ligne →
 * message, trajet hors de France → message sans requête, guidage : stations devant seulement, rien dit.
 */
/**
 * v55 : étapes multiples. Saisie (même recherche que l'arrivée), ↑ ↓ ✕, 10 au plus ; un calcul avec tous les points
 * (jamais alternative_routes) ; fiche par étape, repères numérotés ; guidage avec le GPS émulé : « Étape atteinte »
 * dite une fois, prochaine étape dans les détails, recalcul hors itinéraire qui garde l'étape, « Autres itinéraires »
 * qui la garde ; fiche carburant « Ajouter comme étape » grisé en roulant, actif à l'arrêt. 360 / 412 / 800 / 1280 px.
 */
// v70 : ligne « Étape 1/1 : 1 h 57 · 148 km » en guidage, jamais coupée par « … » (téléphone et tablette, portrait
// et paysage, jour et nuit) : retour à la ligne seulement après « Étape 1/1 : », durée et km toujours entiers.
async function stopLineCheck(browser, base) {
  const withStop = fixture('ors-directions-etapes.json');
  const nav = fixture('ors-directions-nav.json');
  const line = withStop.features[0].geometry.coordinates;
  const sizes = [[360, 760], [412, 900], [760, 360]];
  for (const [width, height] of sizes) for (const theme of ['day', 'night']) {
    const tag = `ligne d'étape ${width}×${height} ${theme}`;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, overpass: () => ({ elements: [] }),
      directions: (b) => (b.coordinates.length > 2 ? withStop : nav),
    });
    await page.click('#btn-add-stop');
    await page.fill('#stop-input-0', 'Lyon');
    await page.waitForSelector('#stop-list-0 li.suggest-row', { timeout: 5000 });
    await page.dispatchEvent('#stop-list-0 li.suggest-row >> nth=0', 'click');
    await computeRoute(page);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    for (let i = 1; i <= 4; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(700); }
    const real = await page.textContent('#nav-stop');
    const ov0 = await footOverlaps(page);
    check(ov0.out.length === 0, `${tag} : rien ne se chevauche (ligne réelle)`, ov0.out.join(' | '));
    check(/^Étape 1\/1 : \d+ (min|h \d\d) · [\d,]+ (km|m)$/.test(real), `${tag} : texte de la ligne inchangé`, real);
    // Pire cas vu sur la tablette, et plus long encore : mêmes morceaux que navigation.js (textContent seulement),
    // puis même ajustement (une ligne réduite à 80 % au plus, sinon retour à la ligne entre les morceaux).
    for (const [label, dur, km] of [['Étape 1/1 :', '1 h 57', '148 km'], ['Étape 10/10 :', '12 h 57', '1 148 km']]) {
      const m = await page.evaluate(([l, d, k]) => {
        const box = document.querySelector('#nav-stop');
        const part = (c, t) => { const n = document.createElement('span'); n.className = c; n.textContent = t; return n; };
        box.replaceChildren(part('nav-stopline-part', l), ' ', part('nav-stopline-part nav-stopline-dur', `${d} ·`), ' ', part('nav-stopline-part nav-stopline-km', k));
        box.classList.remove('wrap'); box.style.fontSize = '';
        const base = parseFloat(getComputedStyle(box).fontSize);
        for (let f = 1; f >= 0.8 - 1e-9 && box.scrollWidth > box.clientWidth; f -= 0.06) box.style.fontSize = `${base * f}px`;
        if (box.scrollWidth > box.clientWidth) { box.style.fontSize = ''; box.classList.add('wrap'); }
        dispatchEvent(new Event('resize')); // layoutGuidance, comme après chaque rendu du guidage
        const s = document.querySelector('.nav-summary').getBoundingClientRect();
        const parts = [...box.querySelectorAll('.nav-stopline-part')].map((n) => {
          const r = n.getBoundingClientRect();
          return { lines: n.getClientRects().length, inside: r.left >= s.left - 1 && r.right <= s.right + 1 && r.right <= innerWidth && r.bottom <= innerHeight };
        });
        return { parts, wrap: box.classList.contains('wrap'), ellipsis: getComputedStyle(box).textOverflow, px: Math.round(parseFloat(getComputedStyle(box).fontSize)) };
      }, [label, dur, km]);
      check(m.parts.length === 3 && m.parts.every((p) => p.lines === 1 && p.inside) && m.ellipsis !== 'ellipsis' && m.px >= 12,
        `${tag} : « ${label} ${dur} · ${km} » entier, jamais « … »`, JSON.stringify(m));
      const ovx = await footOverlaps(page);
      check(ovx.out.length === 0, `${tag} : « ${dur} · ${km} », rien ne se chevauche`, ovx.out.join(' | '));
    }
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-ligne-etape.png`) });
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

async function stopsCheck(browser, base) {
  const withStop = fixture('ors-directions-etapes.json');
  const nav = fixture('ors-directions-nav.json');
  const line = withStop.features[0].geometry.coordinates;
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString().replace('.000Z', '+00:00');
  const stations = [
    { id: 2001, adresse: '1 rue de la Pompe', ville: 'Essai', cp: '69100', geom: { lon: line[20][0], lat: line[20][1] + 0.003 }, gazole_prix: 1.999, gazole_maj: iso(now - 3600e3), services_service: ['Piste poids lourds'] },
  ];
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night'], [360, 760, 'day'], [800, 1280, 'day']]) {
    const tag = `étapes ${width}×${height} ${theme}`;
    const bodies = [];
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, voice: true, overpass: () => ({ elements: [] }), fuel: () => stations,
      directions: (b) => { bodies.push(b); return b.coordinates.length > 2 ? withStop : nav; },
    });
    // Deux étapes, ↓ puis ✕ : il en reste une.
    for (const i of [0, 1]) {
      await page.click('#btn-add-stop');
      await page.fill(`#stop-input-${i}`, i === 0 ? 'Port' : 'Lyon');
      await page.waitForSelector(`#stop-list-${i} li.suggest-row`, { timeout: 5000 });
      await page.dispatchEvent(`#stop-list-${i} li.suggest-row >> nth=${i === 0 ? 1 : 0}`, 'click');
    }
    const labels = async () => page.$$eval('.stop-input', (n) => n.map((x) => x.value));
    const before = await labels();
    await page.click('[aria-label="Descendre l\'étape 1"]');
    const after = await labels();
    check(after.length === 2 && after[0] === before[1] && after[1] === before[0], `${tag} : ↓ change l'ordre`, after.join(' | '));
    await page.click('[aria-label="Retirer l\'étape 1"]');
    check((await labels()).length === 1, `${tag} : ✕ retire l'étape`);
    const btnBox = await page.locator('.btn-stop >> nth=0').boundingBox();
    check(btnBox && btnBox.width >= 48 && btnBox.height >= 48, `${tag} : boutons ↑ ↓ ✕ ≥ 48 px`, JSON.stringify(btnBox));
    await noHorizontalScroll(page, `${tag} saisie`);
    await computeRoute(page);
    const sent = bodies.slice();
    check(sent.length >= 1 && sent.length <= 3 && sent.every((b) => b.coordinates.length === 3 && !b.alternative_routes),
      `${tag} : 1 à 3 requêtes, tous les points, jamais alternative_routes`, JSON.stringify(sent.map((b) => b.coordinates.length)));
    // v62 : une ligne par tronçon (titre, puis « nom » · durée · km · arrivée hh:mm), dernier tronçon compris.
    const legs = await page.$$eval('.route-card[aria-checked="true"] .route-card-leg', (n) => n.map((x) => ({
      title: x.querySelector('.route-card-leg-title')?.textContent ?? '', detail: x.querySelector('.route-card-leg-detail')?.textContent ?? '',
    })));
    check(legs.length === 2 && legs[0].title === 'Tronçon 1 : Départ → Étape 1' && legs[1].title === 'Tronçon 2 : Étape 1 → Arrivée',
      `${tag} : fiche, une ligne par tronçon`, JSON.stringify(legs));
    check(/^« .+ » · \d+ min · [\d,]+ km · arrivée \d\d:\d\d$/.test(legs[0]?.detail ?? '') && /^\d+ min · [\d,]+ km · arrivée \d\d:\d\d$/.test(legs[1]?.detail ?? ''),
      `${tag} : tronçon = nom entre guillemets, durée, km, heure`, JSON.stringify(legs));
    const cardArrival = (await page.textContent('.route-card[aria-checked="true"] .route-card-facts')).match(/Arrivée : (\d\d:\d\d)/)?.[1];
    check(cardArrival && legs[1]?.detail.endsWith(`arrivée ${cardArrival}`), `${tag} : arrivée du dernier tronçon = arrivée de la fiche`, `${cardArrival} / ${legs[1]?.detail}`);
    const legColor = await page.$eval('.route-card-leg-detail', (n) => getComputedStyle(n).color);
    const mutedColor = await page.evaluate(() => { const d = document.createElement('span'); d.style.color = 'var(--muted)'; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; });
    check(legColor === mutedColor, `${tag} : détail du tronçon en gris`, `${legColor} / ${mutedColor}`);
    check(/étape : Heures sans temps passé aux étapes\./.test(await page.textContent('#route-notes')), `${tag} : note « sans temps passé aux étapes »`);
    check(await page.locator('.stop-marker').count() === 1, `${tag} : repère numéroté de l'étape`);
    await noHorizontalScroll(page, `${tag} fiche`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-etapes-fiche.png`) });
    if (width === 360 || width === 800) { check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | ')); await ctx.close(); continue; }
    // Carburant en préparation : grisé en roulant, « Ajouter comme étape » à l'arrêt → nouveau calcul avec 2 étapes.
    for (let i = 0; i < 5; i += 1) { await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 }); await page.waitForTimeout(1000); }
    await page.click('#btn-fuel');
    await page.waitForSelector('#fuel-list .fuel-add-stop', { timeout: 10000 }).catch(() => {});
    check(await page.getAttribute('#fuel-list .fuel-add-stop', 'aria-disabled') === 'false', `${tag} : « Ajouter comme étape » actif à l'arrêt`);
    const n0 = bodies.length;
    await page.click('#fuel-list .fuel-add-stop');
    await page.waitForFunction((n) => document.querySelectorAll('.stop-input').length === 2, null, { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const added = bodies.slice(n0);
    check((await labels()).length === 2 && added.length >= 1 && added.every((b) => b.coordinates.length === 4),
      `${tag} : station ajoutée comme étape, nouveau calcul avec tous les points`, JSON.stringify(added.map((b) => b.coordinates.length)));
    // Retour à une seule étape pour le guidage.
    await page.click('[aria-label="Retirer l\'étape 2"]');
    await page.click('#btn-route');
    await page.waitForTimeout(1500);
    // Guidage, GPS émulé : prochaine étape dans les détails, « Étape atteinte » une fois.
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    for (let i = 1; i <= 6; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(700); }
    check(/Prochaine étape \(1\/1\)/.test(await page.textContent('#nav-facts')), `${tag} : prochaine étape dans les détails`, await page.textContent('#nav-facts'));
    // v62 : « Étape 1/1 : durée · km » sous le total, toujours visible ; total gardé.
    const stopLine = await page.textContent('#nav-stop');
    check(await page.isVisible('#nav-stop') && /^Étape 1\/1 : \d+ min · [\d,]+ (km|m)$/.test(stopLine), `${tag} : « Étape 1/1 : durée · km » visible`, stopLine);
    check(await page.isVisible('#nav-time') && /\d/.test(await page.textContent('#nav-remaining')), `${tag} : total restant gardé`);
    const ov = await footOverlaps(page);
    check(ov.out.length === 0, `${tag} : ligne d'étape, rien ne se chevauche`, ov.out.join(' | '));
    check(await page.locator('.stop-marker').count() === 1, `${tag} : repère de l'étape en guidage`);
    // Hors itinéraire en roulant (300 m au nord, 14 m/s) → recalcul avec l'étape restante.
    const n1 = bodies.length;
    for (let k = 0; k < 9; k += 1) { await setGeo(page, { lon: line[6][0], lat: line[6][1] + 0.003 + k * 0.0002, accuracy: 5, speed: 14, heading: 0 }); await page.waitForTimeout(1000); }
    await page.waitForTimeout(1500);
    const rer = bodies.slice(n1);
    check(rer.length >= 1 && rer[0].coordinates.length === 3, `${tag} : recalcul hors itinéraire avec l'étape restante`, JSON.stringify(rer.map((b) => b.coordinates.length)));
    for (let i = 7; i <= 18; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 12 }); await page.waitForTimeout(600); }
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(spoken.filter((t) => t === 'Étape atteinte.').length === 1, `${tag} : « Étape atteinte. » dite une fois`, spoken.join(' | '));
    check(!spoken.some((t) => /Destination atteinte/.test(t)), `${tag} : jamais « Destination atteinte » à l'étape`);
    check(await page.isHidden('#nav-stop'), `${tag} : ligne d'étape retirée après la dernière étape`);
    check(!spoken.some((t) => /Étape 1\/|km ·/.test(t)), `${tag} : ligne d'étape jamais dite`);
    // « Autres itinéraires » à l'arrêt : plus d'étape restante → 2 points.
    const stopAt = line[18];
    for (let i = 0; i < 5; i += 1) { await setGeo(page, { lon: stopAt[0], lat: stopAt[1], accuracy: 5, speed: 0 }); await page.waitForTimeout(1000); }
    const n2 = bodies.length;
    await page.click('#btn-nav-alt');
    await page.waitForSelector('#nav-alts .route-card', { timeout: 10000 }).catch(() => {});
    check(bodies.slice(n2).every((b) => b.coordinates.length === 2), `${tag} : « Autres itinéraires » sans l'étape déjà atteinte`);
    check(await page.isVisible('#alts-stop-input'), `${tag} : « Ajouter une étape » dans « Autres itinéraires » à l'arrêt`);
    await page.fill('#alts-stop-input', 'Port');
    await page.waitForSelector('#alts-stop-list li.suggest-row', { timeout: 5000 }).catch(() => {});
    const n3 = bodies.length;
    await page.dispatchEvent('#alts-stop-list li.suggest-row >> nth=1', 'click').catch(() => {});
    await page.waitForSelector('#nav-alts .route-card', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(800);
    check(bodies.slice(n3).length >= 1 && bodies.slice(n3).every((b) => b.coordinates.length === 3), `${tag} : étape ajoutée à l'arrêt → calcul avec elle`, JSON.stringify(bodies.slice(n3).map((b) => b.coordinates.length)));
    await noHorizontalScroll(page, `${tag} autres itinéraires`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-etapes-autres.png`) });
    // Le véhicule roule : panneau fermé.
    for (let i = 19; i <= 21; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
    check(await page.isHidden('#nav-alts'), `${tag} : panneau fermé dès que le véhicule roule`);
    check(await page.locator('#alts-stop-input').count() === 0, `${tag} : champ « Ajouter une étape » absent en roulant`);
    await stopGuidance(page);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * v62 : préparation — repère d'étape posé sur un P (toujours au-dessus), règle des P selon le zoom (aucun < 8, groupes
 * « P n » de 8 à 11, tous ≥ 11, toucher d'un groupe = zoom + 2), P jamais recréés en suivant le véhicule ; poignée du
 * panneau (replié = carte seule, gardé au rechargement, ≥ 48 px). 412×900 jour, 900×412 nuit, 1280×800 jour.
 */
async function preparationCheck(browser, base) {
  const withStop = fixture('ors-directions-etapes.json');
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [1280, 800, 'day']]) {
    const tag = `préparation ${width}×${height} ${theme}`;
    const landscape = width > height;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, official: fixture('aires-pl.json'), overpass: () => fixture('overpass-aires.json'),
      directions: (b) => (b.coordinates.length > 2 ? withStop : nav),
    });
    await computeRoute(page);
    await page.waitForSelector('.area-marker', { timeout: 10000 });
    const total = await page.locator('.area-marker:not(.area-group)').count();
    // Étape posée exactement sur un P (coordonnées tapées : sans géocodage).
    const ll = await page.evaluate(() => {
      const m = document.querySelector('.area-marker:not(.other-side)');
      const r = m.getBoundingClientRect();
      const map = window.__maps.at(-1);
      const c = map.getCanvas().getBoundingClientRect();
      const q = map.unproject([r.left + r.width / 2 - c.left, r.top + r.height / 2 - c.top]);
      return [q.lng, q.lat];
    });
    await page.click('#btn-add-stop');
    await page.fill('#stop-input-0', `${ll[1].toFixed(6)}, ${ll[0].toFixed(6)}`);
    await page.waitForSelector('#stop-list-0 li.suggest-row', { timeout: 5000 });
    await page.dispatchEvent('#stop-list-0 li.suggest-row', 'click');
    await page.click('#btn-route');
    await page.waitForSelector('.stop-marker', { timeout: 10000 });
    await page.waitForTimeout(1200);
    const z = await page.evaluate(() => {
      const st = document.querySelector('.stop-marker');
      const sb = st.getBoundingClientRect();
      const under = [...document.querySelectorAll('.area-marker')].filter((a) => {
        const b = a.getBoundingClientRect();
        return b.left < sb.right && sb.left < b.right && b.top < sb.bottom && sb.top < b.bottom;
      });
      return { stop: Number(getComputedStyle(st).zIndex), areas: under.map((a) => Number(getComputedStyle(a).zIndex)), visible: sb.width >= 30 };
    });
    check(z.visible && z.areas.length >= 1 && z.areas.every((a) => a < z.stop), `${tag} : repère d'étape au-dessus du P qu'il recouvre`, JSON.stringify(z));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-etape-sur-p.png`) });
    // Règle des P selon le zoom.
    const at = async (zoom) => {
      await page.evaluate(({ zoom: zz, c }) => new Promise((res) => {
        const map = window.__maps.at(-1);
        map.once('moveend', () => setTimeout(res, 50));
        map.jumpTo({ center: c, zoom: zz });
      }), { zoom, c: ll });
      return page.evaluate(() => ({
        areas: document.querySelectorAll('.area-marker:not(.area-group)').length,
        groups: [...document.querySelectorAll('.area-group')].map((g) => g.textContent),
      }));
    };
    const z7 = await at(7);
    check(z7.areas === 0 && z7.groups.length === 0, `${tag} : zoom 7, aucun P`, JSON.stringify(z7));
    const z9 = await at(9.5);
    const inGroups = z9.groups.reduce((a, t) => a + Number(t.replace('P ', '')), 0);
    check(z9.groups.length >= 1 && z9.groups.every((t) => /^P \d+$/.test(t)) && z9.areas + inGroups <= total,
      `${tag} : zoom 9,5, P regroupés « P n »`, JSON.stringify(z9));
    const z12 = await at(12);
    check(z12.areas === total && z12.groups.length === 0, `${tag} : zoom 12, tous les P`, `${JSON.stringify(z12)} / ${total}`);
    await at(9.5);
    const before = await page.evaluate(() => window.__maps.at(-1).getZoom());
    await page.locator('.area-group').first().click();
    await page.waitForTimeout(900);
    const after = await page.evaluate(() => window.__maps.at(-1).getZoom());
    check(after - before > 1.9, `${tag} : groupe touché → zoom + 2`, `${before.toFixed(1)} → ${after.toFixed(1)}`);
    // Poignée du panneau : replié = carte seule.
    const grip = await page.locator('#btn-panel-grip').boundingBox();
    check(grip && grip.height >= 48, `${tag} : poignée ≥ 48 px`, JSON.stringify(grip));
    const mapBox0 = await page.locator('#map').boundingBox();
    await page.click('#btn-panel-grip');
    await page.waitForTimeout(500);
    const mapBox1 = await page.locator('#map').boundingBox();
    const st = await page.evaluate(() => ({
      cls: document.querySelector('.app').classList.contains('panel-collapsed'),
      expanded: document.querySelector('#btn-panel-grip').getAttribute('aria-expanded'),
      body: document.querySelector('#panel-body').getClientRects().length,
      panel: document.querySelector('.panel').getBoundingClientRect().toJSON(),
      saved: JSON.parse(localStorage.getItem('gabarit.data')).settings.panelCollapsed,
    }));
    const grown = landscape ? mapBox1.width > mapBox0.width + 200 : mapBox1.height > mapBox0.height + 200;
    check(st.cls && st.expanded === 'false' && st.body === 0 && grown && (landscape ? st.panel.width <= 60 : st.panel.height <= 60) && st.saved === true,
      `${tag} : replié = carte seule, état gardé`, JSON.stringify({ ...st, mapBox0, mapBox1 }));
    await noHorizontalScroll(page, `${tag} replié`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-panneau-replie.png`) });
    await page.reload();
    await page.waitForSelector('#btn-panel-grip');
    await page.waitForTimeout(800);
    check(await page.evaluate(() => document.querySelector('.app').classList.contains('panel-collapsed')), `${tag} : replié après rechargement`);
    await page.click('#btn-panel-grip');
    await page.waitForTimeout(400);
    check(await page.isVisible('#route-form') && await page.getAttribute('#btn-panel-grip', 'aria-expanded') === 'true', `${tag} : déplié par la poignée`);
    await noHorizontalScroll(page, `${tag} déplié`);
    // Guidage : P jamais recréés en suivant le véhicule (zoom du suivi ≥ 11).
    if (!(await page.isVisible('.route-card'))) await computeRoute(page);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    await page.waitForTimeout(1500);
    await page.evaluate(() => {
      window.__areaAdds = 0;
      new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.classList?.contains('area-marker')) window.__areaAdds += 1; })
        .observe(document.querySelector('#map'), { childList: true, subtree: true });
    });
    for (let i = 1; i <= 6; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(800); }
    check(await page.evaluate(() => window.__areaAdds) === 0, `${tag} : P jamais recréés en suivant le véhicule`, String(await page.evaluate(() => window.__areaAdds)));
    await stopGuidance(page);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * v62 : menu de suggestions commun (départ, arrivée, étapes) — 3 caractères, 400 ms, requête précédente annulée,
 * 5 lignes (nom, commune et pays en gris, ≥ 48 px), « Aucun résultat », « Pas de connexion », ✕, toucher dehors, choix,
 * clavier ouvert (visualViewport simulé : liste au-dessus du clavier), plafond du jour (aucun appel, ligne), texte validé
 * sans choix (/search : un lieu → calcul ; plusieurs → liste). Compte les appels de géocodage (chiffre de la PR).
 * v64 : recherches récentes (focus champ vide, filtre sans accents, récent avant ORS sans doublon, ✕, choix qui remonte,
 * effacement avec confirmation) ; « Sources et licences » repliée au premier affichage, dépliée gardée au rechargement.
 * 412×900 jour, 360×760 nuit, 1280×800 jour.
 */
/** v64 : ouvre « Sources et licences » de Réglages (repliée par défaut) avant de lire les crédits. */
async function openCredits(page) {
  if (await page.getAttribute('#btn-credits', 'aria-expanded') !== 'true') await page.click('#btn-credits');
  await page.waitForSelector('#winter-credit', { state: 'visible', timeout: 5000 });
}

async function suggestionsCheck(browser, base) {
  // Échap viderait un champ type=search (comportement natif) : fermeture par le ✕ de chaque liste ouverte.
  const closeLists = (page) => page.evaluate(() => { for (const b of document.querySelectorAll('.suggestions:not([hidden]) .suggest-close')) b.click(); });
  const five = fixture('pelias-suggest-5.json');
  const one = { ...five, features: five.features.slice(0, 1) };
  const empty = fixture('pelias-suggest-vide.json');
  const homonyms = fixture('pelias-homonymes.json');
  const noCode = fixture('pelias-sans-code.json');
  const pelias = (url, kind) => {
    const t = new URL(url).searchParams.get('text');
    if (/^Sainte-Colombe/.test(t)) return homonyms;
    if (/^Saint-Martin/.test(t)) return noCode;
    if (/^Coupure/.test(t)) return null;
    if (/^Zzq/.test(t)) return empty;
    if (kind === 'search' && t === 'Clermont-Ferrand') return one;
    return five;
  };
  for (const [width, height, theme] of [[412, 900, 'day'], [360, 760, 'night'], [1280, 800, 'day']]) {
    const tag = `suggestions ${width}×${height} ${theme}`;
    const { page, ctx, stats, errors } = await open(browser, base, { width, height, theme, pelias });
    // Simulation du clavier : partie visible réduite (Android et iPhone ne réduisent que visualViewport).
    await page.addInitScript(() => {
      const vv = new EventTarget();
      let h = window.innerHeight;
      Object.defineProperties(vv, {
        height: { get: () => h }, width: { get: () => window.innerWidth }, offsetTop: { get: () => 0 }, offsetLeft: { get: () => 0 }, scale: { get: () => 1 },
      });
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => vv });
      window.__keyboard = (px) => { h = window.innerHeight - px; vv.dispatchEvent(new Event('resize')); };
    });
    await page.reload();
    await page.waitForSelector('#to-input');
    await page.waitForTimeout(500);
    const n = () => stats.pelias;
    // Moins de 3 caractères : aucun appel.
    let c0 = n();
    await page.click('#to-input');
    await page.keyboard.type('Cl', { delay: 60 });
    await page.waitForTimeout(900);
    check(n() === c0, `${tag} : 2 caractères, aucun appel`);
    // Saisie type « Clermont-Ferrand » à 4 caractères/s : 1 appel seulement (400 ms après la dernière frappe).
    await page.fill('#to-input', '');
    c0 = n();
    await page.keyboard.type('Clermont-Ferrand', { delay: 250 });
    await page.waitForTimeout(100); // type() attend déjà 250 ms après la dernière touche : 350 ms en tout
    check(n() === c0, `${tag} : rien avant 400 ms`, String(n() - c0));
    await page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 });
    const typed4 = n() - c0;
    check(typed4 === 1, `${tag} : « Clermont-Ferrand » à 4 car./s → 1 appel`, String(typed4));
    const rows = await page.$$eval('#to-list li.suggest-row', (ls) => ls.map((l) => ({
      name: l.querySelector('.suggest-name')?.textContent, sub: l.querySelector('.suggest-sub')?.textContent ?? '',
      h: l.getBoundingClientRect().height, sub_c: l.querySelector('.suggest-sub') ? getComputedStyle(l.querySelector('.suggest-sub')).color : '',
    })));
    const muted = await page.evaluate(() => { const d = document.createElement('span'); d.style.color = 'var(--muted)'; document.body.append(d); const col = getComputedStyle(d).color; d.remove(); return col; });
    check(rows.length === 5, `${tag} : 5 lignes au plus`, String(rows.length));
    check(rows.every((r) => r.h >= 48), `${tag} : lignes ≥ 48 px`, rows.map((r) => Math.round(r.h)).join(', '));
    check(rows[2]?.name === 'Aire de Clermont-Ferrand Nord' && rows[2]?.sub === 'Gerzat · France' && rows[2]?.sub_c === muted,
      `${tag} : nom, puis commune et pays en gris`, JSON.stringify(rows[2]));
    const closeBox = await page.locator('#to-list .suggest-close').boundingBox();
    check(closeBox && closeBox.width >= 48 && closeBox.height >= 48, `${tag} : ✕ ≥ 48 px`, JSON.stringify(closeBox));
    await noHorizontalScroll(page, `${tag} liste`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-suggestions.png`) });
    // Homonymes : code postal dans la ligne grise ; sans code postal, département et ce qui les sépare.
    const subs = async (text) => {
      await page.fill('#to-input', text);
      await page.waitForFunction((tt) => document.querySelector('#to-list li.suggest-row .suggest-name')?.textContent.startsWith(tt), text, { timeout: 5000 }).catch(() => {});
      return page.$$eval('#to-list li.suggest-row', (ls) => ls.map((l) => `${l.querySelector('.suggest-name')?.textContent} | ${l.querySelector('.suggest-sub')?.textContent ?? ''}`));
    };
    const hom = await subs('Sainte-Colombe');
    check(hom[0] === 'Sainte-Colombe | 69560 Sainte-Colombe · Rhône, France' && hom[1] === 'Sainte-Colombe | 77650 Sainte-Colombe · Seine-et-Marne, France'
      && hom[2] === 'Sainte-Colombe | 33350 Sainte-Colombe · Gironde, France' && new Set(hom).size === hom.length,
      `${tag} : 3 homonymes, code postal dans la ligne grise`, hom.join(' / '));
    const sm = await subs('Saint-Martin');
    check(sm[0] === 'Saint-Martin | Hautes-Alpes, France · Gap' && sm[1] === 'Saint-Martin | Hautes-Alpes, France · Briançon'
      && sm[2] === 'Saint-Martin | Gers, France' && sm[3] === 'Bruyères | 88600 Bruyères · Vosges, France' && new Set(sm).size === sm.length,
      `${tag} : sans code postal, département ; homonymes séparés`, sm.join(' / '));
    await noHorizontalScroll(page, `${tag} homonymes`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-homonymes.png`) });
    await page.fill('#to-input', 'Clermont');
    await page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 });
    // Requête précédente annulée : une frappe pendant la réponse n'affiche jamais l'ancienne liste.
    await page.click('#to-list .suggest-close');
    check(await page.isHidden('#to-list'), `${tag} : ✕ ferme la liste`);
    await page.keyboard.type('x', { delay: 10 });
    await page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 });
    await page.mouse.click(5, Math.round(height * 0.25)); // carte (portrait) ou bord de l'écran
    await page.waitForTimeout(200);
    check(await page.isHidden('#to-list'), `${tag} : toucher hors de la liste la ferme`);
    // Aucun résultat, pas de connexion.
    await page.fill('#to-input', 'Zzqxw');
    await page.waitForSelector('#to-list .suggest-info', { timeout: 5000 });
    check((await page.textContent('#to-list .suggest-info')) === 'Aucun résultat', `${tag} : « Aucun résultat »`);
    await page.fill('#to-input', 'Coupure réseau');
    await page.waitForFunction(() => document.querySelector('#to-list .suggest-info')?.textContent === 'Pas de connexion', null, { timeout: 5000 }).catch(() => {});
    check((await page.textContent('#to-list .suggest-info').catch(() => '')) === 'Pas de connexion', `${tag} : « Pas de connexion »`);
    // Choix : champ rempli, liste fermée ; même texte ensuite = cache (aucun appel).
    await page.fill('#to-input', 'Clermont');
    await page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 });
    await page.locator('#to-list li.suggest-row').nth(1).click();
    check(await page.inputValue('#to-input') === 'Clermont, Clermont, France' && await page.isHidden('#to-list'), `${tag} : choix → champ rempli, liste fermée`, await page.inputValue('#to-input'));
    c0 = n();
    await page.fill('#to-input', 'Clermont');
    await page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 });
    check(n() === c0, `${tag} : même texte → cache en mémoire, aucun appel`, String(n() - c0));
    check(await page.evaluate(() => !Object.keys(localStorage).some((k) => (localStorage.getItem(k) ?? '').includes('Clermont-l'))), `${tag} : cache jamais écrit sur disque`);
    await closeLists(page);
    // Étape : même composant.
    await page.click('#btn-add-stop');
    // v64 : le récent « Clermont » s'affiche tout de suite ; les lignes d'ORS (sans lui : doublon) arrivent après.
    const orsRows = (id) => page.waitForFunction((sel) => document.querySelectorAll(`${sel} li.suggest-row:not(.suggest-recent)`).length > 0, id, { timeout: 5000 }).catch(() => {});
    const rowKinds = (id) => page.$$eval(`${id} li.suggest-row`, (ls) => ls.map((l) => (l.classList.contains('suggest-recent') ? 'R' : 'O')).join(''));
    await page.fill('#stop-input-0', 'Clermont');
    await orsRows('#stop-list-0');
    const stopKinds = await rowKinds('#stop-list-0');
    check(stopKinds === 'ROOOO' && await page.locator('#stop-list-0 .suggest-close').count() === 1, `${tag} : étape, même liste (récent puis ORS sans doublon)`, stopKinds);
    await page.locator('#stop-list-0 li.suggest-row:not(.suggest-recent)').nth(1).click(); // Aire de Clermont-Ferrand Nord
    // Départ : même composant.
    await page.fill('#from-input', 'Clermont');
    await orsRows('#from-list');
    const fromKinds = await rowKinds('#from-list');
    check(fromKinds === 'RROOO', `${tag} : départ, même liste (2 récents puis ORS sans doublon)`, fromKinds);
    await closeLists(page);
    await page.fill('#from-input', '');
    await closeLists(page); // v64 : champ vidé → liste des récents (voulu), fermée ici
    // Clavier ouvert : l'appli tient dans la partie visible, la liste reste au-dessus du clavier.
    if (width < 700) {
      await page.click('#to-input');
      await page.evaluate(() => window.__keyboard(Math.round(window.innerHeight * 0.42)));
      await page.fill('#to-input', 'Clermon');
      await page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 });
      await page.waitForTimeout(500);
      const k = await page.evaluate(() => {
        const vh = window.visualViewport.height;
        const input = document.querySelector('#to-input').getBoundingClientRect();
        const list = document.querySelector('#to-list').getBoundingClientRect();
        const firstRows = [...document.querySelectorAll('#to-list li.suggest-row')].slice(0, 3).map((r) => r.getBoundingClientRect().bottom);
        return { kbd: document.querySelector('.app').classList.contains('kbd-open'), vh, input: input.top, listBottom: list.bottom, rows: firstRows };
      });
      // Liste entière au-dessus du clavier (elle défile dedans), ✕ et 2 lignes au moins visibles.
      check(k.kbd && k.input >= 0 && k.listBottom <= k.vh + 1 && k.rows.length === 3 && k.rows.slice(0, 2).every((b) => b <= k.vh + 1),
        `${tag} : clavier ouvert, champ et liste au-dessus du clavier`, JSON.stringify(k));
      await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-suggestions-clavier.png`) });
      await closeLists(page);
      await page.evaluate(() => { document.activeElement.blur(); window.__keyboard(0); });
      await page.waitForTimeout(300);
      check(!(await page.evaluate(() => document.querySelector('.app').classList.contains('kbd-open'))), `${tag} : clavier fermé, mise en page normale`);
    }
    // Texte validé sans choix : plusieurs lieux → liste ouverte, aucun calcul ; un seul → pris, calcul.
    const d0 = stats.directions;
    let s0 = stats.peliasSearch;
    await page.fill('#to-input', 'Clermont');
    await closeLists(page);
    await page.click('#btn-route');
    await page.waitForSelector('#to-list li.suggest-row', { timeout: 5000 }).catch(() => {});
    check(stats.peliasSearch === s0 + 1 && stats.directions === d0 && await page.locator('#to-list li.suggest-row').count() === 5,
      `${tag} : validé sans choix, plusieurs lieux → liste, aucun calcul`, `${stats.peliasSearch - s0} / ${stats.directions - d0}`);
    await closeLists(page);
    await page.fill('#to-input', 'Clermont-Ferrand');
    await closeLists(page);
    s0 = stats.peliasSearch;
    await page.click('#btn-route');
    await page.waitForSelector('.route-card', { timeout: 10000 }).catch(() => {});
    check(stats.peliasSearch === s0 + 1 && stats.directions > d0 && await page.inputValue('#to-input') === 'Clermont-Ferrand, Clermont-Ferrand, France',
      `${tag} : validé sans choix, un lieu → pris, calcul`, `${stats.peliasSearch - s0} / ${stats.directions - d0} / ${await page.inputValue('#to-input')}`);
    // v64 : recherches récentes. Choix dans la liste gardé (Clermont), texte validé sans choix jamais (Clermont-Ferrand).
    const recentSaved = async () => page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.recentPlaces') ?? '[]'));
    let rec = await recentSaved();
    check(rec.map((p) => p.label).join(' / ') === 'Aire de Clermont-Ferrand Nord, Gerzat, France / Clermont, Clermont, France'
      && !rec.some((p) => p.label === 'Clermont-Ferrand, Clermont-Ferrand, France') && rec.every((p) => Object.keys(p).sort().join() === 'label,lat,lon,name,place'),
      `${tag} : récents = lieux choisis dans la liste seulement (nom, commune, coordonnées)`, JSON.stringify(rec));
    await page.evaluate(() => {
      const mk = (i) => ({ label: `Dépôt ${i}, Ville ${i}, France`, name: `Dépôt ${i}`, place: `0100${i} Ville ${i}, France`, lon: 4 + i / 10, lat: 46 + i / 10 });
      const list = [{ label: 'Saint-Étienne, Loire, France', name: 'Saint-Étienne', place: '42000 Saint-Étienne, France', lon: 4.3872, lat: 45.4397 },
        mk(1), mk(2), mk(3), mk(4), mk(5), { label: 'Clermont, Clermont, France', name: 'Clermont', place: '60600 Clermont, France', lon: 2.41249, lat: 49.37912 }];
      localStorage.setItem('gabarit.recentPlaces', JSON.stringify(list));
    });
    await page.reload();
    await page.waitForSelector('#to-input');
    await page.waitForTimeout(500);
    c0 = n();
    await page.fill('#to-input', '');
    await page.click('#to-input');
    await page.waitForSelector('#to-list li.suggest-recent', { timeout: 5000 }).catch(() => {});
    const focusRows = await page.$$eval('#to-list li', (ls) => ls.map((l) => l.className + ':' + (l.querySelector('.suggest-name')?.textContent ?? l.textContent)));
    const titleColor = await page.$eval('#to-list .suggest-title', (t) => getComputedStyle(t).color).catch(() => '');
    const headTitle = await page.textContent('#to-list .suggest-head .suggest-title').catch(() => '');
    check(headTitle === 'Recherches récentes' && focusRows.length === 6 && focusRows.slice(1).every((r) => r.includes('suggest-recent'))
      && focusRows[1].endsWith(':Saint-Étienne') && focusRows[5].endsWith(':Dépôt 4') && titleColor === muted && n() === c0,
      `${tag} : focus champ vide → « Recherches récentes » (gris) + 5 derniers, aucun appel`, focusRows.join(' / '));
    const rm = await page.locator('#to-list li.suggest-recent .suggest-remove').first().boundingBox();
    check(rm && rm.width >= 48 && rm.height >= 48, `${tag} : ✕ d'une ligne récente ≥ 48 px`, JSON.stringify(rm));
    await noHorizontalScroll(page, `${tag} récents`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-recents.png`) });
    // Filtre local sans accents ni majuscules : récent avant ORS ; doublon retiré.
    await page.keyboard.type('SAINT etienne', { delay: 20 });
    await page.waitForTimeout(100);
    check(await page.locator('#to-list li.suggest-recent').count() === 1 && (await page.textContent('#to-list li.suggest-recent .suggest-name')) === 'Saint-Étienne',
      `${tag} : « SAINT etienne » → Saint-Étienne récent, tout de suite`);
    await page.fill('#to-input', 'clermont');
    await page.waitForFunction(() => document.querySelectorAll('#to-list li.suggest-row:not(.suggest-recent)').length > 0, null, { timeout: 5000 }).catch(() => {});
    const mixed = await page.$$eval('#to-list li.suggest-row', (ls) => ls.map((l) => `${l.classList.contains('suggest-recent') ? 'R' : 'O'}:${l.querySelector('.suggest-name').textContent}|${l.querySelector('.suggest-sub')?.textContent ?? ''}`));
    check(mixed[0] === 'R:Clermont|60600 Clermont, France' && mixed.slice(1).every((r) => r.startsWith('O:')) && !mixed.slice(1).some((r) => /^O:Clermont\|.*France$/.test(r) && !/Suisse/.test(r)),
      `${tag} : récent avant ORS, doublon retiré`, mixed.join(' / '));
    // ✕ : ligne retirée, liste ouverte, stockage à jour.
    await page.fill('#to-input', '');
    await page.click('#to-input');
    await page.waitForSelector('#to-list li.suggest-recent', { timeout: 5000 });
    await page.locator('#to-list li.suggest-recent .suggest-remove').first().click();
    rec = await recentSaved();
    const after = await page.$$eval('#to-list li.suggest-recent .suggest-name', (ls) => ls.map((l) => l.textContent));
    check(!rec.some((p) => p.name === 'Saint-Étienne') && rec.length === 6 && await page.isVisible('#to-list') && after[0] === 'Dépôt 1' && after.length === 5
      && await page.inputValue('#to-input') === '', `${tag} : ✕ retire le lieu, la liste reste ouverte`, after.join(' / '));
    // Choisir un récent : champ rempli, remonte en tête.
    await page.locator('#to-list li.suggest-recent').nth(2).click();
    rec = await recentSaved();
    check(await page.inputValue('#to-input') === 'Dépôt 3, Ville 3, France' && rec[0].name === 'Dépôt 3' && rec.length === 6, `${tag} : récent choisi → remonte en tête`);
    // Effacer (avec confirmation) ; section « Sources et licences » repliée au premier affichage, état gardé.
    await openSettings(page);
    const cr = await page.evaluate(() => {
      const b = document.querySelector('#btn-credits');
      return { exp: b.getAttribute('aria-expanded'), hidden: document.querySelector('#credits-body').hidden, h: b.getBoundingClientRect().height,
        winter: document.querySelector('#winter-credit').getBoundingClientRect().height, priv: document.querySelector('#recent-card .hint').textContent };
    });
    check(cr.exp === 'false' && cr.hidden && cr.h >= 48 && cr.winter === 0, `${tag} : « Sources et licences » repliée au premier affichage, titre ≥ 48 px`, JSON.stringify(cr));
    check(cr.priv === "Gardé seulement sur cet appareil. Inclus dans l'export.", `${tag} : phrase des recherches récentes`, cr.priv);
    let asked = '';
    page.once('dialog', (d) => { asked = d.message(); d.dismiss(); });
    await page.click('#btn-recent-clear');
    check(/Effacer les recherches récentes/.test(asked) && (await recentSaved()).length === 6, `${tag} : effacer demande confirmation (refus → rien effacé)`, asked);
    page.once('dialog', (d) => d.accept());
    await page.click('#btn-recent-clear');
    await page.waitForTimeout(200);
    check((await recentSaved()).length === 0 && await page.evaluate(() => localStorage.getItem('gabarit.recentPlaces')) === null
      && /effacées/.test(await page.textContent('#recent-status')) && await page.isDisabled('#btn-recent-clear'), `${tag} : effacées après confirmation`);
    await openCredits(page);
    const links = await page.$$eval('#credits-body a', (as) => as.filter((a) => a.getBoundingClientRect().height > 0).length);
    check(await page.getAttribute('#btn-credits', 'aria-expanded') === 'true' && links >= 10, `${tag} : section dépliée, liens visibles`, String(links));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-sources.png`) });
    await page.click('#dlg-settings [data-close]');
    await page.reload();
    await page.waitForSelector('#to-input');
    await openSettings(page);
    check(await page.getAttribute('#btn-credits', 'aria-expanded') === 'true' && !(await page.evaluate(() => document.querySelector('#credits-body').hidden)),
      `${tag} : dépliée, gardée après rechargement`);
    await page.click('#btn-credits');
    await page.click('#dlg-settings [data-close]');
    await page.fill('#to-input', '');
    await page.click('#to-input');
    await page.waitForTimeout(200);
    check(await page.isHidden('#to-list'), `${tag} : plus aucun récent au focus`);
    // Plafond du jour atteint : ligne, aucun appel ; la validation reste possible (/search, compteur à part).
    await page.evaluate(() => {
      const d = new Date();
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      localStorage.setItem('gabarit.geocodeCount', JSON.stringify({ day, autocomplete: 500, search: 0 }));
    });
    c0 = n();
    await page.fill('#to-input', 'Clermont-Fer');
    await page.waitForSelector('#to-list .suggest-info', { timeout: 5000 }).catch(() => {});
    check(n() === c0 && /épuisées.*validez/.test(await page.textContent('#to-list .suggest-info').catch(() => '')), `${tag} : plafond du jour → ligne, aucun appel`);
    await page.fill('#to-input', 'Clermont-Ferrand');
    await closeLists(page);
    s0 = stats.peliasSearch;
    await page.click('#btn-route');
    await page.waitForTimeout(1500);
    check(stats.peliasSearch === s0 + 1 && await page.inputValue('#to-input') === 'Clermont-Ferrand, Clermont-Ferrand, France', `${tag} : plafond atteint, validation toujours possible`);
    const saved = await page.evaluate(() => localStorage.getItem('gabarit.geocodeCount'));
    check(!/Clermont|cle-factice|\d+\.\d{3}/.test(saved), `${tag} : compteur sans texte, clé ni coordonnée`, saved);
    console.log(`   ${tag} : appels de géocodage — autocomplete ${stats.pelias}, search ${stats.peliasSearch}`);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Mesure pour la PR : saisie lente (2 car./s) = un appel par frappe après 3 caractères.
  const { page, ctx, stats } = await open(browser, base, { width: 412, height: 900, pelias });
  await page.click('#to-input');
  await page.keyboard.type('Clermont-Ferrand', { delay: 500 });
  await page.waitForTimeout(900);
  console.log(`   mesure : « Clermont-Ferrand » à 2 car./s → ${stats.pelias} appels ; à 4 car./s → 1 appel`);
  await ctx.close();
}

/**
 * v56 (phase 6) : historique et notes. Trajet guidé jusqu'à l'arrivée avec le GPS émulé (jamais en simulation) →
 * une ligne dans Réglages › Historique (départ, arrivée, km, durée, profil), statistiques du mois, phrase « Gardé
 * seulement sur cet appareil. Inclus dans l'export. », aucune coordonnée dans IndexedDB ; relevé imprimé
 * (feuille d'impression : seul le relevé, un tableau) ; export avec `history`. Note d'aire : grisée en roulant,
 * enregistrée à l'arrêt, affichée dans la liste et dans l'encart du guidage, jamais dite. 412×900 jour, 1280×800 nuit.
 */
async function historyCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night'], [360, 760, 'day']]) {
    const tag = `historique ${width}×${height} ${theme}`;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, voice: true, overpass: () => ({ elements: [] }), directions: () => nav,
    });
    await computeRoute(page);
    const park = async (p, speed, n = 4) => { for (let i = 0; i < n; i += 1) { await setGeo(page, { lon: p[0], lat: p[1], accuracy: 5, speed }); await page.waitForTimeout(900); } };
    // Note d'aire : en roulant (préparation) → grisée ; à l'arrêt → enregistrée.
    const hasArea = await page.locator('#areas-list .area-row').count() > 0;
    check(hasArea, `${tag} : aires du trajet listées`);
    if (hasArea) {
      await park(line[0], 14);
      await page.locator('#areas-list .area-row').first().click();
      await page.waitForSelector('#dlg-area[open]');
      check(await page.isDisabled('#btn-area-note-save') && await page.isDisabled('#area-note-text'), `${tag} : « Ma note » grisée en roulant`);
      await page.click('#dlg-area [data-close]');
      await park(line[0], 0, 5);
      await page.locator('#areas-list .area-row').first().click();
      await page.waitForSelector('#dlg-area[open]');
      await page.waitForFunction(() => !document.querySelector('#btn-area-note-save').disabled, null, { timeout: 6000 }).catch(() => {});
      check(!(await page.isDisabled('#btn-area-note-save')), `${tag} : « Ma note » active à l'arrêt`);
      await page.click('#area-note-fields [aria-label="Sécurité"] button >> nth=2');
      await page.click('#area-note-fields [aria-label="Douches"] button >> nth=0');
      await page.fill('#area-note-text', 'Éclairage en panne');
      await page.click('#btn-area-note-save');
      const last = await page.textContent('#area-note-last');
      check(/Ma note : sécurité mauvaise · douches oui/.test(last), `${tag} : note enregistrée`, last);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).areaNotes ?? []);
      check(saved.length === 1 && saved[0].text === 'Éclairage en panne', `${tag} : note dans gabarit.data`);
      await noHorizontalScroll(page, `${tag} fiche aire`);
      await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-note-aire.png`) });
      await page.click('#dlg-area [data-close]');
      check(/Ma note : sécurité mauvaise/.test(await page.textContent('#areas-list')), `${tag} : note affichée dans la liste des aires`);
    }
    // Guidage avec le GPS émulé jusqu'à l'arrivée.
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    for (let i = 1; i < line.length; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(350); }
    for (let i = 0; i < 3; i += 1) { await setGeo(page, { lon: line.at(-1)[0], lat: line.at(-1)[1], accuracy: 5, speed: 0 }); await page.waitForTimeout(600); }
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(spoken.some((t) => /Destination atteinte/.test(t)), `${tag} : arrivée`);
    check(!spoken.some((t) => /Ma note|sécurité|douches|Éclairage/i.test(t)), `${tag} : note jamais dite`, spoken.join(' | '));
    await page.waitForTimeout(800);
    const stored = await page.evaluate(() => new Promise((resolve) => {
      const r = indexedDB.open('gabarit-history', 1);
      r.onsuccess = () => { const tx = r.result.transaction('trips', 'readonly'); const g = tx.objectStore('trips').get('list'); g.onsuccess = () => resolve(g.result ?? []); g.onerror = () => resolve(null); };
      r.onerror = () => resolve(null);
    }));
    check(Array.isArray(stored) && stored.length === 1 && stored[0].km > 5 && stored[0].km < 7 && stored[0].profile,
      `${tag} : trajet gardé à l'arrivée (km, profil)`, JSON.stringify(stored));
    check(!/"lon"|"lat"|4\.9[0-9]{3}|45\.7[0-9]{3}/.test(JSON.stringify(stored)), `${tag} : aucune coordonnée gardée`);
    await stopGuidance(page);
    // Réglages › Historique.
    await openSettings(page);
    await page.waitForSelector('#dlg-settings[open]');
    await page.waitForTimeout(500);
    check(await page.textContent('#history-privacy') === "Gardé seulement sur cet appareil. Inclus dans l'export.", `${tag} : phrase de confidentialité`);
    check(await page.locator('#history-list li').count() === 1 && / → Lyon/.test(await page.textContent('#history-list')), `${tag} : une ligne dans l'historique`, await page.textContent('#history-list'));
    check(/: 1 trajet · \d+(,\d)? km · \d+ min/.test(await page.textContent('#history-stats')), `${tag} : statistiques du mois`, await page.textContent('#history-stats'));
    await page.locator('#history-card').scrollIntoViewIfNeeded();
    await noHorizontalScroll(page, `${tag} historique`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-historique.png`) });
    // Relevé : seule la partie relevé à l'impression.
    await page.emulateMedia({ media: 'print' });
    await page.evaluate(() => {
      window.print = () => {
        const sheet = document.querySelector('#history-print');
        window.__print = {
          sheet: getComputedStyle(sheet).display, dialog: getComputedStyle(document.querySelector('#dlg-settings')).display,
          rows: sheet.querySelectorAll('tbody tr').length, title: sheet.querySelector('h1')?.textContent ?? '',
        };
      };
    });
    await page.click('#btn-history-print');
    const pr = await page.evaluate(() => window.__print);
    check(pr && pr.sheet === 'block' && pr.dialog === 'none' && pr.rows === 1 && /relevé personnel/.test(pr.title), `${tag} : relevé imprimé seul, un trajet`, JSON.stringify(pr));
    await page.emulateMedia({ media: 'screen' });
    // Export : historique inclus.
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-export')]);
    const file = await dl.path();
    const exp = JSON.parse(readFileSync(file, 'utf8'));
    check(Array.isArray(exp.history) && exp.history.length === 1 && Array.isArray(exp.areaNotes) && !JSON.stringify(exp).includes('cle-factice'),
      `${tag} : export avec l'historique et les notes, sans la clé`);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * v57 : limite d'une règle générale. Semi de 44 t sur l'itinéraire de Colombier (copie data/vitesses-osm/ de test),
 * GPS émulé à 108 km/h : limite de règle hors autoroute (ambiguë, 60) dépassée → compteur jamais rouge, bord pointillé
 * neutre, mention « règle » ; règle d'autoroute (90) ou étiquette OSM dépassée → rouge comme avant ; panneau B14
 * toujours dans ses couleurs ; rien dit. 412×900 jour, 1280×800 nuit, 900×412 nuit.
 */
async function ruleLimitsCheck(browser, base) {
  const col = fixture('ors-directions-colombier.json');
  const line = col.features[0].geometry.coordinates;
  const semi44 = { id: 'v1', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 90 };
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night'], [900, 412, 'night']]) {
    const tag = `limites ${width}×${height} ${theme}`;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, voice: true, vehicle: semi44, directions: () => col, overpass: () => ({ elements: [] }), speedsCopy: 'fixture',
    });
    await computeRoute(page);
    await page.waitForTimeout(800);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    const seen = [];
    let shot = false;
    for (const c of line) {
      await setGeo(page, { lon: c[0], lat: c[1], accuracy: 5, speed: 30, heading: 90 });
      await page.waitForTimeout(800);
      const st = await page.evaluate(() => {
        const sp = document.querySelector('#nav-speedo');
        const pill = getComputedStyle(document.querySelector('.nav-speed-pill'));
        const lim = document.querySelector('#nav-limit');
        const cs = getComputedStyle(lim);
        return {
          limit: lim.hidden ? null : Number(lim.textContent), speed: Number(document.querySelector('#nav-speed').textContent),
          rule: !document.querySelector('#nav-limit-src').hidden, over: sp.classList.contains('over'), soft: sp.classList.contains('over-rule'),
          border: `${pill.borderTopStyle} ${pill.borderTopColor}`, num: getComputedStyle(document.querySelector('#nav-speed')).color,
          danger: getComputedStyle(document.documentElement).getPropertyValue('--danger').trim(),
          colors: [cs.backgroundColor, cs.borderTopColor, cs.color].join(),
        };
      });
      seen.push(st);
      if (st.soft && !shot) { shot = true; await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-limite-regle.png`) }); }
    }
    const soft = seen.filter((x) => x.soft);
    check(soft.length > 0, `${tag} : règle hors autoroute dépassée vue sur le trajet`, JSON.stringify(seen.map((x) => `${x.limit}${x.rule ? 'R' : ''}${x.over ? '!' : x.soft ? '~' : ''}`)));
    check(soft.every((x) => x.rule && !x.over && /dashed/.test(x.border)), `${tag} : règle ambiguë → jamais rouge, bord pointillé, mention « règle »`, JSON.stringify(soft[0] ?? null));
    const toRgb = (hex) => { const h = hex.replace('#', ''); return `rgb(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)})`; };
    check(soft.every((x) => x.num !== toRgb(x.danger) && !x.border.includes(toRgb(x.danger))), `${tag} : aucune couleur d'alerte pour la règle ambiguë`, JSON.stringify(soft[0] ?? null));
    const hard = seen.filter((x) => x.limit !== null && x.speed > x.limit && !x.soft);
    check(hard.length > 0 && hard.every((x) => x.over), `${tag} : étiquette OSM ou règle d'autoroute dépassée → rouge comme avant`, JSON.stringify(hard.map((x) => `${x.limit}${x.rule ? 'R' : ''}`)));
    check(seen.filter((x) => x.limit !== null).every((x) => x.colors === 'rgb(255, 255, 255),rgb(200, 16, 46),rgb(0, 0, 0)'), `${tag} : panneau dans ses couleurs réglementaires`);
    const spoken = (await page.evaluate(() => window.__spoken ?? [])).filter((t) => /Limite|règle/i.test(t));
    check(spoken.length === 0, `${tag} : rien dit`, spoken.join(' | '));
    const foot = await footOverlaps(page);
    check(foot.out.length === 0, `${tag} : rien ne se chevauche`, foot.out.join(' ; '));
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Phase 10 A (v88) : trafic Bison Futé (DIR) à l'arrêt. Fichier national simulé (option `traffic` d'`open`, servi comme
 * raw.githubusercontent.com en text/plain) avec 4 événements autour du tracé de `ors-directions-nav.json` : fermeture en
 * ligne droite (commentaire piégé en HTML), bouchon à ≈ 33 m, accident à ≈ 1,1 km du tracé (écarté), chantier terminé
 * (écarté).
 * 412×900 et 900×412, jour et nuit : en roulant grisé, message, rien d'ouvert, aucune requête ; à l'arrêt une requête
 * sans paramètre, 2 lignes dans l'ordre du trajet, mentions (source et heure, couverture, « tracé approximatif »),
 * texte de la source en texte brut, 2 repères pointillés, toucher = zoom, carte visible, aucune requête ORS ; fiche
 * et repères fermés dès que le véhicule roule. 412×900 jour : « Ancien » (copie de 4 h), liste vide, hors ligne ;
 * guidage (412×900 jour, 900×412 nuit) : puce grisée en roulant, fiche à l'arrêt, fermée en roulant ; rien dit.
 */
async function trafficCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const at = (i, dLat = 0) => [Math.round(line[i][0] * 1e4) / 1e4, Math.round((line[i][1] + dLat) * 1e4) / 1e4];
  const fileAt = (pub, events = null) => ({
    format: 'gabarit-trafic', version: 1, source: 'Bison Futé (DIR) — essai', licence: 'Licence Ouverte Etalab 2.0',
    publication: iso(pub), lastModified: iso(pub), copied: iso(pub), count: 4, counts: {},
    events: events ?? [
      { id: 't-fermeture', k: 'fermeture', st: 'roadClosed', p: at(10), l: [at(8), at(12)], s: iso(now - 3600e3), e: iso(now + 86400e3), d: 'one', dv: null, r: 'N0085', c: '<img src=x onerror="window.__piege=1"> Fermeture de nuit', v: null },
      { id: 't-bouchon', k: 'bouchon', st: 'queuingTraffic', p: at(20, 0.0003), l: null, s: iso(now - 600e3), e: null, d: 'both', dv: 'bothWays', r: 'N0007', c: null, v: null },
      { id: 't-loin', k: 'accident', st: null, p: at(15, -0.02), l: null, s: iso(now - 600e3), e: null, d: null, dv: null, r: null, c: null, v: null },
      { id: 't-fini', k: 'chantier', st: 'roadworks', p: at(25), l: null, s: iso(now - 86400e3), e: iso(now - 3600e3), d: null, dv: null, r: null, c: null, v: null },
    ],
  });
  const vehicle = { id: 'v1', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 90 };
  const park = async (page, p, speed, n = 4) => { for (let i = 0; i < n; i += 1) { await setGeo(page, { lon: p[0], lat: p[1], accuracy: 5, speed }); await page.waitForTimeout(1000); } };
  const titles = (page) => page.locator('#traffic-list .traffic-title').allTextContents();
  const markers = (page) => page.locator('.traffic-marker').count();
  for (const [width, height, theme] of [[412, 900, 'day'], [412, 900, 'night'], [900, 412, 'day'], [900, 412, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const full = width === 412 && theme === 'day';
    const guide = full || (width === 900 && theme === 'night');
    let mode = 'ok';
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, vehicle, overpass: () => ({ elements: [] }), directions: () => nav,
      traffic: () => (mode === 'ok' ? fileAt(now - 600e3) : mode === 'old' ? fileAt(now - 4 * 3600e3)
        : mode === 'empty' ? fileAt(now - 600e3, []) : mode === 'err' ? { __status: 503 } : null),
    });
    await computeRoute(page);
    check(await page.isVisible('#btn-traffic'), `${tag} : bouton « Trafic » sous la fiche`);
    // En roulant : grisé, message, rien d'ouvert, aucune requête.
    await park(page, line[0], 14);
    check(await page.getAttribute('#btn-traffic', 'aria-disabled') === 'true', `${tag} : « Trafic » grisé en roulant`);
    await page.click('#btn-traffic', { force: true });
    await page.waitForTimeout(400);
    check(/Trafic : disponible à l'arrêt/.test(await page.textContent('#message')) && await page.isHidden('#traffic-panel') && stats.traffic.length === 0,
      `${tag} : en roulant → « disponible à l'arrêt », rien d'ouvert, aucune requête`, String(stats.traffic.length));
    // À l'arrêt : une requête sans paramètre, 2 événements dans l'ordre du trajet.
    await park(page, line[0], 0, 5);
    check(await page.getAttribute('#btn-traffic', 'aria-disabled') === 'false', `${tag} : actif à l'arrêt`);
    const orsBefore = stats.directions;
    await page.click('#btn-traffic');
    await page.waitForSelector('#traffic-list .traffic-row', { timeout: 10000 }).catch(() => {});
    const u = stats.traffic[0] ? new URL(stats.traffic[0]) : null;
    check(stats.traffic.length === 1 && u?.search === '' && /\/trafic-data\/trafic\.json$/.test(u?.pathname ?? ''),
      `${tag} : une requête, fichier national sans paramètre (aucune position)`, stats.traffic.join(' '));
    const t = await titles(page);
    check(t.length === 2 && /^Fermeture \(route fermée\) · N\u00a085$/.test(t[0]) && /^Bouchon \(file d'attente\) · N\u00a07$/.test(t[1]),
      `${tag} : 2 événements à 100 m, dans l'ordre du trajet (accident à 1 km et chantier terminé écartés)`, t.join(' | '));
    const src = await page.textContent('#traffic-source');
    check(/^Source : Bison Futé \(DIR\), mis à jour à \d\d:\d\d — à vérifier, la signalisation fait foi\.$/.test(src), `${tag} : source et heure`, src);
    check(await page.textContent('#traffic-coverage') === 'Routes nationales et autoroutes non concédées : les autoroutes à péage ne sont pas couvertes.', `${tag} : couverture`);
    check(await page.isHidden('#traffic-old'), `${tag} : copie de 10 min : pas « Ancien »`);
    const first = await page.textContent('#traffic-list .traffic-row >> nth=0');
    check(/tracé approximatif/.test(first) && /un seul sens, lequel : à vérifier/.test(first) && /fin prévue le/.test(first), `${tag} : ligne droite « tracé approximatif », sens, fin`, first);
    check(/<img src=x/.test(first) && await page.locator('#traffic-panel img').count() === 0 && !(await page.evaluate(() => window.__piege)),
      `${tag} : texte de la source affiché en texte brut (aucun élément créé)`);
    check(/deux sens/.test(await page.textContent('#traffic-list .traffic-row >> nth=1')), `${tag} : bouchon « deux sens »`);
    check(await markers(page) === 2, `${tag} : 2 repères sur la carte`, String(await markers(page)));
    const style = await page.evaluate(() => { const m = document.querySelector('.traffic-marker'); const c = getComputedStyle(m); return { b: c.borderTopStyle, col: c.borderTopColor, danger: getComputedStyle(document.documentElement).getPropertyValue('--danger') }; });
    check(style.b === 'dashed', `${tag} : repères au bord pointillé (à vérifier)`, JSON.stringify(style));
    const box = await page.locator('#traffic-panel').boundingBox();
    const mapVisible = width < height ? box.y > height * 0.4 : box.x + box.width < width * 0.6;
    check(box && box.x >= 0 && box.x + box.width <= width + 1 && mapVisible, `${tag} : fiche dans l'écran, carte visible`, JSON.stringify(box));
    await noHorizontalScroll(page, `${tag} trafic`);
    // Toucher = zoom sur l'événement.
    const before = await page.evaluate(() => { const m = window.__maps.at(-1); return { c: m.getCenter(), z: m.getZoom() }; });
    await page.locator('#traffic-list .traffic-pick').nth(1).click();
    await page.waitForTimeout(1000);
    const after = await page.evaluate(() => { const m = window.__maps.at(-1); return { c: m.getCenter(), z: m.getZoom() }; });
    check(Math.abs(after.z - 15) < 0.2 && (after.c.lng !== before.c.lng || after.c.lat !== before.c.lat)
      && await page.locator('#traffic-list .traffic-row.selected').count() === 1, `${tag} : toucher = zoom sur l'événement`, JSON.stringify({ before, after }));
    check(stats.directions === orsBefore, `${tag} : aucune requête ORS`, `${orsBefore} → ${stats.directions}`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-trafic.png`) });
    // Le véhicule roule : fiche et repères fermés, message.
    await park(page, line[0], 14);
    check(await page.isHidden('#traffic-panel') && await markers(page) === 0 && /Trafic : disponible à l'arrêt/.test(await page.textContent('#message')),
      `${tag} : fiche et repères fermés dès que le véhicule roule`);
    if (full) {
      // « Ancien » : copie de 4 h.
      mode = 'old';
      await park(page, line[0], 0, 5);
      await page.click('#btn-traffic');
      await page.waitForSelector('#traffic-list .traffic-row', { timeout: 10000 }).catch(() => {});
      check(await page.isVisible('#traffic-old') && await page.textContent('#traffic-old') === 'Ancien' && stats.traffic.length === 2,
        `${tag} : copie de plus de 3 h → « Ancien » (nouvelle requête au toucher)`, String(stats.traffic.length));
      await page.click('#btn-traffic-close');
      check(await markers(page) === 0, `${tag} : « Fermer » retire les repères`);
      // Liste vide : jamais « route libre ».
      mode = 'empty';
      await page.click('#btn-traffic');
      await page.waitForTimeout(1200);
      const empty = await page.textContent('#traffic-status');
      check(empty === 'Aucun événement trouvé dans la source. Ce n\'est pas une garantie : la signalisation fait foi.'
        && await page.locator('#traffic-list .traffic-row').count() === 0, `${tag} : liste vide → phrase fixe, jamais « route libre »`, empty);
      await page.click('#btn-traffic-close');
      // Hors ligne, puis réponse refusée : message, rien d'autre.
      mode = 'off';
      await page.click('#btn-traffic');
      await page.waitForTimeout(1200);
      check(await page.textContent('#traffic-status') === 'Pas de connexion : trafic indisponible.' && await page.locator('#traffic-list .traffic-row').count() === 0
        && await markers(page) === 0, `${tag} : hors ligne → « Pas de connexion », rien d'autre`, await page.textContent('#traffic-status'));
      await page.click('#btn-traffic-close');
      mode = 'err';
      await page.click('#btn-traffic');
      await page.waitForTimeout(1200);
      check(await page.textContent('#traffic-status') === 'Trafic indisponible pour l\'instant.', `${tag} : réponse refusée → message`, await page.textContent('#traffic-status'));
      await page.click('#btn-traffic-close');
      // Réglages › Sources et licences : crédit Bison Futé, Licence Ouverte Etalab 2.0, date lue.
      mode = 'ok';
      await page.click('#btn-traffic');
      await page.waitForSelector('#traffic-list .traffic-row', { timeout: 10000 }).catch(() => {});
      await page.click('#btn-traffic-close');
      await openSettings(page);
      await openCredits(page);
      const credit = await page.textContent('#traffic-credit');
      check(/Bison Futé/.test(credit) && /Licence Ouverte Etalab 2\.0/.test(credit) && /Dernière mise à jour lue : \d\d\/\d\d à \d\d:\d\d\./.test(credit) && /autoroutes à péage ne sont pas couvertes/.test(credit),
        `${tag} : crédit dans Réglages › Sources et licences, avec la date lue`, credit.replace(/\s+/g, ' '));
      await page.click('#dlg-settings [data-close]');
      await page.waitForTimeout(500);
    }
    if (guide) {
      // Guidage : puce grisée en roulant, fiche à l'arrêt, fermée en roulant ; rien dit.
      mode = 'ok';
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      for (let i = 1; i <= 3; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
      await page.click('#btn-nav-search');
      check(await page.getAttribute('#btn-nav-traffic', 'aria-disabled') === 'true', `${tag} guidage : « Trafic » grisé en roulant`);
      const n = stats.traffic.length;
      await page.click('#btn-nav-traffic', { force: true });
      await page.waitForTimeout(400);
      check(await page.isHidden('#traffic-panel') && stats.traffic.length === n && /Disponible à l'arrêt/.test(await page.textContent('#nav-toast')),
        `${tag} guidage : en roulant → « Disponible à l'arrêt », rien d'ouvert, aucune requête`);
      await park(page, line[4], 0, 5);
      await page.click('#btn-nav-search');
      await page.click('#btn-nav-traffic');
      await page.waitForSelector('#traffic-list .traffic-row', { timeout: 10000 }).catch(() => {});
      check((await titles(page)).length === 2 && await markers(page) === 2 && stats.traffic.length === n + 1, `${tag} guidage : à l'arrêt, fiche et repères`, (await titles(page)).join(' | '));
      await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-trafic-guidage.png`) });
      for (let i = 5; i <= 7; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
      check(await page.isHidden('#traffic-panel') && await markers(page) === 0, `${tag} guidage : fiche et repères fermés dès que le véhicule roule`);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((x) => /trafic|bouchon|fermeture|chantier|accident|Bison/i.test(x)), `${tag} : rien dit à voix haute`, spoken.join(' | '));
      await stopGuidance(page);
    }
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

async function fuelCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString().replace('.000Z', '+00:00');
  const near = (i, dLat = 0.004) => ({ lon: line[i][0], lat: line[i][1] + dLat });
  const stations = [
    { id: 1001, adresse: '1 rue du Départ', ville: 'Essai', cp: '69100', geom: near(2), gazole_prix: 2.059, gazole_maj: iso(now - 3600e3), services_service: ['Toilettes publiques'] },
    { id: 1002, adresse: '2 route Ancienne', ville: 'Essai', cp: '69100', geom: near(10), gazole_prix: 1.989, gazole_maj: iso(now - 72 * 3600e3), services_service: ['Piste poids lourds'] },
    { id: 1003, adresse: '3 avenue des Poids Lourds', ville: 'Essai', cp: '69100', geom: near(20), gazole_prix: 2.019, gazole_maj: iso(now - 2 * 3600e3), services_service: ['Piste poids lourds', 'Douches'] },
    { id: 1004, adresse: '4 quai de l\'Arrivée', ville: 'Essai', cp: '69100', geom: near(30), gazole_prix: 2.149, gazole_maj: iso(now - 600e3), services_service: null },
    { id: 1005, adresse: 'Trop loin', ville: 'Ailleurs', cp: '69100', geom: near(15, 0.08), gazole_prix: 1.5, gazole_maj: iso(now), services_service: [] },
  ];
  const vehicle = { id: 'v1', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 90, consumption: 32 };
  const prices = async (page) => page.locator('#fuel-list .fuel-price').allTextContents();
  const park = async (page, p, speed, n = 4) => { for (let i = 0; i < n; i += 1) { await setGeo(page, { lon: p[0], lat: p[1], accuracy: 5, speed }); await page.waitForTimeout(1000); } };
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [1280, 800, 'day']]) {
    const tag = `${width}×${height} ${theme}`;
    let mode = 'ok';
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, vehicle, overpass: () => ({ elements: [] }), directions: () => nav,
      fuel: () => (mode === 'ok' ? stations : mode === 'err' ? { __status: 503 } : null),
    });
    await computeRoute(page);
    check(await page.isVisible('#btn-fuel'), `${tag} : bouton « Carburant sur le trajet » sous la fiche`);
    // En roulant (préparation) : grisé, message, aucune requête.
    await park(page, line[0], 14);
    check(await page.getAttribute('#btn-fuel', 'aria-disabled') === 'true', `${tag} : grisé en roulant`);
    await page.click('#btn-fuel', { force: true });
    await page.waitForTimeout(400);
    check(/disponible à l'arrêt/i.test(await page.textContent('#message')) && await page.isHidden('#fuel-panel') && stats.fuel.length === 0,
      `${tag} : en roulant → « disponible à l'arrêt », aucune requête`);
    // À l'arrêt : une requête, liste triée, ≤ 2 km.
    await park(page, line[0], 0, 5);
    check(await page.getAttribute('#btn-fuel', 'aria-disabled') === 'false', `${tag} : actif à l'arrêt`);
    await page.click('#btn-fuel');
    await page.waitForSelector('#fuel-list .fuel-row', { timeout: 10000 }).catch(() => {});
    const q = stats.fuel[0] ? new URL(stats.fuel[0]) : null;
    check(stats.fuel.length === 1 && /\/exports\/json$/.test(q?.pathname ?? '') && /in_bbox\(geom/.test(q?.searchParams.get('where') ?? '')
      && !/key|token|v1|Semi/i.test(q?.search ?? 'x'), `${tag} : une requête, zones du trajet seulement`, stats.fuel.join(' '));
    check(JSON.stringify(await prices(page)) === JSON.stringify(['1,989 €/L', '2,019 €/L', '2,059 €/L', '2,149 €/L']), `${tag} : 4 stations à moins de 2 km, triées par prix`, (await prices(page)).join(' '));
    const first = await page.textContent('#fuel-list .fuel-row >> nth=0');
    check(/ancien/.test(first) && /Piste PL/.test(first) && /(détour ≈ .* à vol d'oiseau|sur le trajet)/.test(first) && /mis à jour le/.test(first), `${tag} : prix de 72 h « ancien », Piste PL, détour ou « sur le trajet », date`, first);
    const facts = await page.locator('#fuel-list .fuel-facts').allTextContents();
    check(facts.some((t) => /détour ≈ \d.* à vol d'oiseau/.test(t)), `${tag} : détour estimé à vol d'oiseau`, facts.join(' | '));
    check(/Prix indicatifs : vérifie à la pompe\./.test(await page.textContent('#fuel-note')), `${tag} : « Prix indicatifs : vérifie à la pompe. »`);
    await noHorizontalScroll(page, `${tag} carburant`);
    const box = await page.locator('#fuel-panel').boundingBox();
    check(box && box.x >= 0 && box.x + box.width <= width + 1, `${tag} : fiche dans l'écran`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-carburant.png`) });
    // Filtre Piste PL.
    await page.click('#btn-fuel-hgv');
    check((await prices(page)).length === 2, `${tag} : « Piste PL seulement » → 2 stations`, (await prices(page)).join(' '));
    await page.click('#btn-fuel-hgv');
    // Coût du trajet au prix d'une station : 6,012 km × 32 L/100 × 2,019.
    await page.locator('#fuel-list .fuel-pick').nth(1).click();
    const cost = await page.textContent('#fuel-cost');
    check(/Coût du trajet à ce prix : ≈ 3,9 € \(≈ 2 L\)/.test(cost), `${tag} : coût du trajet`, cost);
    // ★ OK camion : gardée dans gabarit.data, filtre proposé.
    await page.locator('#fuel-list .fuel-star').nth(0).click();
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).fuelStations ?? []);
    check(saved.length === 1 && saved[0].id === 1002 && await page.isVisible('#btn-fuel-ok'), `${tag} : ★ OK camion gardée, filtre proposé`, JSON.stringify(saved));
    // Fermé puis rouvert : aucune nouvelle requête.
    await page.click('#btn-fuel-close');
    await page.click('#btn-fuel');
    await page.waitForTimeout(500);
    check(stats.fuel.length === 1 && (await prices(page)).length === 4, `${tag} : rouvert sans nouvelle requête`, String(stats.fuel.length));
    // Le véhicule roule : fermé, message.
    await park(page, line[0], 14);
    check(await page.isHidden('#fuel-panel') && /disponible à l'arrêt/i.test(await page.textContent('#message')), `${tag} : fermé dès que le véhicule roule`);
    // Guidage : en roulant grisé ; à l'arrêt, stations devant la position seulement.
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    for (let i = 1; i <= 3; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
    await page.click('#btn-nav-search');
    check(await page.getAttribute('#btn-nav-fuel', 'aria-disabled') === 'true', `${tag} guidage : « Carburant » grisé en roulant`);
    await page.click('#btn-nav-fuel', { force: true });
    await page.waitForTimeout(400);
    check(await page.isHidden('#fuel-panel') && /Disponible à l'arrêt/.test(await page.textContent('#nav-toast')), `${tag} guidage : en roulant → « Disponible à l'arrêt »`);
    await park(page, line[12], 0, 5);
    await page.click('#btn-nav-search');
    await page.click('#btn-nav-fuel');
    await page.waitForSelector('#fuel-list .fuel-row', { timeout: 10000 }).catch(() => {});
    check(JSON.stringify(await prices(page)) === JSON.stringify(['2,019 €/L', '2,149 €/L']), `${tag} guidage : stations devant seulement`, (await prices(page)).join(' '));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-carburant-guidage.png`) });
    for (let i = 13; i <= 15; i += 1) { await setGeo(page, { lon: line[i][0], lat: line[i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
    check(await page.isHidden('#fuel-panel'), `${tag} guidage : fermé dès que le véhicule roule`);
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(!spoken.some((t) => /carburant|gazole|station|prix/i.test(t)), `${tag} : rien dit à voix haute`, spoken.join(' | '));
    await stopGuidance(page);
    // Hors ligne (module déjà chargé) puis réponse refusée.
    await park(page, line[0], 0, 5);
    mode = 'off';
    await computeRoute(page); // nouvel itinéraire (nouvelle clé) : nouvelle requête
    await park(page, line[0], 0, 5);
    await page.click('#btn-fuel');
    await page.waitForTimeout(1500);
    check(/Pas de connexion : prix indisponibles\./.test(await page.textContent('#fuel-status')), `${tag} : réseau coupé → « Pas de connexion »`, await page.textContent('#fuel-status'));
    await page.click('#btn-fuel-close');
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Module refusé (hors ligne, jamais en cache) → message, jamais un bouton muet ; trajet hors de France → message.
  {
    const ch = JSON.parse(JSON.stringify(nav));
    ch.features[0].properties.extras = { ...(ch.features[0].properties.extras ?? {}), countryinfo: { values: [[0, line.length - 1, 193]], summary: [] } };
    let blockModule = true;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width: 412, height: 900, vehicle, overpass: () => ({ elements: [] }), directions: () => ch, fuel: () => stations,
    });
    await ctx.route(/\/src\/ui\/fuel\.js$/, (route) => (blockModule ? route.abort('internetdisconnected') : route.continue()));
    await computeRoute(page);
    await park(page, line[0], 0, 5);
    await page.click('#btn-fuel');
    await page.waitForTimeout(800);
    check(/Pas de connexion : prix indisponibles\./.test(await page.textContent('#message')) && await page.isHidden('#fuel-panel'),
      'module carburant refusé (hors ligne) → « Pas de connexion : prix indisponibles. »', await page.textContent('#message'));
    blockModule = false;
    await page.click('#btn-fuel');
    await page.waitForTimeout(800);
    check(await page.isVisible('#fuel-panel') && /France seulement/.test(await page.textContent('#fuel-status')) && stats.fuel.length === 0,
      'nouvel essai : module chargé ; trajet en Suisse → « France seulement », aucune requête', await page.textContent('#fuel-status'));
    check(errors.filter((e) => !/fuel\.js|dynamically imported/i.test(e)).length === 0, 'hors France : aucune erreur JavaScript', errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Phase 3a (v66) : mes signalements. GPS émulé sur `ors-directions-nav.json`, un signalement confirmé à ≈ 900 m.
 * 412×900 jour (voix activée : dit une fois), 900×412 nuit (voix par défaut : jamais dit), 1280×800 jour.
 * En roulant : « Signaler » = un appui, repère sans type, aucune fiche ni saisie ; repère touché → « Disponible à
 * l'arrêt ». À l'arrêt 3 s : fiche, type, confirmation, enregistré ; le véhicule roule → fiche fermée. Hors guidage :
 * Réglages › Mes signalements, boutons actifs à l'arrêt seulement (relevés GPS), grisés en roulant.
 */
async function reportsCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const segLen = (a, b) => Math.hypot((b[0] - a[0]) * 111320 * Math.cos((a[1] * Math.PI) / 180), (b[1] - a[1]) * 110540);
  let cum = 0; let idx = 0;
  while (idx < line.length - 1 && cum < 900) { cum += segLen(line[idx], line[idx + 1]); idx += 1; }
  const seeded = { id: 'seed1', lon: line[idx][0], lat: line[idx][1], heading: null, createdAt: '2026-11-20T08:00', type: 'low-bridge', note: '', confirmed: true, origin: 'mine' };
  const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).reports ?? []);
  for (const [width, height, theme, reportVoice] of [[412, 900, 'day', true], [900, 412, 'night', false], [1280, 800, 'day', false]]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, voice: true, overpass: () => ({ elements: [] }), directions: () => nav, reports: [seeded],
      settings: reportVoice ? { reportVoice: true } : null,
    });
    await computeRoute(page);
    check(await page.locator('.report-marker').count() === 1, `${tag} : repère du signalement sur la carte (préparation)`);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    await page.click('#btn-nav-start');
    await page.waitForSelector('#nav:not([hidden])');
    await drive(ctx, page, line, 90, 26);
    const rule = await page.textContent('#nav-rule');
    check(/Signalement à \d+ m : pont bas\. La signalisation fait foi\./.test(rule), `${tag} : encart à l'approche avec « La signalisation fait foi. »`, rule);
    const foot = await footOverlaps(page);
    check(foot.out.length === 0, `${tag} : rien ne se chevauche (bouton drapeau compris)`, foot.out.join(' ; '));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-signalement.png`) });
    const said = (await page.evaluate(() => window.__spoken ?? [])).filter((t) => /^Signalement/.test(t));
    check(reportVoice ? said.length === 1 && /La signalisation fait foi\./.test(said[0]) : said.length === 0,
      `${tag} : voix ${reportVoice ? 'une fois (réglage activé)' : 'jamais (réglage par défaut)'}`, said.join(' | '));
    // En roulant : un seul appui, aucun choix ni saisie.
    await page.click('#btn-nav-report');
    await page.waitForTimeout(300);
    let list = await stored(page);
    const mark = list.find((r) => r.id !== 'seed1');
    check(list.length === 2 && mark && mark.type === null && mark.confirmed === false && /Repère posé/.test(await page.textContent('#nav-toast')),
      `${tag} : « Signaler » en roulant → repère sans type, message`, JSON.stringify(mark));
    check(await page.isHidden('#report-panel') && await page.locator('#nav input:visible, #nav select:visible, #nav textarea:visible').count() === 0,
      `${tag} : aucune fiche ni champ en roulant`);
    await setGeo(page, { lon: mark.lon, lat: mark.lat, accuracy: 5, speed: 14, heading: 90 });
    await page.waitForTimeout(1000);
    await page.locator(`.report-marker[data-id="${mark.id}"]`).click({ force: true });
    await page.waitForTimeout(300);
    check(await page.isHidden('#report-panel') && /Disponible à l'arrêt/.test(await page.textContent('#nav-toast')), `${tag} : repère touché en roulant → « Disponible à l'arrêt »`);
    // À l'arrêt 3 s : fiche, type, confirmation.
    for (let i = 0; i < 5; i += 1) { await setGeo(page, { lon: mark.lon, lat: mark.lat, accuracy: 5, speed: 0 }); await page.waitForTimeout(1000); }
    await page.locator(`.report-marker[data-id="${mark.id}"]`).click({ force: true });
    await page.waitForSelector('#report-panel:not([hidden])', { timeout: 3000 }).catch(() => {});
    check(await page.isVisible('#report-panel') && await page.isEnabled('#report-types .btn[data-type="danger"]'), `${tag} : fiche à l'arrêt, types actifs`);
    await noHorizontalScroll(page, `${tag} fiche du signalement`);
    await page.click('#report-types .btn[data-type="danger"]');
    await page.check('#report-confirm');
    await page.click('#btn-report-save');
    list = await stored(page);
    const saved = list.find((r) => r.id === mark.id);
    check(saved?.type === 'danger' && saved.confirmed === true, `${tag} : type et confirmation enregistrés à l'arrêt`, JSON.stringify(saved));
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-signalement-fiche.png`) });
    for (let i = 1; i <= 3; i += 1) { await setGeo(page, { lon: line[idx + i][0], lat: line[idx + i][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(1000); }
    check(await page.isHidden('#report-panel'), `${tag} : fiche fermée dès que le véhicule roule`);
    await stopGuidance(page);
    // Hors guidage : Réglages › Mes signalements, à l'arrêt seulement.
    for (let i = 0; i < 2; i += 1) { await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 }); await page.waitForTimeout(500); }
    await openSettings(page);
    await page.waitForTimeout(6000);
    const n = await page.locator('#reports-list .reports-card-btn').count();
    check(n === 4 && await page.isEnabled('#reports-list .reports-card-btn >> nth=0'), `${tag} : Réglages › Mes signalements, 2 lignes, actives à l'arrêt`, String(n));
    for (let i = 0; i < 3; i += 1) { await setGeo(page, { lon: line[1][0], lat: line[1][1], accuracy: 5, speed: 14 }); await page.waitForTimeout(2000); }
    check(await page.isDisabled('#reports-list .reports-card-btn >> nth=0'), `${tag} : grisées en roulant (hors guidage)`);
    await noHorizontalScroll(page, `${tag} Réglages signalements`);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Phase 3b (v67) : mes lieux. 412×900 jour, 900×412 nuit, 1280×800 jour : Réglages › Mes lieux (phrase « données
 * personnelles »), arrivée choisie enregistrée en Dépôt, centre de la carte en Client ; champ vide → « Mes lieux » en
 * tête, aucun appel ; lieu touché → arrivée remplie ; gardé au rechargement ; jamais dans les recherches récentes en double.
 */
async function savedPlacesCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [1280, 800, 'day']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, stats } = await open(browser, base, { width, height, theme, overpass: () => ({ elements: [] }), directions: () => nav });
    await computeRoute(page);
    await openSettings(page);
    await page.waitForSelector('#places-card');
    check(/Données personnelles/.test(await page.textContent('#places-privacy')), `${tag} : phrase « données personnelles »`);
    await page.selectOption('#place-kind', 'depot');
    await page.fill('#place-name', 'Dépôt Test');
    await page.click('#btn-place-to');
    await page.selectOption('#place-kind', 'client');
    await page.fill('#place-name', 'Client Test');
    await page.click('#btn-place-center');
    const rowsN = await page.locator('#places-list li.restr-item').count();
    check(rowsN === 2, `${tag} : 2 lieux enregistrés (arrivée choisie, centre de la carte)`, await page.textContent('#places-status'));
    await noHorizontalScroll(page, `${tag} Réglages › Mes lieux`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-mes-lieux.png`) });
    await page.click('#dlg-settings [data-close]');
    const calls = stats.pelias;
    await page.fill('#to-input', '');
    await page.locator('#to-input').blur();
    await page.focus('#to-input');
    await page.waitForSelector('#to-list li.suggest-saved', { timeout: 3000 }).catch(() => {});
    const head = await page.textContent('#to-list .suggest-head');
    const saved = await page.locator('#to-list li.suggest-saved').count();
    const heights = await page.$$eval('#to-list li.suggest-saved', (n) => n.map((x) => x.getBoundingClientRect().height));
    check(/Mes lieux/.test(head) && saved === 2 && heights.every((h) => h >= 48) && stats.pelias === calls,
      `${tag} : champ vide → « Mes lieux » en tête, 2 lignes ≥ 48 px, aucun appel`, `${head} / ${saved} / ${heights}`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-mes-lieux-liste.png`) });
    await page.locator('#to-list li.suggest-saved').first().click();
    const value = await page.inputValue('#to-input');
    check(value.length > 0 && await page.isHidden('#to-list'), `${tag} : lieu touché → arrivée remplie`, value);
    await page.fill('#to-input', 'dep');
    await page.waitForTimeout(600);
    check(await page.locator('#to-list li.suggest-saved').count() === 1, `${tag} : « dep » → le dépôt seulement`);
    await page.reload();
    await page.waitForTimeout(800);
    const keptN = await page.evaluate(() => (JSON.parse(localStorage.getItem('gabarit.data')).places ?? []).length);
    check(keptN === 2, `${tag} : gardés au rechargement`, String(keptN));
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * Phase 3c (v68) : signalements pour un ami. 412×900 jour, 1280×800 nuit : fichier téléchargé = signalements confirmés
 * seulement, jour seulement, sans notes ni lieux ; import d'un fichier piégé (note HTML, champs inconnus, type inconnu) :
 * aperçu + confirmation (refus → rien), puis accepté → « importé, à vérifier », note en texte brut, aucun élément créé.
 * v69 : import à l'arrêt seulement (relevés GPS hors guidage) : bouton grisé en roulant (« Disponible à l'arrêt »),
 * actif à l'arrêt ; le camion repart avant « Importer » → « Import annulé : camion en mouvement. », rien de fusionné.
 * v87 : fichier .txt en text/plain ; partage simulé comme Chromium (canShare refuse application/json, accepte
 * text/plain) → navigator.share reçoit le .txt et le titre « Signalements Gabarit » ; sans partage → téléchargement du
 * même .txt + « Fichier téléchargé : joins-le à ton message. » ; import .txt, ancien .json, .txt invalide (rien ajouté).
 */
/**
 * v89 : partage du GPX. Navigateur simulé comme Chromium (listes de share_service_impl.cc : extension ET type ; .gpx,
 * application/gpx+xml refusés) → aucun appel à navigator.share, fichier .gpx téléchargé (contenu GPX, jamais .txt) et
 * « Fichier GPX téléchargé (dossier Téléchargements) : joins-le à ton message. » ; aide sous « Fichier GPX »,
 * « 🔗 Lien de l'itinéraire » en premier ; navigateur qui accepterait le GPX → feuille de partage avec le .gpx.
 * 412×900 jour, 1280×800 nuit, 360×760 jour.
 */
async function gpxShareCheck(browser, base) {
  const FALLBACK = 'Fichier GPX téléchargé (dossier Téléchargements) : joins-le à ton message.';
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night'], [360, 760, 'day']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors } = await open(browser, base, { width, height, theme });
    await computeRoute(page);
    await page.evaluate(() => {
      const ext = ['avif', 'bmp', 'css', 'csv', 'ehtml', 'flac', 'gif', 'htm', 'html', 'ico', 'jfif', 'jpeg', 'jpg', 'm4a', 'm4v',
        'mp3', 'mp4', 'mpeg', 'mpg', 'oga', 'ogg', 'ogm', 'ogv', 'opus', 'pdf', 'pjp', 'pjpeg', 'png', 'shtm', 'shtml', 'svg',
        'svgz', 'text', 'tif', 'tiff', 'txt', 'wav', 'weba', 'webm', 'webp', 'xbm'];
      const types = ['application/pdf', 'audio/flac', 'audio/mp3', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm',
        'audio/x-m4a', 'image/avif', 'image/bmp', 'image/gif', 'image/jpeg', 'image/png', 'image/svg+xml', 'image/tiff',
        'image/webp', 'image/x-icon', 'image/x-ms-bmp', 'image/x-xbitmap', 'text/comma-separated-values', 'text/css',
        'text/csv', 'text/html', 'text/plain', 'video/mp4', 'video/mpeg', 'video/ogg', 'video/webm'];
      window.__tried = [];
      window.__shared = null;
      window.__acceptGpx = false;
      navigator.canShare = (d) => (d.files ?? []).every((f) => {
        window.__tried.push(f.type);
        if (window.__acceptGpx && f.type === 'application/gpx+xml') return true;
        return ext.includes(f.name.split('.').pop().toLowerCase()) && types.includes(f.type);
      });
      navigator.share = async (d) => {
        const f = d.files?.[0];
        window.__shared = f ? { name: f.name, type: f.type, text: await f.text() } : { url: d.url };
      };
    });
    await page.click('#btn-share');
    const order = await page.evaluate(() => {
      const row = document.querySelector('#btn-share-gpx').parentElement;
      const hint = document.querySelector('#share-gpx-hint');
      const b = document.querySelector('#btn-share-gpx').getBoundingClientRect();
      const h = hint.getBoundingClientRect();
      return { first: row.firstElementChild.id, text: hint.textContent, below: h.top >= b.bottom - 1, visible: h.height > 0,
        plain: hint.children.length === 0 };
    });
    check(order.first === 'btn-share-route' && order.text === 'Pour envoyer l\'itinéraire dans un message, le lien est le plus simple.'
      && order.below && order.visible && order.plain, `${tag} : aide sous « Fichier GPX », lien en premier`, JSON.stringify(order));
    await noHorizontalScroll(page, `${tag} Partager`);
    const askStart = await page.isVisible('#share-include-start-row');
    // Chromium refuse le .gpx : téléchargement, aucun partage.
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }).catch(() => null), page.click('#btn-share-gpx')]);
    const text = dl ? readFileSync(await dl.path(), 'utf8') : '';
    const st = await page.evaluate(() => ({ shared: window.__shared, tried: window.__tried }));
    check(!!dl && /^gabarit-[a-z0-9-]+\.gpx$/.test(dl.suggestedFilename()) && text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1"')
      && /<trkpt /.test(text) && st.shared === null && st.tried.length === 1 && st.tried[0] === 'application/gpx+xml',
    `${tag} : .gpx refusé → fichier .gpx téléchargé, aucun partage, type GPX essayé une fois`, `${dl?.suggestedFilename()} ${JSON.stringify(st)}`);
    check(await page.textContent('#share-status') === FALLBACK, `${tag} : texte de repli du GPX`, await page.textContent('#share-status'));
    check(!/apiKey|api_key|vehicle|height|weight/i.test(text), `${tag} : ni clé ni profil dans le GPX`);
    if (askStart) check(!/<name>Point de départ</.test(text), `${tag} : départ « Ma position » non partagé (case décochée)`);
    // Lien : partage Android inchangé.
    await page.click('#btn-share-route');
    await page.waitForTimeout(200);
    const linkShared = await page.evaluate(() => window.__shared);
    check(/#v=1&/.test(linkShared?.url ?? ''), `${tag} : lien partagé par la feuille de partage`, JSON.stringify(linkShared));
    // Navigateur qui accepterait le GPX : feuille de partage avec le .gpx, aucun téléchargement.
    await page.evaluate(() => { window.__acceptGpx = true; window.__shared = null; });
    const [noDl] = await Promise.all([page.waitForEvent('download', { timeout: 1500 }).catch(() => null), page.click('#btn-share-gpx')]);
    const shared = await page.evaluate(() => window.__shared);
    check(!noDl && /\.gpx$/.test(shared?.name ?? '') && shared.type === 'application/gpx+xml'
      && shared.text.replace(/<time>[^<]*<\/time>/, '') === text.replace(/<time>[^<]*<\/time>/, '')
      && await page.textContent('#share-status') === '', `${tag} : GPX accepté → partagé tel quel (.gpx, même contenu)`, JSON.stringify(shared)?.slice(0, 160));
    // Sans partage du tout : téléchargement, même texte.
    await page.evaluate(() => { navigator.share = undefined; });
    const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }).catch(() => null), page.click('#btn-share-gpx')]);
    check(!!dl2 && await page.textContent('#share-status') === FALLBACK, `${tag} : sans partage → téléchargement, même texte`);
    await page.screenshot({ path: join(SHOTS, `partage-${width}-${theme}.png`) });
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

async function reportsShareCheck(browser, base) {
  const reports = [
    { id: 'm1', lon: 5.5, lat: 47.25, heading: 90, createdAt: '2026-11-20T08:15', type: 'low-bridge', note: 'note privée', confirmed: true, origin: 'mine' },
    { id: 'm2', lon: 5.6, lat: 47.25, heading: null, createdAt: '2026-11-21T09:00', type: null, note: '', confirmed: false, origin: 'mine' },
  ];
  const places = [{ id: 'p1', kind: 'home', name: 'Maison Test', label: '1 rue Exemple', lon: 5.9, lat: 47.9 }];
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors } = await open(browser, base, { width, height, theme, reports, settings: null });
    await page.evaluate((pl) => { const d = JSON.parse(localStorage.getItem('gabarit.data')); d.places = pl; localStorage.setItem('gabarit.data', JSON.stringify(d)); }, places);
    await page.reload();
    await page.waitForTimeout(800);
    // v87 : partage simulé comme Chromium : application/json refusé, text/plain accepté.
    await page.evaluate(() => {
      window.__shared = null;
      navigator.canShare = (d) => Array.isArray(d?.files) && d.files.every((x) => x.type === 'text/plain' && /\.txt$/.test(x.name));
      navigator.share = async (d) => { const fl = d.files[0]; window.__shared = { name: fl.name, type: fl.type, title: d.title, text: await fl.text() }; };
    });
    await openSettings(page);
    await page.waitForSelector('#reports-card');
    check(await page.textContent('#btn-reports-share') === 'Partager mes signalements'
      && (await page.textContent('#sec-reports-body')).includes('Ton ami l\'ouvre avec Importer le fichier d\'un ami… dans Réglages de Gabarit.')
      && await page.getAttribute('#reports-import-file', 'accept') === '.txt,.json,text/plain,application/json',
    `${tag} : bouton « Partager mes signalements », aide pour l'ami, import .txt et .json`);
    const [noDl] = await Promise.all([page.waitForEvent('download', { timeout: 1500 }).catch(() => null), page.click('#btn-reports-share')]);
    const shared = await page.evaluate(() => window.__shared);
    check(!noDl && /^gabarit-signalements-\d{4}-\d\d-\d\d\.txt$/.test(shared?.name ?? '') && shared.type === 'text/plain'
      && shared.title === 'Signalements Gabarit', `${tag} : feuille de partage avec le .txt text/plain, aucun téléchargement`, JSON.stringify(shared)?.slice(0, 200));
    // Sans partage de fichier : téléchargement du même .txt.
    await page.evaluate(() => { navigator.share = undefined; });
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }).catch(() => null), page.click('#btn-reports-share')]);
    let text = '';
    if (dl) text = await (await import('node:fs/promises')).readFile(await dl.path(), 'utf8');
    const f = text ? JSON.parse(text) : null;
    check(f?.kind === 'gabarit-reports' && f.version === 1 && f.reports.length === 1 && f.reports[0].createdAt === '2026-11-20'
      && !/note privée|Maison|Exemple|orsKey|m1|08:15/.test(text), `${tag} : fichier = 1 signalement confirmé, jour seulement, sans note ni lieu`, text.slice(0, 200));
    check(/\.txt$/.test(dl?.suggestedFilename() ?? '') && text === shared?.text
      && await page.textContent('#reports-share-status') === 'Fichier téléchargé : joins-le à ton message.',
    `${tag} : repli = même .txt téléchargé, « Fichier téléchargé : joins-le à ton message. »`, dl?.suggestedFilename());
    const piege = JSON.stringify({ kind: 'gabarit-reports', version: 1, reports: [
      { type: 'danger', lat: 47.1, lon: 5.1, createdAt: '2026-11-01', note: '<img src=x id=piege onerror="window.__pwn=1">', confirmed: true, origin: 'mine', extra: 1 },
      { type: 'control', lat: 47.2, lon: 5.2, createdAt: '2026-11-02' },
      { type: 'inconnu', lat: 47.3, lon: 5.3, createdAt: '2026-11-03' },
      { type: 'low-bridge', lat: 47.25, lon: 5.50001, createdAt: '2026-11-03' },
    ] });
    const file = { name: 'ami.txt', mimeType: 'text/plain', buffer: Buffer.from(piege) };
    const count = () => page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).reports.length);
    const geo = async (speed, n) => { for (let i = 0; i < n; i += 1) { await setGeo(page, { lon: 5.4, lat: 47.2, accuracy: 5, speed }); await page.waitForTimeout(1000); } };
    // v69 : en roulant, bouton grisé.
    await geo(20, 3);
    check(await page.isDisabled('#reports-import-file') && await page.getAttribute('#btn-reports-import', 'aria-disabled') === 'true'
      && /Disponible à l'arrêt/.test(await page.textContent('#reports-import-hint')) && await page.isVisible('#reports-import-hint'),
    `${tag} : « Importer le fichier d'un ami… » grisé en roulant, « Disponible à l'arrêt »`);
    await page.click('#btn-reports-import', { force: true });
    check(/Disponible à l'arrêt/.test(await page.textContent('#reports-share-status')), `${tag} : touché en roulant → « Disponible à l'arrêt »`);
    // À l'arrêt (≥ 3 s) : actif.
    await geo(0, 6);
    check(await page.isEnabled('#reports-import-file') && await page.getAttribute('#btn-reports-import', 'aria-disabled') === 'false'
      && await page.isHidden('#reports-import-hint'), `${tag} : actif à l'arrêt`);
    // v87 : .txt invalide → message clair, rien ajouté.
    await page.setInputFiles('#reports-import-file', { name: 'mauvais.txt', mimeType: 'text/plain', buffer: Buffer.from('Salut, regarde ça') });
    await page.waitForTimeout(300);
    check(/pas un fichier de signalements Gabarit.*Rien n'a été ajouté/.test(await page.textContent('#reports-share-status'))
      && await page.isHidden('#reports-import-preview') && await count() === 2, `${tag} : .txt invalide → message clair, rien ajouté`);
    // Ancien .json (v68) : toujours lu (aperçu), puis annulé.
    await page.setInputFiles('#reports-import-file', { name: 'ancien.json', mimeType: 'application/json', buffer: Buffer.from(piege) });
    await page.waitForSelector('#reports-import-preview:not([hidden])', { timeout: 3000 }).catch(() => {});
    check(/^2 signalements à importer/.test(await page.textContent('#reports-import-text')), `${tag} : ancien .json accepté`);
    await page.click('#btn-reports-import-cancel');
    await page.setInputFiles('#reports-import-file', file);
    await page.waitForSelector('#reports-import-preview:not([hidden])', { timeout: 3000 }).catch(() => {});
    const asked = await page.textContent('#reports-import-text');
    await page.click('#btn-reports-import-cancel');
    const afterRefuse = await count();
    check(/^2 signalements à importer \(1 déjà présent\)/.test(asked) && afterRefuse === 2, `${tag} : aperçu « 2 signalements à importer », refus → rien`, asked);
    // Le camion repart avant « Importer » → rien de fusionné.
    await page.setInputFiles('#reports-import-file', file);
    await page.waitForSelector('#reports-import-preview:not([hidden])', { timeout: 3000 }).catch(() => {});
    await geo(20, 3);
    await page.click('#btn-reports-import-ok');
    await page.waitForTimeout(300);
    check(await page.textContent('#reports-share-status') === 'Import annulé : camion en mouvement.' && await count() === 2
      && await page.isHidden('#reports-import-preview'), `${tag} : camion reparti avant « Importer » → import annulé, rien de changé`);
    await geo(0, 6);
    await page.setInputFiles('#reports-import-file', file);
    await page.waitForSelector('#reports-import-preview:not([hidden])', { timeout: 3000 }).catch(() => {});
    await page.click('#btn-reports-import-ok');
    await page.waitForTimeout(500);
    const list = await page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')).reports);
    const imp = list.filter((r) => r.origin === 'imported');
    check(list.length === 4 && imp.length === 2 && imp.every((r) => r.confirmed === false && !('extra' in r)), `${tag} : 2 importés, jamais confirmés, champs connus seulement`, JSON.stringify(imp));
    const shown = await page.textContent('#reports-list');
    check(/importé, à vérifier/.test(shown) && shown.includes('<img src=x') && await page.locator('#piege').count() === 0
      && await page.evaluate(() => window.__pwn === undefined), `${tag} : note reçue affichée en texte brut, aucun élément créé`);
    await noHorizontalScroll(page, `${tag} Réglages signalements (ami)`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-signalements-ami.png`) });
    await page.click('#dlg-settings [data-close]');
    check(await page.locator('.report-marker').count() === 4, `${tag} : 4 repères sur la carte`);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * PR 3b : copie des points sensibles simulée (nom → JSON) : une interdiction lue par arrêté (> 7,5 t), une hauteur basse
 * de 3,5 m et un tunnel sans hauteur posés sur le tracé de ors-directions-nav.json, par les fonctions de l'outil.
 */
function sensitiveCopyFiles() {
  const nav = fixture('ors-directions-nav.json').features[0].geometry.coordinates;
  const at = (k) => [(nav[k][0] + nav[k + 1][0]) / 2, (nav[k][1] + nav[k + 1][1]) / 2];
  const sections = [{ id: 'test-75', refs: [], nature: 'poids', valeur: 7.5, texte: 'Route de test : marchandises > 7,5 t interdits',
    arrete: 'arrêté de test du 01/01/2026', source: 'test', lu: 'arrêté' }];
  const card = (type, k, extra = {}) => ({ way: 7000 + k, type, ref: '', point: at(k), etiquettesActuelles: { highway: 'primary' }, ...extra });
  const cards = [
    card('interdiction PL absente (test-75)', 3, { section: 'test-75' }),
    card('hauteur basse connue', 10, { etiquettesActuelles: { highway: 'primary', maxheight: '3.5' } }),
    card('tunnel sans hauteur', 20),
  ];
  const axesIndex = JSON.parse(readFileSync(join(ROOT, 'data', 'axes-osm', 'index.json'), 'utf8'));
  const res = buildSensitivePoints(cards, sections, { lines: [{ refs: [], coords: nav }] }, { updated: '2026-11-24', grid: axesIndex.grid });
  return new Map([['index.json', res.index], ...[...res.tiles].map(([k, t]) => [`${k}.json`, t])]);
}

/**
 * PR 3b : points sensibles avant départ (fixture posée sur ors-directions-nav.json). Résumé sur la fiche, lignes « à
 * vérifier » avec la source, repères « ! » à l'arrêt ; fourgon de 3,5 t : pas d'interdiction 7,5 t ; guidage : aucun
 * repère, rien à l'écran ni à voix haute ; copie absente → « données non chargées ».
 */
async function sensitiveCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, directions: () => nav, overpass: () => ({ elements: [] }), sensitiveCopy: 'fixture',
    });
    await computeRoute(page);
    await page.waitForFunction(() => /Point sensible/.test(document.querySelector('#route-notes')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
    const notes = await page.$$eval('#route-notes .trip-info .rules-notes > li', (n) => n.map((li) => ({ text: li.textContent, sev: li.dataset.sev })));
    const texts = notes.map((n) => n.text);
    // v81 : le point « interdiction » (km 1) de la section est remplacé par la ligne de l'interdiction (route-bans.js) :
    // restent 2 lignes « Point sensible » (hauteur basse km 3, tunnel sans hauteur km 4) et 1 ligne d'interdiction.
    const sens = texts.filter((t) => t.startsWith('Point sensible'));
    check(sens.length === 2 && sens.some((t) => /^Point sensible \(km 3\) : hauteur limitée/.test(t)) && sens.some((t) => /^Point sensible \(km 4\) : tunnel sans hauteur/.test(t)),
      `${tag} : 2 points sensibles dans la fiche (hauteur, tunnel)`, texts.join(' | '));
    check(!texts.some((t) => /^Point sensible \(km 1\)/.test(t)), `${tag} : point « interdiction » remplacé par la ligne d'interdiction (v81)`);
    check(sens.every((t) => /à vérifier/.test(t) && /La signalisation fait foi\./.test(t) && /OpenStreetMap way\/\d+, audit Gabarit du 24\/11\/2026/.test(t)),
      `${tag} : « à vérifier », « La signalisation fait foi. », source`);
    const ban = notes.filter((n) => /^Route de test : interdite aux transports de marchandises de plus de 7,5 t/.test(n.text));
    check(ban.length === 1 && /· km 1 ·/.test(ban[0].text) && /À vérifier\./.test(ban[0].text) && /La signalisation fait foi\./.test(ban[0].text),
      `${tag} : une ligne d'interdiction (section, km 1), « À vérifier », « La signalisation fait foi. »`, ban.map((n) => n.text).join(' | '));
    check(ban.length === 1 && /Source : arrêté de test du 01\/01\/2026/.test(ban[0].text), `${tag} : arrêté cité`);
    check(ban.length === 1 && ban[0].sev === 'ban', `${tag} : ligne d'interdiction au niveau « interdit » (v84)`, ban[0]?.sev);
    check(/3 points sensibles à vérifier/.test(await page.textContent('.route-card[aria-checked="true"]')), `${tag} : résumé sur la fiche`);
    check(await page.locator('.sensitive-marker').count() === 3, `${tag} : 3 repères « ! » à l'arrêt`, String(await page.locator('.sensitive-marker').count()));
    check((stats.sensitive ?? []).includes('index.json'), `${tag} : copie data/points-sensibles/ lue`);
    await openTripInfo(page);
    await page.locator('.route-diag summary').click();
    await page.waitForTimeout(400);
    check(/Points sensibles : 3 \(interdictions 1/.test(await page.textContent('.route-diag-text')), `${tag} : ligne technique du diagnostic`);
    await noHorizontalScroll(page, `${tag} sensibles`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-sensibles.png`) });
    // v78 : section de test (> 7,5 t, semi 44 t) = interdiction connue : fiche rouge, confirmation avant le départ.
    check(await page.locator('.route-card.banned').count() === 1, `${tag} : interdiction connue : fiche en rouge (v78)`);
    if (width === 412) {
      await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      check(await page.locator('#start-confirm:not([hidden])').count() === 1, `${tag} : confirmation avant le départ (v78)`);
      await page.click('#btn-start-anyway');
      await page.waitForSelector('#nav:not([hidden])');
      await page.waitForTimeout(1200);
      check(await page.locator('.sensitive-marker').count() === 0, `${tag} : aucun repère pendant le guidage`);
      check(!/sensible/i.test(await page.textContent('#nav')), `${tag} : rien dans l'écran de guidage`);
      await drive(ctx, page, line, 50, 40);
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((t) => /sensible|tunnel|hauteur/i.test(t)), `${tag} : rien dit`, spoken.join(' | '));
    }
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Fourgon de 3,5 t : pas concerné par > 7,5 t, la hauteur de 3,5 m (fourgon de 2,8 m) non plus.
  const van = await open(browser, base, {
    width: 412, height: 900, directions: () => nav, overpass: () => ({ elements: [] }), sensitiveCopy: 'fixture',
    vehicle: { id: 'v1', name: 'Fourgon', height: 2.8, width: 2.2, length: 6, weight: 3.5, axleload: 2, maxSpeed: 90 },
  });
  await computeRoute(van.page);
  await van.page.waitForTimeout(1500);
  const vanNotes = await van.page.textContent('#route-notes');
  check(!/7,5 t interdits/.test(vanNotes) && /tunnel sans hauteur/.test(vanNotes), 'fourgon : pas d\'interdiction 7,5 t, tunnel gardé');
  await van.ctx.close();
  // Copie absente.
  const none = await open(browser, base, { width: 412, height: 900, directions: () => nav, overpass: () => ({ elements: [] }), sensitiveCopy: null });
  await computeRoute(none.page);
  await none.page.waitForTimeout(1500);
  check(/Points sensibles : données non chargées/.test(await none.page.textContent('#route-notes')), 'copie absente : « données non chargées »');
  check(none.errors.length === 0, 'copie absente : aucune erreur JavaScript', none.errors.join(' | '));
  await none.ctx.close();
}

/** v94 : état de la pastille de la rue : écusson, texte, texte entier visible (ni « … » ni ligne coupée), lignes. */
async function roadPillState(page) {
  return page.evaluate(() => {
    const road = document.querySelector('#nav-road');
    if (!road || road.hidden || !road.getClientRects().length) return { visible: false };
    const badge = road.querySelector('.nav-badge');
    const text = road.querySelector('.nav-road-text');
    const r = road.getBoundingClientRect();
    const lh = parseFloat(getComputedStyle(text ?? road).lineHeight) || parseFloat(getComputedStyle(road).fontSize) * 1.25;
    const textBox = text?.getBoundingClientRect();
    return {
      visible: true,
      badge: badge ? badge.textContent.replace(/\u00a0/g, ' ') : null,
      text: text ? text.textContent.replace(/\u00a0/g, ' ') : null,
      whole: !text || (text.scrollWidth <= text.clientWidth + 1 && text.scrollHeight <= text.clientHeight + 1),
      lines: textBox ? Math.round(textBox.height / lh) : 0,
      width: Math.round(r.width), maxWidth: road.style.maxWidth,
    };
  });
}

/**
 * v94 : écusson de la route sous le camion et pastille lisible (retour terrain du 03/12/2026). Réponses ORS SIMULÉES
 * (tools/make-fixture-road-pill.mjs : tracé = voies de la copie OSM, étapes inventées) ; copie des axes servie depuis
 * tests/fixtures/axes-osm-<cas>/. Filtre facultatif : node tools/ui-check.mjs pastille 412x900 (ou « nuit »).
 */
async function roadPillCheck(browser, base) {
  const only = process.argv[3];
  const runs = [[412, 900, 'day'], [412, 900, 'night'], [900, 412, 'night'], [760, 360, 'day'], [800, 1280, 'day'], [1280, 800, 'night']];
  const rcea = fixture('ors-simule-rcea.json');
  const a31 = fixture('ors-simule-a31-a6.json');
  const rLine = rcea.features[0].geometry.coordinates;
  const aLine = a31.features[0].geometry.coordinates;
  const south = aLine.findIndex((c) => c[1] < 46.98); // A6 seule (l'A31 s'arrête vers 47,02° N, copie OSM)
  for (const [width, height, theme] of runs) {
    if (only && only !== `${width}x${height}` && only !== (theme === 'night' ? 'nuit' : 'jour')) continue;
    const tag = `${width}×${height} ${theme === 'night' ? 'nuit' : 'jour'}`;
    // RCEA : nom d'étape long sans numéro ; la copie donne N80.
    {
      const { page, ctx, errors } = await open(browser, base, {
        width, height, theme, voice: true, directions: () => rcea, overpass: () => ({ elements: [] }), axesCopy: 'rcea', start: rLine[0],
      });
      await computeRoute(page);
      await setGeo(page, { lon: rLine[0][0], lat: rLine[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await drive(ctx, page, rLine.slice(2), 80, 5);
      const pill = await roadPillState(page);
      check(pill.visible && pill.badge === 'N 80', `${tag} RCEA : écusson « N 80 » retrouvé par la géométrie`, JSON.stringify(pill));
      check(pill.visible && pill.whole && !(pill.text && pill.text.length <= 4), `${tag} RCEA : nom entier (abrégé ou 2 lignes), jamais « Rou… »`, JSON.stringify(pill));
      check(pill.lines <= 2, `${tag} RCEA : 2 lignes au plus`, JSON.stringify(pill));
      const foot = await footOverlaps(page);
      check(foot.out.length === 0, `${tag} RCEA : pastille hors du compteur et du panneau du bas`, foot.out.join(' ; '));
      await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-pastille-rcea.png`) });
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((t) => /N.?80/.test(t)), `${tag} RCEA : écusson jamais dit`, spoken.join(' | '));
      check(errors.length === 0, `${tag} RCEA : aucune erreur JavaScript`, errors.join(' | '));
      await ctx.close();
    }
    // A31 → A6 : étape « A 31 » sur tout le trajet ; au sud de Beaune la copie dit A6.
    for (const copy of ['a31-a6', null]) {
      if (copy === null && width !== 412) continue; // copie absente : une taille suffit (comportement v93)
      const label = `${tag} A31 → A6${copy ? '' : ' (copie absente)'}`;
      const { page, ctx, errors } = await open(browser, base, {
        width, height, theme, voice: true, directions: () => a31, overpass: () => ({ elements: [] }), axesCopy: copy, start: aLine[0],
      });
      await computeRoute(page);
      await setGeo(page, { lon: aLine[0][0], lat: aLine[0][1], accuracy: 5, speed: 0 });
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await drive(ctx, page, aLine.slice(1), 90, 3);
      const north = await roadPillState(page);
      check(north.visible && north.badge === 'A 31', `${label} : sur l'A31, écusson « A 31 »`, JSON.stringify(north));
      await drive(ctx, page, aLine.slice(south), 90, 4);
      const after = await roadPillState(page);
      if (copy) check(after.visible && after.badge === 'A 6', `${label} : au sud de Beaune, écusson « A 6 » (plus « A 31 »)`, JSON.stringify(after));
      else check(after.visible && after.badge === 'A 31', `${label} : sans copie, étape ORS comme en v93 (faux « A 31 » possible)`, JSON.stringify(after));
      await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-pastille-a31-a6${copy ? '' : '-sans-copie'}.png`) });
      const spoken = await page.evaluate(() => window.__spoken ?? []);
      check(!spoken.some((t) => /\bA.?6\b/.test(t)), `${label} : rien de nouveau dit`, spoken.join(' | '));
      check(errors.length === 0, `${label} : aucune erreur JavaScript`, errors.join(' | '));
      await ctx.close();
    }
  }
}

/**
 * PR 3a : repli par la géométrie (data/axes-osm/). Reconstitution Joigny → Gonfreville-l'Orcher (diagnostic v70 : A12
 * et A13 dans des étapes sans nom), samedi 8 h 30 : ligne week-end Île-de-France avec « à vérifier » seulement quand la copie est lue ; ordre des
 * fiches inchangé ; diagnostic (deux lignes de classes, ligne technique) ; « Copier la réponse ORS » grisé en roulant,
 * actif à l'arrêt ; copie absente → « données non chargées » ; rien dit.
 */
async function axesFallbackCheck(browser, base) {
  const json = fixture('ors-directions-joigny-gonfreville.json');
  const line = json.features[0].geometry.coordinates;
  const saturday = new Date(2026, 10, 28, 8, 30).getTime();
  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [1280, 800, 'day']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, directions: () => json, overpass: () => ({ elements: [] }), axesCopy: 'fixture',
      now: saturday, start: line[0],
    });
    await computeRoute(page);
    await page.waitForFunction(() => /Île-de-France/.test(document.querySelector('#route-notes')?.textContent ?? ''), null, { timeout: 15000 }).catch(() => {});
    const notes = await page.$$eval('.rules-notes li', (n) => n.map((li) => li.textContent));
    const idf = notes.filter((t) => /Interdiction PL Île-de-France/.test(t));
    check(idf.length === 1 && /Numéro de route retrouvé par la géométrie \(OpenStreetMap\) : à vérifier\./.test(idf[0]),
      `${tag} : week-end Île-de-France sur l'A13 retrouvée, « à vérifier »`, notes.join(' | '));
    check((stats.axes ?? []).includes('index.json') && (stats.axes ?? []).includes('2_48.json'), `${tag} : copie data/axes-osm/ lue`, (stats.axes ?? []).join(','));
    await page.waitForFunction(() => /géométrie : à vérifier/.test(document.querySelector('.route-card[aria-checked="true"]')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
    check(/Autoroute et nationale : \d+ % \(numéros retrouvés par la géométrie : à vérifier\)/.test(await page.textContent('.route-card[aria-checked="true"]')),
      `${tag} : ligne « Autoroute et nationale » mise à jour avec le repli`, await page.textContent('.route-card[aria-checked="true"]'));
    await openTripInfo(page);
    await page.locator('.route-diag summary').click();
    await page.waitForFunction(() => /Repli par la géométrie/.test(document.querySelector('.route-diag-text')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
    const diag = await page.textContent('.route-diag-text');
    check(/Avec le repli par la géométrie \(à vérifier, choix du Recommandé inchangé\)/.test(diag) && /km retrouvés sur [\d,]+ km sans nom ni référence/.test(diag),
      `${tag} : diagnostic, km retrouvés`, (diag.match(/Repli[^\n]*/) ?? [''])[0]);
    // En roulant : bouton grisé ; à l'arrêt (3 s) : actif, copie dans le presse-papiers.
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 15 });
    await page.waitForTimeout(800);
    const raw = page.locator('.btn-diag-raw');
    check(await raw.count() === 1 && await raw.isDisabled(), `${tag} : « Copier la réponse ORS » grisé en roulant`);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    const enabled = await page.waitForSelector('.btn-diag-raw:not([disabled])', { state: 'attached', timeout: 20000 }).then(() => true).catch(() => false);
    check(enabled, `${tag} : « Copier la réponse ORS » actif à l'arrêt`);
    check(await page.locator('.route-diag').getAttribute('open') !== null, `${tag} : diagnostic resté ouvert après le passage à l'arrêt`);
    const rawNow = page.locator('.btn-diag-raw');
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    await rawNow.click();
    await page.waitForTimeout(300);
    const copied = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
    check(/"FeatureCollection"/.test(copied) && !/cle-factice-de-test/.test(copied), `${tag} : réponse ORS copiée, sans clé`, copied.slice(0, 80));
    await noHorizontalScroll(page, `${tag} repli`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-repli.png`) });
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(!spoken.some((t) => /Île-de-France|géométrie/i.test(t)), `${tag} : rien dit`, spoken.join(' | '));
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Copie absente : pas de ligne Île-de-France, ligne technique « données non chargées ».
  const none = await open(browser, base, {
    width: 412, height: 900, directions: () => json, overpass: () => ({ elements: [] }), axesCopy: null, now: saturday, start: line[0],
  });
  await computeRoute(none.page);
  await none.page.waitForTimeout(1500);
  check(!/Île-de-France/.test(await none.page.textContent('#route-notes')), 'copie absente : aucune ligne Île-de-France devinée');
  check(/Autoroute et nationale : inconnue/.test(await none.page.textContent('.route-card[aria-checked="true"]')), 'copie absente : part A/N inconnue, comme avant');
  await openTripInfo(none.page);
    await none.page.locator('.route-diag summary').click();
  await none.page.waitForTimeout(500);
  check(/Repli par la géométrie \(axes OSM\) : données non chargées/.test(await none.page.textContent('.route-diag-text')), 'copie absente : « données non chargées »');
  check(none.errors.length === 0, 'copie absente : aucune erreur JavaScript', none.errors.join(' | '));
  await none.ctx.close();
}

/**
 * v77 : réponse ORS simulée du contournement par la rocade Est (jamais une vraie réponse) : tracé de la vraie fixture
 * Mâcon → Valence au nord de 46,0° N, puis les trois points de passage reçus, puis la fixture au sud de 45,5° N ;
 * une étape par tronçon, sans extras. Sert à vérifier l'affichage, pas le tracé réel d'ORS.
 */
function simulatedRocade(body) {
  const direct = fixture('ors-directions-macon-valence.json');
  const f = direct.features[0];
  const c = f.geometry.coordinates;
  const north = c.filter((p) => p[1] >= 46.0);
  const south = c.filter((p) => p[1] < 45.5);
  const via = (body.coordinates ?? []).slice(1, -1);
  const coords = [...north, ...via, ...south];
  const wp = [0, ...via.map((_, i) => north.length + i), coords.length - 1];
  const segments = wp.slice(1).map((b, i) => ({
    distance: 50000, duration: 2500,
    steps: [{ distance: 50000, duration: 2500, type: 0, instruction: 'Continuer', name: 'A 46', way_points: [wp[i], b] },
      { distance: 0, duration: 0, type: 10, instruction: 'Arrivée', name: '-', way_points: [b, b] }],
  }));
  return {
    ...direct,
    features: [{ ...f, geometry: { ...f.geometry, coordinates: coords },
      properties: { segments, extras: {}, summary: { distance: f.properties.summary.distance + 31000, duration: f.properties.summary.duration + 1500 }, way_points: wp } }],
  };
}

/**
 * v77 : contournement automatique de Lyon (vraie fixture Mâcon → Valence, copies data/ du dépôt, rocade simulée) :
 * ligne « Calcul du contournement de Lyon… » et « Démarrer » grisé pendant la requête, puis rocade « Recommandé »
 * seule ; échec (ORS 500) : fiche rouge, bouton manuel, confirmation avant le départ, rien dit en guidage ; réglage
 * désactivé : comportement v76 ; 3,5 t : rien.
 */
async function lyonAutoCheck(browser, base) {
  const direct = fixture('ors-directions-macon-valence.json');
  const line = direct.features[0].geometry.coordinates;
  const valence = () => {
    const j = fixture('pelias-autocomplete.json');
    return { ...j, features: j.features.map((ft) => ({ ...ft, geometry: { ...ft.geometry, coordinates: [4.9, 44.93] } })) };
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const run = async ({ width, height, theme = 'day', fail = false, settings = null, vehicle = null }) => {
    const via = [];
    const o = await open(browser, base, {
      width, height, theme, voice: true, start: line[0], pelias: valence, overpass: () => ({ elements: [] }), settings, vehicle,
      directions: async (body) => {
        if ((body.coordinates ?? []).length > 2) {
          via.push(body);
          await wait(1500);
          return fail ? { __status: 500, error: { code: 2099, message: 'erreur simulée' } } : simulatedRocade(body);
        }
        return direct;
      },
    });
    return { ...o, via };
  };
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, via } = await run({ width, height, theme });
    await computeRoute(page);
    const sawPending = await page.waitForFunction(() => /Calcul du contournement de Lyon/.test(document.querySelector('#summary')?.textContent ?? ''), null, { timeout: 10000 }).then(() => true).catch(() => false);
    check(sawPending, `${tag} : « Calcul du contournement de Lyon… » pendant la requête`);
    check(sawPending && await page.locator('#btn-nav-start').isDisabled(), `${tag} : « Démarrer » grisé pendant le calcul`);
    const done = await page.waitForFunction(() => /Contournement de Lyon appliqué/.test(document.querySelector('#summary')?.textContent ?? ''), null, { timeout: 15000 }).then(() => true).catch(() => false);
    check(done, `${tag} : contournement appliqué`);
    const cards = await page.$$eval('.route-card', (n) => n.map((c) => c.textContent));
    check(cards.length === 1 && /^Recommandé \(aussi : Rocade Est\)/.test(cards[0]), `${tag} : rocade seule, « Recommandé »`, cards.join(' | '));
    check(/Allonge de \d+ km \/ [^.]+ par rapport au trajet direct\./.test(cards[0] ?? ''), `${tag} : ligne « Allonge de X km / Y min »`, cards[0]);
    check(/À vérifier\. La signalisation fait foi\. Sources : Bison Futé/.test(cards[0] ?? ''), `${tag} : « à vérifier », sources`);
    check(via.length === 1 && !via[0].alternative_routes && !via[0].options?.avoid_polygons, `${tag} : une requête avec points de passage, sans alternative_routes ni polygone`, String(via.length));
    check(!(await page.locator('#btn-nav-start').isDisabled()), `${tag} : « Démarrer » actif après`);
    check(await page.locator('.route-card.banned').count() === 0, `${tag} : aucune fiche rouge`);
    await noHorizontalScroll(page, `${tag} lyon`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-lyon-auto.png`) });
    await page.waitForTimeout(1000);
    check(via.length === 1, `${tag} : pas de 2e requête après de nouveaux dessins`, String(via.length));
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  // Échec d'ORS : trajet direct gardé une fois, en rouge ; bouton manuel ; confirmation avant le départ.
  {
    const { page, ctx, errors, via } = await run({ width: 412, height: 900, fail: true });
    await computeRoute(page);
    const red = await page.waitForSelector('.route-card.banned', { timeout: 15000 }).then(() => true).catch(() => false);
    check(red, 'échec : fiche en rouge');
    const cards = await page.$$eval('.route-card', (n) => n.map((c) => c.textContent));
    check(cards.length === 1 && /interdites aux plus de 7,5 t en transit, sauf desserte locale, aucune alternative trouvée/.test(cards[0]), 'échec : direct une seule fois, texte rouge', cards.join(' | '));
    check(/aucune alternative trouvée\. À vérifier\. La signalisation fait foi\./i.test(await page.textContent('#route-notes')), 'échec : ligne de la règle, « à vérifier »');
    check(await page.locator('.btn-bypass').count() === 1, 'échec : bouton « Contourner par la rocade Est » gardé');
    await page.click('#btn-nav-start');
    check(await page.locator('#start-confirm:not([hidden])').count() === 1, 'échec : confirmation avant le départ');
    check(/Démarrer quand même \?/.test(await page.textContent('#start-confirm')), 'échec : texte de la confirmation');
    check(await page.locator('#nav:not([hidden])').count() === 0, 'échec : rien démarré avant la confirmation');
    await page.click('#btn-start-cancel');
    check(await page.locator('#start-confirm[hidden]').count() === 1 && await page.locator('#nav:not([hidden])').count() === 0, 'échec : « Annuler » ne démarre rien');
    await noHorizontalScroll(page, 'lyon échec');
    await page.click('#btn-nav-start');
    await page.screenshot({ path: join(SHOTS, '412x900-day-lyon-echec.png') });
    await page.click('#btn-start-anyway');
    const started = await page.waitForSelector('#nav:not([hidden])', { timeout: 5000 }).then(() => true).catch(() => false);
    check(started, 'échec : « Démarrer quand même » démarre');
    await page.waitForTimeout(1500);
    check(!/Lyon|7,5 t|interdit/i.test(await page.textContent('#nav')), 'échec : rien sur Lyon dans le guidage');
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(!spoken.some((t) => /Lyon|rocade|interdit|7,5/i.test(t)), 'échec : rien dit sur Lyon', spoken.join(' | '));
    check(via.length === 1, 'échec : une seule requête automatique', String(via.length));
    check(errors.length === 0, 'échec : aucune erreur JavaScript', errors.join(' | '));
    await ctx.close();
  }
  // Réglage désactivé : comportement v76 (bouton seul, rien d'automatique, rien en rouge).
  {
    const { page, ctx, errors, via } = await run({ width: 412, height: 900, settings: { autoBypass: false } });
    await computeRoute(page);
    await page.waitForTimeout(2500);
    check(via.length === 0, 'réglage désactivé : aucune requête automatique', String(via.length));
    check(await page.locator('.route-card.banned').count() === 0, 'réglage désactivé : rien en rouge');
    check(await page.locator('.btn-bypass').count() === 1, 'réglage désactivé : bouton v76 présent');
    await openSettings(page);
    await page.waitForTimeout(300);
    check(await page.locator('#auto-bypass').isChecked() === false, 'réglage désactivé : case décochée dans Réglages');
    check(errors.length === 0, 'réglage désactivé : aucune erreur JavaScript', errors.join(' | '));
    await ctx.close();
  }
  // Fourgon 3,5 t : pas concerné.
  {
    const { page, ctx, errors, via } = await run({
      width: 412, height: 900, vehicle: { id: 'v1', name: 'Fourgon', height: 2.8, width: 2.2, length: 6, weight: 3.5, axleload: 2, maxSpeed: 90 },
    });
    await computeRoute(page);
    await page.waitForTimeout(2500);
    check(via.length === 0 && !/Lyon/.test(await page.textContent('#route-notes')), '3,5 t : rien sur Lyon, aucune requête');
    check(errors.length === 0, '3,5 t : aucune erreur JavaScript', errors.join(' | '));
    await ctx.close();
  }
}

/**
 * v78 : itinéraire de test tracé par les points d'une section de la copie data/points-sensibles/ du dépôt (du nord au
 * sud), au format d'une réponse ORS (une étape). Jamais une vraie réponse d'ORS.
 */
function simulatedThrough(id) {
  const dir = join(ROOT, 'data', 'points-sensibles');
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  const si = index.sections.findIndex((s) => s.id === id);
  const pts = [];
  for (const name of Object.keys(index.tiles)) {
    const t = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
    for (const p of t.p) if (p[6] === si) pts.push([p[1] / 1e5, p[2] / 1e5]);
  }
  pts.sort((a, b) => b[1] - a[1]);
  const base = fixture('ors-directions-nav.json');
  const f = base.features[0];
  const n = pts.length - 1;
  return {
    ...base,
    features: [{ ...f, geometry: { ...f.geometry, coordinates: pts },
      properties: { segments: [{ distance: 30000, duration: 1800, steps: [
        { distance: 30000, duration: 1800, type: 11, instruction: 'Démarrer', name: '-', way_points: [0, n] },
        { distance: 0, duration: 0, type: 10, instruction: 'Arrivée', name: '-', way_points: [n, n] }] }],
      extras: {}, summary: { distance: 30000, duration: 1800 }, way_points: [0, n] } }],
  };
}

/**
 * v78 : interdictions connues hors Lyon (route-bans.js) : N59 (> 3,5 t en transit) : fiche rouge, question « Desserte
 * locale » (Non par défaut, grisée en roulant), « Oui » → plus de rouge et ligne « desserte déclarée », confirmation
 * avant le départ ; réglage désactivé : rien ; rien dit.
 */
async function bansCheck(browser, base) {
  const json = simulatedThrough('n59');
  const line = json.features[0].geometry.coordinates;
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors } = await open(browser, base, {
      width, height, theme, voice: true, start: line[0], directions: () => json, overpass: () => ({ elements: [] }),
    });
    await computeRoute(page);
    const red = await page.waitForSelector('.route-card.banned', { timeout: 15000 }).then(() => true).catch(() => false);
    check(red, `${tag} : fiche en rouge`);
    // v81 : une ligne courte par section sur la fiche, une ligne complète dans les notes (une seule fois).
    check(/⛔ N59 \/ N159 \(Lunéville – Sélestat\) : interdite aux plus de 3,5 t en transit · km \d+/.test(await page.textContent('.route-card')), `${tag} : texte rouge de la fiche`);
    check(await page.locator('.route-card.banned .route-card-banned').count() === 1, `${tag} : une seule ligne rouge par section`);
    const notes = await page.textContent('#route-notes');
    check(/N59 \/ N159 \(Lunéville – Sélestat\) : interdite aux plus de 3,5 t en transit · km \d+.* · Source : Bison Futé, arrêté non lu · À vérifier\. La signalisation fait foi\./.test(notes), `${tag} : ligne de l'interdiction, source`);
    check((notes.match(/Lunéville – Sélestat\) : interdite/g) ?? []).length === 1 && !/Point sensible \([^)]*\) : N59/.test(notes), `${tag} : ligne de section une seule fois`);
    check(/Desserte locale dans la zone N59/.test(notes), `${tag} : question « Desserte locale »`);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 15 });
    await page.waitForTimeout(800);
    check(await page.locator('.local-question button[disabled]').count() === 2, `${tag} : question grisée en roulant`);
    await setGeo(page, { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 });
    const parked = await page.waitForSelector('.local-question button:not([disabled])', { timeout: 20000 }).then(() => true).catch(() => false);
    check(parked, `${tag} : question active à l'arrêt`);
    check(await page.getAttribute('.local-question button:has-text("Non")', 'aria-pressed') === 'true', `${tag} : « Non » par défaut`);
    await noHorizontalScroll(page, `${tag} interdictions`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-interdictions.png`) });
    await page.click('.local-question button:has-text("Oui")');
    await page.waitForTimeout(300);
    check(await page.locator('.route-card.banned').count() === 0, `${tag} : « Oui » : plus de rouge`);
    check(/Desserte locale déclarée dans la zone N59/.test(await page.textContent('#route-notes')), `${tag} : ligne « desserte déclarée »`);
    await page.click('.local-question button:has-text("Non")');
    await page.waitForTimeout(300);
    check(await page.locator('.route-card.banned').count() === 1, `${tag} : « Non » : rouge à nouveau`);
    await page.click('#btn-nav-start');
    check(await page.locator('#start-confirm:not([hidden])').count() === 1 && /interdiction connue \(N59/.test(await page.textContent('#start-confirm')),
      `${tag} : confirmation avant le départ`);
    await page.click('#btn-start-anyway');
    const started = await page.waitForSelector('#nav:not([hidden])', { timeout: 5000 }).then(() => true).catch(() => false);
    check(started, `${tag} : « Démarrer quand même » démarre`);
    await page.waitForTimeout(1200);
    check(!/N59|interdiction|desserte/i.test(await page.textContent('#nav')), `${tag} : rien dans le guidage`);
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(!spoken.some((t) => /N59|interdi|desserte/i.test(t)), `${tag} : rien dit`, spoken.join(' | '));
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  const off = await open(browser, base, {
    width: 412, height: 900, start: line[0], directions: () => json, overpass: () => ({ elements: [] }), settings: { autoBypass: false },
  });
  await computeRoute(off.page);
  await off.page.waitForTimeout(2000);
  check(await off.page.locator('.route-card.banned').count() === 0 && await off.page.locator('.local-question').count() === 0,
    'réglage désactivé : ni rouge ni question (comportement v76)');
  check(off.errors.length === 0, 'réglage désactivé : aucune erreur JavaScript', off.errors.join(' | '));
  await off.ctx.close();
}

/**
 * v79 : tracé de test N59 prolongé de 45 km au nord et au sud (points de la copie du dépôt) ; tronçon A → B et trajet
 * final SIMULÉS (détour 0,15° à l'est). Jamais une vraie réponse d'ORS.
 */
function simulatedDetourRoutes() {
  const through = simulatedThrough('n59');
  const pts = through.features[0].geometry.coordinates;
  const first = pts[0]; const last = pts[pts.length - 1];
  const line = [[first[0], first[1] + 0.4], [first[0], first[1] + 0.2], ...pts, [last[0], last[1] - 0.2], [last[0], last[1] - 0.4]];
  const f = through.features[0];
  const shape = (coords, wp, extra = 0) => ({
    ...through,
    features: [{ ...f, geometry: { ...f.geometry, coordinates: coords }, properties: {
      segments: wp.slice(1).map((b, i) => ({ distance: 70000, duration: 3000, steps: [
        { distance: 70000, duration: 3000, type: i ? 0 : 11, instruction: 'Continuer', name: '-', way_points: [wp[i], b] },
        { distance: 0, duration: 0, type: 10, instruction: 'Arrivée', name: '-', way_points: [b, b] }] })),
      extras: {}, summary: { distance: 140000 + extra, duration: 6000 + extra / 20 }, way_points: wp } }],
  });
  const east = 0.15;
  const mid = [(first[0] + last[0]) / 2 + east, (first[1] + last[1]) / 2];
  return {
    line,
    initial: shape(line, [0, line.length - 1]),
    leg: (body) => {
      const [a, b] = body.coordinates;
      return shape([a, [first[0] + east, first[1]], mid, [last[0] + east, last[1]], b], [0, 4]);
    },
    final: (body) => {
      const via = body.coordinates.slice(1, -1);
      const coords = [line[0], line[1], ...via, line.at(-2), line.at(-1)];
      return shape(coords, [0, ...via.map((_, i) => 2 + i), coords.length - 1], 20000);
    },
  };
}

/**
 * v79 : contournement automatique par tronçons (ban-detour.js) : N59 sur le Recommandé → « Calcul du contournement de
 * l'interdiction… », « Démarrer » grisé, 1 tronçon avec carrés évités + 1 trajet final avec point de passage ; fiche
 * « Recommandé » sans rouge, note « Contournement appliqué », question desserte ; « Oui » remet le direct ; échec
 * (ORS 500) : rouge + raison ; rien dit, rien dans le guidage.
 */
async function detourCheck(browser, base) {
  const sim = simulatedDetourRoutes();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const run = async ({ width, height, theme = 'day', fail = false }) => {
    const calls = { leg: [], final: [] };
    const o = await open(browser, base, {
      width, height, theme, voice: true, start: sim.line[0], overpass: () => ({ elements: [] }),
      directions: async (body) => {
        const n = (body.coordinates ?? []).length;
        if (n === 2 && body.options?.avoid_polygons) {
          calls.leg.push(body);
          await wait(1200);
          return fail ? { __status: 500, error: { code: 2099, message: 'erreur simulée' } } : sim.leg(body);
        }
        if (n > 2) { calls.final.push(body); return sim.final(body); }
        return sim.initial;
      },
    });
    return { ...o, calls };
  };
  const text = (page) => page.evaluate(() => `${document.querySelector('#summary')?.textContent ?? ''} ${document.querySelector('#route-notes')?.textContent ?? ''}`);
  for (const [width, height, theme] of [[412, 900, 'day'], [1280, 800, 'night']]) {
    const tag = `${width}×${height} ${theme}`;
    const { page, ctx, errors, calls } = await run({ width, height, theme });
    await computeRoute(page);
    const pending = await page.waitForFunction(() => /Calcul du contournement de l'interdiction/.test(document.querySelector('#summary')?.textContent ?? ''), null, { timeout: 15000 }).then(() => true).catch(() => false);
    check(pending, `${tag} : « Calcul du contournement de l'interdiction… »`);
    check(pending && await page.locator('#btn-nav-start').isDisabled(), `${tag} : « Démarrer » grisé pendant le calcul`);
    const done = await page.waitForFunction(() => /Contournement appliqué : N59/.test(`${document.querySelector('#summary')?.textContent ?? ''} ${document.querySelector('#route-notes')?.textContent ?? ''}`), null, { timeout: 15000 }).then(() => true).catch(() => false);
    check(done, `${tag} : note « Contournement appliqué : N59 … »`);
    check(calls.leg.length === 1 && calls.final.length === 1, `${tag} : 1 tronçon + 1 trajet final`, `${calls.leg.length} + ${calls.final.length}`);
    const squares = calls.leg[0]?.options?.avoid_polygons?.coordinates?.length ?? 0;
    // v82 : un carré par point de la copie (section entière, voies déjà étiquetées comprises), plus les plages OSM.
    const sectionPts = simulatedThrough('n59').features[0].geometry.coordinates.length;
    check(squares >= sectionPts - 2, `${tag} : tronçon avec un carré par point de la section`, `${squares} (points ${sectionPts})`);
    check(!calls.final[0]?.options?.avoid_polygons, `${tag} : trajet final sans zone évitée`);
    const t = await text(page);
    check(await page.locator('.route-card.banned').count() === 0, `${tag} : plus de fiche rouge`);
    check(/Recommandé/.test(await page.textContent('.route-card')), `${tag} : contournement en « Recommandé »`);
    check(/À vérifier\. La signalisation fait foi\. Source : Bison Futé, arrêté non lu\./.test(t) && /par rapport au trajet direct/.test(t), `${tag} : source, « à vérifier », écart avec le direct`);
    check(await page.locator('#btn-nav-start').isEnabled(), `${tag} : « Démarrer » actif après le calcul`);
    await setGeo(page, { lon: sim.line[0][0], lat: sim.line[0][1], accuracy: 5, speed: 0 });
    const parked = await page.waitForSelector('.local-question button:not([disabled])', { timeout: 20000 }).then(() => true).catch(() => false);
    check(parked && /Desserte locale dans la zone N59/.test(await page.textContent('#route-notes')), `${tag} : question « Desserte locale » sur le contournement`);
    await noHorizontalScroll(page, `${tag} contournement`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-contournement.png`) });
    if (parked) {
      await page.click('.local-question button:has-text("Oui")');
      await page.waitForTimeout(400);
      const t2 = await text(page);
      check(!/Contournement appliqué/.test(t2) && /Desserte locale déclarée dans la zone N59/.test(t2), `${tag} : « Oui » remet le trajet direct (aucune requête)`);
      check(calls.leg.length === 1 && calls.final.length === 1, `${tag} : « Oui » : aucune requête de plus`);
    }
    await page.click('#btn-nav-start');
    const started = await page.waitForSelector('#nav:not([hidden])', { timeout: 5000 }).then(() => true).catch(() => false);
    check(started, `${tag} : départ sans confirmation (desserte déclarée)`);
    await page.waitForTimeout(1200);
    check(!/N59|interdiction|desserte|contournement/i.test(await page.textContent('#nav')), `${tag} : rien dans le guidage`);
    const spoken = await page.evaluate(() => window.__spoken ?? []);
    check(!spoken.some((x) => /N59|interdi|desserte|contourn|passage/i.test(x)), `${tag} : rien dit`, spoken.join(' | '));
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
  const bad = await run({ width: 412, height: 900, fail: true });
  await computeRoute(bad.page);
  const red = await bad.page.waitForFunction(() => /Contournement automatique impossible : calcul impossible/.test(document.querySelector('#route-notes')?.textContent ?? ''), null, { timeout: 20000 }).then(() => true).catch(() => false);
  check(red && await bad.page.locator('.route-card.banned').count() === 1, 'échec ORS : fiche rouge et raison');
  check(bad.calls.final.length === 0, 'échec ORS : aucun trajet final demandé');
  await bad.page.click('#btn-nav-start');
  check(await bad.page.locator('#start-confirm:not([hidden])').count() === 1, 'échec ORS : confirmation avant le départ');
  await bad.ctx.close();
}

/**
 * v80 : tunnel du Mont-Blanc (hauteur maximale 4,70 m, arrêté) : profil 4,80 m → contournement tenté (tronçon simulé
 * sans détour → échec), fiche rouge, raison, confirmation ; profil 4,70 m : rien de rouge ; rien dit.
 */
async function heightsCheck(browser, base) {
  const json = simulatedThrough('mont-blanc');
  json.features[0].geometry.coordinates.sort((p, q) => p[0] - q[0]); // tunnel est-ouest : points rangés par longitude
  // Départ dans une case couverte par la copie (vers Sallanches) : les cases du tunnel sont hors de sa grille (`inside`),
  // la case de 1° n'est lue que si le trajet touche une partie couverte (cas d'un vrai trajet venant de France).
  json.features[0].geometry.coordinates.unshift([6.6, 45.9], [6.75, 45.9]);
  const line = json.features[0].geometry.coordinates;
  const truck = (height) => ({ id: 'v1', name: 'Porte-engins', height, width: 2.55, length: 16.5, weight: 44, axleload: 12, maxSpeed: 90 });
  const high = await open(browser, base, { width: 412, height: 900, voice: true, start: line[0], directions: () => json, overpass: () => ({ elements: [] }), vehicle: truck(4.8) });
  await computeRoute(high.page);
  const red = await high.page.waitForFunction(() => /Contournement automatique impossible/.test(document.querySelector('#route-notes')?.textContent ?? ''), null, { timeout: 20000 }).then(() => true).catch(() => false);
  check(red && await high.page.locator('.route-card.banned').count() === 1, '4,80 m : fiche rouge, contournement impossible (tronçon simulé sans détour)');
  check(/N205 \(tunnel du Mont-Blanc\) : hauteur maximale 4,70 m · km \d+.* · Source : arrêté DDT-2020-0825/.test(await high.page.textContent('#route-notes')), '4,80 m : ligne de l\'arrêté');
  await high.page.click('#btn-nav-start');
  check(await high.page.locator('#start-confirm:not([hidden])').count() === 1 && /Mont-Blanc/.test(await high.page.textContent('#start-confirm')), '4,80 m : confirmation avant le départ');
  await high.page.click('#btn-start-anyway');
  await high.page.waitForTimeout(1200);
  const spoken = await high.page.evaluate(() => window.__spoken ?? []);
  check(!spoken.some((t) => /Mont-Blanc|hauteur|interdi/i.test(t)), '4,80 m : rien dit', spoken.join(' | '));
  check(high.errors.length === 0, '4,80 m : aucune erreur JavaScript', high.errors.join(' | '));
  await high.ctx.close();
  const ok = await open(browser, base, { width: 412, height: 900, start: line[0], directions: () => json, overpass: () => ({ elements: [] }), vehicle: truck(4.7) });
  await computeRoute(ok.page);
  await ok.page.waitForTimeout(2500);
  check(await ok.page.locator('.route-card.banned').count() === 0, '4,70 m : rien de rouge (4,70 m passe)');
  check(ok.errors.length === 0, '4,70 m : aucune erreur JavaScript', ok.errors.join(' | '));
  await ok.ctx.close();
}

/** v84 : ouvre le menu « Informations du trajet » (replié à chaque calcul) avant de vérifier son contenu à l'écran. */
async function openTripInfo(page, root = '#route-notes') {
  const btn = `${root} .trip-info > .section-toggle`;
  await page.waitForSelector(btn, { timeout: 10000 });
  if (await page.getAttribute(btn, 'aria-expanded') !== 'true') await page.click(btn);
}

/** v84 : menu « Informations du trajet » : en-tête, niveau, récap, repli à chaque calcul. */
async function tripInfoCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const [cx, cy] = line[Math.floor(line.length / 2)];
  const d = 0.006;
  const zfe = {
    updated: '2026-03-26',
    zones: [{
      id: 'TEST-ZFE-001', name: 'Testville', start: '2025-01-01', end: null,
      pl: { critair: 'V3', hours: '24/7' }, vul: { critair: 'V3', hours: '24/7' },
      url: 'https://example.org/arrete-zfe.pdf',
      polygons: [[[[cx - d, cy - d], [cx + d, cy - d], [cx + d, cy + d], [cx - d, cy + d], [cx - d, cy - d]]]],
    }],
    voies: [],
  };
  const frChIt = fixture('ors-directions-fr-ch-it.json');
  // Sans alerte : accès lus (aucune restriction), ponts et limites de poids non signalés (Réglages).
  const calm = JSON.parse(JSON.stringify(nav));
  calm.features[0].properties.extras.roadaccessrestrictions = { values: [[0, line.length - 1, 0]], summary: [] };
  const cases = [
    { name: 'sans alerte', opts: { directions: () => calm, overpass: () => ({ elements: [] }), settings: { bridgeWarnings: false, weightWarnings: false } }, recap: 'Aucune alerte' },
    { name: 'défaut', opts: { directions: () => nav, overpass: () => ({ elements: [] }) } },
    { name: 'interdit', opts: { zfe, directions: () => nav, overpass: () => ({ elements: [] }) }, want: 'ban' },
    { name: 'plusieurs pays', opts: { directions: () => frChIt, overpass: () => ({ elements: [] }), now: new Date('2026-11-18T21:50:00+01:00').getTime() }, countries: 2 },
  ];
  const WORD = { ban: 'interdit', alert: 'alerte', check: 'à vérifier', info: 'info' };
  for (const [width, height, theme] of [[412, 900, 'day'], [412, 900, 'night'], [900, 412, 'day'], [900, 412, 'night']]) {
    for (const c of cases) {
      const tag = `fiche-infos ${width}×${height} ${theme} ${c.name}`;
      const { page, ctx, errors } = await open(browser, base, { width, height, theme, ...c.opts });
      await computeRoute(page);
      await page.waitForSelector('#route-notes .trip-info', { timeout: 10000 });
      const h = () => page.evaluate(() => {
        const box = document.querySelector('#route-notes .trip-info');
        const btn = box.querySelector(':scope > .section-toggle');
        const body = document.getElementById(btn.getAttribute('aria-controls'));
        const sub = btn.querySelector('.section-sub');
        const lvl = btn.querySelector('.trip-info-level');
        const sevs = [...body.querySelectorAll(':scope > .rules-notes > li')].map((li) => li.dataset.sev);
        const r = btn.getBoundingClientRect();
        const lum = (rgb) => {
          const [R, G, B] = rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
          return 0.2126 * R + 0.7152 * G + 0.0722 * B;
        };
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
        const bg = getComputedStyle(box).backgroundColor;
        return {
          expanded: btn.getAttribute('aria-expanded'), hidden: body.hidden, h: r.height, w: r.width,
          title: btn.querySelector('.section-title').textContent, sub: sub.textContent, level: lvl.textContent, cls: box.className,
          sevs, cards: document.querySelectorAll('.route-card').length,
          checkTexts: [...body.querySelectorAll(':scope > .rules-notes > li:not([data-sev="info"])')].map((li) => li.textContent.slice(0, 50)),
          inside: !!body.querySelector('.route-card, .local-question, .btn-avoid-zfe, .btn-avoid-tunnel'),
          countries: body.querySelectorAll('.country-card').length,
          overflow: sub.scrollWidth > sub.clientWidth + 1 || r.right > window.innerWidth + 0.5,
          ellipsis: /…$/.test(sub.textContent),
          lvlRatio: ratio(getComputedStyle(lvl).color, bg), subRatio: ratio(getComputedStyle(sub).color, bg),
          disclaimer: !!document.querySelector('.disclaimer')?.getClientRects().length,
        };
      });
      const s0 = await h();
      const n = { ban: 0, alert: 0, check: 0 };
      for (const v of s0.sevs) if (v in n) n[v] += 1;
      const plural = { ban: 'interdits', alert: 'alertes', check: 'à vérifier' };
      const parts = ['ban', 'alert', 'check'].filter((k) => n[k]).map((k) => `${n[k]} ${n[k] > 1 ? plural[k] : WORD[k]}`);
      const recap = parts.length ? parts.join(' · ') : 'Aucune alerte';
      const worst = ['ban', 'alert', 'check'].find((k) => n[k]) ?? 'info';
      check(s0.expanded === 'false' && s0.hidden, `${tag} : menu replié après le calcul`);
      check(s0.title === 'Informations du trajet' && s0.h >= 48, `${tag} : en-tête ≥ 48 px`, `${Math.round(s0.h)} px`);
      check(s0.sub === recap, `${tag} : récap « ${recap} »`, `${s0.sub} — ${s0.checkTexts.join(' | ')}`);
      check(s0.cls.includes(`sev-${worst}`) && s0.level.includes(WORD[worst]), `${tag} : pire niveau lisible sans ouvrir (symbole + mot)`, s0.level);
      if (c.want) check(worst === c.want, `${tag} : niveau ${WORD[c.want]}`, worst);
      if (c.recap) check(s0.sub === c.recap, `${tag} : « ${c.recap} »`, s0.sub);
      check(!s0.overflow && !s0.ellipsis, `${tag} : en-tête ni coupé ni « … »`);
      check(s0.lvlRatio >= 4.5 && s0.subRatio >= 4.5, `${tag} : contraste ≥ 4,5:1`, `${s0.lvlRatio.toFixed(2)} / ${s0.subRatio.toFixed(2)}`);
      check(s0.cards >= 1 && !s0.inside && s0.disclaimer, `${tag} : cartes, question et boutons hors du menu, pied de page visible`);
      await noHorizontalScroll(page, tag);
      await page.locator('#route-notes .trip-info').scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-fiche-infos-${c.name.replace(/ /g, '-')}-replie.png`) });
      await openTripInfo(page);
      const s1 = await h();
      check(s1.expanded === 'true' && !s1.hidden, `${tag} : ouvert d'un toucher`);
      const order = s1.sevs.map((v) => ['ban', 'alert', 'check', 'info'].indexOf(v));
      check(order.every((v, i) => !i || v >= order[i - 1]), `${tag} : ordre interdits, alertes, à vérifier, infos`, s1.sevs.join(','));
      if (c.countries) check(s1.countries === c.countries, `${tag} : ${c.countries} fiches pays dans le menu`, String(s1.countries));
      await page.locator('#route-notes .trip-info').scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-fiche-infos-${c.name.replace(/ /g, '-')}-ouvert.png`) });
      // Autre fiche du même calcul : reste ouvert ; nouveau calcul : replié.
      if (s1.cards > 1) {
        await page.locator('.route-card[aria-checked="false"]').first().click();
        await page.waitForTimeout(400);
        check((await h()).expanded === 'true', `${tag} : autre fiche du même calcul, menu gardé ouvert`);
      }
      await page.click('#btn-route');
      await page.waitForTimeout(1500);
      check((await h()).expanded === 'false', `${tag} : nouveau calcul, menu replié`);
      // Clavier : Entrée ouvre.
      await page.focus('#route-notes .trip-info > .section-toggle');
      await page.keyboard.press('Enter');
      check((await h()).expanded === 'true', `${tag} : Entrée ouvre le menu`);
      check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
      await ctx.close();
    }
  }
}

/** v84 : Réglages — sections repliables (toutes repliées, une puis plusieurs ouvertes, clavier, rechargement). */
async function settingsSectionsCheck(browser, base) {
  for (const [width, height, theme] of [[412, 900, 'day'], [412, 900, 'night'], [900, 412, 'day'], [900, 412, 'night']]) {
    const tag = `réglages ${width}×${height} ${theme}`;
    const { page, ctx, errors } = await open(browser, base, { width, height, theme });
    await page.click('#btn-settings');
    await page.waitForSelector('#dlg-settings[open]');
    const state = () => page.evaluate(() => [...document.querySelectorAll('#dlg-settings section[data-section]')].map((sec) => {
      const b = sec.querySelector('.section-toggle');
      const body = document.getElementById(b.getAttribute('aria-controls'));
      const sub = sec.querySelector('.section-sub');
      const r = b.getBoundingClientRect();
      const lh = sub ? parseFloat(getComputedStyle(sub).lineHeight) || 20 : 0;
      return {
        key: sec.dataset.section, open: b.getAttribute('aria-expanded'), hidden: body.hidden, h: r.height,
        title: sec.querySelector('.section-title')?.textContent ?? b.textContent,
        sub: sub && !sub.hidden ? sub.textContent : '',
        subOk: !sub || sub.hidden || (sub.scrollWidth <= sub.clientWidth + 1 && sub.getBoundingClientRect().height <= lh * 1.5
          && sub.getBoundingClientRect().right <= b.getBoundingClientRect().right + 1),
        focusable: [...body.querySelectorAll('button, input, select, a, label[for]')].filter((n) => n.getClientRects().length).length,
      };
    }));
    const s0 = await state();
    check(s0.length === 18 && s0.every((x) => x.open === 'false' && x.hidden), `${tag} : 18 sections, toutes repliées au premier affichage`,
      s0.filter((x) => x.open !== 'false').map((x) => x.key).join(', '));
    check(s0.every((x) => x.focusable === 0), `${tag} : contenu replié caché et non focusable`);
    check(s0.every((x) => x.h >= 48), `${tag} : titres ≥ 48 px`, s0.filter((x) => x.h < 48).map((x) => `${x.key} ${x.h}`).join(', '));
    check(s0.every((x) => x.subOk), `${tag} : valeurs sur une ligne, jamais coupées`, s0.filter((x) => !x.subOk).map((x) => x.sub).join(' | '));
    const sub = Object.fromEntries(s0.map((x) => [x.key, x.sub]));
    check(sub.display === `Mode nuit : ${theme === 'night' ? 'Nuit' : 'Jour'}` && sub.bans === 'Contournement automatique : oui'
      && sub.key === 'Clé : enregistrée' && sub.test === 'Vitesse : 50 km/h', `${tag} : valeurs courantes sous les titres`, JSON.stringify(sub));
    await page.locator('#app-version').scrollIntoViewIfNeeded();
    check(await page.isVisible('#app-version'), `${tag} : « Gabarit vNN » visible hors des sections`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-reglages-replie.png`) });
    // Une section ouverte au toucher, puis deux au clavier (Entrée, Espace).
    await page.click('#btn-sec-voice');
    check(await page.isVisible('#voice-enabled'), `${tag} : « Guidage vocal » ouverte d'un toucher`);
    await page.focus('#btn-sec-adr');
    await page.keyboard.press('Enter');
    await page.focus('#btn-sec-bans');
    await page.keyboard.press(' ');
    const s1 = await state();
    const opened = s1.filter((x) => x.open === 'true').map((x) => x.key);
    check(opened.join() === 'voice,adr,bans' && s1.filter((x) => x.open === 'true').every((x) => !x.hidden),
      `${tag} : plusieurs sections ouvertes (toucher, Entrée, Espace)`, opened.join());
    await page.locator('#btn-sec-voice').scrollIntoViewIfNeeded();
    await noHorizontalScroll(page, tag);
    const overlap = await page.evaluate(() => {
      const r = [...document.querySelectorAll('#dlg-settings section[data-section]')].map((n) => n.getBoundingClientRect());
      return r.some((a, i) => i && a.top < r[i - 1].bottom - 0.5);
    });
    check(!overlap, `${tag} : sections sans chevauchement`);
    await page.screenshot({ path: join(SHOTS, `${width}x${height}-${theme}-reglages-ouvertes.png`) });
    // Rechargement : état gardé par section.
    await page.reload();
    await page.click('#btn-settings');
    await page.waitForSelector('#dlg-settings[open]');
    const s2 = await state();
    check(s2.filter((x) => x.open === 'true').map((x) => x.key).join() === 'voice,adr,bans', `${tag} : état gardé après rechargement`);
    await page.click('#btn-sec-adr');
    check(!(await page.isVisible('#adr-enabled')), `${tag} : section refermée d'un toucher`);
    // Clé vide : « Clé : manquante » dans le titre.
    await page.evaluate(() => localStorage.removeItem('gabarit.orsKey'));
    await page.reload();
    await page.click('#btn-settings');
    const title = await page.textContent('#sec-key-title');
    check(title.includes('Clé : manquante'), `${tag} : clé vide → « Clé : manquante » dans le titre`, title);
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * v95 : profil du véhicule à l'arrêt seulement (R412-6-2), trajet effacé quand le profil du calcul n'est plus le
 * profil actif, ligne « 🚚 Nom · poids · hauteur » au-dessus de « Démarrer », libellé « PTAC / PTRA (ensemble) ».
 * GPS émulé (CDP : vitesse fournie). 412×900 jour : tout ; 900×412 nuit, 360×760 jour, 1280×800 nuit : ligne du
 * véhicule, 🚚 grisé en roulant, effacement par « Utiliser », libellé et aide du poids.
 * Textes écrits en dur (pas d'import de src/lib/trip-vehicle.js) : le même scénario tourne sur l'arbre v94 pour les
 * captures « avant » (ses ✘ y sont attendus).
 */
async function profileCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const P = { lon: line[0][0], lat: line[0][1] };
  const CHANGED = 'Véhicule ou chargement ADR changé : recalcule le trajet.';
  const PARKED = "Véhicule : disponible à l'arrêt.";
  const HINT = "Poids autorisé de la carte grise. Pour un ensemble (semi, train routier) : le PTRA, par exemple 44 t. Les panneaux de poids (B13) visent ce poids, pas le poids réel. Source : annexe de l'arrêté du 24 novembre 1967 (IISR), version consolidée de juin 2022.";
  const vehicles = [
    { id: 'v1', name: 'Semi-remorque frigorifique 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed: 70 },
    { id: 'v2', name: 'Porteur 19 t', height: 3.6, width: 2.55, length: 10, weight: 19, axleload: 11.5, maxSpeed: 90 },
    { id: 'v3', name: 'Fourgon', height: 2.8, width: 2.2, length: 6.5, weight: 3.5, axleload: null, maxSpeed: 110 },
  ];
  const adr = { enabled: true, adrClass: '3', unNumber: '1202', tunnelCode: 'E' };
  const readSave = (page) => page.evaluate(() => new Promise((resolve) => {
    const req = indexedDB.open('gabarit-route', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('save');
    req.onsuccess = () => {
      const g = req.result.transaction('save').objectStore('save').get('current');
      g.onsuccess = () => { resolve(g.result ?? null); req.result.close(); };
      g.onerror = () => resolve(null);
    };
    req.onerror = () => resolve(null);
  }));
  const hide = (page) => page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const park = (page) => setGeo(page, { ...P, accuracy: 5, speed: 0 });
  const roll = (page) => setGeo(page, { ...P, accuracy: 5, speed: 15 }); // 54 km/h
  const active = (page, ms = 12000) => page.waitForSelector('#btn-vehicles:not([aria-disabled="true"])', { timeout: ms }).then(() => true, () => false);
  const message = (page) => page.evaluate(() => { const m = document.querySelector('#message'); return m && !m.hidden ? m.textContent : ''; });
  const clearMessage = (page) => page.evaluate(() => { const m = document.querySelector('#message'); m.textContent = ''; m.hidden = true; });
  const shown = (page) => page.evaluate(() => {
    const vis = (s) => { const n = document.querySelector(s); return !!n && !n.hidden && n.getClientRects().length > 0; };
    return {
      cards: document.querySelectorAll('#summary .route-card').length, summary: vis('#summary'), start: vis('#btn-nav-start'),
      vehicle: vis('#route-vehicle'), notes: vis('#route-notes'), confirm: vis('#start-confirm'),
      markers: document.querySelectorAll('.bridge-marker, .stop-marker').length,
      from: document.querySelector('#from-input').value, to: document.querySelector('#to-input').value,
    };
  });
  const cleared = (s) => s.cards === 0 && !s.start && !s.vehicle && !s.notes && !s.confirm && s.markers === 0;
  const vehLine = (page) => page.evaluate(() => {
    const p = document.querySelector('#route-vehicle');
    const start = document.querySelector('#btn-nav-start');
    if (!p || p.hidden || !p.getClientRects().length) return { shown: false };
    const r = p.getBoundingClientRect(); const s = start.getBoundingClientRect();
    const cs = getComputedStyle(p);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.35;
    const parts = [...p.querySelectorAll('.route-vehicle-part')];
    return {
      shown: true, text: p.textContent, above: r.bottom <= s.top + 0.5 && s.top - r.bottom < 40, inMenu: !!p.closest('.trip-info'),
      lines: Math.round(r.height / lh), clipped: p.scrollWidth > p.clientWidth + 1 || cs.textOverflow === 'ellipsis' || /…/.test(p.textContent),
      partsWhole: parts.length === 2 && parts.every((n) => n.getClientRects().length === 1),
      inside: r.left >= -0.5 && r.right <= window.innerWidth + 0.5,
    };
  });
  const button = (page) => page.evaluate(() => {
    const b = document.querySelector('#btn-vehicles');
    const probe = document.createElement('div');
    probe.style.background = 'var(--nav-off-bg)';
    document.body.append(probe);
    const off = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const cs = getComputedStyle(b);
    return { disabled: b.getAttribute('aria-disabled'), label: b.getAttribute('aria-label') ?? '', title: b.title, grey: cs.backgroundColor === off, opacity: cs.opacity };
  });
  const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('gabarit.data')));
  const recompute = async (page) => {
    await page.click('#btn-route');
    await page.waitForSelector('#summary .route-card', { timeout: 15000 });
    await page.waitForTimeout(1200);
  };
  const useProfile = async (page, name) => {
    await page.click(`#vehicles-body .vehicle-card:has-text("${name}") button:has-text("Utiliser")`);
    await page.waitForTimeout(400);
  };
  const lineCheck = async (page, tag, want) => {
    const l = await vehLine(page);
    check(l.shown && l.text === want && l.above && !l.inMenu, `${tag} : ligne « ${want} » au-dessus de « Démarrer », hors du menu`, JSON.stringify(l));
    check(l.shown && !l.clipped && l.partsWhole && l.inside && l.lines <= 2, `${tag} : ligne du véhicule entière (jamais « … », 2 lignes au plus)`, `${l.lines} ligne(s)`);
  };
  const labelCheck = async (page, tag, w, h, theme) => {
    await openVehicles(page);
    await page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
    const f = await page.evaluate(() => {
      const input = document.querySelector('#veh-weight');
      const hint = document.querySelector('#veh-weight-hint');
      return { label: document.querySelector('label[for="veh-weight"]')?.textContent, hint: hint?.textContent, by: input?.getAttribute('aria-describedby') };
    });
    check(f.label === 'PTAC / PTRA (ensemble) (t)', `${tag} : libellé « PTAC / PTRA (ensemble) »`, f.label);
    check(f.hint === HINT && f.by === 'veh-weight-hint', `${tag} : aide du poids sous le champ, avec la source`, (f.hint ?? '').slice(0, 60));
    await noHorizontalScroll(page, `${tag} formulaire du profil`);
    await page.locator('#veh-weight').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `profil-${w}x${h}-${theme}-poids.png`) });
    await page.click('#vehicles-body button:has-text("Annuler")');
    await page.click('#dlg-vehicles [data-close]');
  };

  for (const [width, height, theme] of [[412, 900, 'day'], [900, 412, 'night'], [360, 760, 'day'], [1280, 800, 'night']]) {
    const tag = `${width}×${height} ${theme === 'day' ? 'jour' : 'nuit'}`;
    const full = width === 412;
    const bodies = [];
    let delay = 0;
    const { page, ctx, errors, stats } = await open(browser, base, {
      width, height, theme, voice: true, vehicles, activeVehicleId: 'v1', settings: { adr },
      directions: async (body) => {
        bodies.push(body);
        if (delay) await new Promise((r) => setTimeout(r, delay));
        return body.alternative_routes ? fixture('ors-directions-alternatives.json') : nav;
      },
    });
    page.on('dialog', (d) => d.accept());
    await park(page);

    // Calcul (ADR actif, vitesse max 70 envoyée à 80) : fiche gardée, aucun message (empreinte du profil du calcul
    // = profil actif).
    await computeRoute(page);
    const last = bodies.at(-1) ?? {};
    check(last.maximum_speed === 80 && last.options?.profile_params?.restrictions?.hazmat === true,
      `${tag} : requête avec vitesse 80 (profil 70) et matières dangereuses`, JSON.stringify({ s: last.maximum_speed, h: last.options?.profile_params?.restrictions?.hazmat }));
    await lineCheck(page, tag, '🚚 Semi-remorque frigorifique 44 t · 44 t · H 4,00 m');
    await page.locator('#btn-nav-start').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, `profil-${width}x${height}-${theme}-fiche.png`) });
    if (full) {
      await page.waitForTimeout(6000);
      let s = await shown(page);
      check(s.cards > 0 && s.start && !(await message(page)).includes(CHANGED), `${tag} : même profil, fiche gardée 6 s après le calcul, aucun message`, JSON.stringify(s));
      const cards = await page.locator('#summary .route-card').count();
      if (cards > 1) {
        await page.locator('#summary .route-card').nth(cards - 1).click();
        await page.waitForTimeout(800);
      }
      s = await shown(page);
      check(s.cards === cards && s.start && !(await message(page)).includes(CHANGED), `${tag} : autre fiche choisie (${cards} fiches), fiche gardée`, JSON.stringify(s));
      await openTripInfo(page);
      check(/44 t \(PTAC\/PTRA\)/.test(await page.textContent('#route-notes')),
        `${tag} : menu « 44 t (PTAC/PTRA) »`);
    }

    // En roulant : 🚚 grisé, toucher → message, fenêtre non ouverte ; trajet affiché inchangé.
    await roll(page);
    await page.waitForTimeout(2600);
    let b = await button(page);
    check(b.disabled === 'true' && /disponible à l'arrêt/.test(b.label) && b.grey && b.opacity === '1', `${tag} : en roulant, 🚚 grisé (« disponible à l'arrêt »)`, JSON.stringify(b));
    await page.click('#btn-vehicles', { force: true }); // aria-disabled : Playwright le croit inactif, le doigt le touche
    await page.waitForTimeout(300);
    check(!(await page.isVisible('#dlg-vehicles')) && (await message(page)) === PARKED, `${tag} : 🚚 touché en roulant → « ${PARKED} », fenêtre fermée`, await message(page));
    const inView = await page.evaluate(() => {
      const m = document.querySelector('#message').getBoundingClientRect();
      const p = document.querySelector('.panel')?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
      const grip = document.querySelector('#btn-panel-grip')?.getBoundingClientRect() ?? { bottom: p.top };
      return m.height > 0 && m.top >= Math.max(p.top, grip.bottom) - 0.5 && m.bottom <= Math.min(p.bottom, window.innerHeight) + 0.5;
    });
    check(inView, `${tag} : message visible à l'écran (panneau défilé)`);
    await page.screenshot({ path: join(SHOTS, `profil-${width}x${height}-${theme}-roulant.png`) });
    check((await shown(page)).cards > 0, `${tag} : en roulant, trajet affiché inchangé`);
    if (await page.isVisible('#dlg-vehicles')) await page.click('#dlg-vehicles [data-close]');

    // À l'arrêt : pas avant 3 s (< 5 km/h pendant 3 s), puis actif.
    await park(page);
    await page.waitForTimeout(1000);
    check((await button(page)).disabled === 'true', `${tag} : 1 s après l'arrêt, 🚚 encore grisé`);
    check(await active(page), `${tag} : à l'arrêt depuis 3 s, 🚚 actif`);

    if (full) {
      // Vitesse inconnue : position indisponible, puis précision > 50 m sans vitesse → grisé.
      await cdps.get(page).send('Emulation.setGeolocationOverride', {});
      await page.waitForTimeout(2600);
      check((await button(page)).disabled === 'true', `${tag} : GPS sans position (vitesse inconnue) → 🚚 grisé`);
      await park(page);
      check(await active(page), `${tag} : GPS revenu, arrêt → actif`);
      await setGeo(page, { ...P, accuracy: 80 });
      await page.waitForTimeout(2600);
      check((await button(page)).disabled === 'true', `${tag} : précision 80 m sans vitesse → 🚚 grisé`);
      await park(page);
      check(await active(page), `${tag} : arrêt → actif`);

      // Fenêtre ouverte puis le camion repart : grisée, pas fermée, valeurs tapées gardées ; rien enregistré.
      await openVehicles(page);
      const listOn = await page.$$eval('#vehicles-body button', (n) => n.filter((x) => /Utiliser|Modifier|Supprimer|Nouveau/.test(x.textContent)).map((x) => x.disabled));
      check(listOn.length >= 6 && listOn.every((d) => !d), `${tag} : à l'arrêt, boutons de la liste actifs`, listOn.join(','));
      await page.click('#vehicles-body .vehicle-card:has-text("Fourgon") button:has-text("Modifier")');
      await page.fill('#veh-name', 'Fourgon modifié');
      await roll(page);
      await page.waitForTimeout(2600);
      const form = await page.evaluate(() => ({
        open: document.querySelector('#dlg-vehicles').open,
        fields: [...document.querySelectorAll('.vehicle-form input, .vehicle-form select, .vehicle-form button[type="submit"]')].map((n) => n.disabled),
        hint: (() => { const h = document.querySelector('.vehicles-park-hint'); return h && !h.hidden ? h.textContent : ''; })(),
        name: document.querySelector('#veh-name').value,
        cancel: [...document.querySelectorAll('.vehicle-form button')].find((x) => x.textContent === 'Annuler')?.disabled,
      }));
      check(form.open && form.fields.length > 5 && form.fields.every(Boolean) && form.hint === "Disponible à l'arrêt" && form.name === 'Fourgon modifié' && form.cancel === false,
        `${tag} : fenêtre ouverte en roulant → champs et « Enregistrer » grisés, « Disponible à l'arrêt », valeur gardée, « Annuler » actif`, JSON.stringify({ ...form, fields: form.fields.length }));
      await page.screenshot({ path: join(SHOTS, `profil-${width}x${height}-${theme}-fenetre-roulant.png`) });
      await page.evaluate(() => document.querySelector('.vehicle-form').requestSubmit());
      await page.waitForTimeout(300);
      check((await stored(page)).vehicles.find((v) => v.id === 'v3').name === 'Fourgon', `${tag} : en roulant, rien enregistré`);
      await park(page);
      await page.waitForSelector('.vehicle-form #veh-name:not([disabled])', { timeout: 12000 }).catch(() => {});
      check(await page.inputValue('#veh-name') === 'Fourgon modifié' && await page.isEnabled('.vehicle-form button[type="submit"]'), `${tag} : à l'arrêt, champs actifs, valeur gardée`);
      await page.click('.vehicle-form button[type="submit"]');
      await page.waitForTimeout(500);
      let s = await shown(page);
      check((await stored(page)).vehicles.find((v) => v.id === 'v3').name === 'Fourgon modifié' && s.cards > 0 && s.start && !(await message(page)).includes(CHANGED),
        `${tag} : profil non actif modifié → enregistré, trajet gardé`, JSON.stringify(s));
      // Liste ouverte en roulant : Utiliser, Modifier, Supprimer, + Nouveau grisés.
      await roll(page);
      await page.waitForTimeout(2600);
      const listOff = await page.$$eval('#vehicles-body button', (n) => n.filter((x) => /Utiliser|Modifier|Supprimer|Nouveau/.test(x.textContent)).map((x) => x.disabled));
      check(listOff.length >= 6 && listOff.every(Boolean) && await page.isVisible('#vehicles-body .vehicles-park-hint'), `${tag} : liste en roulant, boutons grisés, « Disponible à l'arrêt »`, listOff.join(','));
      await page.screenshot({ path: join(SHOTS, `profil-${width}x${height}-${theme}-liste-roulant.png`) });
      await park(page);
      await page.waitForSelector('#vehicles-body button:has-text("Utiliser"):not([disabled])', { timeout: 12000 }).catch(() => {});
      // « Enregistrer » du profil actif sans rien changer : mêmes valeurs → trajet gardé.
      await page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
      await page.click('.vehicle-form button[type="submit"]');
      await page.waitForTimeout(500);
      s = await shown(page);
      check(s.cards > 0 && s.start && !(await message(page)).includes(CHANGED), `${tag} : profil actif réenregistré sans changement → trajet gardé`, JSON.stringify(s));
    } else {
      await openVehicles(page);
    }

    // « Utiliser » un autre profil : fiches, tracé, repères, « Démarrer » effacés ; champs gardés ; aucune requête.
    const calls = stats.directions;
    await useProfile(page, 'Porteur 19 t');
    await page.click('#dlg-vehicles [data-close]');
    let s = await shown(page);
    const drawn = await drawnRoutes(page);
    check(cleared(s) && drawn.features === 0, `${tag} : « Utiliser » un autre profil → fiches, tracé, ligne du véhicule et « Démarrer » effacés`, JSON.stringify({ ...s, features: drawn.features }));
    check((await message(page)) === CHANGED, `${tag} : message « ${CHANGED} »`, await message(page));
    check(s.to.length > 0 && stats.directions === calls, `${tag} : arrivée gardée, aucune requête ORS`, `« ${s.to} », ${calls} → ${stats.directions}`);
    await page.screenshot({ path: join(SHOTS, `profil-${width}x${height}-${theme}-efface.png`) });
    await noHorizontalScroll(page, `${tag} trajet effacé`);

    if (full) {
      // (a) Profil changé pendant le calcul (réponse ORS retardée) : fiches jamais affichées, même message.
      delay = 3000;
      await page.click('#btn-route');
      await page.waitForTimeout(400);
      await openVehicles(page);
      await useProfile(page, 'Semi-remorque');
      await page.click('#dlg-vehicles [data-close]');
      await clearMessage(page);
      await page.waitForFunction((t) => document.querySelector('#message')?.textContent === t || document.querySelectorAll('#summary .route-card').length > 0, CHANGED, { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1500);
      s = await shown(page);
      check(cleared(s) && (await message(page)) === CHANGED && (await readSave(page)) === null,
        `${tag} : profil changé pendant le calcul → fiches jamais affichées, message, rien gardé`, JSON.stringify(s));
      delay = 0;

      // Profil actif modifié (hauteur) → effacé ; supprimé → effacé.
      await recompute(page);
      await openVehicles(page);
      await page.click('#vehicles-body .vehicle-card.active button:has-text("Modifier")');
      await page.fill('#veh-height', '4,1');
      await page.click('.vehicle-form button[type="submit"]');
      await page.waitForTimeout(400);
      await page.click('#dlg-vehicles [data-close]');
      s = await shown(page);
      check(cleared(s) && (await message(page)) === CHANGED, `${tag} : profil actif modifié → trajet effacé, message`, JSON.stringify(s));
      await recompute(page);
      await lineCheck(page, `${tag} après modification`, '🚚 Semi-remorque frigorifique 44 t · 44 t · H 4,10 m');
      await openVehicles(page);
      await page.click('#vehicles-body .vehicle-card.active button:has-text("Supprimer")');
      await page.waitForTimeout(400);
      await page.click('#dlg-vehicles [data-close]');
      s = await shown(page);
      check(cleared(s) && (await message(page)) === CHANGED, `${tag} : profil actif supprimé → trajet effacé, message`, JSON.stringify(s));
      await recompute(page);
      await lineCheck(page, `${tag} après suppression`, '🚚 Porteur 19 t · 19 t · H 3,60 m');
    }

    await labelCheck(page, tag, width, height, theme);

    if (full) {
      // Rechargement, même profil : trajet repris sans calcul. Profil changé avant le rechargement : non repris.
      await hide(page);
      await page.waitForTimeout(500);
      let calls2 = stats.directions;
      await page.reload();
      await page.waitForSelector('#summary .route-card', { timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(800);
      s = await shown(page);
      check(s.cards > 0 && s.vehicle && stats.directions === calls2 && !(await message(page)).includes(CHANGED), `${tag} : rechargement, même profil → trajet repris sans calcul`, JSON.stringify(s));
      await hide(page);
      await page.waitForTimeout(500);
      await page.evaluate(() => {
        const d = JSON.parse(localStorage.getItem('gabarit.data'));
        d.vehicles = d.vehicles.map((v) => (v.id === d.activeVehicleId ? { ...v, height: 3.9 } : v));
        localStorage.setItem('gabarit.data', JSON.stringify(d));
      });
      calls2 = stats.directions;
      await page.reload();
      await page.waitForTimeout(3000);
      s = await shown(page);
      check(cleared(s) && (await message(page)) === CHANGED && s.to.length > 0 && stats.directions === calls2 && (await readSave(page)) === null,
        `${tag} : profil changé avant le rechargement → non repris, message, arrivée remplie, sauvegarde effacée`, JSON.stringify(s));
      await page.screenshot({ path: join(SHOTS, `profil-${width}x${height}-${theme}-reprise-refusee.png`) });

      // Guidage : ⚙ et 🚚 invisibles (ADR et profil non modifiables) ; après « Quitter », 🚚 actif à l'arrêt.
      await recompute(page);
      await park(page);
      await page.click('#btn-nav-start');
      await page.waitForSelector('#nav:not([hidden])');
      await page.waitForTimeout(1500);
      check(!(await page.isVisible('#btn-settings')) && !(await page.isVisible('#btn-vehicles')), `${tag} : guidage, ⚙ et 🚚 invisibles`);
      await stopGuidance(page);
      await page.waitForTimeout(500);
      await park(page);
      check(await active(page, 15000), `${tag} : après le guidage, 🚚 actif à l'arrêt`);
      const said = await page.evaluate(() => window.__spoken ?? []);
      check(!said.some((x) => /véhicule|profil|chargement|disponible|recalcule/i.test(x)), `${tag} : rien de nouveau dit`, said.join(' | '));
    }
    check(errors.length === 0, `${tag} : aucune erreur JavaScript`, errors.join(' | '));
    await ctx.close();
  }
}

/**
 * v96 : une seule source de relevés GPS hors guidage (src/lib/park-source.js). GPS émulé, 412×900 jour : appels de
 * getCurrentPosition comptés sur 20 s avec 1 (🚚 seul), 2 (+ trajet affiché) et 3 (+ Réglages ouvert) utilisateurs ;
 * attendu ≈ 10 quel que soit le nombre (avant la v96 : ≈ 10 par utilisateur). Appels de renderChoice (ligne du
 * véhicule redessinée) bornés à l'arrêt. Page cachée : aucun relevé, tout grisé ; visible : relevés repris. En roulant :
 * 🚚, Carburant et Mes signalements grisés en même temps ; à l'arrêt : actifs ensemble. Textes et sélecteurs en dur :
 * le même scénario tourne sur l'arbre v95 (mesure « avant », ses ✘ y sont attendus).
 */
async function parkSourceCheck(browser, base) {
  const P = { lon: START[0], lat: START[1] };
  const { page, ctx, errors } = await open(browser, base, { width: 412, height: 900, voice: true });
  await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
  await page.evaluate(() => {
    const g = navigator.geolocation;
    const orig = g.getCurrentPosition.bind(g);
    window.__gcp = 0;
    g.getCurrentPosition = (...a) => { window.__gcp += 1; return orig(...a); };
    // renderChoice redessine la ligne du véhicule (v95) : un enregistrement par appel.
    window.__renders = 0;
    new MutationObserver((list) => { window.__renders += list.length; })
      .observe(document.querySelector('#route-vehicle'), { childList: true });
  });
  const park = () => setGeo(page, { ...P, accuracy: 5, speed: 0 });
  const roll = () => setGeo(page, { ...P, accuracy: 5, speed: 15 });
  const setVisibility = (state) => page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  const counters = () => page.evaluate(() => ({ gcp: window.__gcp, renders: window.__renders }));
  const measure = async (ms = 20000) => {
    await page.waitForTimeout(2000);
    const a = await counters();
    await page.waitForTimeout(ms);
    const b = await counters();
    return { gcp: b.gcp - a.gcp, renders: b.renders - a.renders };
  };
  const states = () => page.evaluate(() => ({
    vehicle: document.querySelector('#btn-vehicles')?.getAttribute('aria-disabled'),
    fuel: document.querySelector('#btn-fuel')?.getAttribute('aria-disabled'),
    reports: document.querySelector('#btn-reports-import')?.getAttribute('aria-disabled'),
  }));
  await park();

  // 1 utilisateur : 🚚 seul (aucun trajet, Réglages fermé).
  const one = await measure();
  // 2 utilisateurs : + fiche du trajet (Carburant, Trafic, « Éviter le tunnel »).
  const before = await counters();
  await computeRoute(page);
  const drawn = (await counters()).renders - before.renders;
  check(drawn > 0, 'compteur de renderChoice valide (fiche dessinée au calcul)', `${drawn}`);
  const two = await measure();
  // 3 utilisateurs : + Réglages ouvert (Mes signalements).
  await openSettings(page);
  const three = await measure();
  const counts = [one.gcp, two.gcp, three.gcp];
  const spread = Math.max(...counts) - Math.min(...counts);
  console.log(`  relevés GPS en 20 s : 1 utilisateur ${one.gcp}, 2 utilisateurs ${two.gcp}, 3 utilisateurs ${three.gcp}`);
  check(counts.every((n) => n >= 8 && n <= 12) && spread <= 2, 'un seul relevé toutes les 2 s, quel que soit le nombre d\'utilisateurs',
    `1 : ${one.gcp}, 2 : ${two.gcp}, 3 : ${three.gcp} (attendu 8 à 12, écart ≤ 2)`);
  check(two.renders <= 5 && three.renders <= 5, 'à l\'arrêt avec un trajet affiché : renderChoice borné (aucune boucle)',
    `2 : ${two.renders}, 3 : ${three.renders} en 20 s`);

  // En roulant : tout grisé en même temps ; à l'arrêt : tout actif ensemble.
  let s = await states();
  check(s.vehicle === 'false' && s.fuel === 'false' && s.reports === 'false', 'à l\'arrêt : 🚚, Carburant et Mes signalements actifs', JSON.stringify(s));
  await roll();
  await page.waitForTimeout(2600);
  s = await states();
  check(s.vehicle === 'true' && s.fuel === 'true' && s.reports === 'true', 'en roulant : 🚚, Carburant et Mes signalements grisés', JSON.stringify(s));
  await park();
  await page.waitForSelector('#btn-vehicles:not([aria-disabled="true"])', { timeout: 12000 }).catch(() => {});
  s = await states();
  check(s.vehicle === 'false' && s.fuel === 'false' && s.reports === 'false', 'de nouveau à l\'arrêt : actifs ensemble', JSON.stringify(s));
  const r = await measure(8000);
  check(r.renders <= 3, 'à l\'arrêt après un roulage : renderChoice borné', `${r.renders} en 8 s`);

  // Page cachée : aucun relevé, tout grisé ; visible : relevés repris, 🚚 actif à l'arrêt.
  await setVisibility('hidden');
  await page.waitForTimeout(300);
  s = await states();
  const hidden = await measure(6000);
  check(hidden.gcp === 0, 'page cachée : aucun relevé', `${hidden.gcp} en 6 s`);
  check(s.vehicle === 'true' && s.fuel === 'true' && s.reports === 'true', 'page cachée : tout grisé (en mouvement)', JSON.stringify(s));
  await setVisibility('visible');
  const back = await measure(6000);
  check(back.gcp >= 2, 'page visible : relevés repris', `${back.gcp} en 6 s`);
  check(await page.waitForSelector('#btn-vehicles:not([aria-disabled="true"])', { timeout: 12000 }).then(() => true, () => false),
    'page visible, à l\'arrêt : 🚚 actif');
  const said = await page.evaluate(() => window.__spoken ?? []);
  check(said.length === 0, 'rien dit', said.join(' | '));
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
  await ctx.close();
}

/**
 * v97 : relevé GPS trop ancien (> 4 s, src/lib/fix-age.js) = vitesse inconnue = en mouvement. 412×900 jour, GPS émulé.
 * Hors guidage : getCurrentPosition retenu 6 s dans la page (réponse lente, la source attend) → 🚚, Carburant et Mes
 * signalements grisés quand le relevé a plus de 4 s (au tour suivant : 4 à 6 s), actifs de nouveau 3 s au moins après
 * le retour des relevés. Guidage : position renvoyée chaque seconde (comme un vrai GPS), puis 6 s sans position →
 * Autres itinéraires, Carburant et Trafic grisés quand la position a plus de 4 s (contrôle chaque seconde : 4 à 5 s),
 * actifs de nouveau 3 s au moins après le retour des positions. Immobile avec des relevés réguliers (20 s hors guidage,
 * 20 s en guidage) : aucun changement d'aria-disabled (aucun clignotement). Temps lus dans la page (performance.now).
 */
async function staleFixCheck(browser, base) {
  const nav = fixture('ors-directions-nav.json');
  const line = nav.features[0].geometry.coordinates;
  const P = { lon: line[0][0], lat: line[0][1], accuracy: 5, speed: 0 };
  const { page, ctx, errors } = await open(browser, base, { width: 412, height: 900, voice: true, directions: () => nav, start: line[0] });
  await page.waitForSelector('.maplibregl-canvas', { timeout: 15000 });
  const PLAN = ['#btn-vehicles', '#btn-fuel', '#btn-reports-import'];
  const GUIDE = ['#btn-nav-alt', '#btn-nav-fuel', '#btn-nav-traffic'];
  await page.evaluate((sels) => {
    const g = navigator.geolocation;
    const gcp = g.getCurrentPosition.bind(g);
    const watch = g.watchPosition.bind(g);
    window.__hold = false;
    window.__held = [];
    window.__replies = []; // réponses de getCurrentPosition (hors guidage)
    window.__fixes = []; // positions du watchPosition (guidage)
    const wrap = (ok, list) => (pos) => { list.push(performance.now()); ok(pos); };
    g.getCurrentPosition = (ok, err, o) => {
      const call = () => gcp(wrap(ok, window.__replies), err, o);
      if (window.__hold) window.__held.push(call); else call();
    };
    window.__release = () => { window.__hold = false; const h = window.__held; window.__held = []; for (const c of h) c(); };
    g.watchPosition = (ok, err, o) => watch(wrap(ok, window.__fixes), err, o);
    // Changements d'état des boutons, relevés toutes les 50 ms : [heure, sélecteur, aria-disabled].
    window.__log = [];
    const last = {};
    setInterval(() => {
      for (const sel of sels) {
        const v = document.querySelector(sel)?.getAttribute('aria-disabled') ?? null;
        if (v !== last[sel]) { last[sel] = v; window.__log.push([performance.now(), sel, v]); }
      }
    }, 50);
  }, [...PLAN, ...GUIDE]);
  const pageNow = () => page.evaluate(() => performance.now());
  const states = (sels) => page.evaluate((l) => l.map((sel) => document.querySelector(sel)?.getAttribute('aria-disabled')), sels);
  const allAre = async (sels, v) => (await states(sels)).every((x) => x === v);
  /** Attend l'état ; puis 200 ms pour que le relevé de la page (toutes les 50 ms) l'ait noté. */
  const waitAll = async (sels, v, ms) => {
    const end = Date.now() + ms;
    let ok = false;
    while (!ok && Date.now() < end) { ok = await allAre(sels, v); if (!ok) await page.waitForTimeout(100); }
    await page.waitForTimeout(200);
    return ok && allAre(sels, v);
  };
  /** Changements (après le premier relevé de chaque bouton) entre deux heures de la page. */
  const flips = async (sels, from, to) => (await page.evaluate(() => window.__log))
    .filter(([t, sel]) => sels.includes(sel) && t > from && t <= to);
  /** Première heure (après `from`) où le bouton prend la valeur v. */
  const firstAt = async (sel, v, from) => (await page.evaluate(() => window.__log))
    .find(([t, s2, x]) => s2 === sel && x === v && t > from)?.[0] ?? null;

  // ───────── Hors guidage : 🚚, Carburant (trajet affiché), Mes signalements (Réglages ouvert) ─────────
  await setGeo(page, P);
  await computeRoute(page);
  await openSettings(page);
  check(await waitAll(PLAN, 'false', 15000), 'hors guidage, à l\'arrêt : 🚚, Carburant et Mes signalements actifs', JSON.stringify(await states(PLAN)));
  let t0 = await pageNow();
  await page.waitForTimeout(20000);
  let t1 = await pageNow();
  const quietPlan = await flips(PLAN, t0, t1);
  const planReplies = (await page.evaluate(() => window.__replies)).filter((t) => t > t0 - 5000 && t <= t1);
  const replies = planReplies.filter((t) => t > t0).length;
  const planGap = Math.round(Math.max(0, ...planReplies.slice(1).map((t, i) => t - planReplies[i])));
  check(quietPlan.length === 0 && replies >= 8, 'hors guidage, immobile, relevés réguliers : aucun clignotement sur 20 s',
    `${quietPlan.length} changement(s) ${quietPlan.map(([t, sel, v]) => `${sel}=${v}@${Math.round(t - t0)}`).join(' ')}, ${replies} relevés, plus grand écart ${planGap} ms`);

  // Réponse lente : la demande suivante est retenue 6 s (la source attend sa réponse, une à la fois).
  const n = (await page.evaluate(() => window.__replies)).length;
  await page.waitForFunction((k) => window.__replies.length > k, n, { timeout: 5000 });
  await page.waitForTimeout(1500); // retenue avant le tour suivant
  await page.evaluate(() => { window.__hold = true; });
  const lastPlan = (await page.evaluate(() => window.__replies)).at(-1);
  const holdAt = await pageNow();
  await page.waitForTimeout(6000);
  const greyPlan = await Promise.all(PLAN.map((sel) => firstAt(sel, 'true', lastPlan)));
  const agesPlan = greyPlan.map((t) => (t === null ? null : Math.round(t - lastPlan)));
  check(agesPlan.every((a) => a !== null && a > 4000 && a <= 6500),
    'hors guidage, plus de relevé : grisés quand le relevé a plus de 4 s (au tour suivant), jamais avant',
    `âge du relevé au grisage : ${agesPlan.join(' / ')} ms (retenu à +${Math.round(holdAt - lastPlan)} ms)`);
  check(await allAre(PLAN, 'true'), 'hors guidage, 6 s sans relevé : tout grisé', JSON.stringify(await states(PLAN)));
  await page.evaluate(() => window.__release());
  await page.waitForFunction((t) => window.__replies.some((x) => x > t), lastPlan, { timeout: 5000 });
  const backPlan = (await page.evaluate((t) => window.__replies.find((x) => x > t), lastPlan));
  check(await waitAll(PLAN, 'false', 10000), 'hors guidage, relevés de retour à l\'arrêt : actifs de nouveau', JSON.stringify(await states(PLAN)));
  const onPlan = await firstAt('#btn-vehicles', 'false', backPlan);
  const afterPlan = onPlan === null ? null : Math.round(onPlan - backPlan);
  check(afterPlan !== null && afterPlan >= 2900 && afterPlan <= 7000, 'hors guidage : actifs 3 s au moins après le premier relevé de retour',
    `${afterPlan} ms`);

  const saidPlan = await page.evaluate(() => window.__spoken ?? []);
  check(saidPlan.length === 0, 'hors guidage : rien dit', saidPlan.join(' | '));

  // ───────── Guidage : position renvoyée chaque seconde, comme un vrai GPS ─────────
  await page.click('#dlg-settings [data-close]');
  await page.waitForTimeout(300);
  let stopFeed = feedGeo(page, P);
  await page.click('#btn-nav-start');
  await page.waitForSelector('#nav:not([hidden])');
  check(await waitAll(GUIDE, 'false', 10000), 'guidage, à l\'arrêt : Autres itinéraires, Carburant et Trafic actifs', JSON.stringify(await states(GUIDE)));
  t0 = await pageNow();
  await page.waitForTimeout(20000);
  t1 = await pageNow();
  const quietNav = await flips(GUIDE, t0, t1);
  const navFixes = (await page.evaluate(() => window.__fixes)).filter((t) => t > t0 - 5000 && t <= t1);
  const fixes = navFixes.filter((t) => t > t0).length;
  const gap = Math.round(Math.max(0, ...navFixes.slice(1).map((t, i) => t - navFixes[i])));
  check(quietNav.length === 0 && fixes >= 15, 'guidage, immobile, positions chaque seconde : aucun clignotement sur 20 s',
    `${quietNav.length} changement(s) ${quietNav.map(([t, sel, v]) => `${sel}=${v}@${Math.round(t - t0)}`).join(' ')}, ${fixes} positions, plus grand écart ${gap} ms`);

  // 6 s sans position. Voix comptée d'ici : rien de nouveau dit (silence, retour des positions).
  const spokenBefore = (await page.evaluate(() => window.__spoken ?? [])).length;
  await stopFeed();
  const lastNav = (await page.evaluate(() => window.__fixes)).at(-1);
  await page.waitForTimeout(6000);
  const greyNav = await Promise.all(GUIDE.map((sel) => firstAt(sel, 'true', lastNav)));
  const agesNav = greyNav.map((t) => (t === null ? null : Math.round(t - lastNav)));
  check(agesNav.every((a) => a !== null && a > 4000 && a <= 5600),
    'guidage, plus de position : grisés quand la position a plus de 4 s (contrôle chaque seconde), jamais avant',
    `âge de la position au grisage : ${agesNav.join(' / ')} ms`);
  check(await allAre(GUIDE, 'true'), 'guidage, 6 s sans position : tout grisé', JSON.stringify(await states(GUIDE)));
  check(await page.evaluate(() => !/Signal GPS perdu/.test(document.querySelector('#nav')?.textContent ?? '')),
    'guidage, 6 s sans position : pas encore « Signal GPS perdu » (10 s, inchangé)');
  stopFeed = feedGeo(page, P);
  await page.waitForFunction((t) => window.__fixes.some((x) => x > t), lastNav, { timeout: 5000 });
  const backNav = await page.evaluate((t) => window.__fixes.find((x) => x > t), lastNav);
  check(await waitAll(GUIDE, 'false', 10000), 'guidage, positions de retour à l\'arrêt : actifs de nouveau', JSON.stringify(await states(GUIDE)));
  const onNav = await firstAt('#btn-nav-alt', 'false', backNav);
  const afterNav = onNav === null ? null : Math.round(onNav - backNav);
  check(afterNav !== null && afterNav >= 2900 && afterNav <= 5500, 'guidage : actifs 3 s au moins après la première position de retour',
    `${afterNav} ms`);
  await stopFeed();

  const said = (await page.evaluate(() => window.__spoken ?? [])).slice(spokenBefore);
  check(said.length === 0, 'guidage : rien dit pendant le silence ni au retour des positions', said.join(' | '));
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
  await ctx.close();
}

const only = process.argv[2];
try {
  const all = { layout: layoutChecks, long: longTextCheck, satellite: async (b, u) => { await satelliteThemeCheck(b, u); await satelliteBuildingsCheck(b, u); await satelliteAbroadCheck(b, u); }, context: contextLossCheck,
    parked: parkedCheck, comfort: comfortCheck, destinations: destinationsCheck,
    overview: overviewGpsCheck, press: pressThenTypeCheck, areas: areasCheck, foot: footCheck, rules: rulesCheck,
    drive: driveWindCheck, adr: adrCheck, draw: drawCheck, border: borderCheck, access: accessCheck, winter: winterCheck, euro: euroCheck,
    tolls: tollsCheck, failed: failedCheck, palette: paletteCheck, guidage: guidanceCheck, bandeau: bannerCheck,
    ponts: bridgesCheck, restrictions: restrictionsCheck, poids: weightsCheck, dialog: dialogCheck, vitesse: speedsCheck, directions: directionsCheck, voies: lanesCheck,
    recommande: recommendedTunnelCheck, autres: otherRoutesCheck, reprise: repriseCheck, camion: truckIconCheck,
    carburant: fuelCheck, trafic: trafficCheck, etapes: stopsCheck, 'ligne-etape': stopLineCheck, historique: historyCheck, limites: ruleLimitsCheck,
    preparation: preparationCheck, suggestions: suggestionsCheck, signalements: reportsCheck, lieux: savedPlacesCheck, ami: reportsShareCheck, partage: gpxShareCheck,
    repli: axesFallbackCheck, pastille: roadPillCheck, sensibles: sensitiveCheck, lyon: lyonAutoCheck, interdictions: bansCheck, contournement: detourCheck, hauteurs: heightsCheck, reglages: settingsSectionsCheck, 'fiche-infos': tripInfoCheck, profil: profileCheck, releves: parkSourceCheck, silence: staleFixCheck };
  for (const [name, fn] of Object.entries(all)) {
    if (only && only !== name) continue;
    console.log(`\n— ${name}`);
    try {
      await fn(browser, base);
    } catch (err) {
      check(false, `${name} : scénario interrompu`, err.message.split('\n')[0]);
    }
  }
} finally {
  await browser.close();
  server.close();
}
console.log(failures ? `\n${failures} vérification(s) en échec` : '\nTout est vert');
process.exit(failures ? 1 : 0);


