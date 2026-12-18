// v48 : « à l'arrêt » hors guidage, pour les boutons réservés à l'arrêt (aucune saisie en roulant, Code de la route
// art. R412-6-2) : « Éviter le tunnel », Carburant, Trafic, Mes signalements, 🚚, question de reprise.
// v96 : une seule source de relevés pour tous (src/lib/park-source.js) : un seul getCurrentPosition à la fois, toutes
// les 2 s, tant qu'au moins un utilisateur regarde et que la page est visible ; page cachée = aucun relevé, tous en
// mouvement. Règle inchangée : < 5 km/h pendant 3 s ; vitesse inconnue, GPS refusé ou absent = en mouvement.
// Interface inchangée : createPlanPark({ onChange }) → { watch(on), parked }. Rien n'est gardé ni envoyé.
import { createParkSource } from '../lib/park-source.js';

let source = null;

function sharedSource() {
  if (source) return source;
  const isVisible = () => document.visibilityState !== 'hidden';
  source = createParkSource({
    geo: 'geolocation' in navigator ? navigator.geolocation : null,
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (id) => window.clearInterval(id),
    now: () => Date.now(),
    visible: isVisible(),
    queueMicrotask: (fn) => queueMicrotask(fn),
  });
  document.addEventListener('visibilitychange', () => source.setVisible(isVisible()));
  return source;
}

/** @param {{ onChange:(parked:boolean)=>void }} ctx */
export function createPlanPark({ onChange }) {
  return sharedSource().user(onChange);
}
