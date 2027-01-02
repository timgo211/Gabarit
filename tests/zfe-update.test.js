// Outil de mise à jour des ZFE : une panne passagère de la liste des noms ne doit pas renommer les zones (28/12/2026).
// Aucun réseau : fetch simulé, attentes à 0 ; on compte les appels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readOnline } from '../tools/zfe-update.mjs';
import { convertBnzfe } from '../src/lib/zfe-convert.js';

const file = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const FILES = {
  'https://exemple.test/aires.geojson': file('bnzfe-aires.json'),
  'https://exemple.test/voies.geojson': file('bnzfe-voies.json'),
  'https://exemple.test/zfe_ids.csv': file('bnzfe-ids.csv'),
};
const DATASET = JSON.stringify({
  last_update: '2026-12-17T15:30:06',
  resources: [
    { title: 'Identifiants des ZFE', url: 'https://exemple.test/zfe_ids.csv' },
    { title: 'aires.geojson', url: 'https://exemple.test/aires.geojson' },
    { title: 'voies.geojson', url: 'https://exemple.test/voies.geojson' },
  ],
});

/** fetch simulé : `failures[partie d'adresse]` = nombre de réponses 503 avant la bonne. */
function online(failures = {}, files = FILES) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const key = Object.keys(failures).find((k) => url.includes(k));
    if (key && failures[key] > 0) { failures[key] -= 1; return new Response('', { status: 503 }); }
    return new Response(files[url] ?? DATASET);
  };
  return { calls, opts: { fetchImpl, waits: [0, 0, 0] } };
}

async function quiet(fn) {
  const log = console.log;
  console.log = () => {};
  try { return await fn(); } finally { console.log = log; }
}

test('identifiants en erreur 503 une fois : nouvel essai, la zone garde son vrai nom', async () => {
  const { calls, opts } = online({ zfe_ids: 1 });
  const { aires, voies, ids, updated } = await quiet(() => readOnline(opts));
  assert.equal(calls.filter((u) => u.includes('zfe_ids')).length, 2);
  assert.equal(updated, '2026-12-17');
  const { data } = convertBnzfe(aires, voies, ids, { updated });
  assert.equal(data.zones.find((z) => z.id === '200046977-ZFE-001').name, 'Métropole de Lyon');
});

test('identifiants toujours en erreur, ou vides : échec après 4 essais, rien à écrire', async () => {
  const { calls, opts } = online({ zfe_ids: Infinity });
  await assert.rejects(quiet(() => readOnline(opts)), /Téléchargement impossible \(HTTP 503\).*zfe_ids/);
  assert.equal(calls.filter((u) => u.includes('zfe_ids')).length, 4);
  const empty = online({}, { ...FILES, 'https://exemple.test/zfe_ids.csv': '<html></html>' });
  await assert.rejects(quiet(() => readOnline(empty.opts)), /Identifiants illisibles/);
});

test('tronçons en erreur : zones seules, comme avant', async () => {
  const { opts } = online({ voies: Infinity });
  const { aires, voies } = await quiet(() => readOnline(opts));
  assert.equal(voies, null);
  assert.ok(aires.features.length > 0);
});
