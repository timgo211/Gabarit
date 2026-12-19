// v96 : une seule source de relevés GPS hors guidage pour « à l'arrêt » (R412-6-2 : aucune saisie en roulant).
// Avant la v96, chaque utilisateur (fiche du trajet, Mes signalements, 🚚, question de reprise) faisait son propre
// relevé haute précision toutes les 2 s : jusqu'à 3 en même temps. Ici : un seul getCurrentPosition à la fois, toutes
// les 2 s, tant qu'au moins un utilisateur regarde ET que la page est visible ; page cachée = aucun relevé.
// Règle inchangée (nav-layout.js) : à l'arrêt = parkedState (< 5 km/h pendant 3 s) ; vitesse du GPS, sinon déduite des
// deux derniers relevés (fixSpeedKmh) ; vitesse inconnue, GPS refusé, absent, sans position, en erreur ou délai
// dépassé = en mouvement, pour tous les utilisateurs en même temps.
// Un utilisateur qui commence à regarder prend l'état partagé : source déjà à l'arrêt confirmé → à l'arrêt tout de
// suite (mêmes relevés pour tous ; attendre 3 s de plus n'apporterait aucune donnée nouvelle). Chaque action réservée
// à l'arrêt relit `parked` au moment du toucher.
// v97 (fix-age.js) : relevé de plus de 4 s = vitesse inconnue = en mouvement. Heure du relevé = heure de réception
// (now() injecté, jamais pos.timestamp). À chaque tour de 2 s, même pendant une demande en cours : aucun relevé ou
// relevé trop ancien → tous en mouvement et dernier point oublié (la vitesse suivante n'est jamais déduite d'un vieux
// point). `parked` relit l'âge au moment de la lecture, même entre deux tours.
// Sans DOM : navigateur (géolocalisation, minuteurs, horloge, microtâches) injecté, testé sous Node.
import { fixSpeedKmh } from './nav-layout.js';
import { fixFresh, parkOnFix, parkedAt } from './fix-age.js';

/** Relevé toutes les 2 s, options de getCurrentPosition : inchangés depuis la v48 (plan-park.js). */
export const PARK_SOURCE = Object.freeze({
  PERIOD_MS: 2000,
  GEO_OPTIONS: Object.freeze({ enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }),
});

const MOVING = Object.freeze({ since: null, parked: false });

/**
 * @param {{
 *   geo: { getCurrentPosition: Function } | null,   // navigator.geolocation, ou null (absent)
 *   setInterval: (fn:Function, ms:number)=>any, clearInterval: (id:any)=>void,
 *   now: ()=>number, visible?: boolean, queueMicrotask?: (fn:Function)=>void,
 * }} env
 */
export function createParkSource(env) {
  const { geo, now } = env;
  const later = env.queueMicrotask ?? ((fn) => Promise.resolve().then(fn));
  const users = new Set();
  let visible = env.visible !== false;
  let timer = null;
  let park = MOVING; // { since, parked, at } : at = heure de réception du dernier relevé (v97)
  let last = null;
  let busy = false; // une demande en cours (jamais deux à la fois, même après un arrêt)
  let session = 0; // réponse d'une session arrêtée : ignorée (un vieux relevé fausserait la vitesse déduite)

  /** Prévient chaque utilisateur qui regarde et dont l'état a changé (copie : un onChange peut en arrêter un autre). */
  function broadcast() {
    for (const u of [...users]) u.sync();
  }

  /** Relevé reçu (heure t) : parkOnFix oublie l'état si le relevé précédent est trop ancien. */
  function apply(kmh, t) {
    park = parkOnFix(park, kmh, t);
    broadcast();
  }

  /** Aucun relevé, GPS absent ou en erreur : tous en mouvement, dernier point oublié. */
  function moving() {
    last = null;
    park = MOVING;
    broadcast();
  }

  /** v97 : à l'arrêt à la lecture = arrêt confirmé ET relevé d'au plus 4 s. */
  const parkedNow = () => parkedAt(park, now());

  function reset() {
    last = null;
    park = MOVING;
  }

  function poll() {
    if (timer === null) return;
    // v97 : aucun relevé, ou relevé de plus de 4 s (réponse lente, demande encore en cours) → en mouvement pour tous.
    if (!fixFresh(park.at, now()) && (park !== MOVING || last !== null)) moving();
    if (busy) return;
    if (!geo || typeof geo.getCurrentPosition !== 'function') { moving(); return; }
    busy = true;
    const mine = session;
    const done = () => { busy = false; return mine === session && timer !== null; };
    geo.getCurrentPosition(
      (pos) => {
        if (!done()) return;
        const c = pos?.coords ?? {};
        const t = now(); // heure de réception (v97), jamais pos.timestamp
        const cur = { lonlat: [c.longitude, c.latitude], t, accuracy: c.accuracy, speed: c.speed };
        const prev = last && fixFresh(last.t, t) ? last : null; // v97 : jamais de vitesse déduite d'un vieux point
        const kmh = fixSpeedKmh(prev, cur);
        last = cur;
        apply(kmh, t);
      },
      () => { // refusé, sans position, délai dépassé : tous en mouvement
        if (!done()) return;
        moving();
      },
      PARK_SOURCE.GEO_OPTIONS,
    );
  }

  /** Relevés seulement si quelqu'un regarde ET que la page est visible ; sinon arrêt, tous en mouvement. */
  function update() {
    const want = users.size > 0 && visible;
    if (want && timer === null) {
      session += 1;
      reset();
      timer = env.setInterval(poll, PARK_SOURCE.PERIOD_MS);
      poll();
    } else if (!want && timer !== null) {
      env.clearInterval(timer);
      timer = null;
      session += 1;
      reset();
      broadcast();
    }
  }

  return {
    /**
     * Un utilisateur : même interface que createPlanPark (v48). watch(true) déjà en cours ou watch(false) sans
     * regarder : aucun effet. parked = il regarde ET la source est à l'arrêt confirmé. onChange(false) tout de suite à
     * watch(false) ; onChange(true) d'une source déjà à l'arrêt : en différé (jamais pendant watch), après relecture.
     * @param {(parked:boolean)=>void} [onChange]
     */
    user(onChange) {
      let watching = false;
      let told = false; // dernier état transmis par onChange
      const u = {
        sync() {
          const eff = watching && parkedNow();
          if (eff === told) return;
          told = eff;
          onChange?.(eff);
        },
      };
      return {
        watch(on) {
          if (on) {
            if (watching) return;
            watching = true;
            users.add(u);
            update();
            // Source déjà à l'arrêt : à l'arrêt tout de suite (getter) ; prévenu à la microtâche si c'est encore vrai.
            if (parkedNow()) later(() => { if (watching && parkedNow() && !told) u.sync(); });
          } else {
            if (!watching) return;
            watching = false;
            users.delete(u);
            u.sync(); // était à l'arrêt : onChange(false) tout de suite (comme avant la v96)
            update();
          }
        },
        get parked() { return watching && parkedNow(); },
      };
    },
    /** Page visible ou cachée (visibilitychange) : cachée = aucun relevé, tous en mouvement. */
    setVisible(on) {
      visible = !!on;
      update();
    },
    get parked() { return parkedNow(); },
    get running() { return timer !== null; },
    get watchers() { return users.size; },
  };
}
