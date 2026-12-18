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
// Sans DOM : navigateur (géolocalisation, minuteurs, horloge, microtâches) injecté, testé sous Node.
import { parkedState, fixSpeedKmh } from './nav-layout.js';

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
  let park = MOVING;
  let last = null;
  let busy = false; // une demande en cours (jamais deux à la fois, même après un arrêt)
  let session = 0; // réponse d'une session arrêtée : ignorée (un vieux relevé fausserait la vitesse déduite)

  /** Prévient chaque utilisateur qui regarde et dont l'état a changé (copie : un onChange peut en arrêter un autre). */
  function broadcast() {
    for (const u of [...users]) u.sync();
  }

  function apply(kmh) {
    park = parkedState(park, kmh, now());
    broadcast();
  }

  function reset() {
    last = null;
    park = MOVING;
  }

  function poll() {
    if (timer === null || busy) return;
    if (!geo || typeof geo.getCurrentPosition !== 'function') { last = null; apply(null); return; }
    busy = true;
    const mine = session;
    const done = () => { busy = false; return mine === session && timer !== null; };
    geo.getCurrentPosition(
      (pos) => {
        if (!done()) return;
        const c = pos?.coords ?? {};
        const cur = { lonlat: [c.longitude, c.latitude], t: now(), accuracy: c.accuracy, speed: c.speed };
        const kmh = fixSpeedKmh(last, cur);
        last = cur;
        apply(kmh);
      },
      () => { // refusé, sans position, délai dépassé : tous en mouvement
        if (!done()) return;
        last = null;
        apply(null);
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
          const eff = watching && park.parked;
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
            if (park.parked) later(() => { if (watching && park.parked && !told) u.sync(); });
          } else {
            if (!watching) return;
            watching = false;
            users.delete(u);
            u.sync(); // était à l'arrêt : onChange(false) tout de suite (comme avant la v96)
            update();
          }
        },
        get parked() { return watching && park.parked; },
      };
    },
    /** Page visible ou cachée (visibilitychange) : cachée = aucun relevé, tous en mouvement. */
    setVisible(on) {
      visible = !!on;
      update();
    },
    get parked() { return park.parked; },
    get running() { return timer !== null; },
    get watchers() { return users.size; },
  };
}
