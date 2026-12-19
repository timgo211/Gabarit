// v96 : source unique des relevés GPS hors guidage (« à l'arrêt », R412-6-2). Faux GPS, faux minuteur, fausse horloge
// et fausses microtâches : on compte les appels, rien n'est minuté.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createParkSource, PARK_SOURCE } from '../src/lib/park-source.js';

function makeEnv({ visible = true, noGeo = false } = {}) {
  const e = { clock: 0, pending: [], calls: 0, intervals: new Map(), nextId: 1, micro: [], opts: null };
  const geo = noGeo ? null : {
    getCurrentPosition(ok, err, opts) { e.calls += 1; e.opts = opts; e.pending.push({ ok, err }); },
  };
  e.source = createParkSource({
    geo,
    now: () => e.clock,
    visible,
    setInterval: (fn, ms) => { const id = e.nextId; e.nextId += 1; e.intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { e.intervals.delete(id); },
    queueMicrotask: (fn) => { e.micro.push(fn); },
  });
  /** Un tour de minuteur (2 s). */
  e.tick = () => { e.clock += PARK_SOURCE.PERIOD_MS; for (const { fn } of [...e.intervals.values()]) fn(); };
  /** Répond à la plus ancienne demande en cours (vitesse en m/s, null = non donnée). */
  e.reply = (speed = 0, { accuracy = 5, lon = 4.8357, lat = 45.764 } = {}) => {
    const p = e.pending.shift();
    p.ok({ coords: { longitude: lon, latitude: lat, accuracy, speed } });
  };
  e.fail = () => { e.pending.shift().err({ code: 3, message: 'Timeout expired' }); };
  e.flush = () => { while (e.micro.length) e.micro.shift()(); };
  /** n tours, chacun suivi de la réponse. */
  e.run = (n, speed = 0, opts) => { for (let i = 0; i < n; i += 1) { e.tick(); while (e.pending.length) e.reply(speed, opts); } };
  e.user = () => { const log = []; const u = e.source.user((p) => log.push(p)); return { u, log }; };
  return e;
}

/** Un utilisateur qui regarde et une source à l'arrêt confirmé (relevés 0, 2, 4 s). */
function parkedEnv(n = 1) {
  const e = makeEnv();
  const users = Array.from({ length: n }, () => e.user());
  for (const x of users) x.u.watch(true);
  e.reply(0);
  e.run(2, 0);
  e.flush();
  return { e, users };
}

test('0 utilisateur : aucun relevé, aucun minuteur', () => {
  const e = makeEnv();
  const { u, log } = e.user(); // créé mais ne regarde pas
  for (let i = 0; i < 5; i += 1) e.tick();
  assert.equal(e.calls, 0);
  assert.equal(e.intervals.size, 0);
  assert.equal(e.source.running, false);
  assert.equal(u.parked, false);
  assert.deepEqual(log, []);
});

test('1 utilisateur : un relevé tout de suite puis un toutes les 2 s, options inchangées, à l\'arrêt après 3 s', () => {
  const e = makeEnv();
  const { u, log } = e.user();
  u.watch(true);
  assert.equal(e.calls, 1, 'premier relevé tout de suite');
  assert.equal([...e.intervals.values()][0].ms, 2000);
  assert.deepEqual(e.opts, { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 });
  e.reply(0); // t = 0 : 0 km/h
  assert.equal(u.parked, false);
  e.run(1, 0); // t = 2 s
  assert.equal(u.parked, false, '2 s < 3 s');
  e.run(1, 0); // t = 4 s
  assert.equal(u.parked, true);
  assert.equal(e.calls, 3);
  assert.deepEqual(log, [true]);
  e.run(3, 0);
  assert.deepEqual(log, [true], 'aucun onChange tant que rien ne change');
});

test('4 utilisateurs : exactement un relevé par tour, tous à l\'arrêt ensemble', () => {
  const e = makeEnv();
  const users = [e.user(), e.user(), e.user(), e.user()];
  for (const x of users) x.u.watch(true);
  assert.equal(e.calls, 1, 'un seul relevé pour 4');
  assert.equal(e.intervals.size, 1, 'un seul minuteur');
  e.reply(0);
  e.run(5, 0);
  assert.equal(e.calls, 6, '1 + 5 tours');
  for (const x of users) { assert.equal(x.u.parked, true); assert.deepEqual(x.log, [true]); }
  // Une demande à la fois : tours sautés tant que la réponse n'est pas arrivée.
  e.tick();
  e.tick();
  e.tick();
  assert.equal(e.calls, 7);
  assert.equal(e.pending.length, 1);
});

test('arrivée : source à l\'arrêt → à l\'arrêt tout de suite, prévenu à la microtâche ; source en mouvement → non', () => {
  const { e, users: [a] } = parkedEnv();
  const b = e.user();
  b.u.watch(true);
  assert.equal(b.u.parked, true, 'tout de suite');
  assert.deepEqual(b.log, [], 'jamais pendant watch()');
  e.flush();
  assert.deepEqual(b.log, [true]);
  const calls = e.calls;
  assert.equal(calls, 3, 'aucun relevé de plus pour un nouvel utilisateur');
  // La source repart : tous en mouvement.
  e.run(1, 10); // 36 km/h
  assert.deepEqual(a.log, [true, false]);
  assert.deepEqual(b.log, [true, false]);
  const c = e.user();
  c.u.watch(true);
  e.flush();
  assert.equal(c.u.parked, false);
  assert.deepEqual(c.log, []);
});

test('watch(true) deux fois → un seul onChange(true) ; watch(false) sans regarder → aucun effet', () => {
  const { e } = parkedEnv();
  const b = e.user();
  b.u.watch(true);
  b.u.watch(true);
  e.flush();
  assert.deepEqual(b.log, [true]);
  // Utilisateur qui regarde une source en mouvement, watch(true) répété, puis la source s'arrête : un seul onChange.
  const e2 = makeEnv();
  const c = e2.user();
  c.u.watch(true);
  c.u.watch(true);
  assert.equal(e2.calls, 1);
  e2.reply(0);
  e2.run(2, 0);
  c.u.watch(true);
  e2.flush();
  assert.deepEqual(c.log, [true]);
  // watch(false) sur un utilisateur qui ne regarde pas.
  const d = e2.user();
  const calls = e2.calls;
  d.u.watch(false);
  e2.flush();
  assert.deepEqual(d.log, []);
  assert.equal(e2.calls, calls);
  assert.equal(e2.source.running, true);
  assert.deepEqual(c.log, [true]);
});

test('watch(true) puis watch(false) avant la microtâche → aucun onChange ; relu à la microtâche', () => {
  const { e } = parkedEnv();
  const b = e.user();
  b.u.watch(true);
  b.u.watch(false);
  e.flush();
  assert.deepEqual(b.log, [], 'ni true ni false');
  assert.equal(b.u.parked, false);
  // La source repart avant la microtâche : rien.
  const c = e.user();
  c.u.watch(true);
  assert.equal(c.u.parked, true);
  e.run(1, 10);
  e.flush();
  assert.deepEqual(c.log, []);
  assert.equal(c.u.parked, false);
  // Arrêt puis reprise avant la microtâche : un seul onChange(true).
  const { e: e3 } = parkedEnv();
  const d = e3.user();
  d.u.watch(true);
  d.u.watch(false);
  d.u.watch(true);
  e3.flush();
  assert.deepEqual(d.log, [true]);
});

test('départ : onChange(false) tout de suite, les autres inchangés ; dernier départ : plus aucun relevé, 3 s de nouveau', () => {
  const { e, users: [a, b] } = parkedEnv(2);
  b.u.watch(false);
  assert.deepEqual(b.log, [true, false], 'tout de suite');
  assert.equal(b.u.parked, false);
  assert.equal(a.u.parked, true);
  assert.deepEqual(a.log, [true]);
  assert.equal(e.source.running, true);
  a.u.watch(false);
  assert.deepEqual(a.log, [true, false]);
  assert.equal(e.source.running, false);
  assert.equal(e.intervals.size, 0);
  const calls = e.calls;
  e.tick();
  e.tick();
  assert.equal(e.calls, calls, 'aucun relevé sans utilisateur');
  a.u.watch(true);
  assert.equal(e.calls, calls + 1, 'relevé tout de suite au retour');
  e.reply(0);
  e.run(1, 0);
  assert.equal(a.u.parked, false, 'état remis à zéro : 3 s de nouveau');
  e.run(1, 0);
  assert.equal(a.u.parked, true);
});

test('erreur GPS ou délai dépassé : tous en mouvement en même temps, 3 s de nouveau', () => {
  const { e, users } = parkedEnv(3);
  e.tick();
  e.fail();
  for (const x of users) { assert.equal(x.u.parked, false); assert.deepEqual(x.log, [true, false]); }
  assert.equal(e.source.running, true, 'les relevés continuent');
  e.run(1, 0);
  e.run(1, 0);
  assert.equal(users[0].u.parked, false, '2 s après l\'erreur : pas encore');
  e.run(1, 0);
  for (const x of users) assert.deepEqual(x.log, [true, false, true]);
  // Après une erreur, vitesse non donnée : aucun relevé précédent → inconnue → en mouvement.
  e.tick();
  e.fail();
  e.run(1, null);
  assert.equal(users[0].u.parked, false);
});

test('page cachée : aucun relevé, tous en mouvement ; visible : relevé tout de suite, 3 s de nouveau', () => {
  const { e, users: [a, b] } = parkedEnv(2);
  e.source.setVisible(false);
  assert.deepEqual(a.log, [true, false]);
  assert.deepEqual(b.log, [true, false]);
  assert.equal(e.source.running, false);
  const calls = e.calls;
  for (let i = 0; i < 5; i += 1) e.tick();
  assert.equal(e.calls, calls);
  // Un utilisateur qui commence à regarder pendant que la page est cachée : aucun relevé.
  const c = e.user();
  c.u.watch(true);
  assert.equal(e.calls, calls);
  e.source.setVisible(true);
  assert.equal(e.calls, calls + 1);
  e.reply(0);
  e.run(1, 0);
  assert.equal(a.u.parked, false);
  e.run(1, 0);
  for (const x of [a, b, c]) assert.equal(x.u.parked, true);
  // Page cachée dès le départ : rien.
  const h = makeEnv({ visible: false });
  h.user().u.watch(true);
  assert.equal(h.calls, 0);
});

test('vitesse inconnue = en mouvement : sans vitesse ni relevé précédent, précision 80 m, GPS absent', () => {
  const e = makeEnv();
  const { u } = e.user();
  u.watch(true);
  e.reply(null); // premier relevé sans vitesse : inconnue
  assert.equal(u.parked, false);
  e.run(5, null, { accuracy: 80 }); // déduite impossible (précision > 50 m)
  assert.equal(u.parked, false);
  // Même position, précision 5 m, vitesse non donnée : déduite 0 km/h (dès le 2e relevé précis) → à l'arrêt après 3 s.
  e.run(3, null, { accuracy: 5 });
  assert.equal(u.parked, false, 'arrêt depuis 2 s seulement');
  e.run(1, null, { accuracy: 5 });
  assert.equal(u.parked, true);
  const n = makeEnv({ noGeo: true });
  const x = n.user();
  x.u.watch(true);
  n.tick();
  n.tick();
  n.flush();
  assert.equal(x.u.parked, false);
  assert.deepEqual(x.log, []);
});

test('une demande à la fois ; réponse arrivée après un arrêt : ignorée (ni « à l\'arrêt » ni vitesse déduite)', () => {
  const e = makeEnv();
  const { u, log } = e.user();
  u.watch(true);
  e.tick();
  e.tick();
  assert.equal(e.calls, 1, 'tours sautés pendant la demande');
  u.watch(false);
  e.reply(0); // réponse de la session arrêtée
  assert.equal(u.parked, false);
  assert.deepEqual(log, []);
  // Reprise alors qu'une vieille demande traîne : jamais deux à la fois.
  const e2 = makeEnv();
  const a = e2.user();
  a.u.watch(true);
  e2.source.setVisible(false);
  e2.source.setVisible(true);
  assert.equal(e2.calls, 1, 'vieille demande en cours : pas de seconde');
  e2.reply(null, { accuracy: 5 }); // vieille réponse : ignorée, ne sert pas de relevé précédent
  e2.run(1, null); // t = 2 s : premier relevé neuf, sans vitesse ni précédent → inconnue
  e2.run(1, null); // t = 4 s : déduite 0 km/h, arrêt depuis 4 s
  e2.run(1, null); // t = 6 s : 2 s seulement
  assert.equal(a.u.parked, false, 'la vieille réponse n\'a pas servi');
  e2.run(1, null); // t = 8 s
  assert.equal(a.u.parked, true);
});

test('un onChange qui arrête un autre utilisateur pendant la diffusion : sans erreur', () => {
  const e = makeEnv();
  const logB = [];
  const b = e.source.user((p) => logB.push(p));
  const a = e.source.user((p) => { if (p) b.watch(false); });
  a.watch(true);
  b.watch(true);
  e.reply(0);
  e.run(2, 0);
  assert.equal(a.parked, true);
  assert.equal(b.parked, false);
  assert.ok(logB.length <= 2 && logB.at(-1) !== true);
});

// ───────── v97 : relevé trop ancien (> 4 s, fix-age.js) = vitesse inconnue = en mouvement ─────────
// parkedEnv : relevés à 0, 2 et 4 s → horloge à 4 s, dernier relevé reçu à 4 s.

test('v97 : getter entre deux tours : relevé de 3,9 s → à l\'arrêt ; 4,1 s → en mouvement, sans tour ni onChange', () => {
  const { e, users: [a] } = parkedEnv();
  assert.equal(e.clock, 4000);
  e.clock = 4000 + 3900;
  assert.equal(a.u.parked, true);
  assert.equal(e.source.parked, true);
  e.clock = 4000 + 4100;
  assert.equal(a.u.parked, false, 'relu à la lecture');
  assert.equal(e.source.parked, false);
  assert.deepEqual(a.log, [true], 'aucun onChange sans tour');
  // Un utilisateur qui arrive sur une source dont le relevé est trop ancien : pas à l'arrêt.
  const b = e.user();
  b.u.watch(true);
  e.flush();
  assert.equal(b.u.parked, false);
  assert.deepEqual(b.log, []);
});

test('v97 : tour avec relevé > 4 s (demande en cours) → onChange(false) une fois, une seule demande, dernier point oublié', () => {
  const { e, users: [a, b] } = parkedEnv(2);
  const calls = e.calls;
  e.tick(); // 6 s : demande en cours, relevé de 2 s
  e.tick(); // 8 s : relevé de 4 s → encore frais
  assert.equal(a.u.parked, true);
  assert.deepEqual(a.log, [true]);
  e.tick(); // 10 s : relevé de 6 s → en mouvement pour tous
  for (const x of [a, b]) { assert.equal(x.u.parked, false); assert.deepEqual(x.log, [true, false]); }
  assert.equal(e.calls, calls + 1, 'jamais deux demandes à la fois');
  for (let i = 0; i < 10; i += 1) e.tick();
  for (const x of [a, b]) assert.deepEqual(x.log, [true, false], 'aucun onChange en boucle');
  assert.equal(e.calls, calls + 1);
  // Réponse tardive sans vitesse, même position : rien à quoi la comparer → inconnue (le vieux point est oublié).
  e.reply(null, { accuracy: 5 });
  assert.equal(a.u.parked, false);
  const t = e.clock;
  e.run(1, null, { accuracy: 5 }); // déduite 0 km/h depuis le relevé tardif : arrêt compté d'ici
  e.run(1, null, { accuracy: 5 });
  assert.equal(a.u.parked, false, '2 s après le premier relevé lent');
  e.run(1, null, { accuracy: 5 });
  assert.equal(e.clock - t, 6000);
  assert.equal(a.u.parked, true, '3 s de nouveau');
  assert.deepEqual(a.log, [true, false, true]);
});

test('v97 : réponse lente (6 s) puis rapides → en mouvement dès 4 s dépassées, puis 3 s d\'arrêt de nouveau', () => {
  const { e, users: [a] } = parkedEnv();
  e.tick(); // 6 s : demande en cours
  e.clock = 8100; // entre deux tours
  assert.equal(a.u.parked, false, 'getter : relevé de 4,1 s');
  e.tick(); // 10,1 s
  assert.deepEqual(a.log, [true, false]);
  e.reply(0); // réponse lente arrivée à 10,1 s, vitesse du GPS 0 : arrêt compté d'ici
  assert.equal(a.u.parked, false);
  e.run(1, 0); // 12,1 s
  assert.equal(a.u.parked, false);
  e.run(1, 0); // 14,1 s : 4 s ≥ 3 s
  assert.equal(a.u.parked, true);
  assert.deepEqual(a.log, [true, false, true]);
});

test('v97 : deux réponses à 3,9 s d\'écart → arrêt gardé ; 4,1 s → 3 s de nouveau, même sans tour entre les deux', () => {
  const keep = parkedEnv();
  keep.e.tick(); // 6 s : demande en cours
  keep.e.clock = 7900;
  keep.e.reply(0);
  assert.equal(keep.users[0].u.parked, true);
  assert.deepEqual(keep.users[0].log, [true]);
  const lost = parkedEnv();
  const [a] = lost.users;
  lost.e.tick();
  lost.e.clock = 8100; // aucun tour n'a vu le relevé trop ancien
  lost.e.reply(0);
  assert.equal(a.u.parked, false, 'état oublié à la réponse');
  assert.deepEqual(a.log, [true, false]);
  lost.e.run(1, 0); // 10,1 s : 2 s
  assert.equal(a.u.parked, false);
  lost.e.run(1, 0); // 12,1 s : 4 s
  assert.equal(a.u.parked, true);
  assert.deepEqual(a.log, [true, false, true]);
});

test('v97 : relevé reçu à plus de 4 s du précédent : vitesse jamais déduite de l\'ancien point', () => {
  const e = makeEnv();
  const { u } = e.user();
  u.watch(true);
  e.reply(null, { accuracy: 5 }); // t = 0 : inconnue
  e.tick(); // 2 s : demande en cours
  e.clock = 4100;
  e.reply(null, { accuracy: 5 }); // même position, 4,1 s après : pas de vitesse déduite
  e.run(1, null, { accuracy: 5 }); // 6,1 s : déduite 0 (relevé de 2 s) → arrêt compté d'ici
  e.run(1, null, { accuracy: 5 }); // 8,1 s
  assert.equal(u.parked, false, '2 s seulement : le relevé de 4,1 s n\'a pas servi de vitesse');
  e.run(1, null, { accuracy: 5 }); // 10,1 s
  assert.equal(u.parked, true);
});

test('v97 : horloge de la tablette reculée → en mouvement, puis 3 s de nouveau', () => {
  const { e, users: [a] } = parkedEnv();
  e.clock = 4000 - 60_000;
  assert.equal(a.u.parked, false, 'âge négatif = trop ancien');
  e.tick();
  assert.deepEqual(a.log, [true, false]);
  e.reply(0);
  e.run(1, 0);
  assert.equal(a.u.parked, false);
  e.run(1, 0);
  assert.equal(a.u.parked, true);
});

test('v97 : immobile, relevés réguliers → aucun changement, aucun onChange de plus', () => {
  const { e, users: [a] } = parkedEnv();
  for (let i = 0; i < 30; i += 1) {
    e.run(1, 0);
    e.clock += 1900; // lecture juste avant le tour suivant : relevé de 1,9 s
    assert.equal(a.u.parked, true);
    e.clock -= 1900;
  }
  assert.deepEqual(a.log, [true]);
});
