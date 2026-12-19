// v97 : relevé GPS trop ancien (> 4 s) = vitesse inconnue = en mouvement. Horloge fausse : aucun temps réel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIX_MAX_AGE_MS, fixFresh, parkOnFix, parkedAt, createParkTracker } from '../src/lib/fix-age.js';
import { PARK } from '../src/lib/nav-layout.js';

const T0 = 1_000_000;

test('une seule constante : 4 000 ms ; règle « à l\'arrêt » inchangée (< 5 km/h pendant 3 s)', () => {
  assert.equal(FIX_MAX_AGE_MS, 4000);
  assert.deepEqual({ ...PARK }, { KMH: 5, MS: 3000 });
});

test('fixFresh : 3,9 s → frais ; 4 s → frais ; 4,1 s → trop ancien ; inconnu ou futur → trop ancien', () => {
  assert.equal(fixFresh(T0, T0), true);
  assert.equal(fixFresh(T0, T0 + 3900), true);
  assert.equal(fixFresh(T0, T0 + 4000), true);
  assert.equal(fixFresh(T0, T0 + 4100), false);
  for (const at of [null, undefined, NaN, '1000000']) assert.equal(fixFresh(at, T0), false, String(at));
  assert.equal(fixFresh(T0, NaN), false);
  assert.equal(fixFresh(T0 + 1, T0), false, 'horloge reculée : âge négatif = trop ancien');
});

/** Relevés à 0 km/h toutes les `step` ms, n fois, à partir de t ; renvoie le tracker. */
function still(tr, t, n, step = 1000) {
  for (let i = 0; i < n; i += 1) tr.fix(0, t + i * step);
  return t + (n - 1) * step;
}

test('guidage : relevés chaque seconde → à l\'arrêt 3 s après le premier relevé lent', () => {
  const tr = createParkTracker();
  const seen = [];
  for (let i = 0; i < 6; i += 1) { tr.fix(0, T0 + i * 1000); seen.push(tr.parked(T0 + i * 1000)); }
  assert.deepEqual(seen, [false, false, false, true, true, true]);
  assert.equal(tr.at, T0 + 5000);
});

test('guidage : lecture à 3,9 s du dernier relevé → gardé ; 4,1 s → en mouvement (sans nouveau relevé)', () => {
  const tr = createParkTracker();
  const last = still(tr, T0, 5);
  assert.equal(tr.parked(last), true);
  assert.equal(tr.parked(last + 3900), true);
  assert.equal(tr.parked(last + 4100), false);
  assert.equal(parkedAt(null, last), false);
});

test('guidage : trou de 4,1 s puis relevés → 3 s de nouveau ; trou de 3,9 s → arrêt gardé', () => {
  const a = createParkTracker();
  let t = still(a, T0, 5);
  t += 4100;
  a.fix(0, t);
  assert.equal(a.parked(t), false, 'état oublié après le trou');
  a.fix(0, t + 2000);
  assert.equal(a.parked(t + 2000), false, '2 s seulement');
  a.fix(0, t + 3000);
  assert.equal(a.parked(t + 3000), true, '3 s après le retour des relevés');
  const b = createParkTracker();
  t = still(b, T0, 5);
  t += 3900;
  b.fix(0, t);
  assert.equal(b.parked(t), true, 'trou de 3,9 s : arrêt gardé');
});

test('guidage : vitesse inconnue ou ≥ 5 km/h → en mouvement (règle inchangée)', () => {
  const tr = createParkTracker();
  const t = still(tr, T0, 5);
  tr.fix(null, t + 1000);
  assert.equal(tr.parked(t + 1000), false);
  tr.fix(0, t + 2000);
  tr.fix(6, t + 3000);
  assert.equal(tr.parked(t + 3000), false);
});

test('guidage : sync → changed seulement quand l\'état effectif change (aucun onChange en boucle)', () => {
  const tr = createParkTracker();
  const calls = [];
  const sync = (now) => { const r = tr.sync(now); if (r.changed) calls.push(r.parked); };
  for (let i = 0; i < 6; i += 1) { tr.fix(0, T0 + i * 1000); sync(T0 + i * 1000); }
  // Contrôle chaque seconde pendant 10 s sans relevé : un seul passage à false.
  for (let i = 1; i <= 10; i += 1) sync(T0 + 5000 + i * 1000);
  assert.deepEqual(calls, [true, false]);
  // Relevés de retour : un seul true, 3 s après.
  const back = T0 + 20_000;
  for (let i = 0; i < 6; i += 1) { tr.fix(0, back + i * 1000); sync(back + i * 1000); sync(back + i * 1000 + 500); }
  assert.deepEqual(calls, [true, false, true]);
});

test('guidage : horloge reculée → en mouvement, puis 3 s de nouveau', () => {
  const tr = createParkTracker();
  const t = still(tr, T0, 5);
  assert.equal(tr.parked(t - 60_000), false, 'lecture avant le relevé : trop ancien');
  const back = t - 60_000;
  tr.fix(0, back);
  assert.equal(tr.parked(back), false, 'relevé « avant » le précédent : état oublié');
  still(tr, back, 4);
  assert.equal(tr.parked(back + 3000), true);
});

test('parkOnFix : garde l\'heure du relevé ; précédent sans heure (état « en mouvement ») = départ à zéro', () => {
  const p = parkOnFix({ since: null, parked: false }, 0, T0);
  assert.deepEqual(p, { since: T0, parked: false, at: T0 });
  const q = parkOnFix(p, 0, T0 + 3000);
  assert.deepEqual(q, { since: T0, parked: true, at: T0 + 3000 });
  assert.deepEqual(parkOnFix(q, 0, T0 + 7100), { since: T0 + 7100, parked: false, at: T0 + 7100 });
});
