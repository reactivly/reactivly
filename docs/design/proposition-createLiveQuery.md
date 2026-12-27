# Proposition : `createLiveQuery`, un lecteur de requêtes live sans memo async

Statut : implémentée (branche `live-query`), décembre 2026. Mesures : [`bench/README.md`](../../bench/README.md).

## Pourquoi

Aujourd'hui, une requête live s'écrit comme un memo async (ou une projection) qui lit une table :

```ts
const posts = createProjection(
  async () => {
    const min = minLength();
    const table = items$();
    await sleep(150, undefined, { signal }); // debounce fait main
    return db
      .select()
      .from(table)
      .where(sql`length(${table.name}) >= ${min}`);
  },
  [],
  { key: "id" },
);
```

C'est simple et ça suffit pour quelques centaines de lecteurs. Au-delà, le banc montre un
effondrement complet : à 1 000 clients ayant chacun leur requête, plus aucune valeur n'est livrée
tant que les écritures continuent, et la file de requêtes monte à 1,7 Go. Deux causes :

1. **Les lanes de Solid 2.** Les memos async invalidés ensemble forment une transaction (« lane »)
   dont Solid retient les valeurs jusqu'à ce que tous soient prêts. Son coût croît plus vite que
   le nombre de memos : 70 % du CPU passe dans `laneSeam` et `blockedBy`. Reproduit sans base de
   données (`bench/src/solid-async.ts`) : 3 000 memos, une valeur chacun en 5 s.
2. **La famine.** Un memo invalidé pendant sa requête est relancé aussitôt et le résultat en vol
   est jeté. Sous écritures continues, il ne livre jamais.

Le prototype qui tient (`sync-grouped`) sort la requête de Solid : un effet lance la requête,
une seule à la fois par lecteur, fusionne les changements arrivés entre-temps, regroupe les
requêtes identiques, et écrit le résultat dans un simple signal. À 10 000 clients sur 20
paramètres distincts : tous servis, 1 à 10 requêtes par écriture, 150 à 180 ms de latence
médiane, moins de 100 Mo de tas.

`createLiveQuery` en fait une primitive de la lib, sans changer la façon d'écrire une requête.

## Ce qu'on veut

- **La même écriture qu'aujourd'hui** : une fonction async, comme `createMemo`, qui lit ses
  signaux avant le premier `await`. Pas de pipeline, pas d'opérateurs.
- **N'importe quelle requête**, jointures et SQL brut compris : la lib ne lit jamais la requête.
- **Toujours livrer** : chaque exécution publie son résultat. Un lecteur reçoit au moins une
  valeur par durée de requête, même sous saturation.
- **Mémoire bornée** : au plus une exécution en cours et une relance en attente par requête.
- **Partager ce qui est identique**, de façon exacte et visible dans le code.

## L'API

Une seule primitive, déclarée **au niveau du module** :

```ts
import { createLiveQuery } from "@reactivly/core";

// Sans argument : une requête partagée par tous les clients.
export const itemCount = createLiveQuery(async () => {
  const table = items$();
  const [row] = await db.select({ n: count() }).from(table);
  return row?.n ?? 0;
});

// Avec arguments : une requête partagée par valeur d'arguments.
export const postsByLength = createLiveQuery(async (min: number) => {
  const table = items$();
  return db
    .select()
    .from(table)
    .where(sql`length(${table.name}) >= ${min}`)
    .orderBy(asc(table.id));
});
```

Dans une session, on la lit avec ses propres paramètres, comme un signal :

```ts
const posts = () => postsByLength(minLength());

posts(); // Item[] : la dernière valeur
const titles = createMemo(() => posts().map((p) => p.title)); // composition normale
yield * live(posts, { signal }); // envoi au client, tRPC ou oRPC
```

`postsByLength(5)` renvoie la valeur de la requête pour `min = 5`. Tous les clients qui lisent
`postsByLength(5)` lisent la même requête : une exécution par écriture, quel que soit leur nombre.
Quand `minLength` change, le client passe à la requête de la nouvelle valeur. C'est le modèle de
Solid Router : `query()` au niveau du module, lue par `createAsync(() => getPosts(id))`.

La règle tient en une phrase : **les requêtes se déclarent au niveau du module, les sessions les
lisent avec leurs paramètres.** Ce qui dépend du client (utilisateur, filtres) passe en argument.

## Le comportement

**Exécution.** Les lectures faites avant le premier `await` sont suivies, comme dans un memo
async de Solid. Quand l'une change :

- si aucune exécution n'est en cours, la fonction est relancée ;
- sinon la requête note qu'elle est en retard. Quand l'exécution répond, son résultat est publié,
  puis une seule relance part, quel que soit le nombre de changements arrivés entre-temps.

Quand la base répond vite, la mise à jour est presque immédiate ; quand elle sature, la cadence
baisse d'elle-même. Aucun délai à régler : le `sleep(150)` des exemples disparaît. Un `await
sleep(…)` en tête de fonction reste possible pour ralentir volontairement ; avec une seule
exécution à la fois, il retarde et fusionne les changements au lieu d'annuler.

**États.** `live()` émet les mêmes `LiveState` qu'aujourd'hui : `loading` jusqu'au premier
résultat, `ready` ensuite, `error` avec la dernière valeur connue si la fonction échoue. Le
prochain changement relance.

**`refreshing` ne signale que ce que le client a demandé.** Aujourd'hui, chaque relance émet
d'abord l'ancienne valeur avec `refreshing: true`, puis la nouvelle : deux messages complets par
mise à jour, la valeur envoyée deux fois, et un indicateur qui clignote à chaque écriture d'un
tiers. Avec `createLiveQuery` :

- **une relance due à une écriture** n'envoie que la nouvelle valeur, sans état intermédiaire ;
- **un changement de paramètres du client** (`postsByLength(5)` → `postsByLength(10)`) donne la
  valeur de la nouvelle requête tout de suite si elle en a déjà une (un autre client la lit) ;
  sinon, le client garde l'ancienne valeur avec `refreshing: true` jusqu'au résultat, comme une
  transition dans Solid.

Un message par mise à jour, et l'indicateur ne s'allume que quand il a un sens pour
l'utilisateur. Si un cas réel demande de voir les relances dues aux écritures, une option de
`live()` pourra rétablir l'ancien comportement.

**Durée de vie.** Une requête (une valeur d'arguments) démarre à sa première lecture et est
libérée quand son dernier lecteur part, via l'option `unobserved` des signaux de Solid 2
(vérifié). Le résultat d'une exécution encore en cours est alors ignoré (la fonction ne reçoit pas de signal d'annulation : `onCleanup` dans la partie suivie serait déclenché à chaque changement, ce qui annulerait l'exécution que la règle garantit). Une exécution n'est jamais
abandonnée pour une plus récente : c'est ce qui garantit les envois.

**Arguments.** Ils servent de clé : nombres, chaînes, booléens, `null`, tableaux et objets simples,
comparés par valeur (`postsByLength(5)` et `postsByLength(5)` sont la même requête). Un argument
qui ne se compare pas par valeur (fonction, instance de classe) est refusé avec une erreur
explicite.

**Implémentation.** Chaque requête repose sur `createReaction` de Solid 2 : la fonction est
exécutée dans le suivi de la réaction, qui prévient une seule fois au premier changement de ce qui
a été lu. Le résultat est écrit dans un signal. Pas de memo async, donc pas de lane. Mesuré avec
une fonction de 2 ms et des changements toutes les 10 ms : 1 000 lecteurs reçoivent toutes les
valeurs ; 10 000 lecteurs en reçoivent 46 sur 47 changements, relances fusionnées, connexion en
153 ms.

## Pourquoi le partage est exact

Il n'y a qu'une exécution par valeur d'arguments. Elle est invalidée par les tables qu'elle lit,
et tous ses lecteurs reçoivent ses résultats : personne ne rejoint une exécution lancée par
quelqu'un d'autre avec un historique différent. Pas d'horloge des changements, pas de clé SQL.

Et une requête déclarée au niveau du module ne voit aucune variable de session : elle ne peut pas
capturer l'utilisateur d'une session et le servir à une autre. Ce qui dépend du client passe
forcément par les arguments, donc par la clé.

Le gain dépend du nombre de valeurs distinctes, pas du nombre de clients : 20 valeurs de
`minLength` pour 10 000 clients font 20 requêtes par écriture (banc : 1 à 10 requêtes par
écriture, environ 150 ms de latence médiane, tous servis). Avec une valeur propre à chaque client,
le partage n'apporte rien et la base reste la limite (3,6 s de latence médiane à 10 000 clients,
mais tous servis).

## Empêcher une requête déclarée dans une session

Une requête déclarée dans une session marcherait, mais sans partage, et on ne le verrait qu'en
charge. Deux garde-fous, complémentaires :

**À l'exécution, toujours actif.** Une session est une racine Solid (`createRoot`). Au niveau du
module, il n'y a pas de racine courante. `createLiveQuery` vérifie donc `getOwner()` : s'il est appelé
sous une racine, il lève une erreur qui explique la règle. Aucune configuration, et le cas est
pris même quand la déclaration passe par une fonction utilitaire, ce qu'un lint ne voit pas
toujours.

**À l'écriture, optionnel.** Une règle ESLint, `reactivly/live-query-at-module-level`, signale tout
appel à `createLiveQuery` à l'intérieur d'une fonction. Elle est simple et fiable : elle regarde
seulement si l'appel est au niveau du module, sans deviner ce qu'est une session. Livrée dans le
paquet sous `@reactivly/core/eslint`, sans dépendance d'exécution :

```js
// eslint.config.js
import reactivly from "@reactivly/core/eslint";
export default [reactivly.configs.recommended];
```

Ses limites : une requête déclarée dans une fonction appelée une seule fois au démarrage (une
fabrique de module) serait signalée à tort ; un commentaire `eslint-disable` suffit, et la
vérification à l'exécution, elle, ne se trompe pas dans ce cas.

Faut-il permettre une requête par session, délibérément non partagée ? Rien ne l'exige : tout ce
qui dépend du client peut passer en argument. On commence sans, et on ajoutera une option si un
cas réel se présente.

## Le nom

`createLiveQuery`, en suivant la convention `createX` de Solid. `createQuery` est écarté : c'est
la primitive de TanStack Query pour Solid (`@tanstack/solid-query`), une requête côté client avec
cache et refetch, l'inverse de ce que fait celle-ci. `query` aussi, qui désigne dans Solid Router
un cache limité à la requête HTTP. On déclare avec `createLiveQuery`, on envoie avec `live()`.

## Ce qui ne change pas

- Les listeners (pg, SQLite, MySQL), les accesseurs de table et les canaux.
- Les memos async et projections restent utilisables. La documentation recommandera
  `createLiveQuery` pour les lectures en base, et les memos pour le reste.
- `live()` garde sa signature.

## Alternatives écartées

| Alternative                                                     | Pourquoi pas                                                                                                                                       |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sources et requête séparées, options `group` et `minInterval`   | Un pipeline d'opérateurs déguisé, à la rxjs. `createReaction` permet de garder une seule fonction.                                                 |
| `shared(name, fn)` appelé dans un `createLiveQuery` de session  | Deux primitives au lieu d'une, et une horloge des changements pour que le partage reste exact.                                                     |
| Partage automatique par le driver (même SQL, mêmes paramètres)  | Exact, mais magique, propre à chaque driver, et demande l'horloge. La convention « au niveau du module » donne le même gain, visible dans le code. |
| Partage automatique par fonction (même code, mêmes signaux lus) | Faux dès qu'une variable de session est capturée sans passer par un signal.                                                                        |
| Invalidation par clé ou par `WHERE`                             | Il faut savoir ce que lit chaque requête : impraticable avec des jointures.                                                                        |
| Garder les memos async, retenir leurs relances                  | Mesuré (`gated`) : 8 à 70 fois moins de requêtes, mais les clients restent affamés à cause des lanes.                                              |

## Questions ouvertes

1. **La première valeur** (résolu) : 10 000 lectures en attente de leur première valeur formaient
   une lane (30 à 35 s de connexion). `live()` lit désormais l'état d'une live query directement :
   avant sa première valeur, elle renvoie `undefined` et le signale, et `live()` envoie `loading`.
   Connexion de 10 000 requêtes distinctes : 2,4 s. La composition dans un `createMemo` garde la
   promesse attendue par Solid.
2. **Le coût des lanes** : est-ce connu de Solid 2, ou un bug à signaler en amont ? Je le
   reproduirais d'abord dans un exemple minimal sans reactivly.

## Plan

1. `src/core/query.ts` et ses tests : exécution unique, fusion des changements, erreurs, clés,
   libération sans lecteur, refus sous une racine.
2. `live()` lit l'état d'une requête directement, et n'émet `refreshing` que pour un changement
   de paramètres.
3. La règle ESLint et son sous-chemin `eslint`, avec les règles d'isolation du paquet.
4. Le banc : remplacer les prototypes par `createLiveQuery`, et retrouver les chiffres de
   `sync-grouped`.
5. Les exemples tRPC et oRPC (`posts`, `itemCount`), le README, un changeset mineur.
