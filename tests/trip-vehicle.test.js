// v95 : profil du trajet affiché (src/lib/trip-vehicle.js) : empreinte, effacement au changement de profil,
// « Autres itinéraires » avec le profil du départ, ligne courte au-dessus de « Démarrer », profil à l'arrêt seulement.
// Fixtures seulement (aucun appel réseau).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TRIP_VEHICLE, vehicleFingerprint, sameTripVehicle, vehicleChangeAction, alternativesVehicle, canEditVehicles,
  vehicleLineParts, vehicleLineText,
} from '../src/lib/trip-vehicle.js';
import { computeRouteOptions } from '../src/lib/route-options.js';
import { activeVehicle, createStore, memoryStorage, emptyData } from '../src/lib/store.js';
import { defaultVehicle, normalizeVehicle, NUMERIC_FIELDS, WEIGHT_HINT, validateVehicle } from '../src/lib/vehicle.js';
import { fixture } from './helpers.js';

const METZ = [6.17963, 49.11516];
const NANCY = [6.17829, 48.6903];

/** Données comme dans l'appli : deux profils, A actif, chargement ADR des Réglages au choix. */
function twoProfiles({ adr = null, maxSpeed = 90 } = {}) {
  const a = normalizeVehicle({ id: 'va', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, axleload: 11.5, maxSpeed, critair: '1' });
  const b = normalizeVehicle({ id: 'vb', name: 'Porteur 19 t', height: 3.6, width: 2.55, length: 10, weight: 19, maxSpeed: 90, critair: '2' });
  const d = emptyData();
  return { ...d, vehicles: [a, b], activeVehicleId: 'va', settings: { ...d.settings, ...(adr ? { adr } : {}) } };
}
const ADR_E = { enabled: true, adrClass: '3', unNumber: '1202', tunnelCode: 'E' };
const choiceFor = (data) => ({ options: [{ key: 'recommended' }], selected: 0, vehicle: activeVehicle(data) });

test('empreinte : valeurs seulement (ordre des clés et objet sans effet), chaque valeur compte, jamais une copie', () => {
  const v = defaultVehicle();
  const reordered = Object.fromEntries(Object.entries(v).reverse());
  assert.equal(vehicleFingerprint(v), vehicleFingerprint(reordered), 'ordre des clés sans effet');
  assert.equal(vehicleFingerprint(v), vehicleFingerprint(JSON.parse(JSON.stringify(v))), 'aller-retour JSON sans effet');
  assert.match(vehicleFingerprint(v), /^[0-9a-f]{16}$/, '16 caractères hexadécimaux');
  assert.ok(!vehicleFingerprint(v).includes(v.name), 'jamais une copie lisible du profil');
  for (const [k, val] of [['weight', 40], ['height', 4.1], ['name', 'Autre nom'], ['id', 'autre'], ['euroClass', '6'],
    ['hazmat', true], ['tunnelCode', 'E'], ['maxSpeed', 80], ['combined', true], ['axleload', null]]) {
    assert.notEqual(vehicleFingerprint({ ...v, [k]: val }), vehicleFingerprint(v), `${k} changé → autre empreinte`);
  }
  assert.equal(vehicleFingerprint(null), '');
  assert.equal(vehicleFingerprint(undefined), '');
});

test('effacement : « Utiliser » un autre profil, « Enregistrer » le profil actif, profil actif supprimé → effacé', () => {
  const data = twoProfiles();
  const choice = choiceFor(data);
  // « Utiliser » le profil B.
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle({ ...data, activeVehicleId: 'vb' }) }), 'clear');
  // « Enregistrer » après « Modifier » du profil actif (une valeur changée).
  const edited = { ...data, vehicles: data.vehicles.map((v) => (v.id === 'va' ? normalizeVehicle({ ...v, weight: '40' }) : v)) };
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle(edited) }), 'clear');
  // Profil actif supprimé : le premier restant devient actif.
  const removed = { ...data, vehicles: data.vehicles.filter((v) => v.id !== 'va'), activeVehicleId: 'vb' };
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle(removed) }), 'clear');
  // Chargement ADR changé dans Réglages (il part dans la requête ORS).
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle({ ...data, settings: { ...data.settings, adr: ADR_E } }) }), 'clear');
  assert.equal(TRIP_VEHICLE.CHANGED_TEXT, 'Véhicule ou chargement ADR changé : recalcule le trajet.');
});

test('rien ne change : profil non actif modifié, « Enregistrer » sans changement, guidage, aucun trajet', () => {
  const data = twoProfiles();
  const choice = choiceFor(data);
  const otherEdited = { ...data, vehicles: data.vehicles.map((v) => (v.id === 'vb' ? normalizeVehicle({ ...v, weight: '26' }) : v)) };
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle(otherEdited) }), 'keep', 'profil non actif modifié');
  // Formulaire réenregistré tel quel (valeurs du formulaire en texte, « on » absent de la case).
  const same = data.vehicles[0];
  const raw = Object.fromEntries(Object.entries(same).map(([k, v]) => [k, v === null ? '' : String(v)]));
  delete raw.combined;
  const resaved = { ...data, vehicles: [normalizeVehicle(raw), data.vehicles[1]] };
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle(resaved) }), 'keep', '« Enregistrer » sans changement');
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle({ ...data, activeVehicleId: 'vb' }), navigating: true }), 'keep', 'guidage : inchangé');
  assert.equal(vehicleChangeAction({ choice: null, active: activeVehicle(data) }), 'keep', 'aucun trajet affiché');
  assert.equal(vehicleChangeAction({ choice: { options: [] }, active: activeVehicle(data) }), 'clear', 'trajet sans profil : jamais montré');
  assert.equal(sameTripVehicle(null, activeVehicle(data)), false);
});

test('(a) calcul en cours pendant un changement : le profil figé au début ≠ profil actif à la réponse → fiches écartées', async () => {
  let data = twoProfiles();
  const vehicle = activeVehicle(data); // profil figé au début du calcul (app.js, onSubmit)
  const send = async () => {
    data = { ...data, activeVehicleId: 'vb' }; // « Utiliser » touché pendant la requête
    return fixture('ors-directions-metz-nancy.json');
  };
  const { options } = await computeRouteOptions({ start: METZ, end: NANCY, vehicle, send });
  const choice = { options, selected: 0, vehicle };
  // Contrôle au moment d'afficher (showChoice), sans dépendre d'aucune autre mise à jour.
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle(data) }), 'clear');
  // Sans changement pendant le calcul : affiché.
  const still = twoProfiles();
  const r2 = await computeRouteOptions({ start: METZ, end: NANCY, vehicle: activeVehicle(still), send: async () => fixture('ors-directions-metz-nancy.json') });
  assert.equal(vehicleChangeAction({ choice: { options: r2.options, selected: 0, vehicle: activeVehicle(still) }, active: activeVehicle(still) }), 'keep');
});

test('(b) calcul sans changement → fiche gardée : ADR actif, vitesse max 70 (envoyée à 80), après rechargement aussi', async () => {
  const data = twoProfiles({ adr: ADR_E, maxSpeed: 70 });
  const vehicle = activeVehicle(data); // choice.vehicle (app.js : const vehicle = activeVehicle(data))
  const before = JSON.parse(JSON.stringify(vehicle));
  const sent = [];
  const { options } = await computeRouteOptions({
    start: METZ, end: NANCY, vehicle, send: async (req) => { sent.push(req); return fixture('ors-directions-metz-nancy.json'); },
  });
  assert.ok(sent.length >= 1);
  assert.ok(sent.every((r) => r.body.maximum_speed === 80), 'vitesse envoyée à 80 (minimum ORS)');
  assert.ok(sent.every((r) => r.body.options.profile_params.restrictions.hazmat === true), 'ADR envoyé');
  assert.deepEqual(vehicle, before, 'profil du calcul jamais modifié par le calcul');
  assert.equal(vehicle.maxSpeed, 70);
  const choice = { options, selected: 0, vehicle };
  // Nouvel objet à chaque appel (withAdr) : même empreinte.
  assert.notEqual(activeVehicle(data), vehicle);
  assert.equal(vehicleFingerprint(choice.vehicle), vehicleFingerprint(activeVehicle(data)));
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle(data) }), 'keep', 'aucun faux effacement juste après le calcul');
  // Enregistré puis rechargé (store.save / store.load : sanitizeData) : même empreinte.
  const store = createStore(memoryStorage());
  store.save(data);
  const reloaded = store.load();
  assert.equal(vehicleFingerprint(activeVehicle(reloaded)), vehicleFingerprint(choice.vehicle), 'après rechargement');
  assert.equal(vehicleChangeAction({ choice, active: activeVehicle(reloaded) }), 'keep');
});

test('« Autres itinéraires » : profil du départ (choice.vehicle), jamais le profil actif', () => {
  const data = twoProfiles();
  const choice = choiceFor(data);
  const now = { ...data, activeVehicleId: 'vb' };
  assert.equal(alternativesVehicle(choice), choice.vehicle);
  assert.notEqual(alternativesVehicle(choice).id, activeVehicle(now).id);
  assert.equal(alternativesVehicle(choice).weight, 44);
  assert.equal(alternativesVehicle(null), null);
  assert.equal(alternativesVehicle({ options: [] }), null);
});

test('profil à l\'arrêt seulement : à l\'arrêt confirmé, jamais en roulant, vitesse inconnue ni guidage', () => {
  assert.equal(canEditVehicles({ parked: true }), true);
  assert.equal(canEditVehicles({ parked: false }), false);
  assert.equal(canEditVehicles({}), false, 'vitesse inconnue = en mouvement');
  assert.equal(canEditVehicles({ parked: 'oui' }), false);
  assert.equal(canEditVehicles({ parked: true, navigating: true }), false, 'jamais pendant le guidage');
  assert.equal(TRIP_VEHICLE.PARKED_TEXT, 'Véhicule : disponible à l\'arrêt.');
  assert.equal(TRIP_VEHICLE.PARKED_ONLY_TEXT, 'Disponible à l\'arrêt');
});

test('ligne au-dessus de « Démarrer » : « 🚚 Nom · 44 t · H 4,00 m », virgule, valeur manquante à vérifier', () => {
  assert.equal(vehicleLineText({ name: 'Semi 44 t', weight: 44, height: 4 }), '🚚 Semi 44 t · 44 t · H 4,00 m');
  assert.deepEqual(vehicleLineParts({ name: 'Porteur', weight: 7.5, height: 3.85 }), { name: '🚚 Porteur', weight: '7,5 t', height: 'H 3,85 m' });
  assert.equal(vehicleLineParts({ name: 'X', weight: 19.25, height: 3.6 }).weight, '19,25 t');
  assert.equal(vehicleLineParts({ name: 'X', weight: 19.25, height: 3.6 }).height, 'H 3,60 m');
  assert.deepEqual(vehicleLineParts({ name: '  ' }), { name: '🚚 Véhicule', weight: 'poids à vérifier', height: 'hauteur à vérifier' });
  assert.ok(!vehicleLineText({ name: 'Semi', weight: 44, height: 4 }).includes('…'));
});

test('libellé du poids : « PTAC / PTRA (ensemble) », clé weight inchangée, aide avec la source', () => {
  assert.equal(NUMERIC_FIELDS.weight.label, 'PTAC / PTRA (ensemble)');
  assert.equal(NUMERIC_FIELDS.weight.hint, WEIGHT_HINT);
  assert.equal(WEIGHT_HINT, 'Poids autorisé de la carte grise. Pour un ensemble (semi, train routier) : le PTRA, par exemple 44 t. Les panneaux de poids (B13) visent ce poids, pas le poids réel. Source : annexe de l\'arrêté du 24 novembre 1967 (IISR), version consolidée de juin 2022.');
  // Ancienne sauvegarde : champ weight lu sans changement.
  const old = normalizeVehicle({ id: 'v1', name: 'Ancien', height: 4, width: 2.55, length: 16.5, weight: 44, maxSpeed: 90 });
  assert.equal(old.weight, 44);
  assert.equal(validateVehicle(old).valid, true);
  assert.match(validateVehicle({ ...old, weight: null }).errors.weight, /^PTAC \/ PTRA \(ensemble\) obligatoire\.$/);
});
