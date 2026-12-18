// v53 : mémoire de l'itinéraire en arrière-plan (src/lib/route-save.js) et reprise du guidage (resumeNavigation).
// Fixture : ors-directions-sortie.json (itinéraire synthétique déjà utilisé par directions.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ROUTE_SAVE, RESUME_QUESTION, buildSave, checkSave, isValidSave, restoredChoice, saveKey, shouldSave, withoutSecrets,
  resumeVehicleMatch,
} from '../src/lib/route-save.js';
import { vehicleFingerprint, TRIP_VEHICLE } from '../src/lib/trip-vehicle.js';
import { activeVehicle, emptyData } from '../src/lib/store.js';
import { normalizeVehicle } from '../src/lib/vehicle.js';
import { parseDirections } from '../src/lib/ors-response.js';
import { startNavigation, resumeNavigation, updateNavigation } from '../src/lib/navigation.js';

const route = parseDirections(JSON.parse(readFileSync(new URL('./fixtures/ors-directions-sortie.json', import.meta.url), 'utf8')));
const vehicles = [{ id: 'v1', name: 'Porteur' }, { id: 'v2', name: 'Semi' }];
const end = route.coordinates[route.coordinates.length - 1];
const choice = {
  options: [{ key: 'recommended', label: 'Recommandé', route }, { key: 'shortest', label: 'Plus court', route }],
  selected: 1, start: route.coordinates[0], end, restr: null, avoidTolls: true, avoidFerries: false,
  fromLabel: 'Ma position', toLabel: 'Metz', startIsMyPosition: true,
  vehicle: { id: 'v1', name: 'Porteur', weight: 19 }, failures: [new Error('x')],
};
const H = 3600 * 1000;

test('sauvegarde : itinéraire en préparation et guidage, profil par identifiant seulement, aucun secret', () => {
  const plan = buildSave({ kind: 'plan', choice, vehicleId: 'v1', now: 1000 });
  assert.equal(plan.format, ROUTE_SAVE.FORMAT);
  assert.equal(plan.kind, 'plan');
  assert.equal(plan.vehicleId, 'v1');
  assert.equal(plan.choice.vehicle, undefined, 'jamais une copie du profil');
  assert.equal(plan.choice.failures, undefined);
  assert.equal(plan.choice.selected, 1);
  assert.equal(plan.choice.options[0].key, 'recommended', 'clé de variante gardée (pas un secret)');
  assert.equal(plan.progress, undefined);
  const nav = buildSave({ kind: 'nav', choice, vehicleId: 'v1', along: 523.4, segIndex: 7, now: 2000 });
  assert.deepEqual(nav.progress, { along: 523.4, segIndex: 7, nextStop: 0, drivenBefore: 0, tripStartedAt: null, stopsDone: [] });
  // Champ secret glissé n'importe où : retiré.
  const leaky = { ...choice, options: [{ ...choice.options[0], apiKey: 'SECRET1', route: { ...route, meta: { orsKey: 'SECRET2', token: 'SECRET3' } } }] };
  const text = JSON.stringify(buildSave({ kind: 'plan', choice: leaky, vehicleId: 'v1', now: 1 }));
  assert.doesNotMatch(text, /SECRET/);
  assert.deepEqual(withoutSecrets({ a: 1, Authorization: 'x', nested: [{ password: 'p', b: 2 }] }), { a: 1, nested: [{ b: 2 }] });
  // Rien à garder.
  assert.equal(buildSave({ kind: 'plan', choice: null, vehicleId: 'v1', now: 1 }), null);
  assert.equal(buildSave({ kind: 'sim', choice, vehicleId: 'v1', now: 1 }), null);
  assert.equal(buildSave({ kind: 'plan', choice, vehicleId: '', now: 1 }), null);
  assert.equal(buildSave({ kind: 'plan', choice: { ...choice, options: [{ route: { coordinates: [[1, 2]] } }] }, vehicleId: 'v1', now: 1 }), null);
});

test('restauration : moins de 12 h → reprise seule ; plus de 12 h → question ; 12 h pile → reprise', () => {
  const save = buildSave({ kind: 'nav', choice, vehicleId: 'v1', along: 10, now: 0 });
  assert.deepEqual(checkSave(save, { now: 3 * H, vehicles }), { action: 'restore' });
  assert.deepEqual(checkSave(save, { now: 12 * H, vehicles }), { action: 'restore' });
  assert.deepEqual(checkSave(save, { now: 12 * H + 1, vehicles }), { action: 'ask' });
  assert.equal(RESUME_QUESTION, 'Reprendre l\'itinéraire ?');
  const back = restoredChoice(save, vehicles);
  assert.equal(back.vehicle, vehicles[0], 'profil actuel, retrouvé par son identifiant');
  assert.equal(back.selected, 1);
  assert.deepEqual(back.failures, []);
  assert.equal(back.toLabel, 'Metz');
  // Passée par JSON (IndexedDB copie la valeur) : identique.
  assert.deepEqual(checkSave(JSON.parse(JSON.stringify(save)), { now: 1, vehicles }), { action: 'restore' });
});

test('sauvegarde ignorée : rien, format différent, contenu illisible, profil supprimé, date dans le futur', () => {
  const save = buildSave({ kind: 'plan', choice, vehicleId: 'v2', now: 100 });
  assert.deepEqual(checkSave(null, { now: 0, vehicles }), { action: 'none' });
  assert.deepEqual(checkSave(undefined, { now: 0, vehicles }), { action: 'none' });
  assert.equal(checkSave({ ...save, format: 2 }, { now: 200, vehicles }).action, 'ignore');
  assert.equal(checkSave({ ...save, format: 2 }, { now: 200, vehicles }).reason, 'format');
  assert.equal(checkSave({ ...save, kind: 'sim' }, { now: 200, vehicles }).action, 'ignore');
  assert.equal(checkSave({ ...save, choice: { ...save.choice, selected: 9 } }, { now: 200, vehicles }).action, 'ignore');
  assert.equal(checkSave({ ...save, choice: { ...save.choice, end: null } }, { now: 200, vehicles }).action, 'ignore');
  assert.equal(checkSave({ ...save, kind: 'nav' }, { now: 200, vehicles }).action, 'ignore', 'guidage sans progression');
  assert.equal(checkSave('texte', { now: 200, vehicles }).action, 'ignore');
  assert.deepEqual(checkSave(save, { now: 200, vehicles: [vehicles[0]] }), { action: 'ignore', reason: 'vehicle' });
  assert.equal(checkSave(save, { now: 50, vehicles }).action, 'ignore');
  assert.equal(isValidSave(save), true);
  assert.equal(restoredChoice({ ...save, format: 0 }, vehicles), null);
  assert.equal(restoredChoice(save, []), null);
});

test('écritures limitées : au plus toutes les 30 s, tout de suite en arrière-plan ou au changement d\'état', () => {
  const key = saveKey('nav', choice);
  assert.equal(shouldSave(null, { now: 0, key }), true);
  assert.equal(shouldSave({ at: 0, key }, { now: 29999, key }), false);
  assert.equal(shouldSave({ at: 0, key }, { now: 30000, key }), true);
  assert.equal(shouldSave({ at: 0, key }, { now: 10, key, force: true }), true, 'page cachée');
  assert.equal(shouldSave({ at: 0, key }, { now: 10, key: saveKey('plan', choice) }), true, 'guidage ↔ préparation');
  assert.notEqual(saveKey('plan', choice), saveKey('plan', { ...choice, selected: 0, options: [{ route: { coordinates: [[0, 0], [1, 1]] } }] }));
  assert.equal(saveKey('plan', null), 'plan:-');
});

test('reprise du guidage : à l\'étape gardée, consignes passées non rejouées, pas de « Guidage démarré »', () => {
  const st = startNavigation(route, { now: 1000 });
  const total = st.route.line.total;
  const at = st.route.maneuvers[1].at + 50;
  const r = resumeNavigation(st, { along: at, segIndex: 3 });
  assert.equal(r.along, at);
  assert.equal(r.started, true);
  assert.equal(r.resumed, true);
  assert.equal(r.announced[1], 'now', 'manœuvre déjà passée');
  assert.equal(r.announced[st.route.maneuvers.length - 1], undefined, 'arrivée pas encore annoncée');
  assert.equal(resumeNavigation(st, { along: 1e9 }).along, total, 'borné au tracé');
  assert.equal(resumeNavigation(st, { along: -5, segIndex: 1e6 }).segIndex, null);
  // Position suivante sur le tracé, après la manœuvre 1 : aucune annonce de départ ni de la manœuvre passée.
  const p = st.route.line.coords[Math.min(st.route.line.coords.length - 1, 25)];
  const out = updateNavigation(r, { lon: p[0], lat: p[1], accuracy: 5, speed: 20, heading: 45, timestamp: 2000 });
  assert.ok(!out.events.some((e) => e.type === 'speak' && /^Restez à droite\.?$/.test(e.text)), 'consigne passée non rejouée');
});

test('v77 : état du contournement automatique gardé (fait, échec, local) ; « en cours » ou inconnu non gardé', () => {
  for (const st of ['done', 'failed', 'local', 'none']) {
    const save = buildSave({ kind: 'plan', choice: { ...choice, lyonAuto: st }, vehicleId: 'v1', now: 1 });
    assert.equal(save.choice.lyonAuto, st);
    assert.equal(restoredChoice(save, vehicles).lyonAuto, st);
  }
  assert.equal(buildSave({ kind: 'plan', choice: { ...choice, lyonAuto: 'pending' }, vehicleId: 'v1', now: 1 }).choice.lyonAuto, undefined);
  const bad = buildSave({ kind: 'plan', choice, vehicleId: 'v1', now: 1 });
  bad.choice.lyonAuto = 'n importe quoi';
  assert.equal(restoredChoice(bad, vehicles).lyonAuto, undefined);
  assert.equal('lyonAuto' in restoredChoice(buildSave({ kind: 'plan', choice, vehicleId: 'v1', now: 1 }), vehicles), false);
});

test('v79 : état du contournement par tronçons gardé (fait, échec, desserte déclarée) ; « en cours » non gardé', () => {
  for (const st of ['done', 'failed', 'declared', 'off']) {
    const save = buildSave({ kind: 'plan', choice: { ...choice, banAuto: st }, vehicleId: 'v1', now: 1 });
    assert.equal(restoredChoice(save, vehicles).banAuto, st);
  }
  assert.equal(buildSave({ kind: 'plan', choice: { ...choice, banAuto: 'pending' }, vehicleId: 'v1', now: 1 }).choice.banAuto, undefined);
  const bad = buildSave({ kind: 'plan', choice, vehicleId: 'v1', now: 1 });
  bad.choice.banAuto = 'x';
  assert.equal('banAuto' in restoredChoice(bad, vehicles), false);
  // v81 : raison courte d'un échec gardée (clé connue seulement), sinon « calcul impossible » à la reprise.
  const failed = buildSave({ kind: 'plan', choice: { ...choice, banAuto: 'failed', banAutoReason: 'nodetour', banTrace: { legs: [] } }, vehicleId: 'v1', now: 1 });
  assert.equal(failed.choice.banAutoReason, 'nodetour');
  assert.equal('banTrace' in failed.choice, false, 'trace jamais gardée');
  assert.equal(restoredChoice(failed, vehicles).banAutoReason, 'nodetour');
  assert.equal('banAutoReason' in buildSave({ kind: 'plan', choice: { ...choice, banAuto: 'failed', banAutoReason: 'x' }, vehicleId: 'v1', now: 1 }).choice, false);
  assert.equal('banAutoReason' in buildSave({ kind: 'plan', choice: { ...choice, banAuto: 'done', banAutoReason: 'still' }, vehicleId: 'v1', now: 1 }).choice, false);
  const forged = buildSave({ kind: 'plan', choice: { ...choice, banAuto: 'failed' }, vehicleId: 'v1', now: 1 });
  forged.choice.banAutoReason = 'x';
  assert.equal('banAutoReason' in restoredChoice(forged, vehicles), false);
});

test('v78 : réponses « desserte locale » du trajet gardées et nettoyées', () => {
  const save = buildSave({ kind: 'plan', choice: { ...choice, localAnswers: { n59: true, 'X Y': true } }, vehicleId: 'v1', now: 1 });
  assert.deepEqual(save.choice.localAnswers, { n59: true });
  assert.deepEqual(restoredChoice(save, vehicles).localAnswers, { n59: true });
  assert.deepEqual(restoredChoice(buildSave({ kind: 'plan', choice, vehicleId: 'v1', now: 1 }), vehicles).localAnswers, {});
});

test('v95 : fiche reprise seulement avec le profil du calcul (même identifiant et mêmes valeurs, ADR compris)', () => {
  const d = emptyData();
  const a = normalizeVehicle({ id: 'va', name: 'Semi 44 t', height: 4, width: 2.55, length: 16.5, weight: 44, maxSpeed: 90 });
  const b = normalizeVehicle({ id: 'vb', name: 'Porteur', height: 3.6, width: 2.55, length: 10, weight: 19, maxSpeed: 90 });
  const adr = { enabled: true, adrClass: '3', unNumber: '1202', tunnelCode: 'E' };
  const data = { ...d, vehicles: [a, b], activeVehicleId: 'va', settings: { ...d.settings, adr } };
  const calc = activeVehicle(data);
  const save = buildSave({ kind: 'plan', choice: { ...choice, vehicle: calc }, vehicleId: calc.id, now: 1 });
  assert.equal(save.vehicleKey, vehicleFingerprint(calc), 'empreinte du profil du calcul gardée');
  assert.equal(save.choice.vehicle, undefined, 'jamais une copie du profil');
  assert.ok(!JSON.stringify(save).includes('Semi 44 t'), 'aucune valeur du profil en clair');
  assert.equal(isValidSave(JSON.parse(JSON.stringify(save))), true);
  // Même profil (nouvel objet, après un aller-retour JSON) : reprise.
  const copy = JSON.parse(JSON.stringify(save));
  assert.equal(resumeVehicleMatch(copy, activeVehicle(data)), true);
  // Reprise avec le chargement ADR des Réglages (oublié avant la v95 : profil retrouvé par son identifiant seul).
  const back = restoredChoice(copy, [activeVehicle(data)]);
  assert.equal(back.vehicle.hazmat, true);
  assert.equal(back.vehicle.tunnelCode, 'E');
  assert.equal(vehicleFingerprint(back.vehicle), save.vehicleKey);
  // Autre profil actif, valeurs changées, ADR changé : pas de reprise.
  assert.equal(resumeVehicleMatch(copy, activeVehicle({ ...data, activeVehicleId: 'vb' })), false, 'autre identifiant');
  const edited = { ...data, vehicles: [normalizeVehicle({ ...a, weight: 40 }), b] };
  assert.equal(resumeVehicleMatch(copy, activeVehicle(edited)), false, 'valeurs changées');
  assert.equal(resumeVehicleMatch(copy, activeVehicle({ ...data, settings: { ...data.settings, adr: { enabled: false } } })), false, 'ADR changé');
  assert.equal(resumeVehicleMatch(copy, null), false);
  // Sauvegarde d'avant la v95 (identifiant seul) : valeurs inconnues → jamais reprise ; toujours lisible.
  const old = JSON.parse(JSON.stringify(save));
  delete old.vehicleKey;
  assert.equal(isValidSave(old), true);
  assert.equal(resumeVehicleMatch(old, activeVehicle(data)), false);
  // Empreinte d'un autre type : sauvegarde illisible.
  assert.equal(isValidSave({ ...copy, vehicleKey: 12 }), false);
  assert.equal(TRIP_VEHICLE.CHANGED_TEXT, 'Véhicule ou chargement ADR changé : recalcule le trajet.');
});
