# Feuille de route Gabarit

Ordre : Bloc 1 Aires PL → Bloc 3 Réglementation → Bloc 4 Compléments réglementaires → Bloc 2 Guidage → 7d → (4, 6, 10) → 3

**Règle de travail : prendre le prochain bloc non coché. Un bloc = une seule conversation** (toutes ses cases dans
la même conversation, dans l'ordre indiqué). Phases 7d et 3 : chacune seule, comme un bloc.

## Phases faites

- [x] **Phase 1 — Base : réglages, véhicules, itinéraire camion**
  Réglages (clé ORS masquée + test, mode nuit auto/manuel, export/import JSON), profils véhicule multiples
  (hauteur, largeur, longueur, PTAC, essieu, ADR, vitesse max, conso, Crit'Air), départ GPS / arrivée avec
  autocomplétion, itinéraire `driving-hgv` avec éviter péages/ferries, résumé (distance, durée, arrivée, km à péage),
  messages d'erreur clairs, bandeau « la signalisation fait foi », PWA installable.

- [x] **Phase 2 — Navigation guidée**
  Suivi GPS, carte inclinée orientée route, zoom selon la vitesse, voix en français (Web Speech API),
  recalcul hors itinéraire, écran maintenu allumé (Wake Lock).
  En plus : annonces camion (≈ 1,5 km / 500 m / 120 m à 90 km/h), arrivée à 50 m, pas de recalcul à moins de 150 m
  de la destination, demi-tour annoncé prudemment une fois, simulation de trajet (Réglages › Test),
  403 « Quota du jour atteint » / « Clé refusée ou quota du jour atteint ».

- [x] **Phase 2b — Itinéraires alternatifs**
  Au calcul, jusqu'à 3 itinéraires camion (profil véhicule actif et ses restrictions) : option `alternative_routes`
  d'ORS pour un trajet de 100 km ou moins à vol d'oiseau (mesure d'ORS), sinon variantes calculées à part (Recommandé,
  Plus court, Sans péage — Plus rapide si les péages sont déjà évités ou absents), doublons supprimés, 3 requêtes
  maximum par calcul. Tous les tracés sur la carte (choisi en couleur, autres en gris), une fiche par itinéraire (nom,
  durée, distance, arrivée, km à péage, gazole et coût selon le prix saisi dans Réglages, écart avec le Recommandé) ;
  toucher un tracé ou sa fiche le sélectionne. Choix à l'arrêt uniquement : pendant le guidage rien ne change,
  le recalcul automatique garde les réglages de la variante choisie.

- [x] **Phase 7 — Vue satellite + partage** (deux petites fonctions regroupées, faites en premier)
  **Vue satellite :** boutons « Plan / Satellite » sur la carte, à l'arrêt (repérer l'entrée camion d'un client ou
  d'un dépôt) ; pendant le guidage, plan uniquement et pas de bouton. France (métropole, Corse, outre-mer) : photos
  aériennes IGN `ORTHOIMAGERY.ORTHOPHOTOS` (Géoplateforme `data.geopf.fr`, WMTS PM, JPEG, zoom 19, sans clé, Licence
  Ouverte, attribution IGN), sous les libellés du fond, tracés et marqueurs par-dessus. Hors de France : aucune source
  gratuite dont les conditions l'autorisent clairement → « Vue satellite disponible en France uniquement », plan gardé.
  Choix mémorisé (`settings.mapLayer`), tuiles jamais mises en cache.
  **Partage avec des amis** (Web Share API, sinon copie du lien ou téléchargement, sans serveur) :
  - un itinéraire : lien (départ, arrivée, péages/ferries, variante choisie dans le # de l'URL) qui pré-remplit le
    formulaire sans rien calculer, ou fichier GPX 1.1 ; départ « Ma position » partagé seulement si « Inclure mon point
    de départ » est coché (sinon lien sans départ, GPX commençant au premier carrefour après 500 m) ;
  - un lieu ou ma position : lien de carte OpenStreetMap ;
  - l'appli : son adresse, chacun avec sa propre clé HeiGIT gratuite.
  Le profil véhicule et la clé ne sont jamais partagés ; un lien reçu est validé et affiché en texte brut.
  - [x] **v89 — GPX refusé par la feuille de partage Android** : liste officielle de Chromium lue le 26/11/2026
    (`chrome/browser/webshare/share_service_impl.cc` et `components/browser_ui/webshare/android/.../ShareServiceImpl.java`,
    branche main) : extension ET type doivent être permis ; `.gpx`, `.xml`, `application/gpx+xml`, `application/xml`,
    `text/xml` absents (permis côté texte : `.txt`/`.text`, `.csv`, `.css`, `.htm(l)`, `text/plain`, `text/csv`,
    `text/css`, `text/html`). Le nom `.gpx` est gardé (jamais `.txt`) : aucun type ne peut aider. `canShare` essaie
    `GPX_SHARE_TYPES` (le type GPX seul, au cas où une version future l'accepte, `pickShareType`), sinon téléchargement
    et « Fichier GPX téléchargé (dossier Téléchargements) : joins-le à ton message. » (autres fichiers inchangés).
    Aide sous « Fichier GPX » : « Pour envoyer l'itinéraire dans un message, le lien est le plus simple. » ; contenu du
    GPX inchangé ; ui-check `partage`.
  Pas de position en direct (il faudrait un serveur).
  Mes signalements en fichier à importer dans le Gabarit d'un ami : fait en phase 3c (v68).
  **Satellite hors de France :** voir phase 7d.

- [x] **Phase 7b — Correctifs (retours du premier vrai trajet, sur téléphone)**
  Constatés sur un téléphone Android le 19/11 (captures d'écran) :
  1. **Format téléphone** : la page déborde en largeur (barre du haut, boutons Plan/Satellite, formulaire et fiches
     d'itinéraire coupés à gauche ou à droite). Tout doit tenir dans un téléphone en portrait (≈ 360 à 412 px de
     large), sans défilement horizontal ; l'affichage tablette reste le même.
  2. **Texte qui sort des cases pendant le guidage** (« 89 km/ » coupé dans la barre du bas, longues consignes dans le
     bandeau du haut) : tailles adaptées, retour à la ligne ou réduction automatique.
  3. **Satellite en mode nuit** : bouton « Satellite » actif mais carte plan sombre affichée (en France, vers Metz).
     Les photos doivent s'afficher quel que soit le thème.
  4. **Carte vide au retour de l'arrière-plan** pendant le guidage (fond uni, plus de routes). Restaurer la carte au
     retour sans perdre le guidage (probable perte du contexte WebGL : `webglcontextlost` / `webglcontextrestored`,
     `visibilitychange`, sinon recréer la carte).
  5. **Itinéraire changé sans bouger** : à l'arrêt sur une aire (0 km/h), le guidage est passé de 138 km à 159 km
     (autre itinéraire, autre consigne). Règles : aucun recalcul « hors itinéraire » en dessous d'environ 10 km/h ni
     avec une position GPS imprécise ; hors d'une vraie sortie de route en roulant, l'itinéraire ne change jamais sans
     mon accord (proposition + bouton, à l'arrêt).
  Chaque correctif a son test (trace GPS simulée pour le 5).
  Fait : mise en page téléphone sans débordement (vérifiée à 360, 412, 800 et 1280 px dans Chromium) ; valeurs du
  guidage avec unité réduite et taille ajustée, consigne longue sur 5 lignes au plus ; photos IGN et tracés gardés au
  changement de thème ; carte restaurée ou recréée après perte du contexte WebGL ; hors itinéraire seulement à
  10 km/h ou plus avec une précision de 30 m ou mieux, sinon bouton « Recalculer d'ici » proposé à l'arrêt.

- [x] **Phase 7c — Confort du guidage** (reste déplacé dans le Bloc Guidage)
  - [x] Boutons permanents « Vue d'ensemble » (tout le trajet restant) et « Recentrer ».
  - Autres itinéraires depuis la vue d'ensemble : déplacé dans le Bloc Guidage.
  - [x] Bouton Plan / Satellite aussi pendant le guidage (un toucher ; le guidage démarre en plan, choix non mémorisé).
  - [x] Guidage moins sombre en mode jour (bandeau du haut et barre du bas plus clairs, contraste gardé).
  - [x] Barre du bas : traits fins entre Reste, Temps, Arrivée et Vitesse.
  - [x] Encart avec le nom de la route sur laquelle je roule (étape ORS en cours), en bas de la carte.
  - [x] Flèche du camion plus fluide : déplacement et rotation animés entre deux positions GPS.
  - Personnalisation :
    - [x] couleur de la flèche (auto, bleu, vert, orange, violet) ;
    - forme de la flèche, icône camion : déplacé dans le Bloc Guidage ;
    - [x] voix : choix parmi les voix françaises installées, vitesse, volume, bouton « Tester ».
  - [x] Musique pendant les consignes : Chrome (Android compris) n'a pas l'Audio Session API (Safari seulement) ;
    Réglages l'explique (réglage appliqué automatiquement si un navigateur la propose).
  - [x] Partager Gabarit avec un guide d'installation pas à pas pour un autre téléphone (ouvrir le lien, installer,
    créer sa clé gratuite, la coller dans Réglages).

- [x] **Phase 8 — Destinations et étapes** (reste déplacé dans le Bloc Guidage)
  - Étapes : déplacé dans le Bloc Guidage (fait en v55).
  - [x] Destination (ou départ) par appui long sur la carte, hors guidage : « Aller ici » / « Partir d'ici ».
  - [x] Coordonnées GPS dans le champ départ ou arrivée : décimal (48.6921, 6.1844) et degrés-minutes-secondes
    (48°41'31.6"N 6°11'03.8"E), aussi degrés-minutes décimales.

## Bloc 1 — Aires PL

- [x] **Bloc 1 — Aires PL** : ajout et suivi des aires de repos, aires de service et parkings poids lourds, autoroutes
  d'abord, puis nationales.
  - [x] **Phase 9 — Aires et parkings PL** (priorité ; reprend la partie parkings de la phase 6)
    - Données : aires de repos (`highway=rest_area`), aires de service (`highway=services`) et parkings PL
      (`amenity=parking` + `hgv=yes/designated`, `capacity:hgv`, services) d'OpenStreetMap via Overpass ; jeu officiel
      des aires de stationnement PL du point d'accès national (Bison Futé, transféré sur transport.data.gouv.fr par
      l'arrêté du 24 mars 2026), copié dans `data/` par une GitHub Action hebdomadaire s'il n'est pas lisible depuis le
      navigateur. Doublons entre sources fusionnés.
    - Au calcul : aires le long de l'itinéraire choisi, dans le bon sens de circulation quand c'est connu ; une seule
      requête Overpass par calcul, résultat gardé sur l'appareil (jamais dans le cache du service worker).
    - Avant de partir : liste des aires du trajet (km depuis le départ, heure d'arrivée estimée, places PL, services,
      sécurisé / payant), repères sur la carte, toucher une aire = sa fiche.
    - En guidage : encart « Prochaines aires » (les 3 suivantes : nom, distance, heure d'arrivée, places PL), mis à jour
      à chaque position, ouvert ou fermé d'un seul appui, aucune saisie. Annonce vocale optionnelle (Réglages) vers
      10 km avant une aire PL.
    - Mon avis : à l'arrêt seulement (sous 10 km/h), sur la fiche d'une aire, 3 gros boutons « Plein »,
      « Quelques places », « OK » + heure, gardés sur l'appareil, inclus dans l'export / import, affichés sur la fiche et
      dans la liste (« Plein il y a 2 j, 21h »).
    Fait : une requête Overpass par calcul pour tous les itinéraires proposés (tracés mis bout à bout, simplifiés),
    aires de repos / de service à 400 m, parkings PL à 800 m, serveur de secours (overpass.private.coffee) si le premier
    échoue ou dépasse 30 s, résultat gardé 7 jours sur l'appareil (5 trajets) ; jeu officiel (xlsx du réseau concédé 2025,
    ods du réseau non concédé 2018, Licence Ouverte) converti chaque lundi dans `data/aires-pl.json` par l'Action
    « Aires PL officielles » (journal : en-têtes lus, colonnes retenues, nombre d'aires ; échec clair si le nom ou la
    position manquent ; Lambert 93 accepté) ; doublons fusionnés à 300 m ; aire à gauche du tracé en gris « autre sens ? ».
    Liste, repères, fiche, encart « Prochaines aires », annonce vocale (Réglages), « Mon avis » (sous 10 km/h en guidage).
    Occupation en temps réel : abandonnée (aucune source gratuite en France). Premier passage de l'Action en échec sur le vrai xlsx concédé (titres anglais en
    ligne 2, « Location », « 46°01821 ») : lecture corrigée d'après ses lignes réelles ; xlsx et ods traités à part.

## Bloc 2 — Guidage

- [x] **Phase 2c-a — Couleurs Panier Perdu (thème, logo, écran de chargement)** (seule, avant la 2c : disposition)
  Identité visuelle de Panier Perdu : noir #14161C, ambre #E8A93B, crème #EDEAE3. Couleurs seulement (police
  system-ui et disposition inchangées). Thème jour/nuit (`src/styles.css`, mêmes variables, contraste WCAG AA vérifié
  par un test), barre du haut noire et titre ambre ; bandeau de manœuvre noir à pictogrammes ambre et texte crème de
  jour comme de nuit ; flèche « auto » noire bordée d'ambre le jour, ambre bordée de noir la nuit ; temps restant et
  arrivée en vert ; fond de carte OpenFreeMap recoloré au chargement (`src/lib/map-palette.js`), tracé ambre bordé de
  noir ; logo et écran de chargement Android noir et ambre. Couleurs réglementaires inchangées (ZFE, panneaux, aires).

- [x] **Phase 2c — Interface de guidage façon Google Maps (jour, nuit, satellite)** (seule, après la 2c-a)
  Disposition et proportions de l'écran de guidage de Google Maps sur Android, sans logo, marque ni icône de Google
  (icônes maison et Material Symbols, Apache 2.0, embarquées), aux couleurs de la 2c-a. Bandeau de manœuvre arrondi
  (flèche, distance, badge de route D/N/A/E aux couleurs des cartouches et nom de rue), « Puis » et 2 alertes au plus
  dessous (« +N » pour les autres) ; véhicule à 78 % de la hauteur, flèche sur halo, tracé épais et partie parcourue
  en gris, pastille de la rue en cours, noms des rues en bulles ; colonne de boutons ronds (boussole, recentrer, loupe
  = catégories à une touche sans saisie, son, autres itinéraires à l'arrêt seulement, place du signalement) ;
  compteur de vitesse (panneau de limitation seulement si la limite PL est connue) ; panneau du bas (temps restant,
  km et heure d'arrivée, ✕ avec confirmation, vue d'ensemble, détails du trajet en tirant la poignée). Paysage :
  colonne à gauche. Nuit : interface sombre, photos IGN assombries, mode auto au lever / coucher du soleil à la
  position (calcul NOAA), bascule sans éclair blanc. Phase d'interface : voix, recalcul et alertes inchangés.

- [x] **Phase 2d — Retouches du guidage (nuit plus claire, liste des aires)** (seule, après les tests tablette de la 2c, v35)
  Liste défilante « Aires et parkings PL » à la place de l'encart à 3 lignes : jusqu'à 15 aires du trajet dans l'ordre
  de la route (déjà placées, aucun appel réseau), une ligne = un bouton ≥ 56 px (pictogramme aire officielle / parking
  OSM, nom, distance, heure d'arrivée, places PL), texte jamais coupé, défilement au doigt sans saisie, mise à jour sans
  clignoter ni redessiner la carte à l'arrêt, fermée seule après 20 s ou par « Fermer ». Portrait : au-dessus du
  compteur, 40 % de la hauteur au plus, jamais sur le bandeau, « Puis » ni les alertes ; paysage : colonne de gauche.
  Appui : repère mis en évidence et fiche courte ; la carte ne se déplace sur l'aire qu'à l'arrêt ; « Y aller » et
  « Fiche complète » seulement à l'arrêt (vue d'ensemble + « Autres itinéraires : bientôt »), jamais de changement
  d'itinéraire. Nuit plus claire : Réglages › Affichage › « Luminosité de la carte la nuit » (Sombre = v35, Normal par
  défaut, Clair), appliquée sous le voile sombre sans rechargement ; photos IGN 0,6 / 0,8 / 0,9 ; textes AA aux trois
  niveaux, tracé ambre et routes ≥ 3:1 sur le fond Clair. Phase d'interface : voix, recalcul et alertes inchangés.

- [x] **Phase 2e — Retouches du guidage** (petite, seule, après la 2d, v37)
  Barre d'échelle cachée pendant le guidage (en paysage elle dépassait sous le panneau du bas), visible hors guidage ;
  attribution OpenFreeMap / OpenStreetMap toujours visible. Bandeau de manœuvre : aucun texte coupé ni tronqué, en
  portrait comme en paysage ; consigne réduite proprement (70 % de sa taille au plus bas, lisible en cabine), puis
  défilement de la pile du haut en dernier recours. Références de route avec suffixe reconnues et mises en badge
  (« D 120 E », « D 57e2 », « N 83 bis »), jamais coupées entre deux lignes (espaces insécables) ; couleurs des
  badges inchangées. Fiches d'itinéraire : même formulation que le guidage, « Interdiction PL en cours jusqu'à
  dimanche 22 h » si le départ du trajet calculé tombe pendant l'interdiction, « à partir de samedi 22 h » sinon.
  Bouton « Autres itinéraires » grisé : gris opaque (la carte ne se voit plus au travers).

- [x] **Phase 2f — Départ impossible (erreur ORS 2009)** (petite, seule, après la 2e, v38)
  Constat tablette v35 à v37 : Metz centre (6.17963 49.11516, géocodage) → Nancy / Toul en HTTP 404 code 2009,
  Nancy → Metz et Thionville → Toul passent ; seul le message générique « Aucun itinéraire autorisé » s'affichait.
  Cause dans le code : la précision 5h ter dépendait d'une seule requête de diagnostic ; si elle échouait pour une
  autre raison (quota, réseau, 5xx), le message d'origine restait sans rien dire. Diagnostic d'un 2009, toujours dans
  le budget de 3 requêtes (alternative_routes compris), jamais affiché ni guidé, profil et points inchangés :
  (a) trajet inverse, même profil : s'il passe → « Le départ semble sans sortie pour un camion » ; (b) sinon point de
  passage au milieu (`radiuses` à -1, un par point, sans alternative_routes) : ORS nomme le premier tronçon impossible
  → départ ou arrivée en cause, au conditionnel (accroche du point de passage non garantie) ; (c) sinon, s'il reste
  une requête, sans les restrictions (messages 5h ter). Diagnostic interrompu : message d'origine, raison ajoutée à la
  ligne technique. « La signalisation fait foi. »

- [x] **Phase 2g — Correctifs et priorité autoroute / nationale** (après la 2f, v39)
  Message d'un 2009 au diagnostic précis sans le conseil péages / ferries. ZFE du Grand Nancy sur autoroute : « à
  vérifier » (BNZFE sans exception, arrêté non lu). Classe de route de chaque tronçon dans la même requête
  (waycategory : autoroute ; waytype 1 + référence N : nationale ; sans nom : inconnu, jamais nationale) ; fiche
  « Autoroute et nationale : 82 % » ; « Recommandé » = plus forte part A/N parmi les itinéraires déjà calculés, à 15 %
  de durée au plus du plus rapide (égalité → plus rapide ; plus de 30 % de km inconnus → ordre d'ORS). Jamais une
  garantie : la signalisation fait foi.

- [ ] **Bloc 2 — Guidage** (une seule conversation)
  Une seule passe de `tools/ui-check.mjs` avec le GPS émulé à la fin du bloc ; un seul incrément de `VERSION` dans
  `sw.js` pour tout le bloc.
  - [x] Dans la vue d'ensemble, à l'arrêt seulement : proposer d'autres itinéraires depuis ma position (comme en
    phase 2b), choix en un toucher. (Reste de la phase 7c.) Fait en v44 : même calcul, mêmes règles et même fiche que
    le départ (3 requêtes au plus), panneau fermé dès que le véhicule roule, échec = message sans rien guider.
  - [x] Personnalisation : forme de la flèche, icône camion. (Reste de la phase 7c.) Fait en v45 : Réglages ›
    Affichage « Repère du véhicule » : Camion (par défaut, dessin maison vu de dessus, orienté au cap, couleurs de la
    flèche) ou Flèche.
  - [x] « Éviter le tunnel » pour une classe Euro interdite (Mont-Blanc, Fréjus, phase 5g) : à l'arrêt, une requête
    ORS sur appui (comme le bouton ADR de la phase 5b : carré de 80 m, avoid_polygons, 150 km au plus). Fait en v48 :
    un seul bouton pour les tunnels interdits ADR et Euro (texte officiel ou exploitant ; « à vérifier » et classe non
    précisée : non), actif seulement à l'arrêt confirmé (relevés GPS hors guidage, vitesse inconnue = grisé, ADR
    compris), une requête dans le budget de 3 avec les diagnostics d'échec du départ (2f) ; au-delà de 150 km à vol
    d'oiseau : rien envoyé, « à vérifier » ; jamais dit, rien dans le guidage.
  - [x] **Phase 11 — Infos route : limitations de vitesse et directions** (ancienne phase 9, renumérotée)
    Limitation de vitesse PL pendant le guidage (tags OpenStreetMap `maxspeed:hgv` / `maxspeed` des voies du trajet,
    via ORS si possible ou Overpass ; à défaut, règles françaises par type de route, source officielle citée), avec
    alerte en cas de dépassement. Dans les consignes, la direction écrite sur les panneaux (tags OSM `destination` des
    bretelles) ou la commune la plus proche (« Tournez à droite, direction Metz »). Données calculées une fois par
    itinéraire pour ménager les quotas.
    - [x] **Phase 11a — Limitation de vitesse PL pendant le guidage** (v46) : ORS ne donne aucune limite dans
      `extra_info` (doc lue le 23/11/2026) → copie mensuelle `data/vitesses-osm/` par l'Action « Données OSM » (mêmes
      cases que les ponts, `maxspeed:hgv` / `maxspeed` des voies motorway à tertiary, 5 Mo / 40 Mo, copie réduite
      au-delà, jamais précachée) ; `speed-limit.js` calculé une fois par itinéraire ; `maxspeed` plafonné par la règle
      générale PL (`speed-rules.js`, France vérifiée sur le Code de la route, autres pays : fiches) ; sinon inconnue.
      Panneau seulement si la limite est connue, alerte visuelle, « Limite X » à voix haute en option (étiquette OSM
      seulement). Fiche « Limites de vitesse connues : N % du trajet ». Données : attente de la première copie
      (Geofabrik France en 404 le 23/11/2026).
    - [x] v51 : limite venant d'une règle générale distinguée à l'écran (petite mention « règle » neutre sous le
      panneau, couleurs du panneau inchangées) ; voix, fiche et diagnostic inchangés.
    - [x] v57 : règle générale hors autoroute (ambiguë : 80 des nationales, 60 articulé) dépassée → compteur jamais
      rouge (bord pointillé neutre) ; règle d'autoroute (90, 80 ADR > 12 t) et étiquette OSM → rouge comme avant.
      Visuel seulement, aucune voix.
  - [x] **Restes techniques (v51)** : test `app-version` (adresse unique par compteur, plus l'horloge ; 4 `node --test`
    en parallèle × 3 verts) ; ✘ 760×360 du scénario `guidage` (alerte de conduite sous le panneau du bas, depuis v37)
    corrigé : en petit paysage (hauteur < 400 px), bouton « Pas une pause (travail) » sur deux lignes.
    - [x] **Phase 11b — Directions des panneaux dans les consignes** (v47) : copie `data/directions-osm/` (bretelles
      `motorway_link` / `trunk_link` avec `destination` / `destination:ref`, mêmes Action, cases et plafonds) ;
      `directions.js` : « …, direction Metz » seulement si une seule bretelle à 60 m du point de manœuvre avec un cap
      cohérent, dit seulement sans ambiguïté, calculé une fois par itinéraire. Reste à faire : repli « commune la plus
      proche » (demande un jeu de données de lieux, trop volumineux pour la copie actuelle).
    - [x] **Phase 11c — « vers X » (commune la plus proche)** : quand 11b n'a aucune bretelle sûre, consigne
      « …, vers Metz » (lieu OSM `place=city|town|village` le long du tracé, jamais « direction », jamais dit).
      - [x] Données (PR A, v59) : copie `data/lieux-osm/` par l'Action « Données OSM » (même filtrage que les ponts,
        5 Mo / 40 Mo). Première copie le 24/11/2026 (run 35) : 38 510 lieux, 1,38 Mo.
      - [x] Interface (PR B, v60) : `places.js`, « , vers X » dans le bandeau (consigne entière) et « Puis », jamais
        dit ; copie absente ou vide : consignes inchangées, aucun message ; crédit dans Réglages › Sources et licences.
    - [x] **Phase 11d — Voies à prendre** : pictogrammes sous « Puis », voies valides en clair, les autres grisées ;
      tags OSM `turn:lanes` (+ `:forward` / `:backward`) et `lanes` ; nombre ≠ ou tag absent : rien ; ronds-points
      ignorés ; pas de voix ; « la signalisation fait foi ».
      - [x] Données (PR A, v59) : copie `data/voies-osm/` (200 derniers mètres avant le carrefour, mêmes cases,
        5 Mo / 40 Mo ; journal : taille de l'extrait filtré, temps, voies ignorées à cause de « none »). Première copie le
        24/11/2026 (run 35) : 28 213 lignes, 0,86 Mo ; 11 988 ignorées pour « none » ou vide.
      - [x] Interface (PR C, v61) : `lanes.js` (ligne qui arrive au point de manœuvre, une seule ou plusieurs aux
        flèches identiques ; voies valides selon le type ORS), rangée `#nav-lanes` sous « Puis » à 1 km au plus
        (pictogrammes maison `lane-icons.js`, cachée en `nav-tight` comme « Puis »), jamais dite.
      - [x] v63 (décision du 24/11/2026) : « none » (ou vide) gardé sur `motorway` / `motorway_link` seulement, comme
        voie sans flèche (pictogramme neutre, grisée, jamais à prendre) ; rangée toute sans flèche ignorée ; ailleurs
        « none » ignoré comme avant. Journal : lignes gardées / ignorées avant et après, « none hors autoroute » et
        « none sur autoroute » séparés. Données : à la copie suivante (run lancé par la PR).
  - [x] Étapes (v55) : jusqu'à 10 arrêts entre le départ et l'arrivée (même recherche que l'arrivée, ↑ ↓ ✕), un
    seul calcul ORS avec tous les points (budget de 3, sans `alternative_routes` : variantes de la phase 2b), heure
    d'arrivée et durée par étape sur la fiche, repères numérotés ; ajout en route à l'arrêt seulement (fiche carburant
    « Ajouter comme étape », champ de « Autres itinéraires ») ; « Étape atteinte. » (phrase fixe) puis la suite ;
    recalcul, « Autres itinéraires » et mémoire de l'itinéraire avec les étapes restantes ; 150 km des zones évitées
    mesurés comme ORS (somme des tronçons à vol d'oiseau) ; 2009 : tronçon en échec nommé. (Reste de la phase 8.)
  - [x] Retours de test des étapes (v62) : repères d'étapes toujours au-dessus des P ; P masqués sous le zoom 8,
    regroupés « P n » de 8 à 11 (toucher = zoom + 2), tous dès 11, aire choisie jamais cachée (`area-cluster.js`) ;
    fiche : une ligne par tronçon lue dans `segments` (« Tronçon 1 : Départ → Étape 1 », « nom » · durée · km ·
    heure d'arrivée, dernier tronçon compris ; nom entre guillemets : une station « Total » ne se lit plus comme le
    total) ; guidage : « Étape 1/n : durée · km » le long du tracé sous le total, jamais dit ; panneau de préparation
    repliable par sa poignée (carte seule, `settings.panelCollapsed`) ; menu de suggestions commun (départ, arrivée,
    étapes, étape du guidage) : 3 caractères, 400 ms, 5 lignes nom + commune et pays, « Aucun résultat »,
    « Pas de connexion », ✕, toucher dehors, clavier ouvert (visualViewport) ; compteur de géocodage du jour
    (`geocode-quota.js`, plafonds prudents 500 / jour et 40 / min par service, page des offres HeiGIT non lisible
    depuis le conteneur) ; texte validé sans choix → une recherche `/search` (`place-resolve.js`), jamais d'impasse ;
    homonymes : « 88600 Bruyères · Vosges, France », département sans code postal, détail qui sépare deux lignes
    identiques (rue, arrondissement). À vérifier sur la tablette avec la vraie clé : champs renvoyés par HeiGIT
    (commune, adresse, « Saint-Martin ») et saisie « 88600 ».
  - [x] Recherches récentes (v64, `recent-places.js`) : champ vide au focus → « Recherches récentes » puis les 5
    derniers lieux ; en tapant, récents filtrés (sans accents ni majuscules) avant les suggestions d'ORS, doublons
    retirés ; aucun appel, rien dans le plafond ; enregistré seulement un lieu choisi dans la liste (jamais le texte
    tapé, « Ma position » ni des coordonnées), doublon remonté en tête, 20 au plus, ✕ par ligne ; clé localStorage
    `gabarit.recentPlaces` hors de `gabarit.data`, jamais bloquante, exportée (`recentPlaces`), fusionnée à l'import ;
    « Effacer les recherches récentes » dans Réglages (confirmation). Réglages : « Sources et licences » repliable,
    repliée par défaut (`settings.creditsOpen`). Aucun « tout effacer » général dans l'appli : rien d'autre à vider.

## Bloc 3 — Réglementation

- [x] **Bloc 3 — Réglementation** (une seule conversation)
  Les phases 5, 5b, 5c et 5d partagent les mêmes données de restrictions : chercher et citer chaque règle officielle
  une seule fois, en commentaire, avant de coder.
  - [x] **Phase 5 — Réglementation**
    ZFE (`aires.geojson` de la Base nationale BNZFE sur transport.data.gouv.fr, copié dans `data/` par une GitHub Action
    hebdomadaire) avec alerte selon ma vignette Crit'Air ; interdictions PL les week-ends et jours fériés ; temps de
    conduite et pauses (règlement CE 561/2006, affiché comme une aide : le chronotachygraphe fait foi) ; alerte vent fort
    (Open-Meteo). Vérifier chaque règle sur une source officielle avant de coder et la citer en commentaire.
    - [x] **ZFE** (PR A) : base nationale (aires + tronçons spéciaux, licence ODbL d'après data.gouv.fr) copiée chaque
      lundi dans `data/zfe.json` par l'Action « ZFE (base nationale) » ; seuil Crit'Air du schéma etalab (V3 = Crit'Air
      3, 4, 5 et non classés interdits), règles PL au-delà de 3,5 t, horaires (« 24/7 », « Mo-Fr 07:00-9:00 », « PH off »),
      dates d'entrée en vigueur, tronçons spéciaux prioritaires sur la zone ; fiche d'itinéraire et notes (lien vers
      l'arrêté), contours sur la carte, bouton « Éviter la ZFE » à l'arrêt (options.avoid_polygons d'ORS, zones découpées
      en carrés de 12 km ; message clair au-delà de 150 km à vol d'oiseau, limite de l'API publique) ; en guidage,
      bandeau sous 20 km et annonce vers 5 km. Les ZFE restent en vigueur (suppression censurée, décision 2026-903 DC).
    - [x] **Interdictions PL week-ends et jours fériés** (PR A) : arrêté du 16 avril 2021 (l'arrêté du 2 mars 2015 est
      abrogé) : plus de 7,5 t, samedi et veille de jour férié 22 h → dimanche et jour férié 22 h ; samedis d'été et
      d'hiver (Auvergne-Rhône-Alpes) de l'arrêté annuel (2026 : arrêté du 26 décembre 2025) ; Île-de-France (art. 3, A6,
      A10, A12, A13, A106, selon le sens) ; jours fériés calculés ; profil : « Concerné », « Transport de l'article 4 »
      ou « Véhicule spécialisé / agricole ». Fiche : « Interdiction PL samedi 22 h → dimanche 22 h : vous y seriez vers
      km 412 » ; guidage : annonces 1 h et 15 min avant si l'arrivée est après le début, bandeau. Vérifié avec le
      calendrier 2026 de la brochure Bison Futé (écarts du 4 avril et du 9 mai en Île-de-France : l'appli suit l'arrêté).
    - [x] **Temps de conduite et pauses** (PR B, règlement (CE) 561/2006, aide seulement : le chronotachygraphe fait
      foi) : conduite à partir de 5 km/h, arrêt compté comme pause à partir de 15 min ; art. 7 : 4 h 30 puis 45 min, ou
      15 min PUIS 30 min (30 puis 15 ne suffit pas) ; art. 6 : 9 h par jour (10 h deux fois par semaine), 56 h par
      semaine, 90 h sur deux semaines ; arrêt de 9 h = repos journalier. Compté pendant le guidage (positions interrompues
      = arrêt), gardé sur l'appareil (pas exporté), remise à zéro dans Réglages. Fiche : « Pause de 45 min conseillée
      après 1 h 30 de route (vers km 96) », ou sur une aire du bon sens atteinte dans l'heure avant 4 h 30 (« … : Aire
      de …, km 327 »), 9 h du jour ; heures des ZFE, interdictions et vent recalées avec les pauses conseillées (repos
      de 11 h au-delà de 9 h) ; jamais « obligatoire » ; guidage : ligne « Conduite 3 h 12 · pause de 45 min conseillée
      dans 1 h 18 » + journée (orange 30 min avant, rouge au-delà), voix 30 min avant 4 h 30 (avec la prochaine aire), à
      4 h 30, à 9 h / 10 h, et à l'arrêt (15 min comptées, pause faite) ; bouton « Pas une pause (travail) » à l'arrêt
      seulement (sous 10 km/h), qui retire l'arrêt en cours ou le dernier arrêt du décompte (second appui : recompté).
    - [x] **Alerte vent fort** (PR B) : Open-Meteo (sans clé, CC BY 4.0, attribution sous les fiches, dans Réglages et
      dans le bandeau),
      une requête par calcul pour tous les itinéraires proposés (40 points au plus, un tous les 15 km), rafales à
      l'heure de passage (maximum de l'heure précédente), seuil réglable (70 km/h par défaut) ; prévision gardée 3 h sur
      l'appareil, jamais dans le cache du service worker ; « Météo indisponible » si échec, jamais bloquant. Fiche
      (« Vent fort : rafales jusqu'à 95 km/h vers km 120 (vers 14 h 20) »), bandeau en guidage sous 30 km, voix une fois
      vers 15 km (réglage). Recalcul : points replacés sans requête.
  - [x] **Phase 5b — ADR (matières dangereuses)**
    Réglages (réglage global depuis la v19 : l'ADR dépend du chargement, pas du camion) : « Je transporte des matières
    dangereuses », classe en clair (1 explosibles … 9 divers), numéro ONU facultatif, code de restriction en tunnel
    saisi à la main (vide = aucune alerte, B, C, D, E ; jamais déduit de la classe ; UN 2919, 3291, 3331, 3359, 3373 :
    sans code, ADR 1.9.5.2.2). Anciens profils et anciens fichiers JSON repris (profil actif ADR, sinon le premier).
    ORS ne reçoit que `hazmat` (oui / non) ; d'après son code source (HazmatAccessParser, HeavyVehicleEdgeFilter), il
    évite alors toute voie `hazmat=no` ou `hazmat:B…E=no`, quelle que soit la lettre, et ne lit pas
    `hazmat:adr_tunnel_cat` : phrase dans les notes (« l'itinéraire peut être plus long que nécessaire »).
    Tunnels : pas d'Overpass (mesuré le 20/11/2026 sur 520 km, A6 + A43 : aires seules, tunnels seuls ou les deux
    dépassent 26 s, ou serveur plein ; l'Action elle-même a échoué trois fois) ; copie hebdomadaire
    `data/tunnels-adr.json` par l'Action « Tunnels ADR » (devenue « Données OSM », phase 9b) depuis les extraits par pays de Geofabrik filtrés par osmium
    (voies en tunnel portant `hazmat`, `hazmat:B…E`, `hazmat:adr_tunnel_cat`, France et pays voisins ;
    catégorie = plus haute lettre marquée « no », ADR 8.6.4 : un code interdit sa catégorie et les suivantes), lue
    seulement pour un chargement ADR avec code tunnel. Fourvière (E), Fréjus (C), Mont-Blanc (E) gardés en dur (Bison
    Futé, « Interdictions dans les principaux tunnels »), recoupés avec OSM dans le journal de l'Action. Fiche :
    « Tunnel du Fréjus (catégorie C) interdit au code C : vous y seriez vers km 412 (vers 14 h 20). La signalisation
    fait foi. », autres itinéraires proposés qui l'évitent, bouton « Éviter le tunnel » à l'arrêt (carré de 80 m,
    options.avoid_polygons, 150 km au plus) ; fichier absent ou vide : « Alerte tunnels indisponible (données non
    chargées) » ; aucun tunnel : « Aucun tunnel signalé dans les données (copie du JJ/MM), la signalisation fait foi »
    (jamais « sans tunnel interdit »). Guidage : bandeau sous 20 km, voix une fois vers 5 km. Rappel ADR : mêmes
    interdictions de circulation que les autres PL (arrêté du 16 avril 2021, rien de propre au transport de
    matières dangereuses), dérogations préfectorales (annexe III).
  - [x] **Phase 9b — Aires PL sur les longs trajets** (avant la 5c)
    La requête Overpass des aires échoue au-delà d'environ 500 km (mesure du 20/11/2026 : 26 s dépassées ou serveur
    plein). Copier les aires et parkings PL d'OpenStreetMap (France et pays voisins) dans `data/` comme les tunnels
    ADR (extraits Geofabrik + osmium), placés sur l'appareil sans requête ; Overpass en direct gardé seulement hors de
    la zone copiée.
    Fait : l'Action « Tunnels ADR » devient « Données OSM (tunnels ADR, aires PL) », mensuelle (le 1er) + à la main ;
    par pays un seul téléchargement, un seul filtrage osmium (tunnels + aires de repos, aires de service,
    amenity=parking, capacity:hgv ; parkings gardés en JS avec hgv=yes/designated ou capacity:hgv), un seul export ;
    un pays en échec : rien d'écrit. Premier passage (20/11/2026, extraits du 19/11) : 72 min, 19 285 aires (repos
    9 733, service 6 442, parkings PL 3 110), **1,39 Mo** en 316 cases de 1° + `index.json` (25 Ko, zone couverte
    d'après les contours `.poly` de Geofabrik, cellules de 0,1°) ; Paris → Lyon → Fréjus : 8 cases, 66 Ko lus, aucune
    requête Overpass. Tunnels inchangés (1 182 tubes). Mêmes identifiants qu'Overpass (« Mon avis » gardé), mêmes
    rayons et même sens de circulation, fusion Bison Futé à 300 m ; copie absente ou illisible : « Aires
    indisponibles sur ce trajet (données non chargées) » ; date de la copie dans la note de source et sur la fiche.
  - [x] **Phase 5c — Passage de frontière : réglementation PL du pays**
    Repérer les changements de pays sur l'itinéraire (`extra_info: ["countryinfo"]` d'ORS). Avant le départ : liste des
    pays traversés avec une fiche par pays (vitesses PL, interdictions week-end et jours fériés, péage PL et son système,
    zones à faibles émissions ou vignettes, particularités ADR). Pendant le guidage : annonce vocale courte à l'approche
    de la frontière, sans saisie. Fiches dans `data/pays/*.json`, avec la source officielle et la date de vérification
    de chaque règle ; d'abord les pays voisins (BE, LU, DE, CH, IT, ES).
    Fait : `countryinfo` dans la même requête ORS (variantes et recalcul compris, aucune requête en plus ; doc et code
    ORS : disponible pour driving-hgv, extras propres à chaque itinéraire alternatif) ; absent → « Pays traversés
    indisponibles ». Fiches : km et heure de chaque frontière (recalées par les pauses conseillées), vitesses selon le
    PTAC (source nationale obligatoire), interdictions avec « en vigueur à votre passage ? » quand la règle est sûre,
    péage, ZFE / vignettes, ADR (tunnels repris de la copie de la phase 5b), source nommée (officielle nationale ou
    Bison Futé), « à vérifier » sinon, « la signalisation fait foi » à la fin. Guidage : ligne du bandeau de 20 km
    avant à 1 km après, voix une fois vers 3 km avec les seules contraintes confirmées (jamais une absence
    d'interdiction), coupée avec la voix des règles. Sources lues le 20/11/2026 : BE code de la route art. 11 (Vias),
    Viapass ; LU code de la route art. 139 (Legilux), police grand-ducale (transit vers FR / DE), Guichet.lu
    (Eurovignette) ; DE StVO § 3, 18, 30, FerReiseV (samedis d'été affichés « possible sur certaines autoroutes »,
    jamais calculés), BFStrMG ; CH OCR art. 5 et 91, OFROU, OFDF (RPLP), LVA art. 3 (pas de vignette pour la RPLP) ;
    IT Codice della strada art. 142, décret MIT du 12/12/2025 (calendrier 2026, GU n. 302) ; ES Reglamento General
    de Circulación art. 48, résolution DGT du 14/01/2026 (BOE). Restent « à vérifier » : LEZ / ZFE des six pays,
    péages IT et ES, système Toll Collect, fêtes régionales, tronçons ES et samedis d'été DE. Calendriers IT et ES :
    rappel avec le lien dès le 1er janvier d'une année absente (à ajouter chaque année dans `data/pays/IT.json`,
    `ES.json`).
  - [x] **Phase 5d — Accès : tranches horaires et desserte locale**
    Interdictions PL par tranches horaires (tags OpenStreetMap conditionnels, par exemple `hgv:conditional`) : vérifier
    si ORS les applique avec une heure de départ et l'utiliser, sinon alerter sur le trajet. « Sauf desserte locale /
    livraisons » : autoriser ces routes quand l'arrivée ou une étape est dans le secteur (vérifier `vehicle_type`
    `delivery` / `goods` d'ORS et sa gestion de `hgv=destination` / `delivery`). Sources officielles citées.
    Données sans Overpass : copie hebdomadaire par une Action (comme `data/tunnels-adr.json` : extraits Geofabrik
    par pays filtrés par osmium) des voies PL
    conditionnelles d'OpenStreetMap (`hgv:conditional`, `maxweight:conditional`, `access:conditional`,
    `hgv=destination` / `delivery`) en France et pays voisins, découpée en cases de 1° (un fichier par case, lu
    seulement pour les cases touchées par le tracé), avant de vérifier ce qu'ORS en fait.
    Fait : doc et code d'ORS lus le 20/11/2026 (GIScience/openrouteservice) : `departure` caché, accès conditionnels
    pris en compte seulement avec `conditional_access` à la construction du graphe (faux par défaut) → alerte, jamais
    `departure` ; profil camion : `hgv=destination` et `delivery` acceptés partout, `vehicle_type` reste `hgv` ;
    extra `roadaccessrestrictions` (valeurs cumulées : 4 Destination, 8 Delivery) dans la même requête, variantes et
    recalcul compris. Desserte : acceptée si elle part du départ ou mène à l'arrivée ou s'en trouve à moins de 3 km,
    sinon « Route réservée à la desserte locale vers km X : vous la traversez » et « Éviter la desserte locale » à
    l'arrêt (une requête ORS sur appui, avoid_polygons, 150 km au plus). Tranches horaires : `hgv`, `motor_vehicle`,
    `vehicle`, `access`, `maxweight:conditional` (et `:forward` / `:backward`) ajoutés à l'Action « Données OSM »
    (même téléchargement, même filtre osmium), routes carrossables seulement, `data/acces-osm/` en cases de 1° lues
    si le tracé les touche ; priorité hgv > motor_vehicle > vehicle > access ; voie retenue si 80 % de sa longueur
    suit le tracé à moins de 15 m, dans le même sens ; horaires du lecteur des ZFE (plages passant minuit, PH avec
    les fériés du pays traversé), heure de passage recalée par les pauses ; saisons, météo, pays sans calendrier :
    une ligne « N voies avec conditions non lues, à vérifier », jamais d'alerte. Guidage : bandeau sous 10 km, voix
    une fois vers 3 km si interdite à l'heure de passage. Premier passage (20/11/2026, extraits du 19/11) : 44 min,
    45 770 voies (maxweight:conditional 23 857, motor_vehicle 8 027, access 5 960, hgv 4 628, vehicle 2 620),
    **3,12 Mo** en 245 cases + `index.json` (24 Ko), plus grosse case 4_51 (196 Ko) ; Overpass +0, ORS +0 par calcul.
    Code de la route art. R411-8 : Légifrance refuse aussi l'Action (403) ; lu dans le PDF du code de codes.droit.org
    (édition du 27/10/2026) par le job `r411` le 21/11/2026, texte cité dans `access-conditional.js`.

## Bloc 4 — Compléments réglementaires

- [ ] **Bloc 4 — Compléments réglementaires** (une PR par phase, dans l'ordre 5e → 5f → 5g → 5h)
  Chaque règle vérifiée sur une source officielle (citée avec sa date) ; une règle non confirmée est « à vérifier »
  et n'est jamais annoncée ; « La signalisation fait foi » sur chaque alerte.
  - [x] **Phase 5e — Poids et frontières** (priorité)
    En trafic international : 40 t maximum pour un ensemble de 5 essieux ou plus (directive 96/53/CE), même entre deux
    pays qui autorisent 44 t chez eux ; 44 t seulement en transport combiné. PTAC du profil actif au-delà de 40 t et
    itinéraire qui passe une frontière : alerte avant le départ (« Au-delà de 40 t, trajet international interdit sauf
    transport combiné : vérifiez votre poids réel »), sans voix ; case « Transport combiné » dans le profil.
    `data/pays` : poids total maximal national et hauteur maximale de chaque pays, avec source, sur la fiche pays.
    Fait : sources lues le 21/11/2026 — directive 96/53/CE annexe I 2.2.2 modifiée par la directive (UE) 2015/719
    (JO UE L 115 du 6/05/2015 ; intermodal : 42 t avec un tracteur à 2 essieux, 44 t avec un tracteur à 3 essieux,
    conteneurs ou caisses mobiles de 45 pieds au plus), réponse ministérielle à la question écrite AN n° 1666 (JO du
    7/02/2023 : une dérogation nationale ne peut pas devenir transfrontalière, Conseil d'État du 27/09/2022) ;
    révision de la directive pas adoptée. Alerte « Votre profil indique 44 t (PTAC, pas le poids réel) : en
    international, poids réel limité à 40 t sauf transport combiné… » avant le départ, jamais dite ; case
    « Transport combiné » du profil (44 t : information, au-delà : alerte à 44 t) ; pays inconnus : « à vérifier ».
    Fiches : DE StVZO § 34 / § 32 (40 t, intermodal 44 t, 4,00 m), CH LCR art. 9 (40 t, 44 t combiné, 4 m), IT
    Codice della strada art. 62 / 61 (44 t, 4 m), ES Orden PJC/780/2025 (44 t depuis le 23/10/2025, citernes le
    23/01/2026, 4,00 m) ; BE et LU « à vérifier » (textes non lisibles depuis le conteneur). Profil plus haut que la
    hauteur maximale : alerte sur la fiche et dans les notes.
  - [x] **Phase 5f — Équipements d'hiver**
    France, loi Montagne : du 1er novembre au 31 mars, communes de 34 départements (liste officielle copiée dans
    `data/`, Action annuelle si besoin) ; ensemble avec semi-remorque : chaînes à bord même avec des pneus hiver ;
    alerte quand le trajet traverse une commune concernée pendant la période. Pays voisins : obligations d'hiver sur la
    fiche pays. Panneau B26 : simple rappel.
    Fait : sources lues le 21/11/2026 — réponses ministérielles AN n° 3489 (JO du 21/03/2023 : décret n° 2020-1264,
    1er novembre – 31 mars, communes fixées par arrêté préfectoral ; PL avec remorque ou semi-remorque : chaînes pour
    deux roues motrices à bord même avec pneus hiver ; sans remorque : chaînes ou pneus hiver ; B26 : chaînes montées,
    3PMSF admis sauf panonceau) et n° 10745 (JO du 17/02/2026 : pas encore de sanction). Liste officielle de la
    Sécurité routière (xlsx du 22/10/2022, 4 173 communes dont 156 en partie, 34 départements) + contours des communes
    2022 (data.gouv.fr, ODbL) copiés dans `data/hiver/` par l'Action « Équipements d'hiver » (15 octobre, à la main, à
    chaque envoi de l'outil ; échec si plus de 2 % des codes INSEE sans contour). Tracé coupé exactement par les
    contours (aucun échantillonnage). Alerte avant le départ si le passage tombe dans la période, date de la liste,
    arrêtés plus récents « à vérifier », profil « Remorque » (non précisé, sans, avec) ; rien dans le guidage. Fiches
    pays « Équipements d'hiver » toute l'année : DE StVO § 2 (3a) / StVZO § 36 (4), LU art. 156 et 160, CH OSR art. 29,
    ES RGC (panneaux), BE art. 81.4.4 ; IT Codice della strada art. 6 (ordonnance), période 15/11 – 15/04 « à
    vérifier » ; AT (KFG § 102, RIS refusé au conteneur) « à vérifier », texte lu dans le journal de l'Action.
  - [x] **Phase 5g — Normes Euro et tunnels**
    Champ « Norme Euro » (0 à 6), facultatif, dans le profil. Mont-Blanc, Fréjus : normes interdites d'après le
    règlement en vigueur ; alerte sur la fiche si le tracé passe le tunnel avec une norme interdite, rappel si la norme
    est vide ; tunnels repérés avec `data/tunnels-adr.json`.
    Fait : profil « Classe Euro (moteur) » (non précisé par défaut, 0 à 6, EEV ; servira à la 5h). Tunnels repérés
    avec les tubes en dur de `KNOWN_TUNNELS` (phase 5b, sans fichier ni Overpass), au-delà de 3,5 t de PTAC, textes
    « PL de marchandises » (le profil n'a pas de type de véhicule). Sources lues le 21/11/2026 : Mont-Blanc, arrêté
    préfectoral n° 2020-0825 du 18/06/2020 (PDF de Bison Futé : Euro 0 à 4 interdits depuis le 1/07/2020, 1re mise en
    circulation avant le 1/10/2006 sauf preuve Euro 5 ; EEV absent de la liste : admis) ; Fréjus, arrêté du 7/07/2017
    (page Bison Futé : Euro 0 à 2) et SFTRF, page « Classification tunnel » lue par l'Action « Sources Euro » (Euro 3
    et 4 : « confirmé par l'exploitant », arrêté préfectoral non retrouvé) ; aucun péage PL selon la classe Euro aux
    deux tunnels (SITAF 2026 : une seule classe PL Euro 5-6 ; ATMB). Alerte sur la fiche d'itinéraire et dans les
    notes (classe interdite), information (classe admise), les deux cas si la classe n'est pas précisée ; chaque
    alerte finit par « La signalisation fait foi. » ; rien dans le guidage. Fiches pays, rubrique « Normes Euro » :
    CH RPLP (ORPL art. 14 et annexe 1, version du 1/01/2025 : catégorie 1 Euro 0 à V et EEV 3,26 ct/t·km,
    catégorie 3 Euro VI 2,39 ct) ; DE Maut (BFStrMG annexe 1 ch. 2, catégories A à F) et vignette verte
    (35. BImSchV annexe 2 : Euro IV, V, EEV ; Euro VI « à vérifier ») ; AT (Tyrol, A12 : RIS en erreur 503 pour le
    conteneur et l'Action) et IT (interdictions régionales) « à vérifier ». ZFE / Crit'Air des PL : déjà couverts
    (phase 5) ; correspondance Euro → Crit'Air (arrêté du 21/06/2016, Légifrance 403) non faite, vignette saisie.
  - [ ] **Phase 5b bis — ONU 3077 et 3082 au Mont-Blanc**
    Bison Futé : ONU 2919, 3077, 3082, 3291, 3331, 3359, 3373 refusés (interdiction de transit sur les rampes d'accès,
    préfectures française et italienne) ; `KNOWN_TUNNELS` (phase 5b) n'a pas 3077 ni 3082. L'arrêté n° 2009-3425
    (lu par reconnaissance de texte (OCR) dans l'Action « Sources Euro » le 21/11/2026) ne cite que 2919, 3291, 3331,
    3359 et 3373 : à vérifier dans les arrêtés des rampes (préfectoral n° DDT-2010-60 du 29/01/2010, décret n° 33 du
    26/01/2010 de la Vallée d'Aoste) avant de coder.
    v48 (lu le 23/11/2026, Action « Textes officiels ») : décret VdA n° 33 du 26/01/2010 lu (Bulletin officiel n° 7
    du 16/02/2010, p. 659, PDF texte) : ONU 2919, 3291, 3331, 3359 et 3373 seulement, « en application de » l'arrêté
    DDT 2010-60 daté du 20 janvier 2010 (et non du 29). Arrêté DDT-2010-60 illisible (haute-savoie.gouv.fr refuse le
    conteneur et l'Action). 3077 et 3082 : toujours à vérifier, rien ajouté à `KNOWN_TUNNELS`.
    Relecture du 24/11/2026 (Action « Textes officiels », runs 18 et 19, entrées `mb2-*` et `mb3-*`) : arrêté
    DDT-2010-60 toujours introuvable. Lu : index des copies archivées (web.archive.org) de haute-savoie.gouv.fr et
    haute-savoie.pref.gouv.fr (aucun fichier « 2010-60 » de 2010 ; `circ_2010-60.pdf` archivé = circulaire du
    23/11/2010 sans rapport, sans aucun n° ONU) ; pages archivées « Transport de matières dangereuses » (2019-2026) et
    « Tunnels routiers » : aucun n° ONU ; recueil des actes administratifs actuel : 404 ; préfecture en direct : refus
    (HTTP/2 « ENHANCE_YOUR_CALM »). Vallée d'Aoste : aucun décret modifiant le n° 33 trouvé (pages viabilité en 404,
    index archivé sans document sur le tunnel). Exploitant (tunnelmb.net), arrêtés 2009-3425 et 2020-0825 (Bison Futé),
    ecologie.gouv.fr : ni 3077 ni 3082. Ce qui manque : le texte de l'arrêté DDT-2010-60 ; et le décret n° 33, lui, ne
    nomme pas 3077 ni 3082 (2919, 3291, 3331, 3359, 3373 seulement). Condition « les deux textes les nomment » non
    remplie : statut « à vérifier », rien codé. Seule voie restante : demander le texte à la préfecture (ou à l'ATMB).
  - [x] **Phase 5h — Taxes PL régionales** (avant le 1er janvier 2027)
    Fait : `data/taxes-pl.json` (dans `APP_FILES`) et `hgv-tolls.js`. R-Pass (Collectivité européenne d'Alsace,
    prévue au 1er janvier 2027, réseau et grille du site officiel r-pass.eu) et écocontribution PL du Grand Est
    (prévue au 2 avril 2027, réseau officiel d'ecpl.fr) repérées par les références de route des étapes ORS dans le
    cadre de la région, en France (countryinfo), au-delà de 3,5 t ; heure de passage recalée par les pauses. Statut
    « annoncée » : information seulement, jamais sur la fiche d'itinéraire, jamais de voix ni de bandeau ; R-Pass :
    taux de la classe du profil (PTRA × classe Euro, dépliant officiel), aucun total ; ECPL : aucun montant (classe
    CO2 absente du profil). Recours devant le tribunal administratif de Strasbourg mentionné (effet suspensif non
    établi). Fiches pays : « Changements au 1er janvier 2027 » (BE Viapass lu ; DE, AT, CH « à vérifier », version de
    l'ORPL en vigueur citée). Autriche ajoutée à la recherche d'adresse.
  - [x] **Phase 5h ter — R-Pass / ECPL repérés par la géométrie**
    Fait : ORS renvoie de longues étapes sans nom ni référence (90 km entre Mulhouse et Strasbourg, 83 km d'A31 entre
    Thionville et Toul, diagnostics v30). Réseau taxé copié d'OSM par l'Action mensuelle (`data/taxes-pl-osm.json`,
    hors `APP_FILES` ; voies portant une référence de la taxe, hors bretelles et hors péage PL (`toll:hgv=yes`, ou `toll=yes` sans `toll:hgv=no`), découpées par les
    contours IGN Admin Express : Alsace, Grand Est sans l'Alsace, Eurométropole exclue, RN52 en Meurthe-et-Moselle),
    comparé au tracé (`hgv-tolls-geo.js` : 15 m, cap modulo 180°, veto du nom d'étape, séries de 300 m) ; copie absente
    → noms d'étape (« au moins »). Journal de l'Action : km avant et après découpage, exclus pour péage par référence, répartition
    toll / toll:hgv de l'A31 au sud de Toul, total ECPL (environ
    525 km annoncés). Diagnostic : méthode, points tous les 10 km sur les étapes sans nom. Calcul en échec : ancien
    tracé et repères effacés. Code 2009 : une requête de diagnostic sans les restrictions du profil (budget de 3),
    message « peut-être joignable seulement en franchissant une limite… », jamais affichée ni guidée ; échec aussi sans
    restrictions → « rue sans sortie possible pour le camion ». Diagnostic : version demandée au service worker.
  - [x] **Contours Admin Express à jour** (millésime récent, site IGN) : remplacer les contours COG 2018 de
    `data/taxes-pl.json` (Alsace, Eurométropole, Grand Est, Meurthe-et-Moselle). Fait en v50 : Admin Express COG 2026
    (édition du 1/01/2026, WFS de la Géoplateforme, lu par l'Action « Contours IGN » le 23/11/2026), simplifiés à
    150 m (50 m pour l'Eurométropole, contour de l'EPCI) ; `data/taxes-pl.json` 186 672 → 153 108 octets ; résultats
    de la 5h ter identiques (test de non-régression figé avant le remplacement) ; statut « annoncée » inchangé.
  - [x] **Taxes PL : péage autrichien** (fait en v49) : champ « Essieux » du profil (non précisé par défaut : les deux
    cas ; 2, 3, 4, 5 et plus), montré tant qu'un montant en dépend ; GO-Maut ASFINAG 2026 (PDF texte et page HTML lus
    le 23/11/2026, sommes des composantes vérifiées) : taux du profil et estimation sur les km à péage, « à vérifier »,
    ligne grise, jamais dite ; tronçons à tarif propre (A 9, A 10, A 11, A 12, A 13, S 16) : pas d'estimation.
  - [ ] **Taxes PL : montants Maut (DE)** : grille Toll Collect « ab 1. Juli 2024 » lue, mais BFStrMG annexe 1
    (gesetze-im-internet.de) et grille du ministère (bmv.de) sans réponse à l'Action le 23/11/2026 : validité en 2026
    non lue, aucun montant codé. Classe CO₂ du profil à prévoir avec.
  - [ ] **Péage PL sur les routes régionales du Burgenland (Autriche, 2027)** : routes, date et base légale à lire
    (RIS, Landesgesetzblatt) avant de coder. 23/11/2026 : RIS en 503 pour l'Action, pages du Land en 404 ; rien codé
    (la presse de septembre 2026 dit le projet abandonné : non officiel, à vérifier).
  - [ ] **R-Pass / écocontribution Grand Est confirmés** : passer `status` à 'confirmed' dans `data/taxes-pl.json`
    après lecture des délibérations (R-Pass n° CD-2025-4-7-1 du 20/10/2025 ; ECPL : non retrouvée) et de l'issue du
    recours (23/11/2026 : alsace.eu sans réponse, r-pass.eu en erreur de certificat pour l'Action, rien de nouveau ;
    statut inchangé) ; carte détaillée des sections (PDF « Réseau taxable » de r-pass.eu illisible en texte) ; ECPL : grille
    avec la classe CO2 du profil (nouveau champ, non précisé par défaut).
  - **À étudier avec la phase 10 (pas de code)** : barrières de dégel, circulation différenciée en épisode de
    pollution, fermetures de tunnels et de cols.

## Bloc 5 — Ponts et restrictions (après l'écart des services de routage commerciaux)

- [x] **Phase 12a — Ponts sans hauteur connue d'après OSM** (v40)
  Constat : Besançon → Luxeuil (Semi 44 t, H 4 m) passe sous le pont ferroviaire de Colombier (3,8 m, chemin OSM
  243477938, sans maxheight). L'Action « Données OSM » copie aussi, pour la France, les ponts routiers et ferroviaires
  (hors passerelles piétonnes et cyclables) et les tronçons qui portent un maxheight (`data/ponts-osm/`, 5 Mo par
  fichier et 60 Mo en tout au plus, lus par cases du trajet, jamais précachés). Passage sous un pont sans hauteur
  connue dessous : fiche et repère sur la carte à l'arrêt seulement, priorité haute (départementale et autres) ou
  moyenne (nationale), autoroute comptée seulement ; jamais dit ni affiché en guidage. Réglage « Signaler les ponts
  sans hauteur connue » (activé). Ligne technique « Ponts sans hauteur : N (haute x, moyenne y, autoroutes ignorées z) ».

- [x] **Phase 12b — Mes restrictions** (v41)
  Passages saisis par le chauffeur (hauteur en m, poids en t, à éviter ; note, date, origine saisie ou pont OSM),
  gardés sur l'appareil et dans l'export JSON (vérifiés à l'import : doublons, valeurs absurdes). Ajout à l'arrêt
  seulement : depuis un repère de pont de la 12a (« Éviter ce passage », au point où le tracé passe dessous) ou depuis
  Réglages › Mes restrictions (« Ajouter au centre de la carte ») ; liste, modification, suppression. À chaque calcul,
  chaque restriction qui concerne le profil (hauteur + 0,1 m ≥ valeur, PTAC > valeur, « éviter ») et proche du trajet
  devient un polygone de 30 m évité (avec les ZFE) ; au-delà de 150 km à vol d'oiseau (limite d'ORS), rien n'est envoyé
  et la fiche le dit, « à vérifier ». Fiche : « Évite N restrictions saisies par toi » ; échec : « Une restriction saisie
  bloque peut-être le seul passage. » Rien dans le guidage ni dans la voix.

  - [x] **Ponts au-dessus des autoroutes** (règle de Timothée : pas un point sensible, sauf en Île-de-France et dans
    les grandes agglomérations). PR 1 sur 3 (contours seulement, codée) : `tools/zones-agglo.mjs` + Action « Contours
    IGN » → `data/zones-agglo.json` (Île-de-France, Métropoles du Grand Paris, d'Aix-Marseille-Provence, Européenne de
    Lille, Bordeaux, Toulouse, Nantes ; cherchées par leur nom, noms à vérifier au run de l'Action). PR 3 : la règle
    (v91, `src/lib/agglo-zones.js`, + Métropole de Lyon et Eurométropole de Strasbourg de `data/contours-ign.json`) :
    appli, pont sans hauteur au-dessus d'une autoroute signalé en priorité moyenne si le croisement est en zone, ignoré
    hors zone comme avant ; zones illisibles : une ligne « à vérifier », ponts comme avant ; pont portant une hauteur
    ≤ véhicule : haute partout. Audit : niveau 1, fiche « pont sans hauteur » gardée en zone seulement (fiches du
    run 4 : 2 335 en zone gardées, 9 734 hors zone retirées au prochain run) ; zones illisibles : arrêt sans écriture.
    Appliquée au run 5 (ci-dessous) : 2 335 gardées, 9 734 retirées, toutes les gardées en zone (recompté).
    v92 (PR #116 et #117) : + Métropoles Nice Côte d'Azur, Montpellier Méditerranée, Rennes, Grenoble-Alpes, Rouen
    Normandie et Toulon-Provence-Méditerranée → 15 zones. Appliquée au run 6 (ci-dessous) : 2 606 gardées, 9 107
    retirées, toutes les gardées en zone (recompté avec `aggloZoneAt`).
    v93 (PR #119 à #121 ; noms lus par les runs 7 et 8 de l'Action « Contours IGN » du 27/11/2026) : + Dijon Métropole,
    Euro-métropole de Metz, Métropole du Grand Nancy, CU du Grand Reims, Orléans Métropole, Tours Métropole Val de
    Loire, CU Angers Loire Métropole, Clermont Auvergne Métropole, Saint-Etienne Métropole, Le Havre Seine Métropole,
    CA du Grand Avignon (COGA), Brest Métropole → 27 zones (25 dans `data/zones-agglo.json`, Lyon et Strasbourg dans
    `data/contours-ign.json`). Appliquée au run 7 (ci-dessous) : 3 424 gardées, 8 289 retirées, toutes les gardées
    en zone (recompté avec `aggloZoneAt`).
- [x] **Phase 12a bis — Limites de poids d'après OSM** (v42)
  L'Action « Données OSM » copie aussi, pour la France, les tronçons routiers portant maxweight ou maxweight:hgv en
  tonnes (valeurs illisibles ignorées ; drapeau « desserte possible » si hgv=destination|delivery ou
  maxweight:conditional), dans le même filtrage et les mêmes cases que les ponts (`data/poids-osm/`, 5 Mo par fichier
  et 30 Mo en tout au plus, simplification 3 m puis 8 m puis 20 m si trop gros ; lus par cases du trajet, jamais
  précachés). Tronçon suivi par le tracé (15 m, cap modulo 180°, jamais un croisement) dont la limite est inférieure
  au PTAC du profil (panneau B13) : fiche (5 au plus + « +N ») et repère « 3,5 t » à l'arrêt seulement, jamais dit ni
  dans le guidage : « Limite de poids de X t d'après OpenStreetMap, que le calcul n'a peut-être pas prise en compte :
  à vérifier. La signalisation fait foi. » (variante « desserte locale possible »). Réglage « Signaler les limites de
  poids » (activé). « Éviter ce passage » : restriction de poids au point du tracé (comme la 12b). Ligne technique
  « Limites de poids : N ». Rue du Viaduc (chemin 190520091) : étiquettes non lisibles depuis le conteneur, fixture
  synthétique ; le journal de l'Action les écrit. En plus : test instable corrigé (simplification des aires bornée en
  temps d'horloge → bornée en travail) ; ✘ « nav-toast » du scénario `guidage` à 412×900 dû à l'environnement
  (wake lock refusée par Chromium sans écran).

- [x] **Phase 12c — Limites officielles DiaLog (hauteur, poids)** (PR 1 : copie ; PR 2 : interface, v86)
  Action « DiaLog (copie) » (`.github/workflows/dialog.yml`, lundi + manuelle, `contents: write`, aucun secret) :
  XML DATEX II de la Base nationale de la réglementation de circulation (Licence Ouverte 2.0), lu en flux
  (`tools/dialog-update.mjs`, lecteur de `tools/dialog-etude.mjs`), mesures gardées par `tools/dialog-convert.mjs` :
  interdiction d'accès (noEntry) avec hauteur ou poids hors dérogation (negate), géométrie linéaire. Valeur = maximum
  autorisé, opérateur ignoré (toujours lessThanOrEqualTo). Fin passée → ignorée ; période récurrente → « sur
  période » ; début futur → « à partir du ». Cases de 1° `data/dialog/` (5 Mo / 30 Mo, simplification 3 → 8 → 20 m),
  index avec date de publication, date de copie, nombre de mesures ; échec → anciens fichiers gardés. Jamais précachés.
  Premier lancement (26/11/2026) : 2 840 mesures gardées (hauteur 247, poids 2 593), 60 cases, 1,1 Mo ; boîte Vosges :
  Rosières-aux-Salines (54, 3,4 m, beffroi), Frizon (« PONT FRAGILE », 3,5 t), Eloyes (3,5 t, travaux, au 31/12/2026).
  PR 2 (v86, `src/lib/dialog-limits.js`) : tronçon suivi (`followedRuns` de weight-check.js : 15 m, cap modulo 180°),
  hauteur visée si hauteur + 0,1 m ≥ valeur, poids si PTAC > valeur, donnée du profil inconnue → montrée ; fiche à
  l'arrêt seulement : « Hauteur limitée à X m (DiaLog) — « titre » — organisation — permanent | du … au … | à partir
  du … [, sur période] [— dérogations possibles]. À vérifier — seul l'arrêté fait foi — la signalisation fait foi. »,
  5 au plus + « +N » ; même passage déjà connu par OSM (poids de même valeur à 15 m) : une ligne « DiaLog et
  OpenStreetMap ». Repères `.dialog-marker` au bord pointillé (« 3,4 m », « 3,5 t »), « Éviter ce passage » (origine
  `dialog`). Réglage « Afficher les limites officielles (DiaLog) » (activé) ; ligne technique « Limites DiaLog : N
  (hauteur x, poids y) ; copie du JJ/MM/AAAA » ; crédit dans Sources et licences avec la date. Copie absente, hors
  France : rien, aucun message. Jamais dit ni dans le guidage.
- [x] **v43 — Ne jamais recommander un itinéraire par un tunnel interdit**
  « Recommandé » (2g) écarte tout itinéraire calculé qui traverse un tunnel dont l'interdiction est confirmée pour le
  profil (classe Euro : texte officiel ou exploitant ; ADR quand le profil a des matières dangereuses), si une autre
  option n'en traverse pas ; « à vérifier », « annoncée » et classe non précisée ne comptent pas. Toutes par un tunnel
  interdit : choix gardé, la fiche le dit. Aucune requête de plus (budget de 3) ; ligne sur la fiche, jamais dite.

- [ ] **Phase 12 routage commercial : abandonnée (conditions d'usage)** — HERE Platform Terms art. 3.c interdisent de
  comparer leur service à ORS et de guider avec leur tracé. ORS reste le seul moteur.
- [ ] **Mapillary (panneaux)** : étude faite le 24/11/2026, pas codée (`docs/etude-ponts-sources.md`) : compte et
  jeton client obligatoires (clé dans le code : interdit), détection sans la valeur de la limite → écarté.
- [ ] **Contribuer à OSM** : maxheight sur le pont de Colombier (chemin 243477938) et maxweight de la Rue du Viaduc
  (chemin 190520091), relevés sur place.
- [ ] **Données départementales (transport.data.gouv.fr)** : étude faite le 24/11/2026, pas codée
  (`docs/etude-ponts-sources.md`) : une douzaine de jeux chiffrés et géolocalisés sur data.gouv.fr (Lozère, Charente-
  Maritime, Antibes, Hauts-de-Seine, Mayenne, Maine-et-Loire, Ain, Alpes-Maritimes, Aude, Cannes, Mulhouse…), formats
  tous différents ; jeu national DiaLog (DATEX II, 85 Mo). À décider.
- [x] **Étude DiaLog (lecture par une Action)** : faite le 25/11/2026 (Action manuelle « Étude DiaLog », journal
  seulement ; `docs/etude-ponts-sources.md` section 8) : 3 150 mesures avec hauteur (271) ou poids (2 905), 161
  organisations surtout des métropoles, 5 mesures sur les Vosges ; opérateur toujours `lessThanOrEqualTo` (écrit en dur),
  sens réel « supérieur à » (titres des arrêtés). Rien codé dans l'appli.
  - [ ] Copie DiaLog (comme les ponts OSM, à l'arrêt seulement, « à vérifier », « seul l'arrêté fait foi ») :
    recommandé non pour l'instant (couverture inégale). À décider ; relancer l'étude dans 6 mois.

## Ensuite

- [ ] **Compléter OSM sur les grands axes** (au-delà de 150 km, ORS n'évite que ce qui est dans OSM) : étude faite le
  25/11/2026 (`docs/etude-osm-axes.md` : graphe ORS public mis à jour en 2 à 3 semaines, étiquettes lues en
  `driving-hgv`, Mapillary non faisable sans jeton, interdictions PL permanentes A/N « à vérifier », étapes ORS sans
  nom). Ensuite : Action « Audit OSM » (lecture seule, niveaux autoroutes, nationales, puis grandes départementales).
  - [x] **v71 — Action « Audit OSM » et copie des axes** (manuelle, lecture seule, aucun secret, rien écrit dans OSM) :
    extrait France Geofabrik (`tools/osm-download.mjs`, essais à attente croissante ; échec → rien enregistré), un
    filtrage osmium, deux passes (axes et communes, puis ponts en flux, seuls ceux à < 50 m d'un axe ; mémoire max et
    durée au journal). Fiches `data/audit-osm/` (≤ 5 Mo par fichier) : priorité 1 interdiction PL connue sans
    l'étiquette (`tools/audit-osm-interdictions.json`, tableau 4 de l'étude, section localisée par ses communes ou
    « non localisée »), 2 hauteur basse connue (< 4,30 m, tri), 3 pont ou tunnel d'un axe sans hauteur ; rapport
    `docs/audit-osm-axes.md` avec « Trous connus » (Île-de-France). Copie `data/axes-osm/` (motorway / trunk /
    primary + `ref`, ≤ 5 Mo / 30 Mo, jamais précachée ; trop grosse → rien écrit, ⚠ par classe). Chiffres : au
    premier lancement depuis `main`.
  - [x] **v72 — Source de secours de l'audit** : après 5 essais refusés par Geofabrik (run 1 du 25/11/2026 :
    `ECONNREFUSED`), extrait France de download.openstreetmap.fr (joignable depuis une Action, lu le 25/11/2026 :
    `france-latest.osm.pbf` du 23/11/2026, 5 Go) ; source au journal, au rapport et dans `data/audit-osm/index.json` ;
    licence ODbL inchangée. Audit seulement (`osm-update.mjs` non modifié).
  - [x] **v73 — Repli par la géométrie** (PR 3a) : référence (A/N + numéro) des étapes ORS sans nom retrouvée dans
    `data/axes-osm/` (`axis-match.js`, méthode 5h ter : 15 m, cap ≤ 30° modulo 180°, séries ≥ 300 m ; ambigu =
    inconnu ; copie simplifiée à plus de 3 m → désactivé). Étape nommée jamais réécrite. Sert aux règles fondées sur
    la référence (week-end Île-de-France, réseau AURA : « Numéro de route retrouvé par la géométrie… à vérifier ») et
    au diagnostic (km retrouvés, ambigus) ; jamais au calcul ni au « Recommandé ». Cases lues à la demande, jamais
    précachées ; hors ligne : celles déjà lues, sinon « données non chargées ». Bouton « Copier la réponse ORS » du
    diagnostic, à l'arrêt seulement, pour figer une vraie fixture (v75 : vraies réponses Joigny →
    Gonfreville-l'Orcher et Mâcon → Valence, cases réduites par `tools/make-fixture-axes.mjs`). Ligne « Autoroute et
    nationale » de la fiche mise à jour une fois les cases chargées (« numéros retrouvés par la géométrie : à vérifier »),
    ordre des fiches et « Recommandé » inchangés.
  - [x] **v74 — Points sensibles avant départ** (PR 3b) : `data/points-sensibles/` (`sensitive-points.js`,
    `tools/points-sensibles.mjs`, aussi lancé à la fin de l'Action « Audit OSM ») tiré des fiches d'audit :
    interdictions PL lues par arrêté, et connues par Bison Futé (« source Bison Futé, arrêté non lu »), hauteurs
    basses (comparées à la hauteur du véhicule, marge 0 m comme les ponts 12a), tunnels sans hauteur. Cap de chaque
    point pris sur `data/axes-osm/` (5 m, même référence ; absent ou ambigu → écarté, compté par type). Ponts : aucun
    dans la copie, ceux de l'audit sont tous dans `data/ponts-osm/` et déjà dans « ponts à vérifier » (recoupé au
    journal). Rapprochement 15 m, cap ≤ 30° modulo 180°, veto de référence (ORS ou repli 3a). Fiche : « N points
    sensibles à vérifier », lignes avec source et « La signalisation fait foi. », repères « ! » ; jamais dit, rien
    dans le guidage. Premier calcul : 1 708 points, 67 cases, 78 Ko ; 71 écartés faute de cap. Diagnostic : route
    retrouvée par la géométrie sur chaque étape sans nom (« A 13 », « ambigu », « inconnue »).
  - [x] **v75 — Vraies fixtures ORS** : réponses driving-hgv 44 t du 24/11/2026 envoyées par le propriétaire
    (départ et arrivée arrondis à 0,01°, rien d'autre changé). Joigny → Gonfreville-l'Orcher remplace la
    reconstitution : 204 km sans nom sur 338,8, repli : A6, A6B, A86, N385, A12, A13 (part A/N inconnue → 93 %).
    Mâcon → Valence : repli A6 puis N7 ; points sensibles lyon-a6 et lyon-a7 signalés pour 44 t, aucun pour 3,5 t
    (ORS passe dans Lyon : hgv:conditional non lu, avoid_polygons refusé au-delà de 150 km). `make-fixture-axes.mjs`
    ne fait plus que l'extraction des cases (`axes-osm-joigny/`, `axes-osm-macon-valence/`).
  - [x] **Contour de la Métropole de Lyon** (PR 1 du contournement) : `tools/contours-ign.mjs` + Action « Contours
    IGN » → clé `metropoleLyon` de `data/contours-ign.json` (1 objet par son nom, 58 communes, 455 points à 50 m).
  - [x] **v76 — « Contourner par la rocade Est »** (Lyon, lyon-a6 / lyon-a7, > 7,5 t) : bouton à l'arrêt, 3 points
    de passage A46 → N346 → A46 pris dans `data/axes-osm/` (chaussée du sens de marche), une requête ORS, fiche
    « Rocade Est », « Allonge de X km / Y min » au-delà de +30 % ou +60 km ; pas de bouton en desserte locale (départ,
    arrivée ou étape dans la Métropole) ; étapes `via` jamais dites ni montrées, gardées au recalcul. Sources : dépliant
    Bison Futé 2020, question AN n° 146 (2008, à vérifier). Scénario `ui-check` non écrit (MapLibre non installable dans
    le conteneur) : à faire.
  - [x] **v77 — contournement automatique de Lyon** (PR A du plan « contournement automatique », 25/11/2026) :
    Réglages › « Contournement automatique des interdictions » (oui par défaut ; non = v76). Après le calcul, 1 requête
    à part (sans diagnostic 2009) si le plan du Recommandé d'ORS est ok ; rocade « Recommandé », fiches par Lyon
    retirées, « Allonge … par rapport au trajet direct » toujours ; échec → direct en rouge + confirmation avant le
    départ. Scénario `ui-check lyon` écrit (rocade simulée : **non vérifié sur ORS réel**).
  - [x] **v78 — PR B** : interdictions connues hors Lyon (`route-bans.js`) : fiche rouge + confirmation, question
    « Desserte locale dans la zone ? » (Non par défaut, trajet seulement) ; sens « nord → sud » de la N7 lu par le tracé.
    Scénario `ui-check interdictions` (tracé simulé : **non vérifié sur ORS réel**).
  - [x] **v79 — PR C** : contournement par tronçons des nationales (n7-vienne, n59, n66, rn524, le-puy) :
    `ban-detour.js` (tronçon A → B avec carrés de 80 m, puis trajet complet avec points de passage). Non vérifié sur
    ORS réel : à vérifier sur la tablette (Nancy → Colmar 44 t : pas de N59, pas de demi-tour).
  - [x] **v80 — PR D** : hauteurs Mont-Blanc / Fréjus (profil > valeur de l'arrêté) par le chemin v78 / v79. Hauteurs
    basses ponctuelles : alerte seule (faux positif A86 Duplex constaté). Non vérifié sur ORS réel.
  - [x] **v81 — interdictions lisibles** (test tablette Nancy → Colmar du 26/11/2026) : « Accès PL limité » en plages
    (2 km, une voix par plage en guidage) ; une ligne par section (titre, règle, plage km, source) sur la fiche et dans
    les notes, plages OSM qui la touchent (5 km) absorbées ; carte : trait rouge fin par section, un « ! », ponts
    regroupés à zoom < 11 ; raison du contournement sur la fiche, bloc « Contournement automatique » au diagnostic,
    raison gardée par la mémoire ; contournement sur la zone élargie (copie ∪ plages OSM, A avant la zone) ; fiche rouge
    → « X évite … » (jamais promue, choix du 26/11/2026) ; veto du nom d'étape levé par la géométrie (tous les tronçons,
    `geoRoadsAll` : « A 46 » sur l'A7 après Ternay). Non vérifié sur ORS réel.
  - [x] **v82 — Copie des points sensibles : sections entières** : l'audit (`restrictionCards`, `osm-audit.js`)
    ne garde que les voies SANS l'étiquette attendue ; les voies déjà étiquetées `hgv:conditional` (N59 Lunéville →
    Raon-l'Étape) n'avaient donc aucun point. v82 : voies déjà étiquetées gardées à part (`restrictionCards(...).tagged`,
    marque `dejaEtiquetee`, 9e champ = 1 dans la copie), points de section seulement, jamais des fiches (data/audit-osm/
    sans changement de logique) ; une exécution de l'Action « Audit OSM » (accord du 26/11/2026).
  - [x] **v90 — Niveau 3 préparé (grandes départementales, lecture seule)** : niveau 3 = `primary` ou `secondary`
    à référence D… (`axisLevel`, sans `_link`, sans tertiaire). Garde-fou (`keepCard`) : fiches de priorité 1
    (interdiction PL absente) et 2 (hauteur basse connue, hauteur sur le pont seulement < 4,30 m) seulement ; aucune
    fiche « pont sans hauteur » ni « tunnel sans hauteur » ; niveaux 1-2 inchangés. Plafond `data/audit-osm/` 5 Mo par
    fichier (découpe `niveau-3-1.json`…) et 30 Mo en tout (`auditSize`) : dépassé → ⚠ avec les chiffres, rien n'est
    écrit, code de sortie 1. `data/axes-osm/` non élargie (motorway / trunk / primary seulement). Points sensibles :
    plafond abaissé à 300 Ko (copie du 24/11/2026 : 93 Ko) ; secondary hors copie des axes → points écartés faute de cap.
    Estimation (non mesurée, Overpass bloqué depuis le conteneur) : 2 000 à 6 000 fiches de niveau 3, 1 à 3,5 Mo ;
    points sensibles + 650 à 2 000 (≈ 120 à 180 Ko).
  - [x] **Audit niveaux 1-3 lancé** (run 4 du 26/11/2026, depuis `main`, accord du propriétaire) : source de secours
    download.openstreetmap.fr (extrait du 23/11/2026), 15 min, aucun ⚠. 23 736 fiches : niveau 1 12 924, niveau 2
    9 007, niveau 3 1 805 (toutes « hauteur basse connue », priorité 2 ; aucune interdiction connue sur une D, aucune
    hauteur sur le pont seulement < 4,30 m) ; priorités 1 : 526, 2 : 2 270, 3 : 20 940. `data/audit-osm/` 12,83 Mo
    (4 fichiers + index), `data/axes-osm/` 9,54 Mo (inchangée en classes). Points sensibles : 2 653 (hauteurs basses
    415 → 989), 77 cases, 119 Ko ; 1 267 hauteurs basses écartées faute de cap (secondary hors copie des axes).
    Écarts des niveaux 1-2 (+430, +89 fiches) : autre extrait, pas le code. À revoir : 45 ponts de l'audit absents de
    `data/ponts-osm/`.
  - [x] **Audit niveaux 1-3 avec la règle des zones (v91)** (run 5 du 26/11/2026, depuis `main` 9cb61bd, accord du
    propriétaire, 1 lancement) : même source de secours et même extrait du 23/11/2026, 113 min (téléchargement
    6 652 s contre 756 s au run 4 : miroir lent, pas le code), aucun ⚠. Ponts sans hauteur au-dessus des autoroutes
    (niveau 1) : 2 335 gardés (zones des grandes agglomérations), 9 734 retirés (hors zone). 14 002 fiches : niveau 1
    3 190, niveau 2 9 007, niveau 3 1 805 ; priorités 1 : 526, 2 : 2 270, 3 : 11 206. Autres types et niveaux 2-3
    identiques au run 4 (même extrait). `data/audit-osm/` 7,38 Mo (3 fichiers + index, le plus gros
    `niveau-2.json` 4,96 Mo) ; `data/axes-osm/` et `data/points-sensibles/` (2 653 points, 119 Ko) inchangés à l'octet.
  - [x] **Audit niveaux 1-3 avec les 15 zones (v92)** (run 6 du 27/11/2026, depuis `main` 7dfa98b, accord du
    propriétaire, 1 lancement, commit de l'Action 86011a1) : Geofabrik (pas de secours), extrait du 26/11/2026,
    20 min (téléchargement 1 055 s), aucun ⚠. Ponts sans hauteur au-dessus des autoroutes (niveau 1) : 2 606 gardés
    (zones des grandes agglomérations), 9 107 retirés (hors zone). Par zone (`aggloZoneAt`, première zone qui contient
    le point) : Île-de-France 1 355, Métropole du Grand Paris 0 (incluse dans l'Île-de-France : 632 dans son contour),
    Aix-Marseille-Provence 250, Lille 215, Bordeaux 151, Toulouse 77, Nantes 73, Nice 46, Montpellier 10, Rennes 1,
    Grenoble 132, Rouen 11, Toulon 65, Lyon 179, Strasbourg 41. 14 125 fiches : niveau 1 3 388 (interdiction PL
    absente 39, hauteur basse connue 200, pont sans hauteur 2 606, tunnel sans hauteur 529, hauteur sur le pont
    seulement 14), niveau 2 8 930, niveau 3 1 807 ; priorités 1 : 526, 2 : 2 271, 3 : 11 328. Écarts hors des 6
    nouvelles zones (tunnels 598 → 529, hauteurs basses 204 → 200, Aix-Marseille 244 → 250, ponts gardés + retirés
    12 069 → 11 713) : autre extrait, pas le code. `data/audit-osm/` 7,46 Mo (3 fichiers + index, le plus gros
    `niveau-2.json` 4,92 Mo) ; `data/axes-osm/` 9,35 Mo, 90 cases (3 cases de bord retirées : -2_42, 7_45, 8_49 ;
    cause probable : contour france.poly de Geofabrik au lieu de la zone de `data/ponts-osm/`) ; points sensibles
    2 575, 77 cases, 116 Ko. Ponts de l'audit absents de `data/ponts-osm/` : 0 (45 au run 4).
  - [x] **Audit niveaux 1-3 avec les 27 zones (v93)** (run 7 du 27/11/2026, depuis `main` 3bb3595, accord du
    propriétaire, 1 lancement, commit de l'Action 911bfe7) : Geofabrik (pas de secours), extrait du 26/11/2026 (le
    même qu'au run 6), 12 min (téléchargement 506 s), aucun ⚠. Ponts sans hauteur au-dessus des autoroutes
    (niveau 1) : 3 424 gardés (zones des grandes agglomérations), 8 289 retirés (hors zone) ; même total qu'au run 6
    (11 713). Par zone (`aggloZoneAt`, première zone qui contient le point) : les 15 zones du run 6 inchangées
    (Île-de-France 1 355, Métropole du Grand Paris 0, Aix-Marseille-Provence 250, Lille 215, Lyon 179, Bordeaux 151,
    Grenoble 132, Toulouse 77, Nantes 73, Toulon 65, Nice 46, Strasbourg 41, Rouen 11, Montpellier 10, Rennes 1) ;
    + 818 dans les 12 nouvelles : Reims 226, Metz 118, Angers 114, Tours 92, Clermont-Ferrand 58, Le Havre 56,
    Nancy 52, Saint-Étienne 48, Dijon 22, Orléans 21, Avignon 11, Brest 0 (aucune autoroute dans le contour d'après
    `data/axes-osm/` : N12 et N165 en voie rapide). Fiches du run 6 toutes gardées (0 retirée, 818 ajoutées). 14 943 fiches :
    niveau 1 4 206 (pont sans hauteur 3 424, autres types identiques au run 6), niveau 2 8 930 et niveau 3 1 807
    (fichiers inchangés) ; priorités 1 : 526, 2 : 2 271, 3 : 12 146. `data/audit-osm/` 7,91 Mo (8 296 191 octets,
    3 fichiers + index ; `niveau-1.json` 2 367 037, `niveau-2.json` 5 157 620 sous 5 242 880, `niveau-3.json`
    770 862). `data/axes-osm/` (9 807 563 octets, 90 cases) et `data/points-sensibles/` (2 575 points, 77 cases,
    118 383 octets) inchangés à l'octet : même extrait, et les zones ne jouent que sur les ponts du niveau 1.
    Rapport : les 27 noms lus dans les fichiers. Tests sur `main` 911bfe7 : 950/950.
  - [ ] **`tools/osm-update.mjs` branché sur `tools/osm-download.mjs`** (PR à part : relance « Données OSM »).

- [x] **Écran de navigation (v53)** : pastille de la rue sous le camion avec l'écusson du numéro ; ligne « Sortie 12 ·
  Vallorbe » (copie data/directions-osm/ étendue aux nœuds de sortie) ; chevrons et pastilles de manœuvre sur le
  tracé ; boutons ronds et compteur 25 % plus petits ; mémoire de l'itinéraire en arrière-plan (IndexedDB, reprise au
  retour, question après 12 h à l'arrêt seulement).
  - [ ] Navigation qui continue en arrière-plan (voix, GPS) : impossible en PWA sur Android Chrome (page gelée, GPS et
    écran allumé arrêtés) ; seule voie : appli Android native. À décider.

- [x] **Profil du véhicule à l'arrêt seulement (v95)** (relecture du 18/12/2026 : 🚚 utilisable en roulant, profil
  changé après un calcul sans effet sur la fiche, « Autres itinéraires » avec le profil actif) : 🚚 et fenêtre
  « Véhicules » actifs à l'arrêt seulement (`createPlanPark`, vitesse inconnue = en mouvement ; fenêtre grisée, pas
  fermée) ; profil actif ou ADR changé avec un trajet affiché → fiches, tracé et « Démarrer » effacés, départ / arrivée
  / étapes gardés, « Véhicule ou chargement ADR changé : recalcule le trajet. », aucun recalcul (`trip-vehicle.js` :
  empreinte du profil, contrôlée aussi à l'affichage et à la reprise v53, qui garde `vehicleKey` et remet l'ADR) ;
  « Autres itinéraires » avec le profil du calcul ; ligne « 🚚 Nom · 44 t · H 4,00 m » au-dessus de « Démarrer » ;
  libellé « PTAC / PTRA (ensemble) » avec l'aide (IISR, annexe de l'arrêté du 24/11/1967), menu « 44 t (PTAC/PTRA) ».
  Une sauvegarde v94 (fiche ou guidage en cours) n'est pas reprise une fois après la mise à jour.

- [x] **Une seule source de relevés GPS hors guidage (v96)** (batterie) : les 4 `createPlanPark` (fiche du trajet,
  Mes signalements, 🚚, question de reprise) faisaient chacun leur relevé haute précision toutes les 2 s, jusqu'à 3 en
  même temps. `src/lib/park-source.js` : un seul `getCurrentPosition` à la fois, toutes les 2 s, tant qu'au moins un
  utilisateur regarde et que la page est visible ; page cachée = aucun relevé, tous en mouvement (fiches Carburant et
  Trafic fermées). Règle inchangée (< 5 km/h pendant 3 s, vitesse inconnue = en mouvement) ; nouvel utilisateur sur une
  source à l'arrêt confirmé : à l'arrêt tout de suite. Mesure ui-check `releves` (20 s, GPS émulé) : 10 / 20 / 30
  relevés avec 1 / 2 / 3 utilisateurs en v95, 10 / 10 / 10 en v96. Guidage inchangé.

- [x] **Relevé GPS trop ancien = en mouvement (v97)** (R412-6-2) : un relevé de plus de 4 s (`FIX_MAX_AGE_MS` de
  `src/lib/fix-age.js`, raison en commentaire) = vitesse inconnue = en mouvement, hors guidage et en guidage. Avant :
  hors guidage, « à l'arrêt » gardé jusqu'à ≈ 12 s après le départ si une réponse GPS tardait (délai 10 s) ; en guidage,
  gardé sans limite sans nouvelle position. Heure du relevé = heure de réception (horloge de la tablette), jamais
  `pos.timestamp` (peut être décalé). Hors guidage (`park-source.js`) : à chaque tour de 2 s, même pendant une demande
  en cours, relevé absent ou trop ancien → tous en mouvement, dernier point oublié ; `parked` relu à la lecture.
  Guidage (`createParkTracker`, `src/ui/navigation.js`) : état avancé à la réception d'un relevé seulement, contrôle
  chaque seconde (`checkSignal`), vitesse « à l'arrêt » déduite seulement si le relevé précédent a ≤ 4 s (au lieu de
  10 s), « Mon avis » refusé au-delà de 4 s. Boutons grisés plus tôt, rien dit, rien de nouveau à l'écran ; suivi de
  route, recalcul, voix et « Signal GPS perdu » (10 s) inchangés. Aucune requête GPS de plus : dans Chrome, un
  getCurrentPosition pendant le watchPosition attend la prochaine position du même flux (une connexion par page) ;
  Chrome Android demande une position toutes les 0,5 s sans distance minimale (code Chromium lu le 19/12/2026).
  ui-check `silence`. À vérifier sur la tablette : boutons actifs à l'arrêt en guidage, sans clignoter.

- [x] **Phase 7d — Satellite hors de France** (v52)
  Orthophotos ouvertes, codées seulement si conditions lues et tuile réelle + CORS vérifiées (Action « Textes
  officiels », 23/11/2026) : Luxembourg (ACT, CC0), Bruxelles (UrbIS, CC0), Suisse (swisstopo SWISSIMAGE), Espagne
  (PNOA, IGN España, CC BY 4.0), Rhénanie-du-Nord-Westphalie (dl-de/zero), Rhénanie-Palatinat (dl-de/by). Source
  choisie selon le centre de la carte, bascule sans trou, nuit à 3 niveaux, crédits dans Réglages. Ailleurs : « Vue
  satellite indisponible à cet endroit ».
  - [x] v58 (relu par l'Action le 23/11/2026, tuiles + GetCapabilities + conditions) : Bade-Wurtemberg (LGL, dl-de/by-2-0,
    gratuit, mention « LGL-BW (2026) … », WMS 1.1.1), Bavière (LDBV, CC BY 4.0, « kostenfrei »), Hesse (HVBG, open data
    « ohne Einschränkung oder Bedingung », § 18 HVGG) codées ; toutes : tuile 200 image + CORS.
  - [ ] Non codées (tuile 200 + CORS, mais licence non lisible après 2 essais) : Flandre (« kosteloos », « door iedereen
    gebruikt », texte des conditions des données non lu en entier), Wallonie (pages du géoportail en 404, GetCapabilities
    sans licence), Sarre (« opendata », AccessConstraints « noLimitations », aucune licence ni mention écrite lisible).
    NGI : non essayé.
  - [ ] Relecture du 24/11/2026 (Action « Textes officiels », runs 21 à 23, entrées `sat9-*`, `sat10-*`, `sat11-brut`) :
    toujours rien codé (3 tours). Tuiles : Flandre WMS couche `Ortho` et WMTS `omwrgbmrvl` / GoogleMapsVL 200 image +
    CORS `*` (l'ancienne couche WMS `OMWRGBMRVL` répond une erreur XML) ; Wallonie ORTHO_LAST 200 image + CORS ; Sarre
    truedop (DOP20 2026) 200 image + CORS `*` ; NGI : WMS ortho (couches `orthoimage_coverage`, 2016 à 2023) CORS `*`,
    tuile non essayée.
    - Flandre : la fiche officielle du WMTS (metadata.vlaanderen.be, CSW) renvoie au « Gebruiksrecht geografische
      webdiensten » (page déjà lue en partie, texte entier non lu) ; la Vlaamse Open Data licentie v1.2 n'est citée
      que par un moteur de recherche. Licence non lue en toutes lettres : non codée.
    - Wallonie : fiche SPW des Orthophotos 2021 lue (metawal) : « licence ouverte CC BY 4.0 … moyennant citation de la
      source et mention explicite des modifications » ; mais les fiches des services ORTHO_LAST et ORTHO_2026_PRINTEMPS
      renvoient à un autre texte, « Conditions d'accès et d'utilisation des services web géographiques de visualisation
      du SPW » (geoportail.wallonie.be/files/documents/ConditionsSPW/LicServicesSPW.pdf), non lu. Non codée.
    - Sarre : GetCapabilities « Fees : None », « AccessConstraints : noLimitations », aucune licence ; fiches INSPIRE
      (DNS introuvable depuis l'Action), catalogue GDI-DE et govdata.de (délai dépassé) illisibles. Non codée.
    - NGI : page « Politique d'ouverture et de réutilisation des données géographiques de l'IGN »
      (ngi.be/fr/politique-douverture-et-de-reutilisation-des-donnees-geographiques-de-lign/) repérée, non lue ;
      GetCapabilities « Fees / AccessConstraints : none ». Non codée.
    Prochaine lecture possible : ces trois documents précis (LicServicesSPW.pdf, Gebruiksrecht complet, page NGI).

- [x] **Phase 4 — Carburant** (v54 : fiche « Carburant sur le trajet » à l'arrêt, stations à ≤ 2 km, tri par prix du
  gazole, « ancien » > 48 h, filtre « Piste PL » (valeur lue dans la facette du jeu), détour à vol d'oiseau, mes
  stations « OK camion » exportées, coût du trajet au prix d'une station ; France seulement ; rien en guidage roulant ni
  à voix haute)
  Stations le long du trajet via l'API ouverte prix-carburants (data.economie.gouv.fr, jeu
  `prix-des-carburants-en-france-flux-instantane-v2`), filtre « piste poids lourds » si le champ services le permet,
  tri par prix du gazole, détour estimé, mes stations « OK camion », coût carburant du trajet.

- [x] **Phase 6 — Historique et notes** (v56 : trajets terminés gardés sur l'appareil (IndexedDB, aucune trace GPS ni
  coordonnée, export / import), statistiques par mois, relevé PDF par impression, notes perso sur les aires (sécurité,
  douches, propreté, remarque) saisies à l'arrêt et affichées au prochain passage)
  Historique des trajets, statistiques, relevé PDF via impression. Notes perso détaillées sur les aires et parkings
  utilisés (sécurité, douches, propreté…), affichées au prochain passage, en plus de « Mon avis » de la phase 9.
  (Aires et parkings PL, prochain parking en guidage : phase 9.)

- [ ] **Phase 10 — Trafic en temps réel (à étudier)**
  ORS ne tient pas compte du trafic. D'abord étudier les sources gratuites : données ouvertes du réseau routier
  national (Bison Futé / DIR, événements DATEX II sur transport.data.gouv.fr), offres gratuites avec clé (HERE…)
  et leurs quotas. Commencer par afficher bouchons et événements sur le trajet ; recalcul selon le trafic
  seulement si une source le permet. Présenter les options avant de coder.
  Étude faite le 24/11/2026 (`docs/etude-trafic.md`) ; option A retenue (événements DIR affichés à l'arrêt, calcul
  inchangé), en deux PR :
  - [x] **10 A, PR 1 — Action « Trafic » et données** (PR #107 et #108) : `tools/trafic-update.mjs`,
    `tools/trafic-convert.mjs`, `.github/workflows/trafic.yml` ; JSON national (≤ 1 Mo, ≤ 3 000 événements) sur la
    branche orpheline `trafic-data` réécrite à chaque lancement, jamais sur main ; journal chiffré sans coordonnée.
    Run 2 : 309 événements gardés sur 543 enregistrements, 94 Ko, CORS `*` (chiffres : `docs/etude-trafic.md` § 7).
  - [x] **10 A, PR 2 — Interface (v88)** : bouton « Trafic » à l'arrêt (préparation et guidage), une requête au
    toucher, événements à 100 m du tracé (fiche et repères pointillés), « Ancien » > 3 h, crédit ; lancement horaire
    (:30 UTC ; :17 depuis le 28/11/2026). Jamais dit, aucun effet sur le calcul. Plus tard : option B (contourner une fermeture confirmée), option C
    (pays voisins).

## Tout à la fin

- [x] **Phase 3 — Mes signalements + Ma journée** (faite en v66 à v68)
  Signalement perso avec alerte vocale à l'approche. En roulant, un seul gros bouton qui marque la position (aucune
  saisie pendant le guidage, comme en phase 2 – R412-6-2) ; le type (pont bas, accès difficile, contrôle, parking,
  danger) et la note se choisissent à l'arrêt. Lieux enregistrés (domicile, dépôt, clients) ; les étapes sont en
  phase 8.
  Découpage décidé le 24/11/2026 : 3 PR (3a → 3b → 3c) ; « Ma journée » = lieux enregistrés seulement.
  - [x] **Phase 3a — Mes signalements** (v66, `reports.js`) : bouton drapeau du guidage (place `.nav-slot`), un seul
    appui à toutes les vitesses, sans choix ni saisie : repère à la dernière position reçue, cap du moment ; fiche
    `#report-panel` (type, note, « Je confirme ») et Réglages › Mes signalements : modification et suppression à l'arrêt
    confirmé seulement, en guidage (parkedState) comme hors guidage (relevés GPS `plan-park.js`, vitesse inconnue =
    grisé) ; fiche fermée dès que le véhicule roule. Repères sur la carte (pointillés : à vérifier ; plein : confirmé).
    Alerte : encart sous 1 km, « La signalisation fait foi. » ; voix (réglage « Annoncer mes signalements confirmés »,
    désactivé par défaut) une fois par signalement et par passage, entre 500 et 50 m, phrase fixe, seulement pour un
    signalement à moi et confirmé ; jamais pour un repère à vérifier ni importé. 500 au plus, champs connus seulement
    (`sanitizeReports`), export complet. Seul le point marqué volontairement est gardé (aucune trace GPS).
  - [x] **Phase 3b — Lieux enregistrés** (v67, `saved-places.js`) : Réglages › Mes lieux (catégorie Domicile, Dépôt,
    Client ; nom ; « Enregistrer l'arrivée choisie » ou « Ajouter au centre de la carte » ; renommer, supprimer) ; 50 au
    plus, doublon de même catégorie à moins de 30 m refusé, coordonnées refusées comme nom. Suggestions : « Mes lieux »
    en tête (champ vide : domicile, dépôts, clients ; en tapant : filtre local sans accents), puis les récents et ORS sans
    doublon ; un toucher = le lieu ; aucun appel. Données personnelles : sur l'appareil (`places` de `gabarit.data`),
    export complet seulement, jamais dans le fichier de la 3c. Modification : hors guidage, ou à l'arrêt en guidage.
  - [x] **Phase 3c — Signalements pour un ami** (v68, `reports-share.js`) : Réglages › Mes signalements › « Partager
    mes signalements (fichier) » (partage Android si le fichier est accepté, sinon téléchargement) : seulement mes
    signalements confirmés (type, position, cap, jour ; date arrondie au jour), jamais mes lieux, la clé, le profil ni
    les identifiants ; notes exclues par défaut (« Inclure mes notes »). « Importer le fichier d'un ami » : 512 Ko au plus,
    format `gabarit-reports` version 1, 500 lignes au plus, champs connus recopiés un par un, type obligatoire ; aperçu
    « N signalements à importer (M déjà présents) » et confirmation avant la fusion ; doublons retirés, 500 au plus en
    gardant les miens d'abord ; importés « importés, à vérifier », jamais confirmés (sauf repris à mon compte à l'arrêt),
    jamais dits ; textes en textContent. Aucun serveur, aucun compte, rien envoyé.
  - [x] **v69 — Import du fichier d'un ami à l'arrêt seulement** (`canImportShare`, `confirmImport`) : bouton grisé hors de l'arrêt (« Disponible à l'arrêt »), contrôle redit à « Importer » (« Import annulé : camion en mouvement. »).
  - [x] **v87 — Vrai partage Android des signalements** (vu sur la tablette : « Ouvrir avec » au lieu de la feuille de partage) : Chromium refuse `application/json` au partage Web (`canShare({ files })` faux → téléchargement). Fichier `gabarit-signalements-AAAA-MM-JJ.txt` en `text/plain`, même JSON (format `gabarit-reports` version 1, mêmes filtres), titre « Signalements Gabarit » ; repli : même .txt téléchargé, « Fichier téléchargé : joins-le à ton message. ». Bouton « Partager mes signalements » ; aide « Ton ami l'ouvre avec Importer le fichier d'un ami… dans Réglages de Gabarit. ». Import : .txt, .json, text/plain, application/json, vérifié sur le contenu seulement (règles v68 / v69 inchangées), anciens .json acceptés. GPX (phase 7) inchangé.
  - [x] **v70 — Ligne d'étape jamais coupée en portrait** (vu sur la tablette : « Étape 1/1 : 1 h 57 · 148 … ») : plus de « … » ; une ligne, taille réduite au besoin (80 % au plus), sinon retour à la ligne entre « Étape 1/1 : », « 1 h 57 · » et « 148 km » (`nextStopParts`) ; durée et km jamais coupés ; ui-check `ligne-etape` (360, 412, 760×360, jour et nuit).

## Rouges connus des vérifications

- `node tools/ui-check.mjs context` : « contexte WebGL perdu puis restauré : carte redessinée » (couleur 255,0,255).
  Rouge connu du conteneur (Chromium sans carte graphique) : la restauration simulée n'y redessine pas la carte ; aussi
  rouge sur main (constaté le 24/11/2026, v63), hors CI. Toléré : ne pas s'arrêter dessus. À vérifier sur la tablette.

## Hors de portée d'une appli web
- **Android Auto / CarPlay** : réservés aux applis natives validées par Google ou Apple. Il faudrait réécrire Gabarit
  en appli Android native ; ce n'est pas prévu.

## Idées (non planifiées)

- [ ] **Restaurants et hôtels près d'un parking PL** : chercher dans OpenStreetMap les restaurants et les hôtels
  proches d'une aire ou d'un parking PL que Gabarit connaît déjà. Affichage à l'arrêt seulement. Rien en roulant, rien
  à voix haute. Mention « stationnement PL à vérifier ». Source et date de la copie affichées. Origine : veille
  concurrents (TrucqXL, 18/12/2026). Non planifié.
