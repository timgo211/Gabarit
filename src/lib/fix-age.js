// v97 : relevé GPS trop ancien = vitesse inconnue = en mouvement, en guidage et hors guidage (Code de la route,
// art. R412-6-2 : aucune saisie en roulant ; règle du projet : vitesse inconnue = en mouvement).
// Avant la v97, « à l'arrêt » restait celui du dernier relevé tant qu'aucun nouveau n'arrivait : hors guidage
// jusqu'à ≈ 12 s (délai de 10 s + tour de 2 s, park-source.js), en guidage sans limite (watchPosition).
// Heure d'un relevé = heure de RÉCEPTION, horloge de la tablette (Date.now(), ou now() injecté), jamais
// pos.timestamp : l'âge est la différence de deux lectures de la même horloge, sans décalage. pos.timestamp vient du
// service de localisation et peut être décalé de l'horloge (déjà noté dans src/ui/navigation.js) : décalé dans le
// passé, tout serait grisé pour toujours ; dans le futur, un relevé serait frais pour toujours.
// Règle « à l'arrêt » inchangée (parkedState de nav-layout.js : < 5 km/h pendant 3 s). Sans DOM, testé sous Node.
import { parkedState } from './nav-layout.js';

/**
 * Relevé trop ancien au-delà de 4 s :
 * - hors guidage, un relevé toutes les 2 s (park-source.js) : si le GPS répond, le relevé a au plus 2 s à chaque
 *   tour ; 4 s = deux périodes : une réponse en retard tolérée, pas deux ;
 * - en guidage, Chrome Android demande une position toutes les 0,5 s en haute précision (UPDATE_INTERVAL_FAST_MS de
 *   services/device/geolocation/android/…/LocationProviderGmsCore.java, Chromium, lu le 19/12/2026) : 4 s = 8
 *   positions manquées ;
 * - un camion qui démarre peut dépasser 5 km/h en 1 à 2 s : au-delà de 4 s, l'ancien état ne dit plus rien.
 */
export const FIX_MAX_AGE_MS = 4000;

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * Le relevé reçu à `at` a-t-il au plus FIX_MAX_AGE_MS à `now` (même horloge) ? Heure inconnue, ou dans le futur
 * (horloge de la tablette reculée) → non : trop ancien, en mouvement.
 * @param {number|null|undefined} at ms
 * @param {number} now ms
 */
export function fixFresh(at, now) {
  if (!isNum(at) || !isNum(now)) return false;
  const age = now - at;
  return age >= 0 && age <= FIX_MAX_AGE_MS;
}

/**
 * Nouvel état « à l'arrêt » à la réception d'un relevé : relevé précédent trop ancien → état oublié (3 s de nouveau),
 * puis parkedState. Garde l'heure du relevé (`at`).
 * @param {{ since:number|null, parked:boolean, at?:number }|null} prev
 * @param {number|null} kmh vitesse du relevé (inconnue = null : en mouvement)
 * @param {number} now ms, heure de réception
 * @returns {{ since:number|null, parked:boolean, at:number }}
 */
export function parkOnFix(prev, kmh, now) {
  const base = prev && fixFresh(prev.at, now) ? prev : null;
  return { ...parkedState(base, kmh, now), at: now };
}

/** À l'arrêt à la lecture : arrêt confirmé ET dernier relevé d'au plus FIX_MAX_AGE_MS. */
export function parkedAt(park, now) {
  return !!park?.parked && fixFresh(park.at, now);
}

/**
 * « À l'arrêt » du guidage : fix() à chaque relevé reçu (GPS ou simulation) seulement ; parked() relit l'âge ;
 * sync() donne l'état effectif et `changed` seulement s'il diffère du dernier transmis (aucun onChange en boucle).
 */
export function createParkTracker() {
  let park = null;
  let told = false;
  return {
    /** @param {number|null} kmh @param {number} now heure de réception */
    fix(kmh, now) { park = parkOnFix(park, kmh, now); },
    /** @param {number} now */
    parked(now) { return parkedAt(park, now); },
    /** Heure du dernier relevé reçu, ou null. */
    get at() { return park ? park.at : null; },
    /** @param {number} now @returns {{ parked:boolean, changed:boolean }} */
    sync(now) {
      const parked = parkedAt(park, now);
      const changed = parked !== told;
      told = parked;
      return { parked, changed };
    },
  };
}
