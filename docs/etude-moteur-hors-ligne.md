# Étude — Moteur de calcul hors ligne dans une appli Android native (étude seulement, aucun code)

Étude du 21/12/2026. But : savoir si Gabarit peut devenir une appli Android native qui **calcule et recalcule un
itinéraire poids lourd dans l'appareil, sans réseau** (comme un GPS camion du commerce), avec 0 €, sans PC, tout par
GitHub, pour plus de 700 km par jour en France et en Espagne. Piste principale : Valhalla.

Base de l'étude : `main` = `0d67fb4` (« Données : DiaLog (mise à jour automatique) », 21/12/2026), `VERSION` = `v97`
dans `sw.js`, `node --test` sur ce `main` : **1001/1001 verts**.

Règles qui ne changent pas :
- **ORS reste le seul moteur de calcul.** Cette étude ne change rien ; aucun moteur ne sera codé sans accord écrit.
- Les règles d'interdiction ne sont pas le sujet : leurs fichiers sont seulement listés (§ 1.1, § 2.1), sans solution.
- Aucune clé (ORS ou autre) dans le code, les commits, les journaux ; aucune coordonnée à plus de 2 décimales ici.
- Aucune saisie en roulant (Code de la route art. R412-6-2) ; la signalisation fait foi.

Légende, sur chaque chiffre ou fait :
- **[prouvé]** : lu dans le code ou les documents du dépôt (`main` = `0d67fb4`) ;
- **[mesuré]** : mesuré dans le conteneur de l'étude le 21/12/2026 (protocole en annexe) ;
- **[publié n]** : source n du § 11, lue le 21/12/2026 ; « relu » = page ouverte par moi, « agent » = page ouverte par un
  sous-agent de recherche (résumé repris tel quel) ;
- **[publié, non relu]** : chiffre d'un extrait de recherche dont la page n'a pas pu être ouverte : traité comme supposé ;
- **[supposé]** : déduction ou estimation, à vérifier.

Conditions de la mesure (voir l'annexe) : `download.geofabrik.de` a été autorisé pour l'étude, mais la connexion a été
coupée par le proxy du conteneur à chaque essai (6 essais, « tunnel closed mid exchange ») ; Overpass aussi. La mesure
a donc été faite sur l'**extrait OSM de test publié par le projet Valhalla** (`test/data/utrecht_netherlands.osm.pbf`,
Pays-Bas, 11,8 Mo, emprise ≈ 10 × 10 km, 5,02–5,16° E / 52,05–52,14° N) : trajet de **19 km au lieu de ~150 km**, et
aux Pays-Bas, pas en France. Les tailles France / Espagne sont donc **extrapolées** (§ 5.2).

## 0. Réponse courte

1. **Faisable techniquement à 0 €, sous condition** : appli Android = enveloppe Capacitor (MIT) de la PWA actuelle +
   bibliothèque `valhalla-mobile` (MIT, maintenue, version du 16/11/2026) pour le **seul recalcul sans réseau**, ORS
   restant le moteur principal en ligne (forme c, « hybride »).
2. **Effort** : environ 7 PR (+ 2 en option), dont 2 Actions, 4 secrets et une clé de signature créés par toi [supposé].
3. **Risque principal : les données.** Construire chaque mois les tuiles France + Espagne (3,8 à 6,3 Go estimés) dans
   les limites d'un runner gratuit (14 Go de SSD, 16 Go de RAM, 6 h) n'est pas démontré ; et les « admins » (pays,
   sens de circulation) exigent des frontières complètes : une base admins incomplète donne **de faux numéros de sortie
   aux ronds-points** [mesuré].
4. Un recalcul hors ligne ferait **moins de vérifications** qu'un recalcul ORS d'aujourd'hui (liste § 2.1).
5. Gain immédiat dès les premières PR, sans moteur : **GPS écran verrouillé** (impossible en PWA, § 9).

## 1. Dépendance à ORS dans le code

### 1.1 Fichiers et fonctions qui construisent ou lisent un format ORS [prouvé]

| Domaine | Fichiers → fonctions | Propre à ORS | Avec un autre moteur |
|---|---|---|---|
| Requête d'itinéraire | `src/lib/ors-request.js` : `buildDirectionsRequest`, `buildRestrictions`, `clampMaxSpeed`, `directionsHeaders`, `buildKeyTestRequest` ; `src/lib/config.js` : `ORS_BASE`, `ORS_MIN_MAX_SPEED`, `ORS_PREFERENCES`, `ORS_MAX_ALTERNATIVE_ROUTES`, `ORS_ALTERNATIVE_ROUTES_MAX_DISTANCE_M` | `/directions/driving-hgv/geojson`, `options.vehicle_type: 'hgv'`, `profile_params.restrictions` (height, width, length, weight, axleload, hazmat), `maximum_speed` ≥ 80, `extra_info`, `avoid_features`, `avoid_polygons`, `alternative_routes`, `radiuses`, `preference`, clé dans `Authorization` | À réécrire ; les valeurs du profil restent |
| Réponse | `src/lib/ors-response.js` : `parseFeature` (interne), `parseDirections`, `parseAllDirections`, `parseTollRanges`, `tollDistance`, `rawResponseOf` | `features[]`, `properties.summary / segments / steps / way_points / extras / warnings`, géométrie GeoJSON | **Point de branchement** : le modèle interne produit (§ 1.3) peut être rempli par un autre moteur |
| Extras | `src/lib/countries.js` : `parseCountryInfo`, `ORS_COUNTRIES` (identifiants ORS → ISO) ; `src/lib/road-class.js` : `parseRoadExtras`, `pickRecommendedIndex` (waycategory bit 1, waytype 1) ; `src/lib/access-local.js` : `parseAccessExtra` (roadaccessrestrictions) ; `tollways` dans `ors-response.js` | `countryinfo`, `waycategory`, `waytype`, `roadaccessrestrictions`, `tollways` en plages d'indices | Pas d'équivalent indexé dans Valhalla (§ 4.4) |
| Erreurs, quota | `src/lib/ors-errors.js` : `ERROR_KINDS`, `classifyError`, `classify403`, `messageFor`, `failedSegment`, `formatDiagnostic`, `summarizeKeyTest` ; `src/ui/api.js` : `ApiError`, `fetchRoute`, `fetchRouteOptions`, `fetchAvoidRoute`, `fetchSuggestions`, `testKey` | codes 2003 / 2004 / 2009 / 2010 / 2099 ; HTTP 403 (clé ou quota du jour), 429 (minute) ; messages qui citent OpenRouteService | Classes d'erreur réutilisables (aucun itinéraire, point introuvable, hors ligne) ; codes à traduire |
| Diagnostic 2009 | `src/lib/route-options.js` : `diagnose2009`, `diagnoseWithStops` (`noRestrictions`, `radiuses` -1, sens inverse) ; `src/lib/route-diagnostic.js` : `routeDiagnosticText` ; `src/ui/summary.js` : « Copier la réponse ORS » | Sémantique du code 2009 et du rayon -1 | Propre à ORS |
| Plusieurs itinéraires | `src/lib/route-options.js` : `computeRouteOptions`, `planVariants`, `wantsAlternatives` (100 km à vol d'oiseau), `requestFor`, `promoteRecommended`, `dedupeOptions`, `nameAlternatives`, `describeOption`, `tollText` ; `src/app.js` : `openAlternatives` | `alternative_routes` (2 points), `preference` shortest / fastest, budget de 3 requêtes | Tri, doublons, textes : réutilisables sur le modèle interne |
| Étapes, points de passage | `src/lib/stops.js` : `crowPath` (150 km à vol d'oiseau, mesure d'ORS), `legLines`, `nextStopParts` ; `src/lib/navigation.js` : `prepareRoute`, `placeStops`, `withoutViaArrivals`, `remainingStops` ; `src/lib/lyon-bypass.js` (`via`) | `way_points`, un segment par tronçon, limite des 150 km | `legs` / `wayPoints` réutilisables ; limite propre à ORS |
| Zones évitées | `src/lib/zfe.js` (`avoidForReroute`), `src/lib/restrictions.js` (30 m, 150 km), `src/lib/adr.js` (`avoidTunnelsFor`, `avoidTunnelAllowed`), `src/lib/access-local.js` (`avoidLocalFor`), `src/lib/ban-detour.js` (`sectionSquares`) ; `route-options.js` : `computeAvoidRoute`, `noZfeOption`, `noTunnelOption`, `noLocalOption` | `options.avoid_polygons` (GeoJSON) et limite ORS des 150 km | Valhalla a `exclude_polygons` (autres limites, § 4.2) |
| Guidage et voix | `src/lib/nav-guidance.js` : `STEP_TYPES` (0 à 13), `buildManeuvers`, `maneuverText` (le **texte français d'ORS** est la base de l'affichage et de la voix), `arrivalSide` (expression régulière sur la phrase d'arrivée d'ORS), `arrivedText`, `maneuverIcon` ; `src/lib/lanes.js` : `VALID_TURNS` par type ORS ; `src/lib/directions.js`, `src/lib/places.js` ; `src/lib/ban-detour.js` : `UTURN_TYPE` = 9 | Types de manœuvre ORS, textes `ors_fr-FR` | Moteur de guidage réutilisable si les types sont traduits vers 0–13 et le texte fourni par l'autre moteur |
| Noms et numéros d'étape | `src/lib/road-class.js` (référence « N » lue dans le nom « nom, ref »), `src/lib/axis-match.js`, `src/lib/road-geo.js`, `src/lib/route-samples.js` (`sampleRoute`), `src/lib/hgv-bans.js`, `src/lib/hgv-tolls.js` | Champ `name` d'ORS « nom, ref » | Le repli par la géométrie (copie `data/axes-osm/`) ne dépend d'aucun moteur |
| Péages | `ors-response.js` (`tollways`) → `route-options.js`, `src/lib/foreign-tolls.js` (Autriche), `src/ui/navigation.js`, historique (`src/app.js`) | Plages d'indices du tracé | Partiel avec Valhalla (drapeau par manœuvre) |
| Géocodage | `ors-request.js` : `buildAutocompleteUrl`, `parseAutocomplete`, `peliasHeaders`, `SUGGEST_MAX` ; `src/lib/geocode-quota.js` : `createGeocodeBudget`, `createTextCache` ; `src/lib/suggest.js` : `createSuggester` ; `src/lib/place-resolve.js` : `resolvePlace` ; `src/ui/route-form.js` ; `config.js` : `PELIAS_BASE`, `GEOCODE_COUNTRIES` | Pelias `/autocomplete`, `/search`, quotas | Mes lieux, recherches récentes, coordonnées saisies : déjà hors ligne |
| Appels | `src/app.js` (calcul, « Éviter… », contournements, « Autres itinéraires ») ; `src/ui/navigation.js` : `reroute` (une requête `fetchRoute`) | — | — |

Fichiers des règles d'interdiction concernés (listés seulement, sans solution) : `src/lib/route-bans.js`,
`src/lib/ban-detour.js`, `src/lib/lyon-bypass.js`, `src/lib/hgv-bans.js`, `src/lib/sensitive-points.js`,
`src/lib/euro.js`, `src/lib/adr.js`, `src/lib/restrictions.js`, `src/lib/zfe.js`, `src/lib/access-local.js`.

### 1.2 Tests et fixtures liés à ORS [prouvé]

- Fixtures : **38 `ors-*` + 5 `pelias-*` = 43** des 77 fichiers de `tests/fixtures/`. Parmi les 38 : 2 vraies
  réponses ORS (`ors-directions-joigny-gonfreville.json`, `ors-directions-macon-valence.json`, 24/11/2026), 2 réponses
  simulées (`ors-simule-*`), les autres écrites d'après la doc ORS.
- Tests : **42 des 91 fichiers** `tests/*.test.js` lisent une fixture ORS / Pelias ou importent `ors-request.js`,
  `ors-response.js` ou `ors-errors.js` (41 importent un de ces modules). Ils contiennent **526 cas** `test(` sur 997
  comptés ligne à ligne (le lanceur en compte 1001).
- `tools/ui-check.mjs` : une seule interception réseau (`ctx.route`, ligne 224) répond aux appels ORS et Pelias avec les
  fixtures, pour les 59 scénarios.

### 1.3 Ce qui reste valable, et couche d'adaptation

- **Reste valable avec un autre moteur [prouvé]** : tout ce qui ne lit que le modèle interne et la géométrie — moteur
  de guidage `navigation.js` (projection, hors itinéraire, paliers d'annonce), règles par géométrie (ZFE, interdictions
  week-end, hiver, taxes PL, tunnels ADR), copies `data/*` (ponts, poids, vitesses, directions, voies, lieux, axes,
  points sensibles, DiaLog), aires, historique, signalements, Mes lieux, partage, carburant, trafic.
- **Une couche d'adaptation est possible [supposé, appuyé sur le code]** : `parseFeature` (`ors-response.js`) est déjà
  la seule porte d'entrée de la réponse ; le reste du code lit le modèle
  `{ distance, duration, coordinates, bbox, tollDistance, tollRanges, countries, local, roadExtras, steps, warnings,
  wayPoints, legs }` (sauf `rawResponseOf` et le diagnostic). Un module « Valhalla → modèle interne » remplirait les
  mêmes champs ; les champs absents valent `null`, cas déjà prévu (« indisponible », « part inconnue », « à vérifier »).
- **À traduire** : types de manœuvre (0–43 → 0–13), texte des consignes (venu du moteur), codes d'erreur, requête.

## 2. Forme de l'appli native

| | a. Enveloppe Capacitor + module natif (Valhalla moteur principal) | b. Réécriture native complète | c. Hybride : ORS en ligne, Valhalla pour le recalcul sans réseau |
|---|---|---|---|
| Repris | Tout `src/` (103 modules `lib`, 39 `ui`, `app.js`), tests Node, `ui-check` pour la partie web | Les données `data/*` ; la logique, à porter | Tout, y compris le calcul ORS d'aujourd'hui |
| Réécrit / ajouté | Projet Android (Gradle), plugin Kotlin moteur, adaptateur, Actions APK et tuiles, téléchargement des tuiles ; remplacer variantes, « Recommandé » (A/N), desserte, diagnostic 2009 | ~143 modules JS et 1001 tests en Kotlin, interface, carte (MapLibre Native) | Comme a, mais l'adaptateur ne sert qu'au recalcul sans réseau : ni variantes, ni « Recommandé », ni diagnostic à refaire |
| Effort [supposé] | 10 à 12 PR | 40 PR ou plus | 7 PR (+ 2 en option) |
| Risques | Perte des extras ORS ; consignes françaises de Valhalla moins soignées (§ 4.4) ; taille de l'APK (bibliothèque de 133 Mo [publié 5]) ; données mensuelles | Régressions sur des règles réglementaires déjà vérifiées ; perte de la PWA du téléphone, des tests Node et d'`ui-check` | Liste du § 2.1 ; données mensuelles ; deux moteurs aux résultats différents |

Variante écartée : **PWA + Valhalla en WebAssembly** (un projet tiers existe [publié 21, agent]). La PWA ne peut pas
télécharger des tuiles de plusieurs Go : GitHub Pages plafonne le site à 1 Go et les fichiers à 100 Mio, et les
Releases n'envoient pas d'en-tête CORS [mesuré, § 5.4] ; elle ne règle pas non plus le GPS écran verrouillé (§ 9).

### 2.1 Option c — vérifications d'aujourd'hui qui ne tourneraient pas sur un recalcul hors ligne (sans solution)

Ce que fait aujourd'hui un recalcul en guidage [prouvé] : une requête `fetchRoute` (`src/ui/navigation.js`,
`reroute`) avec le profil, les étapes restantes, les points `via`, la préférence, les péages évités et les zones
`avoidForReroute` ; puis `onRouteChange` (`src/app.js`) recharge les cases des copies `data/*` du nouveau tracé ; les
règles des fiches sont recalculées depuis la réponse.

Ne tourneraient pas sur un recalcul hors ligne :
1. **Pays traversés** (extra `countryinfo`) : fiches pays et frontières (`countries.js`, `country-rules.js`), péages
   autrichiens (`foreign-tolls.js`), boîtes « France » du carburant (`fuel-stations.js`), règles de vitesse par pays —
   sauf base admins complète (§ 5.1).
2. **Km à péage en plages** (extra `tollways`) : km à péage du guidage et de l'historique, `foreign-tolls.js`.
3. **Desserte locale** (extra `roadaccessrestrictions`) : alertes de `access-local.js`.
4. **Zones évitées au recalcul** (`avoidForReroute` : ZFE, Mes restrictions, tunnels interdits) : format
   `avoid_polygons` et limite des 150 km d'ORS.
5. **Copies `data/*` du nouveau couloir**, jamais précachées et chargées par le réseau : accès conditionnels, ponts,
   axes (repli A/N, écusson `road-geo.js`), points sensibles, poids, DiaLog, vitesses, directions, lieux, voies, hiver.
6. **Aires hors copie** (Overpass) sur le nouveau couloir.
7. **Types de manœuvre ORS** utilisés par les icônes, `lanes.js` (`VALID_TURNS`), `directions.js`, le demi-tour
   (`UTURN_TYPE` de `ban-detour.js`).
8. **Texte des consignes ORS** affiché et dit, et côté d'arrivée tiré de la phrase d'ORS (`arrivalSide`).
9. **Messages d'échec** classés sur les codes ORS (`ors-errors.js`, `rerouteFailed`).
10. Règles d'interdiction (fichiers seulement) : `route-bans.js`, `ban-detour.js`, `lyon-bypass.js`, `hgv-bans.js`,
    `sensitive-points.js`.

## 3. Construire et installer sans PC

### 3.1 APK construit par une Action
- Runner Linux standard d'un **dépôt public : 4 CPU, 16 Go de RAM, 14 Go de SSD, gratuit et illimité** [publié 1,
  relu] ; **6 h** au plus par job [publié 2, relu].
- Image `ubuntu-24.04` : Java 17 par défaut, Android SDK (build-tools 34 à 37), **NDK 27.3 / 29 / 30**, CMake, Gradle
  préinstallés ; `ubuntu-latest` annoncé vers Ubuntu 26.04 : épingler `ubuntu-24.04` [publié 3, agent].
- Pas de compilation NDK de Valhalla à faire : `valhalla-mobile` est publiée sur Maven Central (AAR de 133 Mo) [publié 5,
  relu]. Durée d'un build Capacitor : aucun chiffre publié ; quelques minutes à un quart d'heure [supposé].
- Le code web de l'APK est le même que celui de Pages (`webDir` de Capacitor) [publié 9, agent].

### 3.2 Signature
- Android n'accepte une mise à jour que si elle est signée avec **la même clé** ; clé perdue = plus de mise à jour
  (désinstaller = perdre les données de l'appli) [publié 12, agent].
- Clé dans des **secrets GitHub** : keystore encodé en base64 (48 Ko au plus par secret), mots de passe à part ; le
  masquage des secrets dans les journaux « n'est pas garanti » : ne jamais les afficher ; fichier décodé dans le job,
  effacé à la fin [publié 13, agent].
- **Ce que tu devrais créer toi-même** :
  1. la clé (keystore) : sans PC, par exemple avec `keytool` dans Termux sur la tablette [supposé, non vérifié] ; **pas**
     dans une Action de ce dépôt public : les artefacts sont téléchargeables par tous les lecteurs [publié 13, agent] ;
  2. 4 secrets (`KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`) dans Settings › Secrets and
     variables › Actions, depuis le navigateur de la tablette ;
  3. une copie de sauvegarde de la clé hors de GitHub.

### 3.3 Installation et mises à jour hors Play Store
- APK attaché à une Release ; autorisation « Installer des applis inconnues » donnée par source (navigateur ou
  Obtainium) depuis Android 8 [publié 14, agent].
- **Obtainium** (GPL-3 [publié 15, relu]) suit les Releases GitHub et installe les mises à jour ; appli séparée, sans
  effet de licence sur Gabarit [supposé].
- **Vérification des développeurs Android** : en 2026 seulement Brésil, Indonésie, Singapour, Thaïlande ; **déploiement
  mondial en 2027** ; au 21/12/2026 le sideload n'est pas encore concerné. Ensuite : compte « distribution limitée »
  gratuit (compte Google, validation en 2 étapes, profil de paiement, 50 appareils) ou « advanced flow » sur l'appareil
  (mode développeur, 24 h d'attente) [publié 16, agent]. À décider avant 2027.

### 3.4 Tests
- `node --test` gardé (logique `src/lib` inchangée) ; `ui-check` gardé pour la partie web, les plugins natifs étant
  simulés [supposé].
- Nouveaux : tests JVM du plugin Kotlin (Gradle) ; tests sur **émulateur Android dans une Action** : accélération
  matérielle disponible sur les runners Linux hébergés [publié 4, agent], gratuite en dépôt public [publié 1, relu] ;
  durée non publiée.

## 4. Moteur dans l'appareil

### 4.1 Moteurs comparés

| Moteur | Licence [relu] | Android, hors ligne | Remarques |
|---|---|---|---|
| **Valhalla** | MIT (`COPYING`) [publié 6] | `valhalla-mobile` (Rallista), MIT [publié 5, relu], 0.6.6 du 16/11/2026, versions 0.6.0 à 0.6.6 d'août à novembre 2026 : calcul « entirely against the tiles on the device » (`route`, `trace_route`…) [publié 5, agent] ; le README de Valhalla : « fully functional on … Android » [publié 6, agent] | Fork Rallista (badge Valhalla 3.9.2) ; tunnels ADR non gérés par catégorie (§ 4.2) |
| GraphHopper | Apache 2.0 [publié 7] | Calcul hors ligne sur Android « no longer officially supported » ; dernière démo Android = version 1.0 [publié 7, agent] | Bon profil camion (`hazmat_tunnel` A à E) mais modèle par requête = sans hiérarchie (lent) |
| OSRM | BSD 2 clauses [publié 8] | Aucun build Android documenté [publié 8, agent] | Profil figé au prétraitement : un jeu de données par gabarit [publié 8, agent] |
| OsmAnd | Code GPL-3, interface et icônes CC-BY-NC-ND 4.0 [publié 10] | Appli complète, pas une bibliothèque séparée ; profil camion (hauteur, largeur, longueur, poids, essieu, matières dangereuses A à E) [publié 10, agent] | Doc : moteur natif « performs well for routes under 300 km » (15 s à 4 min) ; au-delà de 7–8 min, poser des étapes [publié 10, agent] |
| Ferrostar (guidage seul) | BSD 3 clauses [publié 11] | Pas de moteur hors ligne intégré ; `CustomRouteProvider` pour en brancher un [publié 11, agent] | Gabarit a déjà son guidage |

**Effet d'une licence GPL** (dépôt public sans fichier LICENSE) : sans licence, le droit d'auteur s'applique par défaut
(GitHub ne donne que le droit de voir et de forker) [publié 17, agent]. Intégrer du code GPL-3 (OsmAnd) dans un APK
publié en Release = distribution : l'ensemble devrait être placé sous GPL-3 et le code source fourni avec le binaire
(GPL-3 §§ 5c et 6) [publié 17, agent ; lecture non juridique] ; l'interface d'OsmAnd (CC-BY-NC-ND) ne serait pas
réutilisable. MIT, BSD, Apache : seulement joindre les avis de copyright (écran des crédits de Réglages) [supposé].

### 4.2 Options camion : Valhalla et GraphHopper face à ce que Gabarit envoie à ORS

| Profil Gabarit | ORS aujourd'hui [prouvé] | Valhalla `truck` [publié 6, agent] | GraphHopper [publié 7, agent] |
|---|---|---|---|
| Hauteur | `restrictions.height` (m) | `height` (m, défaut 4,11) | `max_height` |
| Largeur | `width` | `width` (défaut 2,6) | `max_width` |
| Longueur | `length` | `length` (défaut 21,64) | `max_length` |
| Poids | `weight` (t) | `weight` (t, défaut 21,77) | `max_weight` |
| Charge à l'essieu | `axleload` | `axle_load` (défaut 9,07) + `axle_count` (5) | `max_axle_load` |
| Matières dangereuses | `hazmat: true` | `hazmat` booléen ; **catégories de tunnels ADR non gérées** (« TODO: hazmat really should have subcategories », `hazmat:A`…`E` fondus) | `hazmat` + `hazmat_tunnel` A à E |
| Vitesse max | `maximum_speed` (≥ 80) | `top_speed` (10 à 252, défaut 120) | dans le modèle |
| Péages, ferries | `avoid_features` | `use_tolls`, `use_ferry` (0 à 1 : préférence, pas d'évitement garanti), `exclude_tolls` | `toll` |
| Zones évitées | `avoid_polygons` (150 km) | `exclude_polygons` (défaut de config : 10 000 m de périmètre, 100 sommets ; réglable dans l'appareil) | zones du modèle |
| Plus court | `preference: 'shortest'` | `shortest: true` | — |

Différence importante : **ORS n'applique que les valeurs envoyées ; Valhalla applique ses valeurs par défaut** si un
champ du profil est vide [prouvé pour ORS, `buildRestrictions` ; publié 6 pour Valhalla].

### 4.3 Sortie : ce que Gabarit lit d'ORS et ce que donne Valhalla
- Gabarit lit d'ORS [prouvé] : distance, durée, tracé, emprise, étapes (consigne française, type 0–13, nom « nom, ref »,
  numéro de sortie de rond-point, indices), alertes, `way_points` et tronçons, extras `tollways`, `countryinfo`,
  `roadaccessrestrictions`, `waycategory`, `waytype`, plusieurs itinéraires.
- Valhalla donne [publié 6] : manœuvres (types 0 à 43), consigne + 3 textes verbaux, `street_names`, panneau de sortie
  (`exit_number`, `exit_branch`, `exit_toward`, `exit_name`), `roundabout_exit_count`, `toll` par manœuvre, `lanes`
  (`turn_lanes`), `has_toll` / `has_highway` / `has_ferry`, `admins` et `admin_crossings` (option `admin_crossings`),
  `alternates` (2 points seulement, 2 par défaut), points `break` / `through` / `via`, tracé polyline 6 décimales ;
  langues `fr-FR`, `es-ES`, `ca-ES`. En format `osrm` : `ref` séparé du nom, `bannerInstructions`, `voiceInstructions`.

### 4.4 Champs du modèle interne remplis par Valhalla — trajet de 19 km, profil 44 t, `fr-FR` [mesuré]

| Champ du modèle (`parseFeature`) ou lu par le guidage | Valhalla | Détail |
|---|---|---|
| `distance`, `duration` | rempli | `summary.length`, `summary.time` (19,2 km, 17,5 min) |
| `coordinates`, `bbox` | rempli | tracé par tronçon (polyline à décoder), emprise dans `summary` |
| Consigne en français (`instruction`) | rempli, 19 / 19 | + textes verbaux (`verbal_pre_transition_instruction` 19 / 19) ; défauts vus : « prenez la 1er sortie », directions des panneaux en néerlandais (langue locale) |
| Type de manœuvre (`type`) | rempli, autre codage | 10 types Valhalla différents sur ce trajet (2, 6, 10, 15, 20, 21, 23, 24, 26, 27) : traduction vers 0–13 nécessaire |
| Nom de rue (`name`) | rempli, 18 / 19 | format natif : noms et numéros mêlés (« A12, E 25, E 30 ») |
| Numéro de route | rempli en format `osrm` | `ref` séparé sur 7 étapes sur 19 (« N228 », « A12; E 25; E 30 ») |
| Numéro de sortie de rond-point (`exitNumber`) | rempli | « prenez la 2e sortie » ; **faux avec une base admins vide** (§ 5.1) |
| Sortie d'autoroute (numéro, direction) | rempli, 5 manœuvres | « Prenez la sortie 15 … dans A12 vers Utrecht » (ORS ne le donne pas : Gabarit le lit dans `data/directions-osm/`, 11b) |
| Voies (`lanes`) | rempli sur plusieurs manœuvres | flèches, voies valides / actives (Gabarit le lit dans `data/voies-osm/`, 11d) |
| Péages (`tollDistance`, `tollRanges`) | non mesurable ici | `has_toll` = faux (aucun péage dans la zone) ; drapeau `toll` par manœuvre [publié 6], pas de plages d'indices |
| Pays (`countries`) | absent | `admins` / `admin_crossings` absents malgré `admin_crossings: true` : base admins vide |
| Desserte (`local`) | absent | aucun équivalent dans la sortie |
| Classe A/N (`roadExtras`) | absent | seulement `has_highway` global → « part inconnue » |
| Tronçons (`legs`, `wayPoints`) | rempli | point du milieu `break` → 2 tronçons ; `through` ou `via` → 1 tronçon |
| Autres itinéraires | rempli avec 2 points | 2 alternatives avec 2 points, 0 avec 3 points |
| Alertes (`warnings`) | partiel | `has_time_restrictions` seulement |
| Erreur hors réseau couvert | autre format | « No suitable edges near location » (≠ codes 2009 / 2010) |

## 5. Données

### 5.1 Mesure sur l'extrait de test (Utrecht) [mesuré]

| Étape | Résultat |
|---|---|
| Extrait | 11,79 Mo ; 1 155 789 nœuds, 179 208 voies dont 23 110 routes ; relations de limites niveaux 4, 6, 8, 10 (aucune de niveau 2) |
| Tuiles sans admins | **7,16 Mo** (3 fichiers, niveaux 0, 1, 2), 1,8 s, 179 Mo de RAM au plus ; archive `.tar` 7,18 Mo |
| Admins (`valhalla_build_admins`, fourni par le paquet) | 0,7 s, 548 Mo de RAM ; `admins.sqlite` de 7,0 Mo mais **0 zone** : les relations de limites sont coupées par l'extrait |
| Tuiles avec cette base admins | 7,16 Mo (identiques à l'octet près), 1,7 s |
| Rapport tuiles / extrait | 0,61 |

**Admins (ajout b)** : l'outil les construit, mais il faut des frontières **complètes** ; la doc de Valhalla demande de
les construire sur la planète, sinon des zones se perdent quand l'extrait ne couvre pas toute la relation [publié 18,
agent]. Effets **mesurés** ici :
- base admins **vide** : tout le réseau est traité en **conduite à gauche** (`driving_side: left`) → nombre de sorties
  faux aux ronds-points (« 2e sortie » au lieu de « 3ème », « 1er » au lieu de « 2e ») et côté de sortie changé ;
- **sans** base (`use_admin_db: false`) : conduite à droite partout (juste en France, Espagne et pays voisins) mais
  aucun pays ni passage de frontière.

Effet sur la taille : inconnu (aucun chiffre publié pour `admins.sqlite` ; la base vide pèse 7 Mo de structure). Effet
sur le calcul : sans admins, ni pays (§ 2.1, point 1), ni accès par défaut par pays (table `admin_access` du code :
trunk, track, footway…, avec des entrées France et Espagne) [publié 18, agent].

### 5.2 Extrapolation (ajout d) — fourchette

Méthode [supposé] : taille des tuiles = taille de l'extrait `.pbf` × rapport, rapport entre **0,61** [mesuré, ville
dense, beaucoup de bâtiments : bas de fourchette] et **1,0** (Allemagne : tuiles « à peu près de la même taille » que
l'extrait de ~5 Go [publié 19, agent] ; Europe : 31,4 Go de tuiles pour ~33 Go d'extrait, rapport ≈ 0,95 [publié 20,
agent]). Sans admins ; admins en plus, taille inconnue.

Tailles des extraits : France **4 886 Mo** [prouvé : journal de l'Action « Audit OSM » du 27/11/2026,
`docs/audit-osm-axes.md`] ; les autres d'après la page Geofabrik [publié, non relu : site coupé depuis le conteneur] :
Espagne 1,4 Go, Portugal 0,41, Andorre 0,003, Belgique 0,665, Luxembourg 0,046, Suisse 0,525, Italie 2,1,
Allemagne 4,5, Europe ~33 Go.

| Zone | Extrait | Tuiles estimées |
|---|---|---|
| France | 4,89 Go | **3,0 à 4,9 Go** |
| Espagne | 1,4 Go | **0,85 à 1,4 Go** |
| France + Espagne | 6,29 Go | **3,8 à 6,3 Go** |
| France + Espagne + Portugal + Andorre | 6,70 Go | **4,1 à 6,7 Go** |
| France + Espagne + tous les voisins (PT, AD, BE, LU, CH, IT, DE) | 14,5 Go | **8,9 à 14,5 Go** |

Comparaison à un chiffre publié : Europe entière = 31,4 Go de tuiles (2024) [publié 20, agent] ; la dernière zone fait
44 % de l'extrait Europe, soit ≈ 13,8 Go par simple proportion : **dans la fourchette, en haut**. Une seule mesure, sur
une ville : la France, très chargée en bâtiments (cadastre), est sans doute plutôt en bas ou au milieu [supposé].

### 5.3 Construction mensuelle dans une Action (aucune lancée)
- Prouvé dans ce dépôt : l'Action « Audit OSM » télécharge l'extrait France sur un runner gratuit (4 886 Mo en 506 s)
  [prouvé, `docs/audit-osm-axes.md`].
- RAM : une construction Europe a été tuée à 16 Go et a réussi avec 24 Go + 8 Go d'échange (mars 2026) [publié 22,
  agent] ; la France ≈ 15 % de l'Europe : sans doute sous 16 Go [supposé].
- Durée : planète ≈ 15 h sur 4 cœurs et 16 Go [publié 18, agent] ; ici 6,5 Mo d'extrait par seconde [mesuré], soit
  ~13 min pour la France si c'était linéaire ; plutôt 15 min à 2 h [supposé] : sous les 6 h.
- **Disque, limite principale** : extrait 4,9 Go + tuiles 3 à 4,9 Go + fichiers intermédiaires de construction
  (plusieurs fois l'extrait [supposé]) face à 14 Go de SSD ; libérer de la place en supprimant des outils préinstallés
  est courant mais non mesuré ici [supposé]. France + Espagne : plus juste encore ; France + Espagne + tous les voisins
  (14,5 Go d'extrait) : ne tient pas [supposé]. Construire pays par pays donne des tuiles qui ne se raccordent pas aux
  frontières [supposé].
- Admins complets : planète nécessaire selon la doc, hors de portée d'un runner gratuit [supposé] ; piste non vérifiée :
  un `.pbf` réduit aux seules relations de frontière des pays utiles [supposé, à essayer].

### 5.4 Distribution et téléchargement
- **GitHub Pages** : site publié ≤ 1 Go, fichier ≤ 100 Mio dans le dépôt, bande passante 100 Go / mois (souple),
  déploiement ≤ 10 min [publié 23 et 24, relu] → inadapté aux tuiles.
- **Releases** : 1 000 fichiers au plus par release, **chacun < 2 Gio**, **aucune limite de taille totale ni de bande
  passante** [publié 25, relu] → France en 2 ou 3 morceaux.
- **CORS** : aucun en-tête `Access-Control-Allow-Origin` sur la redirection `github.com/…/releases/download/…` ni sur le
  fichier (`release-assets.githubusercontent.com`) ; requête par plages acceptée (206) [mesuré] → une PWA ne peut pas
  télécharger ces fichiers ; une appli native oui, avec reprise : `DownloadManager` reprend après une coupure ou un
  redémarrage [publié 26, agent].
- Sur la tablette : Wi-Fi ; tuiles France + Espagne 3,8 à 6,3 Go, et pendant une mise à jour l'ancienne et la nouvelle
  copie : prévoir 10 à 15 Go libres [supposé].

### 5.5 Carte hors ligne (option « ORS + carte hors ligne »)
- PMTiles : planète Protomaps ≈ 120 Go (zooms 0 à 15), chaque zoom en plus ≈ × 2, extraction d'une zone et d'un zoom
  maximal possible ; OpenFreeMap : planète 90 Go [publié 27, agent]. Taille France / Espagne : aucun chiffre publié.
- MapLibre Native Android lit PMTiles (11.8.0 et plus) et MBTiles [publié 28, agent] ; MapLibre GL JS lit PMTiles par
  le protocole `pmtiles://`, y compris un fichier local choisi (`FileSource`) [publié 27, agent].
- Règle actuelle : le service worker ne met **jamais** les tuiles en cache → une carte hors ligne demande ton accord.

## 6. Recherche d'adresse — France et Espagne (ajout f)

| Solution | France | Espagne | Taille, effort |
|---|---|---|---|
| Rester en ligne (Pelias d'ORS, aujourd'hui) | oui | oui | 0 ; hors ligne restent Mes lieux, recherches récentes, coordonnées saisies [prouvé] |
| Index complet hors ligne | BAN : ~26 millions d'adresses, `adresses-france.csv.gz` 949 Mo, Licence Ouverte 2.0 [publié 29, agent ; taille non relue] | **La BAN ne couvre pas l'Espagne.** CartoCiudad (IGN / CNIG), CC BY 4.0, 52 paquets régionaux GeoPackage, même source que OpenAddresses Espagne [publié 30, agent] ; taille non trouvée ; Pays basque et Navarre fournissent leurs données à CartoCiudad [publié, non relu] ; Catastro INSPIRE : tout sauf Pays basque et Navarre [publié, non relu] ; adresses OSM : couverture inconnue [publié, non relu] | Plusieurs Go sur la tablette et un moteur à écrire [supposé] ; Photon : 95 Go et 64 Go de RAM pour la planète [publié 31, agent] → trop lourd |
| **Mélange** | Pelias en ligne + hors ligne : communes et lieux-dits (BAN lieux-dits 8 Mo [publié 29, non relu]) | Pelias en ligne + hors ligne : villes GeoNames (cities500 ≈ 185 000 lieux, CC BY 4.0 [publié, non relu]) | Quelques Mo, 1 à 2 PR [supposé] |

## 7. Performance sur une tablette Android (700 km)
- **Mesuré dans le conteneur** (x86, 4 cœurs, pas une tablette) : 19 km en **8 à 13 ms** à chaud, **61 à 67 ms** au
  premier calcul (chargement des tuiles), 80 Mo de mémoire pour tout le processus.
- Publié : « 500 km is working quite fine on mobile », téléphone de 2017, sans mesure [publié 20, agent] ; un projet
  tiers en WebAssembly annonce 739 km en ~75 ms sur un matériel non dit [publié 21, agent] ; GraphHopper (preuve de
  concept) 300 km en 2 s sur un téléphone de 2017, plantages au-delà [publié 7, agent] ; OsmAnd < 300 km : 15 s à 4 min
  [publié 10, agent].
- **Supposé** pour 700 km en camion sur une tablette moyenne : de l'ordre de la seconde à quelques dizaines de
  secondes, quelques centaines de Mo de mémoire. Aucun chiffre publié fiable : à mesurer sur la tablette (phase 5).

## 8. Ce qui serait perdu ou à refaire

| Élément | a | b | c |
|---|---|---|---|
| Tests Node (1001) | gardés | perdus (logique réécrite) | gardés |
| Fixtures ORS réelles (2) et écrites (36) | gardées, moins représentatives | perdues | gardées |
| `ui-check` (Chromium) | gardé pour le web, plugins simulés ; + tests Android | perdu | idem a |
| Partage par lien `#`, GPX, signalements `.txt` | lien ouvert dans le navigateur (lien d'appli : fichier `assetlinks.json` à la racine de `timgo211.github.io`, autre dépôt [supposé]) ; partage Android par plugin [supposé] | à refaire | idem a |
| PWA sur le téléphone | gardée (même code sur Pages) | deuxième appli à maintenir | gardée |
| Fonctions liées aux extras ORS (Recommandé A/N, desserte, pays, diagnostic 2009) | à refaire | à refaire | gardées en ligne |

## 9. Navigation en arrière-plan (écran verrouillé)
- **PWA (aujourd'hui)** : la géolocalisation n'est livrée qu'aux documents visibles ; sinon les positions sont
  « silently dropped » [publié 32, agent] → écran verrouillé = plus de positions. Gabarit garde l'écran allumé
  (`src/ui/wake-lock.js`) [prouvé].
- **a et c (Capacitor)** : plugin `@capacitor-community/background-geolocation` (MIT, 2.0.1 du 20/12/2026 [publié 33, relu]) :
  service de premier plan de type `location` avec notification permanente, sans permission de localisation en
  arrière-plan ; à démarrer quand l'appli est visible ; réglage `useLegacyBridge`, sinon les positions s'arrêtent après
  5 min [publié 9 et 33, agent]. La logique JS (`updateNavigation`) tourne dans la WebView en arrière-plan : risque de
  bridage [supposé]. Voix par le plugin natif `@capacitor-community/text-to-speech` (MIT, 9.0.0 [publié 33, relu]).
- **b (natif)** : service de premier plan, tout en Kotlin : le plus fiable [supposé].

## 10. Recommandation

Classement :
1. **c — Hybride** (Capacitor + `valhalla-mobile` pour le seul recalcul sans réseau), par phases, avec arrêt possible
   après chaque phase. Gain dès la phase 3 : GPS écran verrouillé.
2. **ORS + carte hors ligne seulement** : fond de carte sans réseau, aucun recalcul ; touche la règle « jamais de tuiles
   en cache » ; en PWA, fichier à choisir à la main, faute d'hébergement possible [supposé].
3. **Ne rien faire** : l'itinéraire déjà calculé reste en mémoire (mémoire v53) et le guidage ne refait une requête
   qu'au recalcul [supposé, d'après le code] ; sans réseau : ni recalcul ni fond de carte.
4. **a — Valhalla moteur principal** : plus d'effort que c et perte des extras ORS.
5. **b — Réécriture native** : effort hors de portée, perte des tests.

Phases pour c (une PR par phase) :

| Phase | Contenu | Ton accord |
|---|---|---|
| 1 | Action « APK » : enveloppe Capacitor de la PWA, APK non signé en artefact, rien d'autre | Action ; dérogation à « sans build, sans dépendance npm » (Capacitor, Gradle) |
| 2 | Signature, Release, guide d'installation (Obtainium) | Clé et 4 secrets **créés par toi** |
| 3 | GPS écran verrouillé + voix native, branchés sur `updateNavigation` | Permissions Android (localisation, notification) |
| 4 | Action « Tuiles Valhalla » mensuelle (France, puis Espagne), publication en Release, journal taille / mémoire / durée ; échec sur le runner = arrêt de l'étude | **Moteur (accord écrit)**, Action |
| 5 | Plugin Kotlin `valhalla-mobile` + adaptateur « Valhalla → modèle interne » dans `src/lib/` avec ses tests ; mesure 700 km sur la tablette | **Moteur (accord écrit)** ; fin de la règle « ORS seul moteur » |
| 6 | Téléchargement des tuiles dans l'appli (Wi-Fi, reprise, espace libre), choix des pays | — |
| 7 | Recalcul hors ligne seulement sans réseau, message « calcul hors ligne » et vérifications absentes (§ 2.1) | Règles du recalcul hors ligne |
| 8 (option) | Adresse hors ligne : communes, lieux-dits, villes | — |
| 9 (option) | Carte hors ligne (PMTiles) | Règle « jamais de tuiles en cache » |

Aucun compte à créer aujourd'hui ; compte Google « distribution limitée » ou « advanced flow » à décider avant le
déploiement mondial de 2027 (§ 3.3).

## 11. Sources (lues le 21/12/2026)

1. Runners pour dépôts publics (4 CPU, 16 Go, 14 Go, gratuit) — https://raw.githubusercontent.com/github/docs/main/data/reusables/actions/supported-github-runners.md et …/content/billing/concepts/product-billing/github-actions.md (relu).
2. Limites d'Actions (job 6 h) — https://raw.githubusercontent.com/github/docs/main/content/actions/reference/limits.md (relu).
3. Image runner ubuntu-24.04 (SDK, NDK, Java) — https://raw.githubusercontent.com/actions/runner-images/main/images/ubuntu/Ubuntu2404-Readme.md (agent).
4. Accélération matérielle Android sur runners — https://raw.githubusercontent.com/github/docs/main/content/actions/reference/runners/github-hosted-runners.md ; https://raw.githubusercontent.com/ReactiveCircus/android-emulator-runner/main/README.md (agent).
5. valhalla-mobile — https://raw.githubusercontent.com/Rallista/valhalla-mobile/main/README.md (agent), …/main/LICENSE.md (relu), https://repo1.maven.org/maven2/io/github/rallista/valhalla-mobile/ (relu : 0.6.6, 16/11/2026, AAR 133 087 041 o).
6. Valhalla — https://raw.githubusercontent.com/valhalla/valhalla/master/COPYING (relu), …/README.md (relu : pyvalhalla), …/src/bindings/python/README.md (relu : exécutables du paquet), …/docs/docs/api/route/api-reference.md (relu : `turn_lanes`, `admin_crossings`, `alternates`, `language`), …/src/sif/truckcost.cc et …/lua/graph.lua (agent : options camion, hazmat).
7. GraphHopper — https://raw.githubusercontent.com/graphhopper/graphhopper/master/LICENSE.txt (relu), …/docs/core/custom-models.md, …/1.0/docs/android/index.md, https://raw.githubusercontent.com/karussell/graphhopper-native-app/master/Readme.md (agent), https://repo1.maven.org/maven2/com/graphhopper/graphhopper-core/maven-metadata.xml (relu : 12.0-pre2).
8. OSRM — https://raw.githubusercontent.com/Project-OSRM/osrm-backend/master/LICENSE.TXT (relu : 2 clauses), …/docs/profiles.md (agent).
9. Capacitor — https://raw.githubusercontent.com/ionic-team/capacitor/main/LICENSE (relu), https://registry.npmjs.org/@capacitor/core (relu : 9.2.0, MIT), https://raw.githubusercontent.com/ionic-team/capacitor-docs/main/docs/main/ (agent : `webDir`, plugins locaux).
10. OsmAnd — https://raw.githubusercontent.com/osmandapp/OsmAnd/master/LICENSE (relu), https://raw.githubusercontent.com/osmandapp/web/main/main/docs/user/troubleshooting/navigation.md et …/guidance/vehicle-parameters.md (agent).
11. Ferrostar — https://raw.githubusercontent.com/stadiamaps/ferrostar/main/LICENSE.txt (relu : 3 clauses), …/guide/src/route-providers.md (agent), https://repo1.maven.org/maven2/com/stadiamaps/ferrostar/core/maven-metadata.xml (relu : 0.61.0).
12. Signature Android — https://developer.android.com/studio/publish/app-signing (agent).
13. Secrets et artefacts GitHub — https://raw.githubusercontent.com/github/docs/main/content/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets.md, …/content/actions/reference/security/secrets.md, …/content/actions/how-tos/manage-workflow-runs/download-workflow-artifacts.md (agent).
14. Installation hors Play Store — https://developer.android.com/distribute/marketing-tools/alternative-distribution (agent).
15. Obtainium — https://raw.githubusercontent.com/ImranR98/Obtainium/main/LICENSE.txt (relu), …/README.md (agent).
16. Vérification des développeurs Android — https://developer.android.com/developer-verification , …/guides/faq , …/guides/limited-distribution (agent).
17. Licences et dépôt sans licence — https://raw.githubusercontent.com/github/choosealicense.com/gh-pages/no-permission.md , …/_licenses/gpl-3.0.txt , https://raw.githubusercontent.com/github/docs/main/content/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository.md (agent).
18. Construction Valhalla, admins — https://raw.githubusercontent.com/valhalla/valhalla/master/docs/docs/contributing/architecture/mjolnir/index.md , …/src/mjolnir/adminbuilder.cc , …/valhalla/mjolnir/adminconstants.h (agent).
19. Tuiles Allemagne ≈ taille de l'extrait (17/05/2024) — https://github.com/valhalla/valhalla/issues/4736 (agent).
20. Tuiles Europe 31,4 Go ; « 500 km … on mobile » (01/11/2024) — https://github.com/valhalla/valhalla/discussions/4509 (agent).
21. Projet tiers Valhalla en WebAssembly (739 km) — https://github.com/IamCoder18/canopy-nav/releases/tag/v1.2.0 (agent).
22. Construction Europe, mémoire (mars 2026) — https://github.com/valhalla/valhalla/issues/5910 (agent).
23. Limites de GitHub Pages — https://raw.githubusercontent.com/github/docs/main/content/pages/getting-started-with-github-pages/github-pages-limits.md (relu).
24. Gros fichiers dans un dépôt (100 Mio) — https://raw.githubusercontent.com/github/docs/main/data/variables/large_files.yml et …/content/repositories/working-with-files/managing-large-files/about-large-files-on-github.md (relu).
25. Releases (2 Gio par fichier, 1 000 fichiers, aucune limite totale) — https://raw.githubusercontent.com/github/docs/main/content/repositories/releasing-projects-on-github/about-releases.md et …/data/variables/releases.yml (relu).
26. DownloadManager — https://developer.android.com/reference/android/app/DownloadManager (agent).
27. PMTiles, Protomaps, OpenFreeMap — https://raw.githubusercontent.com/protomaps/docs/main/basemaps/downloads.md , …/pmtiles/maplibre.md , https://raw.githubusercontent.com/hyperknot/openfreemap/main/README.md (agent).
28. MapLibre Native — https://raw.githubusercontent.com/maplibre/maplibre-native/main/LICENSE.md (relu : BSD 2 clauses), …/platform/android/CHANGELOG.md (agent).
29. BAN — https://www.data.gouv.fr/api/1/datasets/base-adresse-nationale/ (agent : licence) ; tailles des fichiers : adresse.data.gouv.fr (non relu, site coupé).
30. CartoCiudad dans OpenAddresses — https://raw.githubusercontent.com/openaddresses/openaddresses/master/sources/es/countrywide.json (agent).
31. Photon — https://raw.githubusercontent.com/komoot/photon/master/README.md (agent).
32. Géolocalisation W3C (documents visibles seulement) — https://raw.githubusercontent.com/w3c/geolocation/main/index.html (agent).
33. Plugin background-geolocation — https://registry.npmjs.org/@capacitor-community/background-geolocation (relu : 2.0.1, MIT ; README par l'agent) ; text-to-speech — https://registry.npmjs.org/@capacitor-community/text-to-speech (relu : 9.0.0, MIT).
34. pyvalhalla — https://pypi.org/pypi/pyvalhalla/json (relu : 3.9.3 du 17/11/2026, MIT, auteurs Nils Nolde et Kevin Kreiser, liens vers github.com/valhalla/valhalla).

## Annexe — protocole de la mesure

- Machine : conteneur Linux x86-64, 4 cœurs, 15 Gio de RAM, Python 3.13 ; tout dans un dossier temporaire hors du
  dépôt, **effacé après la mesure** ; rien d'ajouté au dépôt.
- Vérification (a) avant installation : fiche PyPI de `pyvalhalla` (source 34) → liens « Homepage », « Repository »,
  « Issues », « Changelog » vers `github.com/valhalla/valhalla` ; le README de Valhalla cite le paquet (« We publish our
  … Python bindings to PyPI with pyvalhalla ») [relu]. Installé : `pyvalhalla==3.9.3` dans un environnement virtuel ;
  exécutables fournis : `valhalla_build_tiles`, `valhalla_build_admins`, `valhalla_service`, etc. ; pas de
  `valhalla_build_timezones`.
- Extrait : Geofabrik puis Overpass coupés par le proxy du conteneur (6 essais au total, « tunnel closed mid
  exchange ») → `test/data/utrecht_netherlands.osm.pbf` du dépôt Valhalla (raw.githubusercontent.com).
- Commandes : `valhalla_build_config` (dossier de tuiles, base admins, 4 fils) ; `valhalla_build_tiles` sans admins
  (`use_admin_db: false`) puis avec ; `valhalla_build_admins` ; `valhalla_build_extract` ; durée et mémoire maximale par
  `getrusage` des processus enfants.
- Calcul : liaison Python `valhalla.Actor`, `costing: truck`, 44 t, 4,0 m, 2,55 m, 16,5 m, 11,5 t à l'essieu,
  5 essieux, 90 km/h, `language: fr-FR`, `turn_lanes`, `admin_crossings`, `alternates: 2` ; de (52,06 ; 5,04) à
  (52,13 ; 5,15) ; 5 essais ; puis format `osrm` ; puis point du milieu `break` / `through` / `via`, hauteur 4,6 m,
  `hazmat`. Aucune réponse brute recopiée ici.
