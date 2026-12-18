// Écran Véhicules : liste, profil actif, création / modification / suppression.
// v95 : à l'arrêt seulement (Code de la route art. R412-6-2 : aucune saisie en roulant ; même règle que Réglages ›
// Mes signalements, canEditVehicles de trip-vehicle.js) : 🚚 grisé en roulant (toucher = message) ; fenêtre ouverte
// quand le camion repart : grisée (pas fermée : valeurs tapées gardées), « Annuler » et ✕ restent actifs ; contrôle
// refait au moment d'enregistrer, d'utiliser ou de supprimer. Effacement du trajet affiché : app.js (update).

import { $, el, wireDialog } from './dom.js';
import {
  NUMERIC_FIELDS, CRITAIR_VALUES, BAN_STATUS_VALUES, COMBINED_LABEL, TRAILER_VALUES, TRAILER_LABELS, EURO_VALUES, EURO_LABELS, AXLE_VALUES, AXLE_LABELS, normalizeVehicle, validateVehicle, defaultVehicle,
} from '../lib/vehicle.js';
import { BAN_STATUS } from '../lib/hgv-bans.js';
import { adrSummary } from '../lib/adr-settings.js';
import { AXLE_AMOUNTS } from '../lib/foreign-tolls.js';
import { TRIP_VEHICLE } from '../lib/trip-vehicle.js';

const fmt = (x) => (x === null || x === undefined ? '' : String(x).replace('.', ','));

/** Ligne du profil ; `adr` (réglage global de Réglages) affiché seulement sur le profil actif. */
function dims(v, adr = null) {
  const p = [`H ${fmt(v.height)} m`, `l ${fmt(v.width)} m`, `L ${fmt(v.length)} m`, `${fmt(v.weight)} t`];
  if (v.axleload) p.push(`${fmt(v.axleload)} t/essieu`);
  p.push(`${fmt(v.maxSpeed)} km/h`);
  const a = adr ? adrSummary(adr) : '';
  if (a) p.push(a);
  p.push(`Crit'Air ${v.critair}`);
  if (v.banStatus === 'art4') p.push('art. 4');
  if (v.banStatus === 'exempt') p.push('spécialisé');
  if (v.combined) p.push('transport combiné');
  if (v.trailer === 'with') p.push('avec remorque');
  if (v.trailer === 'none') p.push('sans remorque');
  if (v.euroClass) p.push(v.euroClass === 'EEV' ? 'EEV' : `Euro ${v.euroClass}`);
  if (AXLE_AMOUNTS && v.axles) p.push(AXLE_LABELS[v.axles]);
  return p.join(' · ');
}

/**
 * @param {{ getData:()=>object, update:(fn:(data)=>object)=>void, canEdit:()=>boolean, onRefused?:(text:string)=>void }} ctx
 *   canEdit : hors guidage et à l'arrêt confirmé ; onRefused : message visible (🚚 touché en roulant)
 */
export function createVehicles(ctx) {
  const dlg = $('#dlg-vehicles');
  const body = $('#vehicles-body');
  const btn = $('#btn-vehicles');
  wireDialog(dlg);
  let view = 'list';
  let currentForm = null;
  const allowed = () => ctx.canEdit() === true;
  const parkHint = (ok) => el('p', { class: 'hint vehicles-park-hint', role: 'status', text: TRIP_VEHICLE.PARKED_ONLY_TEXT, hidden: ok ? true : null });

  function renderButton() {
    const ok = allowed();
    btn.setAttribute('aria-disabled', String(!ok));
    btn.setAttribute('aria-label', ok ? TRIP_VEHICLE.BUTTON_LABEL : TRIP_VEHICLE.BUTTON_PARKED_LABEL);
    btn.title = ok ? '' : TRIP_VEHICLE.PARKED_ONLY_TEXT;
  }

  /** Formulaire ouvert : champs et « Enregistrer » grisés en roulant (valeurs gardées) ; « Annuler » reste actif. */
  function syncForm() {
    if (!currentForm) return;
    const ok = allowed();
    for (const c of currentForm.querySelectorAll('input, select, button[type="submit"]')) c.disabled = !ok;
    const hint = currentForm.querySelector('.vehicles-park-hint');
    if (hint) hint.hidden = ok;
  }

  function renderList() {
    view = 'list';
    currentForm = null;
    const ok = allowed();
    const data = ctx.getData();
    const cards = data.vehicles.map((v) => {
      const active = v.id === data.activeVehicleId;
      return el('section', { class: `card vehicle-card${active ? ' active' : ''}` }, [
        el('h3', {}, [v.name, active ? el('span', { class: 'badge', text: 'Actif' }) : null]),
        el('p', { class: 'dims', text: dims(v, active ? data.settings?.adr : null) }),
        el('div', { class: 'row' }, [
          active ? null : el('button', {
            type: 'button', class: 'btn btn-primary', text: 'Utiliser', disabled: !ok,
            onclick: () => {
              if (!allowed()) { renderList(); return; }
              ctx.update((d) => ({ ...d, activeVehicleId: v.id }));
              renderList();
            },
          }),
          el('button', { type: 'button', class: 'btn', text: 'Modifier', disabled: !ok, onclick: () => { if (allowed()) renderForm(v); else renderList(); } }),
          data.vehicles.length > 1 ? el('button', {
            type: 'button', class: 'btn btn-danger', text: 'Supprimer', disabled: !ok,
            onclick: () => {
              if (!allowed()) { renderList(); return; }
              if (!window.confirm(`Supprimer « ${v.name} » ?`)) return;
              if (!allowed()) { renderList(); return; } // le camion est reparti pendant la question
              ctx.update((d) => {
                const vehicles = d.vehicles.filter((o) => o.id !== v.id);
                const activeVehicleId = d.activeVehicleId === v.id ? vehicles[0].id : d.activeVehicleId;
                return { ...d, vehicles, activeVehicleId };
              });
              renderList();
            },
          }) : null,
        ]),
      ]);
    });
    body.replaceChildren(
      parkHint(ok),
      ...cards,
      el('button', {
        type: 'button', class: 'btn btn-primary btn-big', text: '+ Nouveau véhicule', disabled: !ok,
        onclick: () => { if (allowed()) renderForm(null); else renderList(); },
      }),
    );
  }

  function numberField(key, value) {
    const def = NUMERIC_FIELDS[key];
    const id = `veh-${key}`;
    // v95 : champ avec une aide (poids : PTAC / PTRA) sur toute la largeur, aide sous le champ.
    return el('div', def.hint ? { class: 'full' } : {}, [
      el('label', { for: id, text: `${def.label} (${def.unit})${def.required ? '' : ' — facultatif'}` }),
      el('input', { id, name: key, inputmode: 'decimal', value: fmt(value), autocomplete: 'off', 'aria-describedby': def.hint ? `${id}-hint` : null }),
      def.hint ? el('p', { class: 'hint', id: `${id}-hint`, text: def.hint }) : null,
      el('p', { class: 'err', 'data-err': key }),
    ]);
  }

  function renderForm(existing) {
    view = 'form';
    const v = existing ?? { ...defaultVehicle(), name: '' };
    const form = el('form', { class: 'vehicle-form card', novalidate: true }, [
      el('p', { class: 'hint vehicles-park-hint full', role: 'status', text: TRIP_VEHICLE.PARKED_ONLY_TEXT, hidden: true }),
      el('div', { class: 'full' }, [
        el('label', { for: 'veh-name', text: 'Nom' }),
        el('input', { id: 'veh-name', name: 'name', type: 'text', value: v.name, maxlength: 40, placeholder: 'Ex. : Porteur 19 t' }),
        el('p', { class: 'err', 'data-err': 'name' }),
      ]),
      ...Object.keys(NUMERIC_FIELDS).map((k) => numberField(k, v[k])),
      el('div', {}, [
        el('label', { for: 'veh-critair', text: "Vignette Crit'Air" }),
        el('select', { id: 'veh-critair', name: 'critair' },
          CRITAIR_VALUES.map((c) => el('option', { value: c, text: c === 'NC' ? 'Non classé' : c, selected: c === v.critair }))),
        el('p', { class: 'err', 'data-err': 'critair' }),
      ]),
      el('div', { class: 'full' }, [
        el('label', { for: 'veh-ban', text: 'Interdictions PL week-ends et jours fériés (plus de 7,5 t)' }),
        el('select', { id: 'veh-ban', name: 'banStatus' },
          BAN_STATUS_VALUES.map((c) => el('option', { value: c, text: BAN_STATUS[c], selected: c === (v.banStatus ?? 'concerned') }))),
        el('p', { class: 'hint', text: 'Article 4 : au moins la moitié du chargement en denrées périssables ou animaux vivants, presse, fret aérien… (arrêté du 16 avril 2021). Justificatifs à bord.' }),
        el('p', { class: 'err', 'data-err': 'banStatus' }),
      ]),
      el('div', { class: 'full' }, [
        el('label', { for: 'veh-trailer', text: "Remorque ou semi-remorque (équipements d'hiver)" }),
        el('select', { id: 'veh-trailer', name: 'trailer' },
          TRAILER_VALUES.map((c) => el('option', { value: c, text: TRAILER_LABELS[c], selected: c === (v.trailer ?? '') }))),
        el('p', { class: 'hint', text: "Avec remorque ou semi-remorque : chaînes à bord même avec des pneus hiver dans les communes de montagne (1er novembre – 31 mars). Non précisé : les deux consignes sont données." }),
      ]),
      el('div', { class: 'full' }, [
        el('label', { for: 'veh-euro', text: "Classe Euro (moteur)" }),
        el('select', { id: 'veh-euro', name: 'euroClass' },
          EURO_VALUES.map((c) => el('option', { value: c, text: EURO_LABELS[c], selected: c === (v.euroClass ?? '') }))),
        el('p', { class: 'hint', text: "Indiquée sur le certificat d'immatriculation ou le certificat de conformité du véhicule. Sert aux tunnels du Mont-Blanc et du Fréjus et aux fiches pays. Non précisé : les deux cas sont affichés." }),
        el('p', { class: 'err', 'data-err': 'euroClass' }),
      ]),
      // Phase 5h : seulement tant qu'un montant codé en dépend (péage autrichien) ; valeur gardée et exportée sinon.
      AXLE_AMOUNTS ? el('div', { class: 'full' }, [
        el('label', { for: 'veh-axles', text: 'Essieux (véhicule ou ensemble)' }),
        el('select', { id: 'veh-axles', name: 'axles' },
          AXLE_VALUES.map((c) => el('option', { value: c, text: AXLE_LABELS[c], selected: c === (v.axles ?? '') }))),
        el('p', { class: 'hint', text: "Sert seulement au péage au km de l'Autriche (catégories 2, 3, 4 essieux et plus). Non précisé : les deux cas sont affichés." }),
      ]) : null,
      el('div', { class: 'full' }, [
        el('label', { class: 'toggle' }, [
          el('input', { type: 'checkbox', id: 'veh-combined', name: 'combined', checked: !!v.combined }),
          ` ${COMBINED_LABEL}`,
        ]),
        el('p', { class: 'hint', text: "Au-delà de 40 t, un trajet international n'est permis qu'en transport combiné (directive 96/53/CE). Le PTAC du profil n'est pas le poids réel : seul le poids réel compte." }),
      ]),
      el('p', { class: 'hint full', text: 'Matières dangereuses (ADR) : dans Réglages (elles dépendent du chargement, pas du camion).' }),
      el('p', { class: 'hint full', text: 'La vitesse envoyée au calcul est au minimum 80 km/h (limite OpenRouteService).' }),
      el('div', { class: 'row full' }, [
        el('button', { type: 'submit', class: 'btn btn-primary', text: 'Enregistrer' }),
        el('button', { type: 'button', class: 'btn', text: 'Annuler', onclick: renderList }),
      ]),
    ]);

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!allowed()) { syncForm(); return; } // en roulant : rien enregistré, valeurs gardées
      const fd = new FormData(form);
      const raw = Object.fromEntries(fd.entries());
      raw.id = v.id;
      if (!AXLE_AMOUNTS) raw.axles = v.axles ?? ''; // champ caché : valeur gardée
      const nv = normalizeVehicle(raw);
      const { valid, errors } = validateVehicle(nv);
      for (const p of form.querySelectorAll('[data-err]')) p.textContent = errors[p.dataset.err] ?? '';
      for (const input of form.querySelectorAll('input[name], select[name]')) input.classList.toggle('invalid', !!errors[input.name]);
      if (!valid) {
        form.querySelector('.invalid')?.focus();
        return;
      }
      ctx.update((d) => {
        const exists = d.vehicles.some((o) => o.id === nv.id);
        const vehicles = exists ? d.vehicles.map((o) => (o.id === nv.id ? nv : o)) : [...d.vehicles, nv];
        return { ...d, vehicles, activeVehicleId: exists ? d.activeVehicleId : nv.id };
      });
      renderList();
    });

    body.replaceChildren(el('h3', { text: existing ? `Modifier « ${existing.name} »` : 'Nouveau véhicule' }), form);
    currentForm = form;
    syncForm();
    form.querySelector('input:not(:disabled)')?.focus();
  }

  btn.addEventListener('click', () => {
    if (!allowed()) { ctx.onRefused?.(TRIP_VEHICLE.PARKED_TEXT); return; }
    renderList();
    dlg.showModal();
  });
  renderButton();

  return {
    /** Arrêt ↔ roulage (relevés GPS) : 🚚, liste ou formulaire ouverts mis à jour sur place. */
    refresh() {
      renderButton();
      if (!dlg.open) return;
      if (view === 'list') renderList();
      else syncForm();
    },
  };
}
