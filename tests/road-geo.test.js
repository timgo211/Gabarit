// v94 : écusson de la route sous le camion (road-geo.js) — pastille de la rue et ligne de sortie du guidage.
// Réponses ORS SIMULÉES seulement (tools/make-fixture-road-pill.mjs : tracé = voies de la copie OSM publique, étapes
// inventées) ; aucune vraie réponse ORS, aucune position GPS réelle, aucun appel réseau.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { roadUnderTruck } from '../src/lib/road-geo.js';
import { roadLabel } from '../src/lib/road-badge.js';
import { parseDirections } from '../src/lib/ors-response.js';
import { parseAxesTile, mergeAxesTiles } from '../src/lib/axis-match.js';
import {
  startNavigation, updateNavigation, setNavigationAxes, rerouteDone,
} from '../src/lib/navigation.js';

const NB = ' ';
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
function axesCopy(dir) {
  const base = new URL(`./fixtures/${dir}/`, import.meta.url);
  const index = JSON.parse(readFileSync(new URL('index.json', base), 'utf8'));
  const tiles = readdirSync(base).filter((f) => f !== 'index.json')
    .map((f) => parseAxesTile(JSON.parse(readFileSync(new URL(f, base), 'utf8'))));
  return { data: mergeAxesTiles(tiles), tolerance: index.tolerance };
}
const geoOf = (refs) => ({
  status: 'ok',
  ref: refs.map((r) => (r === 'amb' ? null : r)),
  amb: refs.map((r) => r === 'amb'),
});

test('route retrouvée qui contredit l\'étape : écusson de la géométrie, nom de l\'étape masqué', () => {
  // Étape « A 31 » sur 10 tronçons ; A31, inconnu, puis A6 (sans manœuvre), échangeur inconnu, A6.
  const geo = geoOf(['A31', 'A31', 'A31', null, null, 'A6', 'A6', null, 'A6', 'A6']);
  const step = { name: 'A 31', stepStart: 0 };
  assert.deepEqual(roadUnderTruck(step, 0, geo), { badge: `A${NB}31`, street: '', source: 'geo' });
  assert.equal(roadUnderTruck(step, 3, geo).badge, `A${NB}31`, 'inconnu, jamais contredit : étape ORS gardée');
  assert.deepEqual(roadUnderTruck(step, 5, geo), { badge: `A${NB}6`, street: '', source: 'geo' });
  assert.deepEqual(roadUnderTruck(step, 7, geo), { badge: null, street: '', source: null }, 'contredit plus tôt : ni « A 31 » ni nom');
  assert.equal(roadUnderTruck(step, 9, geo).badge, `A${NB}6`);
});

test('nom contredit : le nom de rue de l\'étape disparaît aussi', () => {
  const geo = geoOf(['A6', 'A6']);
  assert.deepEqual(roadUnderTruck({ name: 'A 31, Autoroute de Lorraine-Bourgogne', stepStart: 0 }, 1, geo),
    { badge: `A${NB}6`, street: '', source: 'geo' });
});

test('tronçon ambigu : aucun écusson (jamais un numéro au hasard)', () => {
  const geo = geoOf(['A31', 'amb', 'amb']);
  const r = roadUnderTruck({ name: 'A 31', stepStart: 0 }, 2, geo);
  assert.equal(r.badge, null);
  // Ambigu sans contradiction : le nom de rue de l'étape reste.
  assert.deepEqual(roadUnderTruck({ name: 'Rue de la Gare', stepStart: 0 }, 1, geoOf(['amb', 'amb'])),
    { badge: null, street: 'Rue de la Gare', source: 'ors' });
});

test('étape nommée sans numéro (RCEA) : écusson N 80 retrouvé, nom gardé', () => {
  const geo = geoOf(['N80', 'N80', 'N80']);
  assert.deepEqual(roadUnderTruck({ name: 'Route Centre-Europe Atlantique', stepStart: 0 }, 1, geo),
    { badge: `N${NB}80`, street: 'Route Centre-Europe Atlantique', source: 'geo' });
});

test('plusieurs numéros : autoroute puis nationale avant la route européenne ; compatibles = pas de contradiction', () => {
  assert.equal(roadUnderTruck({ name: '', stepStart: 0 }, 0, geoOf(['A6;E15;E21'])).badge, `A${NB}6`);
  assert.equal(roadUnderTruck({ name: '', stepStart: 0 }, 0, geoOf(['E15;A6'])).badge, `A${NB}6`);
  assert.equal(roadUnderTruck({ name: '', stepStart: 0 }, 0, geoOf(['N70;E607'])).badge, `N${NB}70`);
  // « A 31, E 21 » et « A31;E21 » se recoupent : nom de rue gardé.
  const r = roadUnderTruck({ name: 'A 31, E 21, Autoroute de Lorraine-Bourgogne', stepStart: 0 }, 0, geoOf(['A31;E21']));
  assert.equal(r.street, 'Autoroute de Lorraine-Bourgogne');
  // Voie retrouvée sans numéro (bretelle) : inconnue, ni confirmée ni contredite.
  assert.equal(roadUnderTruck({ name: 'D 906', stepStart: 0 }, 0, geoOf([''])).badge, `D${NB}906`);
});

test('copie absente, désactivée ou tronçon hors tracé : exactement l\'étape ORS (comme v93)', () => {
  for (const name of ['A 31', 'Route de Lyon, D 306', 'Rue A', 'D 120 E', 'N 83 bis', 'RN7', '']) {
    const label = roadLabel(name);
    const expected = { badge: label.badges[0]?.ref ?? null, street: label.street };
    for (const geo of [null, { status: 'disabled', ref: [], amb: [] }, geoOf(['A6'])]) {
      const seg = geo?.ref?.length ? 5 : 0; // 5 : hors du tableau
      const r = roadUnderTruck({ name, stepStart: 0 }, seg, geo);
      assert.deepEqual({ badge: r.badge, street: r.street }, expected, `${name} / ${geo?.status ?? 'null'}`);
    }
  }
});

// ── Moteur de guidage, tracés simulés ──

const fixAt = (c, t) => ({ lon: c[0], lat: c[1], accuracy: 5, speed: 25, heading: null, timestamp: t });

test('A31 → A6 (étape « A 31 » sur tout le trajet) : « A 31 » au nord, « A 6 » au sud de Beaune', () => {
  const route = parseDirections(fixture('ors-simule-a31-a6.json'));
  const axes = axesCopy('axes-osm-a31-a6');
  const coords = route.coordinates;
  const south = coords.findIndex((c) => c[1] < 46.98);
  assert.ok(south > 0);
  let st = startNavigation(route, { now: 1000, axes });
  // Jamais calculé dans « Démarrer » (geste de l'utilisateur) : seulement par setNavigationAxes, après.
  assert.equal(st.roadGeo, null);
  st = setNavigationAxes(st, axes);
  assert.equal(st.roadGeo?.status, 'ok');
  let r = updateNavigation(st, fixAt(coords[2], 2000));
  assert.equal(r.view.roadName, 'A 31');
  assert.equal(r.view.roadBadge, `A${NB}31`);
  r = updateNavigation(r.state, fixAt(coords[south], 3000));
  assert.equal(r.view.roadName, 'A 31', 'nom d\'étape ORS inchangé (voix, historique)');
  assert.equal(r.view.roadBadge, `A${NB}6`, 'écusson de la route sous le camion');
  assert.equal(r.view.roadStreet, '');
  // Toute la partie au sud de 46,98° N : jamais « A 31 ».
  let t = 4000;
  for (let i = south; i < coords.length - 1; i += 1) {
    r = updateNavigation(r.state, fixAt(coords[i], t += 1000));
    assert.notEqual(r.view.roadBadge, `A${NB}31`, `point ${i}`);
  }
});

test('copie des axes absente : vue identique à v93 (faux « A 31 » encore possible hors ligne)', () => {
  const route = parseDirections(fixture('ors-simule-a31-a6.json'));
  const coords = route.coordinates;
  for (const axes of [null, { data: { lines: [] }, tolerance: 3 }, { data: null, tolerance: 3 }]) {
    let st = setNavigationAxes(startNavigation(route, { now: 1000, axes }), axes);
    let t = 2000;
    for (let i = 1; i < coords.length - 1; i += 7) {
      const r = updateNavigation(st, fixAt(coords[i], t += 1000));
      st = r.state;
      const v93 = roadLabel(r.view.roadName);
      assert.equal(r.view.roadBadge, v93.badges[0]?.ref ?? null);
      assert.equal(r.view.roadStreet, v93.street);
    }
  }
});

test('RCEA (nom d\'étape sans numéro) : écusson N 80, nom gardé', () => {
  const route = parseDirections(fixture('ors-simule-rcea.json'));
  const axes = axesCopy('axes-osm-rcea');
  const st = setNavigationAxes(startNavigation(route, { now: 1000, axes }), axes);
  const r = updateNavigation(st, fixAt(route.coordinates[10], 2000));
  assert.equal(r.view.roadBadge, `N${NB}80`);
  assert.equal(r.view.roadStreet, 'Route Centre-Europe Atlantique');
  // Hors itinéraire / arrivée : rien.
  const off = updateNavigation(r.state, { ...fixAt([4.7, 46.9], 3000), speed: 0 });
  if (!off.view.onRoute) assert.equal(off.view.roadBadge, null);
});

test('recalcul : routes retrouvées oubliées (autre tracé) jusqu\'au prochain setNavigationAxes', () => {
  const a31 = parseDirections(fixture('ors-simule-a31-a6.json'));
  const axes = axesCopy('axes-osm-a31-a6');
  const st = setNavigationAxes(startNavigation(a31, { now: 1000, axes }), axes);
  const done = rerouteDone(st, parseDirections(fixture('ors-simule-a31-a6.json')));
  assert.equal(done.state.roadGeo, null);
  assert.ok(done.state.axesData, 'copie gardée pour le calcul suivant');
  const again = setNavigationAxes(done.state, done.state.axesData);
  assert.equal(again.roadGeoSource, done.state.source);
  // Géométrie d'un autre tracé jamais appliquée.
  const stale = { ...done.state, roadGeo: st.roadGeo, roadGeoSource: st.source };
  const r = updateNavigation(stale, fixAt(a31.coordinates[a31.coordinates.findIndex((c) => c[1] < 46.98)], 2000));
  assert.equal(r.view.roadBadge, `A${NB}31`, 'tracé différent : étape ORS seulement');
});
