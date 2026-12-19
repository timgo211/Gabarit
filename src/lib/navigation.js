// Moteur de navigation guidée. Logique pure : chaque position GPS (réelle ou simulée) passe par
// updateNavigation(state, fix), qui renvoie le nouvel état, ce qu'il faut afficher et les événements
// (phrase à dire, recalcul à lancer, arrivée). L'interface (src/ui/navigation.js) ne décide rien d'autre.
//
// Position (fix) : { lon, lat, accuracy (m), speed (m/s ou null), heading (degrés ou null), timestamp (ms) },
// comme GeolocationPosition.coords (heading vaut null à l'arrêt, speed peut être null :
// https://developer.mozilla.org/docs/Web/API/GeolocationCoordinates).

import { prepareLine, locateOnLine, segmentBearing, bearing as bearingTo, haversine, pointAt } from './nav-geo.js';
import {
  buildManeuvers, nextManeuver, stageToAnnounce, announcementText, arrivedText, maneuverText, maneuverIcon,
  firstManeuverIndex, isDepart, STEP_TYPES, UTURN_SAFE_TEXT, THEN_MAX_GAP_M, currentRoadName, currentStep, STOP_REACHED_TEXT,
} from './nav-guidance.js';
import { geoRoadsAll } from './axis-match.js';
import { roadUnderTruck } from './road-geo.js';
import { ERROR_KINDS } from './ors-errors.js';
import { FIX_MAX_AGE_MS } from './fix-age.js';
import { placeAlongRoute, nextAreas, areaToAnnounce, announceAreaText, AREAS } from './areas-route.js';
import { zfeAlongRoute, guidanceZfe } from './zfe.js';
import { prepareGuidanceBans, guidanceBan, banBannerText } from './hgv-bans.js';
import { emptyDriving, trackDriving, drivingView, drivingAnnouncements, toggleStopWork, DRIVING } from './driving-time.js';
import { prepareGuidanceWind, guidanceWind, placeWind } from './wind.js';
import { tunnelsAlongRoute, guidanceTunnel } from './adr.js';
import { prepareGuidanceBorders, guidanceBorder } from './country-rules.js';
import { localAlongRoute, guidanceLocal } from './access-local.js';
import { conditionalAlongRoute, guidanceConditional, mergePassages } from './access-conditional.js';
import { countriesAlongRoute } from './countries.js';
import { speedLimitsAlongRoute, limitAt } from './speed-limit.js';
import { directionsForManeuvers, withDirections } from './directions.js';
import { placesForManeuvers, withPlaces } from './places.js';
import { lanesForManeuvers, withLanes } from './lanes.js';
import { placeReports, guidanceReport, addMark } from './reports.js';

export const NAV = Object.freeze({
  /** Inclinaison de la carte en guidage (MapLibre accepte 0 à 60° par défaut). */
  PITCH: 50,
  /** En dessous (≈ 7 km/h), le cap GPS n'est pas fiable : on garde le précédent. */
  MIN_MOVING_SPEED: 2,
  /** Hors itinéraire : écart au tracé > 50 m + précision GPS (plafonnée à 50 m)… */
  OFF_ROUTE_BASE_M: 50,
  OFF_ROUTE_ACCURACY_CAP_M: 50,
  /** …sur au moins 3 positions et 5 s. Les positions moins précises que 100 m ne comptent pas. */
  OFF_ROUTE_FIXES: 3,
  OFF_ROUTE_MS: 5000,
  MAX_ACCURACY_M: 100,
  /**
   * Phase 7b (retour terrain : à l'arrêt sur une aire, un GPS qui dérive a changé l'itinéraire, 138 → 159 km) :
   * aucune détection « hors itinéraire » sous 10 km/h ni avec une précision moins bonne que 30 m. À l'arrêt hors du
   * tracé (aire, parking), le recalcul est seulement proposé (bouton) : l'itinéraire ne change pas sans accord.
   */
  OFF_ROUTE_MIN_SPEED: 10 / 3.6,
  OFF_ROUTE_MAX_ACCURACY_M: 30,
  /** Vitesse calculée entre deux positions au-delà de 150 km/h : saut de position (bruit), ignorée. */
  MAX_COMPUTED_SPEED: 150 / 3.6,
  /**
   * « À l'arrêt » des boutons réservés à l'arrêt (phase 2d, R412-6-2) : sans vitesse du GPS, vitesse déduite des deux
   * dernières positions ; un déplacement sous max(précision annoncée, 5 m) est de la dérive (même sans précision
   * annoncée : sinon la dérive d'un GPS à l'arrêt ne tomberait jamais sous 5 km/h).
   */
  PARK_DRIFT_MIN_M: 5,
  /** Proposition « Recalculer d'ici » après 3 positions hors tracé, à l'arrêt. */
  STOPPED_OFF_FIXES: 3,
  /** Au plus un recalcul toutes les 30 s (quota gratuit HeiGIT : 2 000 itinéraires/jour, 40/min). */
  REROUTE_COOLDOWN_MS: 30000,
  /** Arrivée à 50 m de la destination ; aucun recalcul à moins de 150 m (entrée de dépôt souvent à côté du point). */
  ARRIVAL_RADIUS_M: 50,
  NO_REROUTE_NEAR_DEST_M: 150,
  /** Évite une fausse arrivée quand l'itinéraire longe la destination avant d'y revenir (boucle). */
  ARRIVAL_MAX_REMAINING_M: 250,
  /** v55 : étape dépassée sur le tracé de plus de 300 m sans être passée à 50 m : marquée passée, sans voix. */
  STOP_PASSED_M: 300,
  /** Signal GPS perdu au bout de 10 s sans position. */
  GPS_LOST_MS: 10000,
  /** Lissage de la vitesse (moyenne exponentielle) pour le zoom et les annonces. */
  SPEED_SMOOTHING: 0.5,
});

/** Zoom de la carte selon la vitesse (km/h → niveau MapLibre), interpolé entre ces points. */
export const ZOOM_BY_SPEED = Object.freeze([[0, 17], [30, 16.5], [50, 16], [70, 15.5], [90, 15], [110, 14.5]]);

/** Échecs de recalcul inutiles à réessayer (clé ou quota) : on arrête de redemander. */
const FATAL_REROUTE_ERRORS = new Set([
  ERROR_KINDS.NO_KEY, ERROR_KINDS.INVALID_KEY, ERROR_KINDS.DAILY_QUOTA, ERROR_KINDS.KEY_OR_QUOTA,
]);

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

export function zoomForSpeed(kmh) {
  const v = isNum(kmh) && kmh > 0 ? kmh : 0;
  const t = ZOOM_BY_SPEED;
  if (v <= t[0][0]) return t[0][1];
  for (let i = 1; i < t.length; i += 1) {
    if (v <= t[i][0]) {
      const [s0, z0] = t[i - 1];
      const [s1, z1] = t[i];
      return z0 + ((v - s0) / (s1 - s0)) * (z1 - z0);
    }
  }
  return t[t.length - 1][1];
}

/** Convertit une GeolocationPosition en position du moteur. */
export function fixFromPosition(pos) {
  const c = pos?.coords ?? {};
  return {
    lon: c.longitude,
    lat: c.latitude,
    accuracy: isNum(c.accuracy) ? c.accuracy : null,
    speed: isNum(c.speed) && c.speed >= 0 ? c.speed : null,
    heading: isNum(c.heading) ? c.heading : null,
    timestamp: isNum(pos?.timestamp) ? pos.timestamp : null,
  };
}

/** Phase 11d : voies à prendre ajoutées aux manœuvres (copie data/voies-osm/), sinon manœuvres inchangées. */
function withLaneData(maneuvers, route, lanes) {
  return lanes?.lines?.length ? withLanes(maneuvers, lanesForManeuvers(route, maneuvers, lanes)) : maneuvers;
}

/**
 * Itinéraire (lu par parseDirections) prêt pour le guidage. Phase 11b : directions des panneaux (copie
 * data/directions-osm/ des cases du trajet, mergeDirectionTiles) ajoutées aux manœuvres, une fois par itinéraire ;
 * phase 11c : lieux « vers X » (copie data/lieux-osm/, mergePlaceTiles) pour celles restées sans direction ; phase 11d :
 * voies à prendre (copie data/voies-osm/, mergeLaneTiles), affichées seulement.
 */
export function prepareRoute(route, directions = null, places = null, lanes = null) {
  const line = prepareLine(route.coordinates);
  const base = buildManeuvers(route.steps, line.cum);
  const withDir = directions?.links?.length ? withDirections(base, directionsForManeuvers(route, base, directions)) : base;
  return {
    line,
    maneuvers: withLaneData(places?.places?.length ? withPlaces(withDir, placesForManeuvers(route, withDir, places)) : withDir, route, lanes),
    duration: isNum(route.duration) ? route.duration : 0,
    end: line.coords[line.coords.length - 1],
  };
}

/** Temps restant (s) : durées ORS des étapes, au prorata de ce qui reste de l'étape en cours. */
export function remainingDuration(prepared, along) {
  const { cum, total } = prepared.line;
  let sum = 0;
  let counted = false;
  for (const m of prepared.maneuvers) {
    const a = cum[m.startIndex];
    const b = cum[m.endIndex];
    if (!(b - a > 0) || !(m.duration > 0)) continue;
    counted = true;
    if (b <= along) continue;
    sum += m.duration * (a >= along ? 1 : (b - along) / (b - a));
  }
  if (!counted) return total > 0 ? prepared.duration * Math.max(0, total - along) / total : 0;
  return sum;
}

function goalOf(prepared) {
  return prepared.maneuvers.findLast((m) => m.type === STEP_TYPES.GOAL) ?? null;
}

/**
 * v55 : étapes du guidage placées sur le tracé. Distance d'une étape = celle de son point d'accroche ORS
 * (route.wayPoints, dans l'ordre départ, étapes, arrivée) ; sinon projection du point saisi sur le tracé.
 * @returns {{ label:string, point:number[], snap:number[], along:number }[]}
 */
export function placeStops(stops, route, line) {
  const list = Array.isArray(stops) ? stops.filter((x) => x && isNum(x.lon) && isNum(x.lat)) : [];
  if (!list.length) return [];
  const wp = Array.isArray(route?.wayPoints) && route.wayPoints.length === list.length + 2 ? route.wayPoints : null;
  let prev = 0;
  return list.map((x, i) => {
    const point = [x.lon, x.lat];
    const hooked = wp && Number.isInteger(wp[i + 1]) && wp[i + 1] < line.cum.length;
    let along = hooked ? line.cum[wp[i + 1]] : locateOnLine(line, point).along;
    along = Math.max(prev, along);
    prev = along;
    // Point d'accroche : celui d'ORS seulement (là où le tracé passe à l'étape) ; sans lui, le point saisi.
    const snap = hooked ? line.coords[wp[i + 1]] : point;
    const out = { label: typeof x.label === 'string' ? x.label : '', lon: x.lon, lat: x.lat, point, snap, along };
    if (x.via === true) out.via = true; // v76 : point de passage technique (contournement de Lyon)
    return out;
  });
}

/**
 * v76 : ORS termine chaque tronçon par une arrivée (type 10) ; celle d'un point de passage technique (`via`) est
 * retirée : jamais « Vous arrivez à l'étape », rien dans le bandeau. k-ième arrivée intermédiaire = k-ième étape.
 */
export function withoutViaArrivals(maneuvers, stops) {
  if (!Array.isArray(stops) || !stops.some((x) => x?.via === true)) return maneuvers;
  let k = -1;
  return maneuvers.filter((m) => {
    if (!m.waypoint) return true;
    k += 1;
    return stops[k]?.via !== true;
  });
}

/**
 * v56 : ce qui suit le trajet d'un guidage à l'autre (« Autres itinéraires » choisi en route, sauvegarde) et sert à
 * l'historique : distance faite (m), début, étapes faites (libellés), départ. Jamais de position.
 */
export function tripSoFar(state) {
  if (!state) return null;
  return {
    drivenBefore: (state.drivenBefore ?? 0) + (isNum(state.along) ? state.along : 0),
    tripStartedAt: state.tripStartedAt, stopsDone: [...(state.stopsDone ?? [])], from: state.tripFrom ?? '',
  };
}

/** Étapes pas encore atteintes (recalcul, « Autres itinéraires », sauvegarde) : { label, lon, lat }. */
export function remainingStops(state) {
  const list = state?.stops ?? [];
  return list.slice(state?.nextStop ?? 0).map((x) => (x.via === true
    ? { label: x.label, lon: x.lon, lat: x.lat, via: true } : { label: x.label, lon: x.lon, lat: x.lat }));
}

/** Si la première manœuvre est un demi-tour : phrase prudente, dite une seule fois. */
function uturnCheck(prepared) {
  const i = firstManeuverIndex(prepared.maneuvers);
  return i >= 0 && prepared.maneuvers[i].type === STEP_TYPES.UTURN ? i : -1;
}

/** Aires (phase 9) placées sur l'itinéraire du guidage ; aucune si la liste n'est pas encore arrivée. */
function placeAreas(pool, route) {
  return Array.isArray(pool) && pool.length ? placeAlongRoute(pool, route) : [];
}

/** ZFE interdites sur un itinéraire (phase 5), d'après l'heure de passage estimée depuis `now`. */
function placeZfe(rules, route, now) {
  if (!rules?.zfe || !rules.vehicle) return [];
  return zfeAlongRoute(route, { data: rules.zfe, vehicle: rules.vehicle, departure: new Date(now || Date.now()) })
    .filter((p) => p.banned);
}

/** Frontières du trajet (phase 5c) avec les règles des pays voisins (data/pays). */
function placeBorders(rules, route) {
  if (!rules?.vehicle) return [];
  return prepareGuidanceBorders(route, { countries: rules.countries ?? null });
}

/** Tunnels interdits au code du véhicule sur un itinéraire (phase 5b ; les trois tunnels en dur même sans données). */
function placeTunnels(rules, route) {
  if (!rules?.vehicle) return [];
  return tunnelsAlongRoute(route, { data: rules.tunnels ?? null, vehicle: rules.vehicle }).filter((p) => p.forbidden);
}

/** Routes réservées à la desserte locale traversées en transit (phase 5d, extra roadaccessrestrictions d'ORS). */
function placeLocal(rules, route) {
  if (!rules?.vehicle) return [];
  return localAlongRoute(route).passages.filter((p) => !p.accepted);
}

/**
 * Voies à accès conditionnel suivies par l'itinéraire (phase 5d, copie data/acces-osm/ des cases du trajet), réunies
 * en plages (v81 : un bandeau et une seule voix par plage, pas une par voie OSM).
 */
function placeAccess(rules, route, now) {
  if (!rules?.vehicle || !rules.access?.length) return [];
  const ctry = countriesAlongRoute(route);
  const countryAt = ctry.ok ? (al) => ctry.segments.find((x) => al >= x.enter && al <= x.exit)?.code ?? null : null;
  return mergePassages(conditionalAlongRoute(route, {
    ways: rules.access, vehicle: rules.vehicle, departure: new Date(now || Date.now()), countryAt,
  }).passages);
}

/**
 * Limitations de vitesse du tracé (phase 11a, copie data/vitesses-osm/ des cases du trajet) : calculées une fois par
 * itinéraire (au départ, au recalcul, à l'arrivée d'une case), jamais à chaque position.
 */
function placeSpeeds(ctx, rules, route) {
  if (!ctx?.data?.ways?.length || !rules?.vehicle) return null;
  return speedLimitsAlongRoute(route, ctx.data, { vehicle: rules.vehicle, countries: rules.countries ?? null });
}

/**
 * Démarre le guidage.
 * @param {object} route itinéraire lu par parseDirections
 * @param {{ destination?:number[]|null, now?:number, areas?:object[]|null, announceAreas?:boolean,
 *   rules?:{ vehicle:object, zfe?:object|null, voice?:boolean }|null }} opts
 *   destination choisie [lon, lat] (peut être hors route) ; areas : aires trouvées au calcul (phase 9, mergeAreas) ;
 *   announceAreas : annonce vocale vers 10 km avant une aire (réglage, désactivé par défaut) ;
 *   rules (phase 5) : profil véhicule et ZFE (parseZfeData) pour les alertes ZFE et interdictions PL, voice :
 *   alertes dites à voix haute (réglage, activé par défaut) ;
 *   driving (phase 5, PR B) : décompte du temps de conduite lu sur l'appareil (driving-time.js), driveVoice : annonces
 *   des pauses ; wind : prévisions Open-Meteo (parseWind) ou null, windGust : seuil de rafales (km/h), windVoice ;
 *   speeds (phase 11a) : { data:mergeSpeedTiles|null, voice:boolean } — limitations de vitesse, voice : « Limite X »
 *   dit au dépassement (réglage, désactivé par défaut ; étiquette OSM de la voie sans conditions seulement)
 */
export function startNavigation(route, {
  destination = null, now = 0, areas = null, announceAreas = false, rules = null,
  driving = null, driveVoice = true, wind = null, windGust = undefined, windVoice = true, speeds = null, directions = null,
  places = null, lanes = null, stops = [], carry = null, tripFrom = '', reports = null, axes = null,
} = {}) {
  const speedCtx = { data: speeds?.data ?? null, voice: speeds?.voice === true };
  const prepared = prepareRoute(route, directions, places, lanes);
  prepared.maneuvers = withoutViaArrivals(prepared.maneuvers, stops); // v76
  return {
    // v55 : étapes restantes, dans l'ordre du tracé ; nextStop = première non atteinte.
    stops: placeStops(stops, route, prepared.line),
    nextStop: 0,
    // Phase 6 (v56) : historique — distance faite avant le dernier recalcul (m), début du trajet, étapes faites,
    // départ. `carry` : trajet repris (« Autres itinéraires » choisi en route) : rien n'est remis à zéro.
    drivenBefore: isNum(carry?.drivenBefore) && carry.drivenBefore >= 0 ? carry.drivenBefore : 0,
    tripStartedAt: isNum(carry?.tripStartedAt) ? carry.tripStartedAt : now,
    stopsDone: Array.isArray(carry?.stopsDone) ? carry.stopsDone.filter((x) => typeof x === 'string').slice(0, 10) : [],
    tripFrom: typeof carry?.from === 'string' ? carry.from : (typeof tripFrom === 'string' ? tripFrom : ''),
    speedCtx,
    speedLimits: placeSpeeds(speedCtx, rules, route),
    speedCursor: 0,
    speedOver: false,
    speedAnnounced: -1,
    driving: driving ?? emptyDriving(),
    driveVoice: driveVoice !== false,
    wind: prepareGuidanceWind(wind, route, windGust),
    windVoice: windVoice !== false,
    rules: rules?.vehicle ? {
      vehicle: rules.vehicle, zfe: rules.zfe ?? null, voice: rules.voice !== false, tunnels: rules.tunnels ?? null,
      countries: rules.countries ?? null, access: rules.access ?? null,
    } : null,
    local: placeLocal(rules, route),
    localAnnounced: {},
    access: placeAccess(rules, route, now),
    accessAnnounced: {},
    borders: placeBorders(rules, route),
    bordersAnnounced: {},
    zfe: placeZfe(rules, route, now),
    zfeAnnounced: {},
    tunnels: placeTunnels(rules, route),
    tunnelsAnnounced: {},
    bans: rules?.vehicle ? prepareGuidanceBans(rules.vehicle, now || Date.now()) : { windows: [], announced: {} },
    directionsData: directions ?? null,
    placesData: places ?? null,
    lanesData: lanes ?? null,
    // v94 : copie data/axes-osm/ ({ data, tolerance }) ; écusson de la route sous le camion calculé APRÈS « Démarrer »
    // (setNavigationAxes, jamais dans le geste : ≈ 0,1 s par 1 000 km sur un PC, plus sur la tablette).
    axesData: axes?.data ? axes : null,
    roadGeo: null,
    roadGeoSource: null,
    route: prepared,
    source: route,
    areaPool: Array.isArray(areas) ? areas : [],
    areas: placeAreas(areas, route),
    areasAnnounced: {},
    announceAreas: announceAreas === true,
    // Phase 3a : mes signalements placés sur le tracé ; voix seulement si le réglage est activé (désactivé par défaut).
    reportPool: Array.isArray(reports?.list) ? reports.list : [],
    reports: placeReports(reports?.list, route),
    reportsAnnounced: {},
    reportVoice: reports?.voice === true,
    destination: Array.isArray(destination) && destination.every(isNum) ? destination : null,
    segIndex: null,
    along: 0,
    lastFix: null,
    lastFixAt: null,
    startedAt: now,
    speed: null,
    bearing: null,
    announced: {},
    started: false,
    uturnIndex: -1,
    offCount: 0,
    offSince: null,
    stoppedOffCount: 0,
    rerouting: false,
    lastRerouteAt: null,
    rerouteBlocked: false,
    failNotified: false,
    arrived: false,
  };
}

/**
 * Reprise d'un guidage sauvegardé (v53, src/lib/route-save.js) : même état qu'au départ, placé à la progression
 * gardée ; consignes déjà passées marquées annoncées (pas de « Guidage démarré » ni d'annonce rejouée). La position
 * suivante est replacée sur le tracé comme d'habitude ; loin du tracé, règles habituelles (sortie de route en roulant,
 * « Recalculer d'ici » proposé à l'arrêt).
 * @param {object} state startNavigation
 * @param {{ along:number, segIndex?:number|null }} progress
 */
export function resumeNavigation(state, progress) {
  const along = isNum(progress?.along) ? Math.min(Math.max(0, progress.along), state.route.line.total) : 0;
  const announced = { ...state.announced };
  state.route.maneuvers.forEach((m, i) => { if (isNum(m.at) && m.at <= along) announced[i] = 'now'; });
  const segIndex = Number.isInteger(progress?.segIndex) && progress.segIndex >= 0
    && progress.segIndex < state.route.line.coords.length - 1 ? progress.segIndex : null;
  // v55 : étapes déjà atteintes (sauvegarde sans étapes → 0).
  const n = state.stops?.length ?? 0;
  const nextStop = Number.isInteger(progress?.nextStop) ? Math.min(Math.max(0, progress.nextStop), n) : 0;
  // v56 : historique — distance avant le dernier recalcul et début du trajet gardés (sauvegarde sans eux → reprise).
  const drivenBefore = isNum(progress?.drivenBefore) && progress.drivenBefore >= 0 ? progress.drivenBefore : 0;
  const tripStartedAt = isNum(progress?.tripStartedAt) && progress.tripStartedAt <= (state.tripStartedAt || Infinity)
    ? progress.tripStartedAt : state.tripStartedAt;
  const stopsDone = Array.isArray(progress?.stopsDone) ? progress.stopsDone.filter((x) => typeof x === 'string').slice(0, 10) : state.stopsDone;
  return { ...state, along, segIndex, announced, started: true, resumed: true, nextStop, drivenBefore, tripStartedAt, stopsDone };
}

/**
 * Traite une position.
 * @returns {{ state:object, view:object|null, events:{type:'speak'|'reroute'|'arrived', text?:string, interrupt?:boolean, from?:number[]}[] }}
 */
export function updateNavigation(state, fix) {
  if (!fix || !isNum(fix.lon) || !isNum(fix.lat)) return { state, view: null, events: [] };
  const s = { ...state, announced: { ...state.announced }, areasAnnounced: { ...(state.areasAnnounced ?? {}) } };
  const events = [];
  const { line, maneuvers } = s.route;
  const p = [fix.lon, fix.lat];
  const t = isNum(fix.timestamp) ? fix.timestamp : (s.lastFixAt ?? s.startedAt) + 1000;

  const accuracy = isNum(fix.accuracy) && fix.accuracy >= 0 ? fix.accuracy : 0;

  // Vitesse : celle du GPS, sinon calculée entre deux positions ; lissée. Un déplacement plus petit que la
  // précision annoncée est du bruit (GPS qui dérive à l'arrêt) : vitesse nulle.
  let raw = isNum(fix.speed) && fix.speed >= 0 ? fix.speed : null;
  const dt = s.lastFixAt !== null ? (t - s.lastFixAt) / 1000 : 0;
  if (raw === null && s.lastFix && dt > 0 && dt <= 10) {
    const moved = haversine(s.lastFix, p);
    raw = moved > accuracy ? moved / dt : 0;
    if (raw > NAV.MAX_COMPUTED_SPEED) raw = null;
  }
  if (raw !== null) s.speed = s.speed === null ? raw : s.speed + NAV.SPEED_SMOOTHING * (raw - s.speed);
  const speed = s.speed ?? 0;
  // Vitesse pour « à l'arrêt » (affichage seulement) : null = inconnue (premier point, saut irréaliste ; v97 : trou de
  // plus de 4 s, FIX_MAX_AGE_MS de fix-age.js, au lieu de 10 s : jamais déduite d'un relevé trop ancien), comptée comme
  // « en mouvement » par parkedState (src/lib/nav-layout.js). La vitesse du suivi (raw, ci-dessus) n'en dépend pas.
  let parkRaw = isNum(fix.speed) && fix.speed >= 0 ? fix.speed : null;
  if (parkRaw === null && s.lastFix && dt > 0 && dt * 1000 <= FIX_MAX_AGE_MS) {
    const moved = haversine(s.lastFix, p);
    parkRaw = moved > Math.max(accuracy, NAV.PARK_DRIFT_MIN_M) ? moved / dt : 0;
    if (parkRaw > NAV.MAX_COMPUTED_SPEED) parkRaw = null;
  }
  const parkSpeedKmh = parkRaw === null ? null : parkRaw * 3.6;

  const loc = locateOnLine(line, p, s.segIndex);
  s.segIndex = loc.segIndex;
  s.along = loc.along;
  const reliable = accuracy <= NAV.MAX_ACCURACY_M;
  const precise = isNum(fix.accuracy) && fix.accuracy <= NAV.OFF_ROUTE_MAX_ACCURACY_M;
  const threshold = NAV.OFF_ROUTE_BASE_M + Math.min(accuracy, NAV.OFF_ROUTE_ACCURACY_CAP_M);
  const onRoute = loc.distance <= threshold;
  const remaining = Math.max(0, line.total - loc.along);
  const toDest = Math.min(haversine(p, s.route.end), s.destination ? haversine(p, s.destination) : Infinity);

  // Cap : GPS en mouvement, sinon direction du déplacement, sinon le précédent, sinon celui de la route.
  const moving = speed >= NAV.MIN_MOVING_SPEED;
  let heading;
  if (moving && isNum(fix.heading)) heading = fix.heading;
  else if (moving && s.lastFix && haversine(s.lastFix, p) >= 5) heading = bearingTo(s.lastFix, p);
  else if (s.bearing !== null) heading = s.bearing;
  else heading = segmentBearing(line, loc.segIndex);
  s.bearing = heading;
  s.lastFix = p;
  s.lastFixAt = t;

  // Arrivée.
  if (!s.arrived && toDest <= NAV.ARRIVAL_RADIUS_M && (!onRoute || remaining <= NAV.ARRIVAL_MAX_REMAINING_M)) {
    s.arrived = true;
    events.push({ type: 'speak', text: arrivedText(goalOf(s.route)), interrupt: true }, { type: 'arrived' });
  }

  // v55 : étape atteinte (à 50 m du point saisi ou du point d'accroche, et 250 m au plus de tracé jusqu'à elle) :
  // phrase fixe, puis le guidage continue sur le même tracé vers l'étape suivante. Étape dépassée sur le tracé sans
  // passer à 50 m : marquée passée, sans voix (rien d'inventé).
  if (!s.arrived && s.stops?.length) {
    while (s.nextStop < s.stops.length) {
      const st = s.stops[s.nextStop];
      const toStop = Math.min(haversine(p, st.point), haversine(p, st.snap));
      // v76 : point de passage technique : marqué passé sans voix ni historique, comme une étape dépassée.
      if (st.via === true && ((toStop <= NAV.ARRIVAL_RADIUS_M) || (onRoute && loc.along > st.along + NAV.STOP_PASSED_M))) {
        s.nextStop += 1;
        continue;
      }
      if (st.via !== true && toStop <= NAV.ARRIVAL_RADIUS_M && (!onRoute || st.along - loc.along <= NAV.ARRIVAL_MAX_REMAINING_M)) {
        s.nextStop += 1;
        s.stopsDone = [...(s.stopsDone ?? []), st.label].slice(0, 10); // v56 : historique
        events.push({ type: 'speak', text: STOP_REACHED_TEXT, interrupt: true }, { type: 'stop-reached', index: s.nextStop - 1 });
        break;
      }
      if (st.via !== true && onRoute && loc.along > st.along + NAV.STOP_PASSED_M) {
        s.nextStop += 1;
        s.stopsDone = [...(s.stopsDone ?? []), st.label].slice(0, 10);
        continue;
      }
      break;
    }
  }
  const nextStop = s.stops?.[s.nextStop] ?? null;
  // v76 : ligne « Étape k/n » : prochaine vraie étape, points de passage techniques jamais comptés.
  const shownIdx = (s.stops ?? []).findIndex((x, i) => i >= s.nextStop && x.via !== true);
  const shownStop = shownIdx >= 0 ? s.stops[shownIdx] : null;
  const toNextStop = nextStop && nextStop.via !== true ? Math.min(haversine(p, nextStop.point), haversine(p, nextStop.snap)) : Infinity;

  // Hors itinéraire → recalcul (jamais près de la destination ni après l'arrivée), seulement en roulant
  // (≥ 10 km/h) avec une position précise (≤ 30 m). À l'arrêt hors du tracé : proposition seulement.
  const rolling = speed >= NAV.OFF_ROUTE_MIN_SPEED;
  const offCandidate = !s.arrived && toDest >= NAV.NO_REROUTE_NEAR_DEST_M && toNextStop >= NAV.NO_REROUTE_NEAR_DEST_M && !onRoute;
  s.stoppedOffCount = offCandidate && !rolling && reliable ? s.stoppedOffCount + 1 : 0;
  if (!offCandidate || !rolling || !precise) {
    s.offCount = 0;
    s.offSince = null;
  } else {
    s.offCount += 1;
    if (s.offSince === null) s.offSince = t;
    const cooled = s.lastRerouteAt === null || t - s.lastRerouteAt >= NAV.REROUTE_COOLDOWN_MS;
    if (!s.rerouting && !s.rerouteBlocked && cooled
      && s.offCount >= NAV.OFF_ROUTE_FIXES && t - s.offSince >= NAV.OFF_ROUTE_MS) {
      s.rerouting = true;
      s.lastRerouteAt = t;
      events.push({ type: 'reroute', from: p, bearing: heading });
    }
  }

  // Annonces (seulement sur l'itinéraire, pas pendant un recalcul).
  if (!s.started) {
    s.started = true;
    s.uturnIndex = uturnCheck(s.route);
    if (s.uturnIndex >= 0) {
      s.announced[s.uturnIndex] = 'now';
      events.push({ type: 'speak', text: `${UTURN_SAFE_TEXT}.` });
    } else if (maneuvers[0] && isDepart(maneuvers[0], 0) && maneuvers[0].instruction) {
      events.push({ type: 'speak', text: `${maneuverText(maneuvers[0], { spoken: true })}.` });
    }
  }
  const nm = nextManeuver(maneuvers, loc.along);
  if (nm && !s.arrived && onRoute && !s.rerouting) {
    const m = maneuvers[nm.index];
    const stage = stageToAnnounce(nm.distance, speed, s.announced[nm.index] ?? null, m.type === STEP_TYPES.GOAL);
    if (stage) {
      s.announced[nm.index] = stage;
      events.push({
        type: 'speak',
        interrupt: stage === 'now',
        text: announcementText({
          maneuver: m, stage, distance: nm.distance, uturnSafe: nm.index === s.uturnIndex,
          then: nm.then !== null ? maneuvers[nm.then] : null, thenGap: nm.thenGap,
        }),
      });
    }
  }

  // Aires (phase 9) : annonce optionnelle vers 10 km, une fois par aire, dans le sens de circulation seulement.
  if (s.announceAreas && !s.arrived && onRoute && !s.rerouting) {
    const a = areaToAnnounce(s.areas, loc.along, s.areasAnnounced);
    if (a) {
      s.areasAnnounced[a.area.id] = true;
      events.push({ type: 'speak', text: announceAreaText(a.area, a.distance) });
    }
  }

  // Mes signalements (phase 3a) : encart sous 1 km ; voix une fois par signalement et par passage, seulement à moi et
  // confirmé, réglage activé. Rien à toucher.
  let reportView = null;
  if (!s.arrived && onRoute && !s.rerouting) {
    const rp = guidanceReport(s.reports, loc.along, s.reportsAnnounced ?? {}, { voice: s.reportVoice });
    s.reportsAnnounced = rp.announced;
    reportView = rp.view;
    if (rp.speak) events.push({ type: 'speak', text: rp.speak });
  }

  // Réglementation (phase 5) : ZFE interdite devant, interdiction PL qui commence avant l'arrivée. Affichage et voix
  // seulement, rien à toucher.
  const rules = { zfe: null, ban: null, wind: null, tunnel: null, border: null, access: null };
  if (s.rules && !s.arrived) {
    // Frontière (phase 5c) : bandeau de 20 km avant à 1 km après, voix une fois vers 3 km (règles confirmées seulement).
    const bd = guidanceBorder(s.borders, s.bordersAnnounced, {
      along: loc.along, now: t, vehicle: s.rules.vehicle,
      timeTo: (al) => remainingDuration(s.route, loc.along) - remainingDuration(s.route, al),
    });
    s.bordersAnnounced = bd.announced;
    rules.border = bd.view;
    if (s.rules.voice && bd.speak && onRoute && !s.rerouting) events.push({ type: 'speak', text: bd.speak });
    // Tunnel interdit au code du véhicule (phase 5b) : bandeau sous 20 km, voix une fois vers 5 km.
    const tn = guidanceTunnel(s.tunnels, loc.along, s.tunnelsAnnounced);
    s.tunnelsAnnounced = tn.announced;
    rules.tunnel = tn.view;
    if (s.rules.voice && tn.speak && onRoute && !s.rerouting) events.push({ type: 'speak', text: tn.speak });
    // Accès (phase 5d) : desserte locale traversée, voie à accès conditionnel ; bandeau sous 10 km (la plus proche),
    // voix une fois vers 3 km seulement si la voie est interdite à l'heure où on y sera.
    const lc = guidanceLocal(s.local, loc.along, s.localAnnounced);
    s.localAnnounced = lc.announced;
    const ac = guidanceConditional(s.access, s.accessAnnounced, {
      along: loc.along, now: t, vehicle: s.rules.vehicle,
      timeTo: (al) => remainingDuration(s.route, loc.along) - remainingDuration(s.route, al),
    });
    s.accessAnnounced = ac.announced;
    rules.access = [lc.view, ac.view].filter(Boolean).sort((a, b) => a.distance - b.distance)[0] ?? null;
    if (s.rules.voice && onRoute && !s.rerouting) {
      if (lc.speak) events.push({ type: 'speak', text: lc.speak });
      if (ac.speak) events.push({ type: 'speak', text: ac.speak });
    }
    const z = guidanceZfe(s.zfe, loc.along, s.zfeAnnounced);
    s.zfeAnnounced = z.announced;
    rules.zfe = z.view;
    const b = guidanceBan(s.bans, { now: t, arrival: t + remainingDuration(s.route, loc.along) * 1000, lonlat: p });
    s.bans = { ...s.bans, announced: b.announced };
    rules.ban = b.view ? { ...b.view, text: banBannerText(b.view) } : null;
    if (s.rules.voice) {
      if (z.speak && onRoute && !s.rerouting) events.push({ type: 'speak', text: z.speak });
      if (b.speak) events.push({ type: 'speak', text: b.speak });
    }
  }

  // Limitation de vitesse (phase 11a) : limite connue du tronçon (affichage), dépassement visuel ; « Limite X » dit
  // seulement si le réglage est activé, au passage en dépassement, une fois par tronçon, pour une étiquette OSM de la
  // voie sans conditions (jamais une règle générale). Hors du tracé ou arrivé : inconnue.
  let speedLimit = null;
  if (s.speedLimits && onRoute && !s.arrived) {
    const sl = limitAt(s.speedLimits, loc.along, s.speedCursor);
    s.speedCursor = sl.cursor;
    speedLimit = sl.limit;
  }
  const over = speedLimit !== null && Math.round(speed * 3.6) > speedLimit.kmh;
  if (over && !s.speedOver && s.speedCtx?.voice && speedLimit.source === 'osm' && !speedLimit.cond
    && s.speedAnnounced !== s.speedCursor && !s.rerouting) {
    s.speedAnnounced = s.speedCursor;
    events.push({ type: 'speak', text: `Limite ${speedLimit.kmh}.` });
  }
  s.speedOver = over;

  // Vent fort (phase 5, PR B) : rafales au-dessus du seuil devant, à l'heure où on y sera. Affichage et voix.
  const w = guidanceWind(s.wind, {
    along: loc.along, now: t, timeTo: (al) => remainingDuration(s.route, loc.along) - remainingDuration(s.route, al),
  });
  s.wind = { ...s.wind, announced: w.announced };
  rules.wind = s.arrived ? null : w.view;
  if (w.speak && s.windVoice && !s.arrived) events.push({ type: 'speak', text: w.speak });

  // Temps de conduite et pauses (phase 5, PR B, règlement CE 561/2006, aide seulement) : chaque position compte, même
  // hors du tracé ou après l'arrivée (manœuvres au dépôt).
  s.driving = trackDriving(s.driving, t, speed * 3.6);
  const areasAhead = s.arrived ? [] : nextAreas(s.areas, loc.along, (al) => remainingDuration(s.route, al), AREAS.LIST_COUNT);
  const da = drivingAnnouncements(s.driving, t, { nextArea: areasAhead.find((a) => a.distance > 0) ?? null });
  s.driving = da.state;
  if (s.driveVoice) for (const text of da.speak) events.push({ type: 'speak', text });

  const view = {
    position: onRoute ? loc.point : p,
    rawPosition: p,
    accuracy: isNum(fix.accuracy) ? fix.accuracy : null,
    bearing: heading,
    zoom: zoomForSpeed(speed * 3.6),
    pitch: NAV.PITCH,
    speedKmh: speed * 3.6,
    /** Limitation de vitesse PL connue du tronçon (km/h) ou null (phase 11a) ; source 'osm' | 'rule'. */
    speedLimit: speedLimit?.kmh ?? null,
    speedLimitSource: speedLimit?.source ?? null,
    /** v57 : limite d'une règle générale hors autoroute (ambiguë) : compteur jamais rouge. */
    speedLimitAmbiguous: speedLimit?.ambiguous === true,
    /**
     * Vitesse pour les boutons réservés à l'arrêt (km/h) : vitesse du GPS, sinon déduite des deux dernières
     * positions (dérive sous max(précision, 5 m) = 0) ; null si inconnue (= en mouvement).
     */
    parkSpeedKmh,
    onRoute,
    distanceFromRoute: loc.distance,
    /** Distance parcourue sur le tracé (m) : partie déjà faite dessinée en gris (phase 2c), affichage seulement. */
    along: loc.along,
    maneuver: null,
    then: null,
    remainingDistance: s.arrived ? 0 : remaining,
    remainingDuration: s.arrived ? 0 : remainingDuration(s.route, loc.along),
    arrived: s.arrived,
    rerouting: s.rerouting,
    rerouteBlocked: s.rerouteBlocked,
    /** À l'arrêt hors du tracé : proposer « Recalculer d'ici » (bouton), sans rien changer tout seul. */
    offRouteStopped: s.stoppedOffCount >= NAV.STOPPED_OFF_FIXES,
    canRequestReroute: s.stoppedOffCount >= NAV.STOPPED_OFF_FIXES && canReroute(s, t),
    /**
     * v55 : prochaine étape (affichage seulement, jamais dite) : libellé, distance sur le tracé, temps (s), rang.
     */
    nextStop: shownStop && !s.arrived ? {
      label: shownStop.label,
      index: s.stops.slice(0, shownIdx).filter((x) => x.via !== true).length,
      count: s.stops.filter((x) => x.via !== true).length,
      distance: Math.max(0, shownStop.along - loc.along),
      duration: Math.max(0, remainingDuration(s.route, loc.along) - remainingDuration(s.route, shownStop.along)),
    } : null,
    /** Nom de la route en cours (étape ORS), seulement sur l'itinéraire. */
    roadName: onRoute && !s.arrived ? currentRoadName(maneuvers, line.cum, loc.along) : null,
    /**
     * v94 : écusson et nom de la route sous le camion (pastille, ligne de sortie) : géométrie de la copie des axes,
     * sinon étape ORS (road-geo.js) ; affichage seulement, jamais dit.
     */
    ...roadView(s, maneuvers, line, loc, onRoute && !s.arrived),
    /**
     * Les 15 prochaines aires du sens de circulation (phase 9, liste de la phase 2d) : nom, distance, temps (s)
     * jusqu'à l'aire, places PL, source officielle, position.
     */
    nextAreas: areasAhead,
    /**
     * Réglementation (phase 5) : { zfe:{ name, distance, text }|null, ban:{ active, start, end, minutes?, text }|null,
     * wind:{ gust, distance, text }|null, tunnel:{ name, distance, text }|null (phase 5b),
     * border:{ code, name, distance, text }|null (phase 5c), access:{ distance, text }|null (phase 5d) }.
     */
    rules,
    /** Phase 3a : prochain de mes signalements à 1 km au plus { id, distance, text }, sinon null. */
    report: reportView,
    /** Temps de conduite (drivingView) : lignes du bandeau, niveau, bouton « Pas une pause (travail) ». */
    driving: drivingView(s.driving, t, speed * 3.6),
  };
  if (nm) {
    const m = maneuvers[nm.index];
    view.maneuver = {
      index: nm.index,
      type: m.type,
      text: maneuverText(m, { uturnSafe: nm.index === s.uturnIndex }),
      name: m.name,
      exitNumber: m.exitNumber,
      exit: m.exit ?? null,
      place: m.place?.text ?? null,
      lanes: m.lanes ?? null,
      distance: nm.distance,
      icon: maneuverIcon(m.type, m.exitNumber),
    };
    if (nm.then !== null && nm.thenGap <= THEN_MAX_GAP_M) {
      const n = maneuvers[nm.then];
      view.then = { text: maneuverText(n), icon: maneuverIcon(n.type, n.exitNumber), gap: nm.thenGap };
    }
  }
  return { state: s, view, events };
}

/**
 * Cadre de la « Vue d'ensemble » (phase 7c) : le trajet restant (depuis le point atteint sur le tracé) et la position.
 * @returns {number[]|null} [ouest, sud, est, nord]
 */
export function overviewBbox(state) {
  const line = state?.route?.line;
  if (!line?.coords?.length) return null;
  const along = isNum(state.along) ? state.along : 0;
  const pts = [pointAt(line, along).point];
  for (let i = 0; i < line.coords.length; i += 1) if (line.cum[i] > along) pts.push(line.coords[i]);
  if (state.lastFix) pts.push(state.lastFix);
  if (state.destination) pts.push(state.destination);
  let [w, so, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) {
    if (!isNum(x) || !isNum(y)) continue;
    w = Math.min(w, x); e = Math.max(e, x); so = Math.min(so, y); n = Math.max(n, y);
  }
  return Number.isFinite(w) ? [w, so, e, n] : null;
}

/**
 * Marges de la vue d'ensemble (px), réduites si besoin pour laisser au moins 30 % de l'écran au trajet : MapLibre
 * renonce à cadrer (fitBounds sans effet) quand les marges ne laissent plus de place.
 * @param {{ width:number, height:number }} size taille de la carte
 * @param {{ top:number, bottom:number, left:number, right:number }} wanted marges souhaitées (bandeau, barre du bas…)
 */
export function overviewPadding(size, wanted, minFree = 0.3) {
  const fit = (total, a, b) => {
    if (!(total > 0)) return [0, 0];
    const room = total * (1 - minFree);
    const x = Math.max(0, a || 0);
    const y = Math.max(0, b || 0);
    if (x + y <= room) return [x, y];
    const k = room / (x + y);
    return [Math.floor(x * k), Math.floor(y * k)];
  };
  const [top, bottom] = fit(size?.height, wanted?.top, wanted?.bottom);
  const [left, right] = fit(size?.width, wanted?.left, wanted?.right);
  return { top, bottom, left, right };
}

/**
 * Taille des boutons de carte du guidage (px) : la taille voulue (56 tablette, 48 téléphone) si la colonne tient dans
 * la hauteur disponible entre le bandeau et la barre du bas, sinon plus petite, jamais sous `min` (44 px : cible
 * tactile minimale des recommandations d'accessibilité WCAG 2.5.5 et Material Design 48 dp ramenée au plus serré).
 * @param {{ available:number, count:number, gap:number, preferred:number, min?:number }} p
 */
export function mapButtonSize({ available, count, gap, preferred, min = 44 }) {
  if (!isNum(available) || !(count > 0)) return preferred;
  const fit = Math.floor((available - Math.max(0, gap) * (count - 1)) / count);
  return Math.max(min, Math.min(preferred, fit));
}

function canReroute(state, now) {
  const cooled = state.lastRerouteAt === null || now - state.lastRerouteAt >= NAV.REROUTE_COOLDOWN_MS;
  return !state.rerouting && !state.rerouteBlocked && !state.arrived && cooled && !!state.lastFix;
}

/**
 * Recalcul demandé par le conducteur (bouton « Recalculer d'ici », à l'arrêt hors du tracé). Même délai de 30 s
 * entre deux recalculs (quota HeiGIT). Sans position, pendant un recalcul ou après un refus de clé : rien.
 */
export function requestReroute(state, now) {
  if (!state || !canReroute(state, now)) return { state, events: [] };
  const s = { ...state, rerouting: true, lastRerouteAt: now };
  return { state: s, events: [{ type: 'reroute', from: state.lastFix, bearing: state.bearing, manual: true }] };
}

/** Le signal GPS est-il perdu (aucune position depuis GPS_LOST_MS) ? */
export function gpsLost(state, now) {
  const ref = state.lastFixAt ?? state.startedAt;
  return isNum(now) && isNum(ref) && now - ref > NAV.GPS_LOST_MS;
}

/**
 * Aires arrivées après le début du guidage (requête Overpass plus lente que « Démarrer »), ou mises à jour.
 * Les aires déjà annoncées ne le sont pas une seconde fois.
 */
export function setNavigationAreas(state, areas) {
  if (!state) return state;
  const pool = Array.isArray(areas) ? areas : [];
  return { ...state, areaPool: pool, areas: placeAreas(pool, state.source) };
}

/** Fichier des tunnels arrivé après « Démarrer » (phase 5b) : tunnels interdits replacés sur le tracé suivi. */
export function setNavigationTunnels(state, data) {
  if (!state?.rules) return state;
  const rules = { ...state.rules, tunnels: data ?? null };
  return { ...state, rules, tunnels: placeTunnels(rules, state.source) };
}

/** Voies à accès conditionnel arrivées après « Démarrer » (phase 5d) : replacées sur le tracé suivi, annonces gardées. */
export function setNavigationAccess(state, ways) {
  if (!state?.rules) return state;
  const rules = { ...state.rules, access: Array.isArray(ways) ? ways : null };
  return { ...state, rules, access: placeAccess(rules, state.source, state.lastFixAt ?? state.startedAt) };
}

/** Fichiers des pays voisins arrivés après « Démarrer » (phase 5c) : frontières replacées, annonces gardées. */
export function setNavigationCountries(state, countries) {
  if (!state?.rules) return state;
  const rules = { ...state.rules, countries: countries ?? null };
  return { ...state, rules, borders: placeBorders(rules, state.source) };
}

/** v94 : pastille et ligne de sortie (road-geo.js) ; géométrie utilisée seulement si calculée pour ce tracé. */
function roadView(s, maneuvers, line, loc, shown) {
  if (!shown) return { roadBadge: null, roadStreet: '' };
  const step = currentStep(maneuvers, line.cum, loc.along);
  const name = typeof step?.name === 'string' && step.name.trim() !== '-' ? step.name : '';
  const geo = s.roadGeo && s.roadGeoSource === s.source ? s.roadGeo : null;
  const r = roadUnderTruck({ name, stepStart: step?.startIndex ?? null }, loc.segIndex, geo);
  return { roadBadge: r.badge, roadStreet: r.street };
}

/**
 * v94 : copie data/axes-osm/ arrivée ou complétée (après « Démarrer », au recalcul) : routes retrouvées par la
 * géométrie sur tous les tronçons du tracé suivi (geoRoadsAll, mémorisé par tracé et par copie). Copie absente ou
 * illisible → null : pastille comme en v93 (étape ORS).
 * @param {{ data:{ lines:object[] }, tolerance:number|null }|null} axes
 */
export function setNavigationAxes(state, axes) {
  if (!state) return state;
  const axesData = axes?.data ? axes : null;
  const geo = axesData ? geoRoadsAll(state.source, axesData.data, { copyTolerance: axesData.tolerance ?? null }) : null;
  return { ...state, axesData, roadGeo: geo?.status === 'ok' ? geo : null, roadGeoSource: state.source };
}

/** Cases de data/vitesses-osm/ arrivées ou complétées après « Démarrer » (phase 11a) : limites recalculées sur le tracé. */
export function setNavigationSpeeds(state, data) {
  if (!state) return state;
  const speedCtx = { ...(state.speedCtx ?? { voice: false }), data: data ?? null };
  return { ...state, speedCtx, speedLimits: placeSpeeds(speedCtx, state.rules, state.source), speedCursor: 0 };
}

/**
 * Cases de data/directions-osm/ arrivées après « Démarrer » ou au recalcul (phase 11b) : manœuvres refaites avec les
 * directions (même tracé, mêmes positions ; annonces déjà faites gardées).
 */
export function setNavigationDirections(state, data) {
  if (!state) return state;
  const route = prepareRoute(state.source, data, state.placesData, state.lanesData);
  return { ...state, directionsData: data ?? null, route: { ...state.route, maneuvers: route.maneuvers } };
}

/**
 * Cases de data/lieux-osm/ arrivées après « Démarrer » ou au recalcul (phase 11c) : manœuvres refaites avec les lieux
 * « vers X » (même tracé, mêmes positions ; annonces déjà faites gardées).
 */
export function setNavigationPlaces(state, data) {
  if (!state) return state;
  const route = prepareRoute(state.source, state.directionsData, data, state.lanesData);
  return { ...state, placesData: data ?? null, route: { ...state.route, maneuvers: route.maneuvers } };
}

/**
 * Cases de data/voies-osm/ arrivées après « Démarrer » ou au recalcul (phase 11d) : voies des manœuvres refaites (même
 * tracé, mêmes positions ; annonces déjà faites gardées).
 */
export function setNavigationLanes(state, data) {
  if (!state) return state;
  const route = prepareRoute(state.source, state.directionsData, state.placesData, data);
  return { ...state, lanesData: data ?? null, route: { ...state.route, maneuvers: route.maneuvers } };
}

/** Phase 3a : liste de mes signalements changée (repère posé, modifié à l'arrêt) : replacée sur le tracé suivi. */
export function setNavigationReports(state, list) {
  if (!state) return state;
  const pool = Array.isArray(list) ? list : [];
  return { ...state, reportPool: pool, reports: placeReports(pool, state.source) };
}

/**
 * Phase 3a : appui sur « Signaler » (un seul appui, sans choix ni saisie, à toutes les vitesses, R412-6-2) : repère à
 * la dernière position reçue, cap du moment (sens de circulation). Jamais annoncé pendant ce guidage.
 * @returns {{ state:object, list:object[], report:object|null, reason:string }}
 */
export function markReport(state, list, { now = new Date(), makeId } = {}) {
  const at = state?.lastFix ? { lon: state.lastFix[0], lat: state.lastFix[1], heading: isNum(state.bearing) ? state.bearing : null } : null;
  const r = addMark(list, at, makeId ? { now, makeId } : { now });
  if (!r.report) return { state, ...r };
  const s = setNavigationReports(state, r.list);
  return { state: { ...s, reportsAnnounced: { ...(state.reportsAnnounced ?? {}), [r.report.id]: true } }, ...r };
}

/** Prévisions de vent arrivées après « Démarrer » (requête Open-Meteo plus lente) : placées sur le tracé suivi. */
export function setNavigationWind(state, forecast) {
  if (!state) return state;
  return { ...state, wind: { ...prepareGuidanceWind(forecast, state.source, state.wind?.threshold), announced: state.wind?.announced ?? {} } };
}

/**
 * Bouton « Pas une pause (travail) » (à l'arrêt, sous 10 km/h) : l'arrêt en cours, ou le dernier arrêt d'au moins
 * 15 min, ne compte plus comme pause ; un second appui le recompte. Sans effet en roulant.
 * @returns {{ state:object, driving:object|null }} driving : nouvelle vue du décompte (null si rien n'a changé)
 */
export function markStopAsWork(state, now) {
  const kmh = (state?.speed ?? 0) * 3.6;
  if (!state || kmh >= DRIVING.WORK_BUTTON_KMH) return { state, driving: null };
  const driving = toggleStopWork(state.driving ?? emptyDriving());
  return { state: { ...state, driving }, driving: drivingView(driving, now, kmh) };
}

/** Nouvel itinéraire reçu après un recalcul. Les aires déjà trouvées sont replacées sur le nouveau tracé (sans requête). */
export function rerouteDone(state, route, stops = null) {
  const prepared = prepareRoute(route, state.directionsData, state.placesData, state.lanesData);
  prepared.maneuvers = withoutViaArrivals(prepared.maneuvers, Array.isArray(stops) ? stops : remainingStops(state)); // v76
  const s = {
    ...state,
    // v55 : le recalcul a été demandé avec les étapes restantes (remainingStops) : replacées sur le nouveau tracé.
    stops: placeStops(Array.isArray(stops) ? stops : remainingStops(state), route, prepared.line),
    nextStop: 0,
    drivenBefore: (state.drivenBefore ?? 0) + (isNum(state.along) ? state.along : 0), // v56 : historique
    route: prepared,
    source: route,
    roadGeo: null, // v94 : recalculé hors du recalcul (setNavigationAxes) ; d'ici là, étape ORS
    roadGeoSource: null,
    areas: placeAreas(state.areaPool, route),
    reports: placeReports(state.reportPool, route), // phase 3a ; déjà dits : gardés (une fois par passage)
    zfe: placeZfe(state.rules, route, state.lastFixAt ?? state.startedAt),
    tunnels: placeTunnels(state.rules, route),
    borders: placeBorders(state.rules, route),
    local: placeLocal(state.rules, route),
    access: placeAccess(state.rules, route, state.lastFixAt ?? state.startedAt),
    wind: state.wind ? { ...state.wind, placed: placeWind(state.wind.forecast, route) } : state.wind,
    speedLimits: placeSpeeds(state.speedCtx, state.rules, route),
    speedCursor: 0,
    speedOver: false,
    speedAnnounced: -1,
    segIndex: null,
    along: 0,
    announced: {},
    started: true,
    offCount: 0,
    offSince: null,
    stoppedOffCount: 0,
    rerouting: false,
    failNotified: false,
  };
  s.uturnIndex = uturnCheck(s.route);
  let text = 'Itinéraire recalculé.';
  if (s.uturnIndex >= 0) {
    s.announced[s.uturnIndex] = 'now';
    text += ` ${UTURN_SAFE_TEXT}.`;
  }
  return { state: s, events: [{ type: 'speak', text, interrupt: true }] };
}

/**
 * Échec du recalcul. Réseau, serveur, point introuvable : nouvel essai après le délai.
 * Clé refusée ou quota du jour : plus de recalcul pendant ce guidage.
 */
export function rerouteFailed(state, kind) {
  const s = { ...state, rerouting: false };
  if (FATAL_REROUTE_ERRORS.has(kind)) s.rerouteBlocked = true;
  const events = [];
  if (!s.failNotified) {
    s.failNotified = true;
    events.push({ type: 'speak', text: 'Recalcul impossible. Rejoignez l’itinéraire dès que possible.' });
  }
  return { state: s, events };
}
