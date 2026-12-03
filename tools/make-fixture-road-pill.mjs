#!/usr/bin/env node
// v94 : réponses ORS SIMULÉES pour les tests de l'écusson de la pastille (route sous le camion, axis-match.js) :
// jamais une vraie réponse ORS, jamais une position GPS réelle, aucun lieu réel de départ ni d'arrivée. Le tracé est
// une suite de voies de la copie publique data/axes-osm/ (© contributeurs OpenStreetMap, ODbL), suivies bout à bout
// dans le sens des nœuds ; les étapes sont inventées pour reproduire deux cas vus en guidage (03/12/2026) :
// - « A 31 » sur tout le trajet alors que le tracé passe de l'A31 à l'A6 au sud de Beaune (≈ 47,02° N) sans manœuvre
//   (ORS garde le nom de la première route jusqu'à la consigne suivante) ;
// - la RCEA (N80) près de 46,75° N avec un nom d'étape sans numéro (« Route Centre-Europe Atlantique »).
// Aucun appel réseau.
//
// Usage (déterministe ; à relancer seulement si data/axes-osm/ change), puis l'extraction des cases :
//   node tools/make-fixture-road-pill.mjs
//   node tools/make-fixture-axes.mjs tests/fixtures/ors-simule-a31-a6.json tests/fixtures/axes-osm-a31-a6
//   node tools/make-fixture-axes.mjs tests/fixtures/ors-simule-rcea.json tests/fixtures/axes-osm-rcea

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseAxesTile, mergeAxesTiles } from '../src/lib/axis-match.js';
import { haversine } from '../src/lib/nav-geo.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'data/axes-osm');

function lines(tiles) {
  return mergeAxesTiles(tiles.filter((t) => existsSync(join(SRC, `${t}.json`)))
    .map((t) => parseAxesTile(JSON.parse(readFileSync(join(SRC, `${t}.json`), 'utf8'))))).lines;
}

const key = (p) => `${Math.round(p[0] * 1e5)}_${Math.round(p[1] * 1e5)}`;

/**
 * Suit les voies bout à bout depuis `start` (premier point d'une voie), en préférant les références `prefer` dans
 * l'ordre (la référence en cours d'abord), jusqu'à `stop(point)`.
 */
function chain(all, start, prefer, stop, maxLines = 400) {
  const byStart = new Map();
  for (const l of all) {
    const k = key(l.coords[0]);
    if (!byStart.has(k)) byStart.set(k, []);
    byStart.get(k).push(l);
  }
  const out = [start];
  let at = start;
  let cur = prefer[0];
  for (let n = 0; n < maxLines; n += 1) {
    const cands = (byStart.get(key(at)) ?? []).filter((l) => l.cls <= 1);
    const order = [cur, ...prefer.filter((r) => r !== cur)];
    let next = null;
    for (const r of order) {
      next = cands.find((l) => l.refs.includes(r));
      if (next) { cur = r; break; }
    }
    if (!next) break;
    for (const p of next.coords.slice(1)) {
      out.push(p);
      if (stop(p)) return out;
    }
    at = next.coords.at(-1);
  }
  return out;
}

function simulated(coords, steps) {
  let dist = 0;
  const cum = [0];
  for (let i = 1; i < coords.length; i += 1) { dist += haversine(coords[i - 1], coords[i]); cum.push(dist); }
  const kmh = 80;
  const seg = (a, b) => ({ d: Math.round(cum[b] - cum[a]), t: Math.round((cum[b] - cum[a]) / (kmh / 3.6)) });
  const lons = coords.map((c) => c[0]); const lats = coords.map((c) => c[1]);
  const n = coords.length - 1;
  const outSteps = steps.map((s, i) => {
    const to = i + 1 < steps.length ? steps[i + 1].from : n;
    const { d, t } = s.type === 10 ? { d: 0, t: 0 } : seg(s.from, to);
    return { distance: d, duration: t, type: s.type, instruction: s.instruction, name: s.name, way_points: [s.from, s.type === 10 ? n : to] };
  });
  return {
    type: 'FeatureCollection',
    bbox: [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)],
    features: [{
      bbox: [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)],
      type: 'Feature',
      properties: {
        segments: [{ distance: Math.round(dist), duration: Math.round(dist / (kmh / 3.6)), steps: outSteps }],
        summary: { distance: Math.round(dist), duration: Math.round(dist / (kmh / 3.6)) },
        way_points: [0, n],
      },
      geometry: { coordinates: coords.map((c) => [Number(c[0].toFixed(5)), Number(c[1].toFixed(5))]), type: 'LineString' },
    }],
    metadata: {
      attribution: 'SIMULÉ (tools/make-fixture-road-pill.mjs) : tracé = voies de data/axes-osm/ (© contributeurs OpenStreetMap, ODbL), étapes inventées ; pas une réponse ORS',
      service: 'routing',
      query: { profile: 'driving-hgv', format: 'geojson', units: 'm', language: 'fr' },
    },
  };
}

// ── A31 → A6 (au sud de Beaune), arrêt vers 46,76° N ──
const a31Start = [4.96893, 47.1264]; // début d'une voie A31 vers le sud (copie du dépôt)
const a = chain(lines(['4_47', '4_46']), a31Start, ['A31', 'A6'], (p) => p[1] < 46.76);
const aLast = a.length - 1;
writeFileSync(join(ROOT, 'tests/fixtures/ors-simule-a31-a6.json'), `${JSON.stringify(simulated(a, [
  { from: 0, type: 11, instruction: 'Démarrez en direction du Sud-Ouest sur A 31', name: 'A 31' },
  { from: aLast, type: 10, instruction: 'Arrivée', name: '-' },
]))}\n`);

// ── RCEA (N80) vers l'ouest, nom d'étape sans numéro ──
const nStart = [4.82187, 46.75543];
const r = chain(lines(['4_46']), nStart, ['N80'], (p) => p[0] < 4.5);
const rLast = r.length - 1;
writeFileSync(join(ROOT, 'tests/fixtures/ors-simule-rcea.json'), `${JSON.stringify(simulated(r, [
  { from: 0, type: 11, instruction: 'Démarrez en direction de l’Ouest sur Route Centre-Europe Atlantique', name: 'Route Centre-Europe Atlantique' },
  { from: rLast, type: 10, instruction: 'Arrivée', name: '-' },
]))}\n`);

process.stdout.write(`A31 → A6 : ${a.length} points ; RCEA : ${r.length} points\n`);
