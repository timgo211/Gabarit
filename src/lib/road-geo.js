// Écusson de la route sous le camion (v94) : pastille de la rue et ligne de sortie du guidage. Logique pure.
//
// Pourquoi : ORS nomme une étape d'après sa première route et garde ce nom jusqu'à la consigne suivante (GraphHopper :
// pas de consigne à une jonction sans autre choix). Retour terrain du 03/12/2026 : au sud de Beaune, l'A31 rejoint
// l'A6 tout droit ; l'étape « A 31 » couvrait l'A6 jusqu'à la sortie 26 (Chalon-Sud) et la pastille disait « A 31 ».
// Sur la RCEA, l'étape portait un nom sans numéro : aucun écusson alors que la route est la N 80.
//
// Source : le repli par la géométrie de TOUS les tronçons (geoRoadsAll, axis-match.js : copie data/axes-osm/ de
// l'Action « Audit OSM », © contributeurs OpenStreetMap, ODbL ; 15 m, cap ≤ 30° modulo 180°, séries ≥ 300 m, ambigu =
// inconnu). Affichage seulement : rien dans la voix, le calcul, la part A/N ni le « Recommandé ».
//
// Règles (jamais un faux numéro ; dans le doute, aucun écusson) :
// - route retrouvée au tronçon courant (référence connue) → écusson de cette route ; si elle contredit le numéro de
//   l'étape ORS, le nom de rue de l'étape est masqué aussi (il appartient à l'autre route) ;
// - tronçon ambigu → aucun écusson ;
// - route inconnue au tronçon courant (bretelle, échangeur, voie hors copie) → écusson de l'étape ORS seulement si la
//   géométrie ne l'a jamais contredit depuis le début de l'étape ; sinon ni écusson ni nom ;
// - copie absente ou non calculée → comme avant (v93) : nom et numéro de l'étape ORS.

import { roadLabel } from './road-badge.js';

/** Ordre des écussons quand la route a plusieurs numéros (« A6;E15;E21 » → A 6) : autoroute, nationale, puis le reste. */
const RANK = Object.freeze({ A: 0, N: 1, D: 2, other: 3, E: 4 });

/** Numéro normalisé pour comparer (« A 6 », « A6 », « A 6 » → « A6 »). */
const norm = (ref) => ref.replace(/\s/g, '').toUpperCase();

/** Les numéros d'une route se recoupent : l'une des listes contient l'autre (même règle qu'axis-match.js). */
function compatible(a, b) {
  return a.every((r) => b.includes(r)) || b.every((r) => a.includes(r));
}

/** Références de la copie (« A6;E15 ») → badges de roadLabel triés (autoroute d'abord). */
function geoBadges(ref) {
  return roadLabel(ref.split(';').join(', ')).badges.slice().sort((x, y) => RANK[x.kind] - RANK[y.kind]);
}

/**
 * Route sous le camion.
 * @param {{ name:string|null, stepStart:number|null }} step nom de l'étape ORS en cours et son premier tronçon
 * @param {number|null} segIndex tronçon du tracé où se trouve le camion
 * @param {{ status:string, ref:(string|null)[], amb:boolean[] }|null} geo geoRoadsAll (calculé pour CE tracé)
 * @returns {{ badge:string|null, street:string, source:'geo'|'ors'|null }} badge : numéro affichable (« A 6 »),
 *   à repasser à roadLabel ; street : nom de rue à afficher ('' = aucun)
 */
export function roadUnderTruck(step, segIndex, geo) {
  const label = roadLabel(step?.name ?? '');
  const orsBadge = label.badges[0]?.ref ?? null;
  const orsRefs = label.badges.map((b) => norm(b.ref));
  const ors = { badge: orsBadge, street: label.street, source: orsBadge || label.street ? 'ors' : null };
  if (!geo || geo.status !== 'ok' || !Array.isArray(geo.ref) || !Number.isInteger(segIndex)
    || segIndex < 0 || segIndex >= geo.ref.length) return ors;

  const refAt = (i) => (typeof geo.ref[i] === 'string' && geo.ref[i] && !geo.amb?.[i] ? geo.ref[i] : null);
  const seen = new Map(); // une comparaison par référence (une étape compte des milliers de tronçons)
  const contradicts = (ref) => {
    if (!seen.has(ref)) seen.set(ref, orsRefs.length > 0 && !compatible(orsRefs, geoBadges(ref).map((b) => norm(b.ref))));
    return seen.get(ref);
  };

  const here = refAt(segIndex);
  if (here) {
    const badges = geoBadges(here);
    if (!badges.length) return ors;
    return { badge: badges[0].ref, street: contradicts(here) ? '' : label.street, source: 'geo' };
  }
  // Contredit plus tôt sur la même étape : le nom de l'étape n'est plus sûr.
  const from = Number.isInteger(step?.stepStart) ? Math.max(0, step.stepStart) : segIndex;
  let contradicted = false;
  for (let i = from; i <= segIndex; i += 1) {
    const r = refAt(i);
    if (r && contradicts(r)) { contradicted = true; break; }
  }
  if (contradicted) return { badge: null, street: '', source: null };
  if (geo.amb?.[segIndex]) return { ...ors, badge: null, source: label.street ? 'ors' : null };
  return ors;
}
