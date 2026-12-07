# Créer une clé API Google Maps pour l’application

Ce guide crée une clé API Google Maps pour l’application. Comptez 15 à 20 minutes. Il vous faut un compte Google, un moyen de paiement et l’adresse de l’application.

> **À lire d’abord**
>
> - Créez **votre propre clé**. Ne partagez pas celle d’un collègue.
> - Une clé est un secret : ne la publiez pas et masquez-la sur les captures d’écran.
> - L’application n’envoie des données à Google que lorsque vous lancez un calcul de trajets. Le reste reste dans votre navigateur.
> - Utilisez des **données fictives** tant que votre organisation n’a pas validé l’usage réel (voir [Traitement et stockage des données](traitement-des-donnees.md)).

## 1. Créer un projet

1. Ouvrez <https://console.cloud.google.com> et connectez-vous.
2. En haut, cliquez sur le sélecteur de projet, puis sur **Nouveau projet**.
3. Nommez-le `planificateur-repartition` et cliquez sur **Créer**.
4. Sélectionnez ce projet : son nom apparaît alors en haut de la page.

## 2. Activer la facturation

1. Menu de gauche → **Facturation**.
2. **Associer un compte de facturation** (ou en créer un) et remplissez le formulaire.

Google exige un moyen de paiement, même si vous restez dans le quota gratuit. Sans facturation, l’API refuse les requêtes.

## 3. Activer l’API Routes

1. **API et services** → **Bibliothèque**.
2. Cherchez **Routes API**, ouvrez-la et cliquez sur **Activer**.

> ⚠️ Choisissez bien « Routes API ». « Directions API », « Distance Matrix API » et « Maps JavaScript API » ne conviennent pas.

## 4. Créer et restreindre la clé

1. **API et services** → **Identifiants** → **Créer des identifiants** → **Clé API**.
2. Copiez la clé, puis ouvrez ses réglages.
3. Section **Restrictions relatives aux applications** → **Sites Web** → **Ajouter** → `https://xavierfnk.github.io/ak-dispatch/*`
4. Section **Restrictions relatives aux API** → **Restreindre la clé** → cochez uniquement **Routes API** → **Enregistrer**.

Une adresse mal orthographiée bloque l’application. Et sans restrictions, n’importe qui peut utiliser la clé et générer des frais.

## 5. Plafonner les coûts

- **API Routes** → **Quotas** : limitez les requêtes par jour (quelques centaines suffisent).
- **Facturation** → **Budgets et alertes** : créez un budget (5 € par exemple) avec des alertes à 50 %, 90 % et 100 %.

Une alerte prévient mais ne coupe pas la facturation. Le quota est le vrai garde-fou.

## 6. Combien de calculs sont gratuits ?

Google offre **10 000 éléments gratuits par mois**, puis facture environ **5 $ US par 1 000 éléments** (tarifs de décembre 2026, à vérifier sur la [page officielle](https://mapsplatform.google.com/pricing/)).

Un « élément » est un trajet entre deux adresses. L’application en demande **deux par trajet** (vélo et transports en commun), donc :

`éléments ≈ 2 × patientes × (sages-femmes + 1 si une maison de naissance est configurée)`

| Calcul | Éléments | Calculs gratuits par mois |
| --- | --- | --- |
| 1 sage-femme, 10 patientes | 20 | 500 |
| 6 sages-femmes, 20 patientes, maison de naissance | 280 | 35 |

L’application refuse plus de 625 éléments par calcul : un calcul maximal consomme donc environ 625 éléments, soit **16 calculs** par mois. Chaque nouveau calcul rappelle Google, même sans changement.

## 7. Saisir la clé dans l’application

1. Ouvrez l’application à l’adresse autorisée.
2. Section **Configuration**, collez la clé, puis cliquez sur **Enregistrer la clé**.

La clé reste dans ce navigateur. Sur un autre poste, il faut la saisir à nouveau.

## 8. Tester

Saisissez quelques données fictives (une équipe, deux ou trois patientes) et lancez un calcul. Si les temps de trajet s’affichent, la clé fonctionne.

## Si cela ne fonctionne pas

| Message | Que faire |
| --- | --- |
| « Ajoutez votre clé Google Maps… » | Collez la clé dans **Configuration**. |
| « Google Routes a refusé la requête… » | Vérifiez la facturation (étape 2), l’API Routes (étape 3) et les restrictions (étape 4). |
| `API_KEY_INVALID` | Copiez de nouveau la clé, sans espace. |
| `SERVICE_DISABLED` | Activez l’API Routes (étape 3). |
| `API_KEY_HTTP_REFERRER_BLOCKED` | L’adresse du site ne correspond pas à celle de l’étape 4. |
| `PERMISSION_DENIED` / `REQUEST_DENIED` | Facturation absente ou mauvaise API autorisée. |
| `RESOURCE_EXHAUSTED` | Quota atteint : attendez ou augmentez-le. |
| Le calcul échoue sur un autre poste | Chaque navigateur a sa propre clé : saisissez-la. |

Pour le détail, ouvrez la console du navigateur (`F12` → **Console**) au moment du calcul.

## Bonnes pratiques

- Une clé par utilisateur, restreinte (étape 4), avec quota et alerte (étape 5).
- Jamais de clé dans un document, un courriel ou le code source.
- Clé divulguée ? Créez-en une nouvelle, remplacez-la, puis supprimez l’ancienne.
- Avant de confier le poste : **Configuration** → **Supprimer la clé**. Dans Google Cloud, **Identifiants** → supprimez la clé.
