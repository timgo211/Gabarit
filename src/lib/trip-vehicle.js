// v95 — Profil du trajet affiché (relecture du 18/12/2026). Logique pure, sans DOM.
//
// Règles :
// - le trajet affiché (fiches, tracé, règles, « Démarrer ») a été calculé avec un profil figé au début du calcul
//   (`choice.vehicle` = activeVehicle(data), chargement ADR des Réglages compris) ; s'il n'est plus le profil actif
//   (autre identifiant OU autres valeurs : « Utiliser », « Enregistrer » du profil actif, suppression du profil actif,
//   chargement ADR changé, import), le trajet est effacé hors guidage, sans recalcul ni requête :
//   « Véhicule ou chargement ADR changé : recalcule le trajet. » ; contrôle aussi au moment d'afficher les fiches ;
// - comparaison par empreinte des valeurs (vehicleFingerprint), jamais par l'objet : activeVehicle crée un nouvel
//   objet à chaque appel (withAdr), et la mémoire de l'itinéraire (route-save.js) ne garde que l'empreinte ;
// - « Autres itinéraires » calcule avec le profil du départ (choice.vehicle), comme le recalcul en route ;
// - profil choisi, créé, modifié ou supprimé à l'arrêt seulement (Code de la route art. R412-6-2 : aucune saisie en
//   roulant) : même règle que Réglages › Mes signalements (canEditReports : parkedState < 5 km/h pendant 3 s ;
//   vitesse inconnue = en mouvement), jamais pendant le guidage.

import { canEditReports } from './reports.js';

export const TRIP_VEHICLE = Object.freeze({
  /** Trajet effacé (profil changé) ou reprise refusée : même phrase dans tous les cas. */
  CHANGED_TEXT: 'Véhicule ou chargement ADR changé : recalcule le trajet.',
  /** 🚚 touché en roulant (message visible). */
  PARKED_TEXT: 'Véhicule : disponible à l\'arrêt.',
  /** Ligne en tête de la fenêtre « Véhicules » quand elle est grisée. */
  PARKED_ONLY_TEXT: 'Disponible à l\'arrêt',
  BUTTON_LABEL: 'Choisir le véhicule',
  BUTTON_PARKED_LABEL: 'Choisir le véhicule (disponible à l\'arrêt)',
  /** « Autres itinéraires » sans profil du départ (ne devrait pas arriver) : rien n'est calculé. */
  NO_TRIP_VEHICLE_TEXT: 'Profil du trajet inconnu : arrête le guidage et recalcule le trajet.',
});

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/** JSON aux clés triées (même texte quel que soit l'ordre des clés ; champs undefined ignorés comme en JSON). */
function canonical(value) {
  return JSON.stringify(value, (_k, v) => (isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
}

/** FNV-1a 32 bits (hexadécimal, 8 caractères). */
function fnv1a(text, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Empreinte d'un profil (toutes ses valeurs, identifiant et chargement ADR compris) : 16 caractères hexadécimaux,
 * jamais une copie du profil. '' sans profil.
 */
export function vehicleFingerprint(v) {
  if (!isObj(v)) return '';
  const text = canonical(v);
  return `${fnv1a(text, 0x811c9dc5)}${fnv1a(text, 0x9747b28c)}`;
}

/** Le profil du trajet est-il encore le profil actif (même identifiant et mêmes valeurs) ? */
export function sameTripVehicle(tripVehicle, active) {
  if (!isObj(tripVehicle) || !isObj(active)) return false;
  if (typeof tripVehicle.id !== 'string' || tripVehicle.id !== active.id) return false;
  return vehicleFingerprint(tripVehicle) === vehicleFingerprint(active);
}

/**
 * Que faire du trajet affiché après un changement des données, ou au moment d'afficher ses fiches ?
 * @param {{ choice:object|null, active:object|null, navigating?:boolean }} p
 * @returns {'keep'|'clear'} keep : rien à faire (aucun trajet, guidage en cours, même profil) ; clear : effacer
 */
export function vehicleChangeAction({ choice = null, active = null, navigating = false } = {}) {
  if (navigating || !choice) return 'keep';
  return sameTripVehicle(choice.vehicle, active) ? 'keep' : 'clear';
}

/** Profil de « Autres itinéraires » : celui du départ (choice.vehicle), jamais le profil actif ; null sans profil. */
export function alternativesVehicle(choice) {
  return isObj(choice?.vehicle) ? choice.vehicle : null;
}

/** Choisir, créer, modifier ou supprimer un profil : hors guidage et à l'arrêt confirmé seulement. */
export function canEditVehicles({ navigating = false, parked = false } = {}) {
  return !navigating && canEditReports({ parked });
}

const comma = (x) => String(x).replace('.', ',');

/**
 * Ligne courte du profil du trajet, au-dessus de « Démarrer » : { name, weight, height }
 * (« 🚚 Semi 44 t », « 44 t », « H 4,00 m ») ; valeur manquante → « à vérifier » (donnée de sécurité).
 */
export function vehicleLineParts(v) {
  const name = typeof v?.name === 'string' && v.name.trim() ? v.name.trim() : 'Véhicule';
  const weight = isNum(v?.weight) && v.weight > 0 ? `${comma(Math.round(v.weight * 100) / 100)} t` : 'poids à vérifier';
  const height = isNum(v?.height) && v.height > 0 ? `H ${comma(v.height.toFixed(2))} m` : 'hauteur à vérifier';
  return { name: `🚚 ${name}`, weight, height };
}

/** Même ligne en un seul texte : « 🚚 Semi 44 t · 44 t · H 4,00 m ». */
export function vehicleLineText(v) {
  const p = vehicleLineParts(v);
  return `${p.name} · ${p.weight} · ${p.height}`;
}
