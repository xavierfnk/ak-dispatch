# Planificateur de répartition des patientes

[English](../README.md) | **Français**

**Patient Dispatch Planner** est une application web locale. Elle aide les coordinatrices de maternité à préparer des propositions de répartition des patientes entre les équipes de sages-femmes. Vous saisissez les nouvelles patientes non assignées avec leur date prévue d’accouchement, vérifiez la proposition, puis validez les attributions localement. Une personne doit vérifier chaque proposition ; l’application ne décide pas de l’affectation finale seule.

L’application utilise React et TypeScript. Elle s’exécute entièrement dans le navigateur. Le module de calcul valide les informations, demande les temps de trajet et exécute l’optimiseur d’affectation dans la page. La seule requête réseau pendant la planification est adressée à l’API Google Routes, après un calcul explicite.

## Fonctionnement

- **Configuration** : configurez les équipes, leurs membres et lieux, ainsi que les capacités mensuelles minimale et maximale par défaut (`minPatients` / `maxPatients`). Vous pouvez aussi saisir l’adresse de la maison de naissance : les détails du résultat de chaque patiente affichent alors une seule fois le trajet le plus rapide à vélo ou en transports en commun depuis la maison de naissance vers son domicile. Ce temps est indicatif et n’influence pas la répartition ; un trajet indisponible ne bloque pas les affectations. Ces trajets ajoutent deux trajets élémentaires par patiente à la limite de calcul et à l’utilisation de l’API.
- **Répartir (vue principale)** : saisissez les nouvelles patientes non assignées avec leur date prévue d’accouchement (`YYYY-MM-DD`, individuelle ou groupée), leur parité, leur éligibilité PEC 100 % et leur adresse. Des réglages facultatifs par mois permettent d’activer ou désactiver des équipes, d’exclure des membres ou d’ajuster `minPatients`/`maxPatients` pour la session en cours sans modifier Configuration. Préparez une proposition, vérifiez ou ajustez manuellement les équipes, puis validez pour enregistrer `assignedTeamId` localement.
- **Calendrier (vue secondaire)** : consultez la charge annuelle et mensuelle des équipes, et ajoutez, assignez, réassignez, désassignez ou supprimez manuellement des patientes. Désassigner une patiente la renvoie dans **Répartir**.
- **Calcul des trajets** : lorsque vous lancez un calcul, l’application transmet à l’API Google Routes uniquement les lieux des nouvelles patientes à répartir, des membres actifs des équipes et de la maison de naissance si configurée. Elle utilise le mode préféré de chaque membre (vélo, transports en commun ou voiture) : les trajets à vélo utilisent Compute Routes, et les trajets en voiture ou en transports en commun utilisent Compute Route Matrix. Elle ne transmet pas les noms, identifiants, dates d’accouchement, charges existantes, parité, capacités ou affectations à Google.
- **Optimiseur** : applique le plafond mensuel `maxPatients` de façon stricte (`charge existante + nouvelles <= maxPatients`) et priorise les équipes sous `minPatients` pour le mois concerné. Il équilibre la charge cumulée sur l’année cible, la parité et la PEC 100 % entre les équipes (écart d’au plus une patiente PEC 100 %, ou affectation vers les équipes les moins chargées si des saisies manuelles ont déjà créé un écart supérieur), en tenant compte des temps de trajet du mode préféré de chaque membre. Les ajustements manuels respectent ces règles.
- **Stockage et sauvegardes** : l’application conserve les équipes, les patientes (dates d’accouchement et affectations validées comprises) et les réglages dans IndexedDB du navigateur. Les exports JSON utilisent le schéma v2 et les anciennes sauvegardes v1 (par cohortes) sont converties automatiquement à l’import. La clé API Google reste dans `localStorage` et n’est pas incluse dans les exports ; les résultats Google restent uniquement en mémoire.

L’application publiée n’a ni serveur applicatif, ni base de données cloud, ni outil d’analyse ou de télémétrie. Le calcul des trajets est une exception au traitement local. Google reçoit les lieux et les métadonnées de la requête selon les conditions du projet associé à la clé. L’application conserve les résultats Google en mémoire, mais pas dans la base locale ; ils disparaissent au rechargement de la page. L’application ne chiffre pas le stockage local. Toute personne ayant accès au profil du navigateur peut lire la clé API : restreignez-la à l’API Routes et à l’origine de l’application dans Google Cloud.

**Utilisez des données fictives jusqu’à validation par les responsables de la protection des données et les équipes juridiques de votre organisation, ainsi qu’à vérification des conditions Google Maps Platform.** Voir la [documentation sur le traitement des données](traitement-des-donnees.md).

## Utilisation

L’application est un site statique. Ouvrez l’URL déployée, ou compilez `web/dist` et servez-le depuis n’importe quel hébergement statique. Si GitHub Pages est activé pour ce dépôt avec la source **GitHub Actions**, le workflow de déploiement publie l’application à chaque envoi sur `main`.

## Développement

Prérequis : Node.js 22 et, facultativement, Task. Installez les dépendances avec `cd web && npm ci`.

- `task dev` : lance Vite avec rechargement de l’interface.
- `task test` : lance les tests de l’interface et du calcul.
- `task build` : vérifie les types et compile le site statique dans `web/dist`.
- `task check` : tests et compilation de production.

Sans Task, lancez `cd web && npm run dev`, `npm test` ou `npm run build`. Le code de l’interface et du calcul se trouve dans `web/` ; l’optimiseur est dans `web/src/dispatch/`.

## Clé API Google Routes

Chaque utilisateur fournit sa propre clé Google Maps Platform dans **Configuration**. Activez l’API Routes et restreignez la clé à cette API et à l’origine déployée (en-tête HTTP referrer). Définissez des quotas et des alertes de facturation. Le navigateur conserve la clé dans le stockage local ; elle n’est ni dans IndexedDB ni dans les exports. Ne placez pas de clé personnelle dans le code source ou dans un dépôt public. Voir le guide pas à pas : [Créer une clé API Google Maps](cle-api-google.md).

## Déploiement

`web/dist` est un ensemble statique. Le workflow GitHub Actions fourni compile l’interface et déploie le résultat sur GitHub Pages. Tout hébergement statique convient.
