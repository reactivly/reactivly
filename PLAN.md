# Reactivly — plan global

> Requêtes live côté serveur, définies directement avec les primitives de
> Solid 2 et servies par le transport de ton choix (tRPC v11 ou oRPC).
> Reactivly ne fournit que ce que Solid et le transport ne font pas déjà.

## 1. Principes

| Sujet                     | Décision                                                                                                                                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Moteur réactif            | `@solidjs/signals`, **utilisé tel quel** par les utilisateurs. Pas de `signal`, `derived` ou `source` maison                                                                                                           |
| Ce qu'on ajoute           | Seulement ce qui est nécessaire, ou qui apporte un gain net en DX : le pont `live`, les adaptateurs de sources externes, les hooks client                                                                              |
| Transport                 | Aucun lien avec tRPC ni oRPC : aucun import, aucun sous-chemin par transport. Les utilisateurs configurent leur transport eux-mêmes ; le client (`createLiveClient`) reçoit de quoi l'ouvrir et s'y abonner             |
| Format commun             | `AsyncGenerator` + `AbortSignal`, accepté par les subscriptions tRPC v11 et les handlers oRPC                                                                                                                          |
| Portée (global / session) | **Lexicale** : une primitive créée au niveau du module est globale ; une primitive créée dans le `createRoot` d'une connexion est propre à cette connexion. Pas d'`AsyncLocalStorage`, pas de contexte Solid implicite |
| Dépendance Solid          | `@solidjs/signals` en **peerDependency** : une seule instance du runtime, sinon le suivi des dépendances se casse entre paquets                                                                                        |
| Couplage                  | On assume le couplage à Solid 2. Pas d'enveloppe pour pouvoir changer de moteur                                                                                                                                        |
| Mutations                 | Rien à fournir : mutations tRPC/oRPC classiques qui appellent les setters Solid                                                                                                                                        |
| Ce qu'on abandonne        | Le serveur WS et le client maison de `main`, `defineEndpoint`, `queries.ts`, `mutations.ts`, l'ancien `server-pg`, RxJS                                                                                                |
| Ce qu'on garde de `main`  | Le monorepo pnpm (pour les exemples), changesets, le workflow de release. Turbo est supprimé                                                                                                                           |
| Publication               | **Un seul paquet `@reactivly/core`**, découpé en sous-chemins (`@reactivly/core`, `@reactivly/core/pg`, `@reactivly/core/fs`, `@reactivly/core/client`, `@reactivly/core/react`, puis `@reactivly/core/vue`). Voir la section 6                       |

## 2. Ce que fournit Reactivly

| Export                                                                | Pourquoi il est nécessaire                                                                                                                                                                                                                 |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `live(fn)`, et `liveStream(fn, { signal })` dessous                   | Une procédure entière pour `subscription` (tRPC) ou `handler` (oRPC) : `fn` reçoit `{ ctx, input }`, et le `signal` ne peut pas être oublié. `liveStream` est le générateur, pour agir autour de l'abonnement. Solid n'a pas de pont signal → `AsyncGenerator`. Gère la racine, la file « dernière valeur seulement », les frontières de chargement et d'erreur, le nettoyage sur `.return()` et sur `abort`                                              |
| `LiveState<T>` (type)                                                 | Format partagé entre le serveur et les hooks client                                                                                                                                                                                        |
| `createLiveQuery(fn, { retry })`                                      | Requête partagée (`docs/design/proposition-createLiveQuery.md`). `retry` : nouveaux essais avec délai croissant, les lecteurs gardent la dernière valeur. Pas d'option de relecture régulière : un signal changé par un minuteur suffit             |
| `createLiveTask(source, action, { retry, onError })` | Une action asynchrone sur le serveur à chaque changement, sans client. `createEffect` n'attend pas la fin d'une tâche, `liveStream` la lance aussi pour `loading` et `error`. Source et action séparées : une source peut être relue, pas un envoi. L'action reçoit un seul objet, `{ value, signal }`, comme la fonction de `live` : la valeur d'un canal n'est qu'un compteur, souvent inutile. Pas une option de `createLiveQuery`, dont la fonction peut être appelée deux fois au départ. Pour une échéance connue, qu'aucune notification n'annonce, l'action renvoie `{ again: ms }`. Pas un nombre seul : une action renvoie souvent un nombre de lignes, qui deviendrait un délai. Une seconde au moins, contre une boucle serrée. Moteur commun aux deux : `core/runner.ts` (une exécution à la fois, regroupement, nouveaux essais). Le départ vient de la lecture et non de l'effet, que Solid retient tant qu'un memo asynchrone sans rapport n'a pas fini |
| `createReactivly({ query, task, live })` | `live`, `liveStream`, `createLiveQuery` et `createLiveTask` avec les réglages par défaut d'une application. Une factory et non un réglage global, qui dépendrait de l'ordre des imports et serait partagé par deux applications ou deux tests du même processus. Réglages séparés par fonction : une tâche ne réessaie pas parce que les requêtes le font. Seulement ce qui est commun à toute l'application : ni `patch`, ni `signal` |
| `liveStats()`, `listener.stats()`                                     | Mesures : abonnements, requêtes vivantes, exécutions, erreurs, reconnexions. Quelques nombres incrémentés, lus à la demande. Deux fonctions, car un adaptateur n'importe pas le cœur (section 6)                                           |
| `dropSlowClients(clients, { max, grace })`                            | Couper un client WebSocket qui ne lit plus : ni tRPC ni oRPC ne regardent `bufferedAmount`. Ne dépend pas de `ws` (tout objet avec `bufferedAmount` et `terminate`)                                                                        |
| `createSessions(create, { ttl })`                                     | Registre de sessions par identifiant (cookie, jeton) : nécessaire en SSE (une requête par appel) et pour retrouver la session après une reconnexion WebSocket. `hold(id, signal)` garde la session tant que la requête dure, puis `ttl` ms |
| `createPgListener(config)` (`@reactivly/core/pg`)                     | Une connexion LISTEN dédiée et partagée. `.table(t)` renvoie un accessor qui renvoie la table et change à chaque NOTIFY ; `.channel(name)` pour un canal brut. LISTEN seulement tant qu'un lecteur existe                                  |
| `.table(t, { by, value })` (`/pg`) | Notifications ciblées sur les valeurs d'une colonne **désignée par le développeur**, sans migration de plus que `notifyTriggerSql(table)` (détails : section 7, jalon 12) |
| `notifyTriggerSql(table)`, `channelFor(table)` (`@reactivly/core/pg`) | SQL du trigger `NOTIFY <table>_changes`, un par table, à lancer une fois dans une migration, ou créé par le listener avec `install: true` (section 7, jalon 13) |
| `createTestSource()`, `watchLive()` (`@reactivly/core/testing`)       | Tester des requêtes live sans base : une fausse source déclenchée à la main, et l'attente de la prochaine valeur avec un délai maximum                                                                                                     |
| `enableDevtools()` (`@reactivly/core/devtools`)                       | Dire pourquoi une requête s'est relancée, et ce qu'elle écoute. `@solidjs/signals/attribution` ne suffit pas : inactif avec un `node` sans `--conditions`, et il ne connaît pas le nom des tables. Le cœur et les sources écrivent dans un crochet global, vide par défaut. Requêtes et tâches ; sans nom, le fichier et la ligne, lus dans la pile d'une erreur créée à la déclaration. `onChange` pour un affichage en direct |
| `watchFile(path)` (`@reactivly/core/fs`)                              | Contenu du fichier comme accessor, via `from` ; watcher fermé au dernier lecteur, suit les remplacements atomiques                                                                                                                         |
| `applyLiveUpdate`, `liveStates` (`@reactivly/core/client`)            | Appliquer les patches de `live(fn, { patch })` côté client : aucun transport ne sait le faire. Sans dépendance, pour tout runtime                                                                                                           |
| `useLive(source)` (`@reactivly/core/react`) ; Vue plus tard | L'état entier d'une procédure live, patches ou non, repris quand il se termine. `source` a la forme de `subscriptionOptions` de tRPC, sans l'importer. Construit sur `createLiveStore` (`@reactivly/core/client`), sans framework |
| `useLiveState()` (`@reactivly/core/react`) ; Vue plus tard            | `[state, onData]` : applique chaque mise à jour dans l'ordre (`useReducer`), même quand React en regroupe plusieurs dans un rendu                                                                                                           |
| `createLiveClient({ connect, close })` (`@reactivly/core/client`)     | Suivre des flux live sur une seule connexion et reprendre ceux que le serveur a refusés ou terminés : tRPC ne reprend que les coupures. Transport fourni par l'application (`connect`), aucun importé. `client.source(nom, procédure, entrée)` donne un flux à `useLive` et `createLiveStore` sur cette connexion, types déduits de tRPC ou d'oRPC sans les importer ; le nom est explicite, car un identifiant automatique changerait à chaque rendu. `restart()` oublie aussi les valeurs gardées par un composant masqué. `error.lost`, posé par le client, distingue un abonnement perdu d'une erreur lue. `stale: true` : la valeur date d'avant une interruption (coupure réparée par tRPC, `lost()`, abonnement échoué ou terminé), jusqu'à la première valeur reçue, même identique ; pas à la réouverture de la connexion, qui ne dit rien de la valeur. `stale` et `lost` sont dans un type client (`LiveClientState`), pas dans le protocole. La coupure vient de `onConnectionStateChange` de tRPC, sans l'importer |

Un ajout doit être ce que ni Solid ni le transport ne font, et que chaque application devrait sinon réécrire (`docs/design/proposition-client-et-robustesse.md`). Pas de helper de session, de debounce ni d'annulation : ce sont des motifs de deux lignes avec Solid et Node, documentés ci-dessous.

## 3. Exemple

```ts
import { createSignal, createMemo, createProjection, createRoot, onCleanup } from "@solidjs/signals";
import { setTimeout as sleep } from "node:timers/promises";
import { live } from "@reactivly/core";
import { createPgListener } from "@reactivly/core/pg";

// niveau module : global, partagé par tous les clients
export const [counter, setCounter] = createSignal(0);
const listener = createPgListener({ connectionString: process.env.DATABASE_URL! });
const items$ = listener.table(items);                  // items$() renvoie la table et suit les NOTIFY

// par connexion : une racine Solid, libérée à la fermeture
export const createSession = () =>
  createRoot((dispose) => {
    const [minLength, setMinLength] = createSignal(0);

    const posts = createProjection(async () => {
      const min = minLength();                         // lectures suivies : AVANT le premier await
      const table = items$();
      const ctrl = new AbortController();              // annulation si le calcul est remplacé
      onCleanup(() => ctrl.abort());
      await sleep(200, undefined, { signal: ctrl.signal });   // debounce
      return db.select().from(table).where(sql`LENGTH(${table.name}) >= ${min}`);
    }, [], { key: "id" });

    return { minLength, setMinLength, posts, dispose };
  });

// tRPC (oRPC : os.handler(live(({ context }) => …)))
posts: t.procedure.subscription(live(({ ctx }) => ctx.session.posts)),
counter: t.procedure.subscription(live(counter)),
```

### Motifs documentés (sans helper)

| Besoin                   | Motif                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| État global              | `createSignal` / `createStore` au niveau du module                                               |
| Dérivé global partagé    | `createMemo(fn, { lazy: true })` : calculé au premier observateur, libéré au dernier             |
| État de session          | `createRoot((dispose) => ({ …, dispose }))` ; appeler `dispose()` à la fermeture de la connexion |
| Dérivé async             | `createMemo(async () => …)` ; lire les signaux avant le premier `await`                          |
| Liste avec patches       | `live(fn, { patch: "id" })` sur une projection avec `key` ou une requête live              |
| Annulation               | `AbortController` + `onCleanup(() => ctrl.abort())`                                              |
| Debounce                 | `await sleep(ms, undefined, { signal })` en tête du calcul async                                 |
| Invalidation manuelle    | `refresh(posts)` dans une mutation                                                               |
| Lecture ponctuelle async | `await resolve(() => posts())` dans une mutation                                                 |
| Relire après écriture    | La valeur renvoyée par le setter, ou `flush(() => setX(…))` : pas de primitive maison            |

### Mise en place de la session dans le transport

- **Session liée à la connexion (WebSocket seul)** :
  - **tRPC** : appeler `createSession()` dans `createContext`, qui est exécuté une fois par connexion WebSocket.
  - **oRPC** : le contexte est recalculé à chaque appel. Créer la session dans `wss.on("connection")`, la capturer dans `handler.upgrade(ws, { context: () => ({ session }) })` et appeler `session.dispose()` sur `close`.
- **Session par cookie (WebSocket et SSE, ce que font les exemples)** : `sessions.hold(id, signal)` dans `createContext` (tRPC, les deux adaptateurs) ou par requête HTTP et par connexion WebSocket (oRPC), avec un signal qui s'interrompt à la fermeture de la réponse ou du socket. Le cookie est posé par la première réponse HTTP ou par la réponse d'upgrade WebSocket (événement `headers` de `ws`).

## 4. Primitives Solid 2 utilisées

| Primitive                        | Utilisée par        | Rôle                                                                           |
| -------------------------------- | ------------------- | ------------------------------------------------------------------------------ |
| `createSignal`, `createStore`    | utilisateur         | État global ou de session                                                      |
| `createMemo` (`lazy`)            | utilisateur         | Dérivés scalaires, sync ou async ; partage entre clients                       |
| `createProjection` + `reconcile` | utilisateur         | Listes avec `key` : identité conservée → patches                               |
| `from` (+ `unobserved`)          | adaptateurs         | Sources externes démarrées et arrêtées à la demande                            |
| `onCleanup`                      | utilisateur, `live` | Annulation, nettoyage                                                          |
| `refresh`, `resolve`             | utilisateur         | Invalidation, lecture ponctuelle                                               |
| `createRoot`                     | utilisateur, `live` | Sessions, cycle de vie d'un abonnement                                         |
| `createEffect`                   | `live`              | Publication vers l'`AsyncGenerator`                                            |
| `createLoadingBoundary`          | `live`              | État `loading` (créée une seule fois, à l'intérieur de la frontière d'erreur)  |
| `createErrorBoundary`            | `live`              | État `error` ; la reprise est automatique au prochain changement de dépendance |
| `isPending`                      | `live`              | `refreshing`                                                                   |
| `deep` + `snapshot`              | `live`              | Suivi complet et sérialisation des stores et projections                       |
| `flush`                          | utilisateur, tests  | Appliquer les écritures immédiatement                                          |

Non utilisés côté serveur : `action`, `createOptimistic` (réservés à un futur client Solid), `createContext` (portée implicite écartée).

## 5. Protocole émis par `live`

```ts
type LiveState<T> =
  | { status: "loading" }
  | { status: "ready"; value: T; refreshing: boolean }
  | { status: "error"; error: LiveError; value?: T }; // value = dernière valeur valide

interface LiveError {
  message: string;
} // « Internal error » par défaut ; option formatError pour changer
```

**Erreurs.** Le message d'une erreur peut contenir du SQL, un hôte ou un chemin : par défaut, le client ne le reçoit pas, quel que soit `NODE_ENV` (un oubli de réglage ne doit pas provoquer de fuite). L'erreur va alors dans la console du serveur, une fois par objet et non par abonné, sauf si un `onError` de `createLiveQuery` l'a déjà reçue. `onError` est appelé une fois par exécution ratée, essais de `retry` compris. Solid emballe l'erreur de ce qu'on lit dans une classe qu'il n'exporte pas : la requête la déballe, pour que `instanceof` marche dans `onError`, `retry.when` et `formatError`. `watchLive` garde le vrai message : un test doit dire pourquoi il échoue.

Les états identiques consécutifs sont dédupliqués. Si le consommateur est lent, seuls les états les plus récents sont gardés, à condition que le transport attende son client. Vérifié (`test/slow.test.ts`) : tRPC attend en SSE ; en WebSocket, ni tRPC ni oRPC n'attendent (`ws.send` sans contrôle), et tout s'accumule en mémoire. D'où `dropSlowClients`, qui coupe une connexion dont la file dépasse un seuil sans se vider.

### Patches (`live(fn, { patch })`, jalon 6)

Opt-in : avec `patch`, `live` émet des `LiveUpdate<T>` ; sans `patch`, le protocole ne change pas.

```ts
type LiveUpdate<T> = LiveState<T> | { status: "patch"; patch: LivePatch; refreshing: boolean };
type LivePatch = LiveObjectPatch | LiveListPatch;       // un arbre, de la forme de la valeur

interface LiveObjectPatch {
  set?: Record<string, unknown>;                        // propriétés à écrire en entier
  unset?: string[];                                     // propriétés à supprimer
  in?: Record<string, LivePatch>;                       // propriétés modifiées à l'intérieur
}

interface LiveListPatch {
  key: string;                                          // propriété qui porte la clé de chaque ligne
  removed?: (string | number)[];                        // clés des lignes disparues
  updated?: unknown[];                                  // lignes à remplacer (retrouvées par clé)
  in?: [key: string | number, patch: LivePatch][];      // lignes modifiées à l'intérieur
  added?: [index: number, row: unknown][];              // nouvelles lignes, index dans la nouvelle liste, croissants
  order?: (string | number)[];                          // seulement si des lignes conservées ont bougé : toutes les clés
}
```

- **Application** : retirer `removed`, remplacer `updated` et appliquer `in`, puis soit reconstruire selon `order`, soit insérer `added` par index croissants (les lignes conservées gardent leur ordre relatif, donc chaque index est exact au moment de l'insertion).
- **Base du patch** : la dernière valeur réellement envoyée à ce consommateur (calculée dans la boucle du générateur, pas dans l'effet), donc les états sautés pour un consommateur lent ne cassent rien. `ready` et `error` avec valeur la mettent à jour, `loading` l'efface.
- **Valeur entière à la place** : première valeur de chaque abonnement (nouvel abonné, reconnexion, changement de transport), puis, à chaque niveau, tout objet ou liste dont le patch porterait autant de valeurs que lui-même (compte des valeurs, pas des octets), et toute liste sans clé déclarée ou dont la clé n'est pas unique (avertissement hors production). `loading` et `error` passent tels quels (une erreur garde sa dernière valeur entière : rare, et le client reste simple).
- **Comparaison** : par contenu (objets simples, tableaux, dates), contre une copie profonde de ce qui a été envoyé. La copie est incrémentale : celles des lignes inchangées passent d'une base à la suivante, seules les autres sont recopiées (100 abonnés à une même liste de 100 lignes dont 10 changent : environ 5 ms par mise à jour au lieu de 26 ; 10 au lieu de 29 si chacun a sa vue filtrée). Garder une référence ne suffit pas : `snapshot` laisse tels quels les tableaux et lignes d'un signal simple, et une ligne modifiée sur place aurait modifié la base aussi (patch vide, client périmé ; relevé par la review de la PR #5). Le raccourci par référence des projections est abandonné au profit de la justesse. Une valeur impossible à copier est envoyée entière la fois suivante. Patches utiles aussi sans projection (`createLiveQuery`, lignes neuves).
- **Option `patch`** : `true`, le nom d'une clé, ou un objet de la forme de la valeur (`{ messages: "id" }`, `{ key, rows }` pour les listes dans les lignes). Remplace `key` et `partial`. Une clé unique pour tout l'objet a été écartée : la lib aurait deviné quelle liste elle concerne, alors qu'un `id` peut désigner autre chose que la ligne. Des chemins en texte (`"messages.id"`) aussi : l'objet est vérifié et complété par TypeScript sans rien de plus. Rien n'est deviné : une liste non citée part entière.
- **Objets** : comparés propriété par propriété, à toute profondeur, sans rien déclarer (`undefined` vaut absent, comme en JSON). La comparaison et la copie suivante se font en un seul parcours. Les objets partagés et les cycles ne sont suivis qu'à partir du 4e niveau : les suivre dès le premier coûtait un tiers de plus sur une liste ordinaire.
- **Coût**, 1 000 lignes, par abonné : 0,4 à 0,8 ms si peu de lignes changent, 1,3 à 1,7 ms si toutes changent, comme l'ancien `partial`.
- **Écarté pour l'instant** : clés des listes dans un dictionnaire (`players.u1.items`), déplacements unitaires (`order` porte toutes les clés), ajout à la fin d'un texte.
- **Pourquoi opt-in** : un client qui ignore les patches perdrait des données ; avec `patch` explicite, le serveur et le client changent ensemble, et `LiveState` reste le type des consommateurs qui n'en veulent pas. `key` est un nom de propriété (pas une fonction) : le client n'a besoin d'aucune configuration, la clé voyage dans le patch.
- **Côté client** : appliquer chaque mise à jour, dans l'ordre. Lire la « dernière valeur » d'un abonnement (`useSubscription().data`, `experimental_liveOptions` d'oRPC) peut en sauter une entre deux rendus : `useLive` (React), ou `onData` + `useLiveState` (tRPC), `experimental_streamedQuery` avec `reducer: applyLiveUpdate` (oRPC + TanStack Query), ou `liveStates(stream)`.
- **Rien de neuf, rien d'envoyé** : une liste au contenu identique à ce qu'a le client (nouveau tableau d'un filtre, requête relancée sans changement) n'est pas renvoyée. Un patch vide ne part que si `refreshing` change, ou pour sortir d'un état d'erreur. Motif visé : une vue par abonné (un `createMemo` qui filtre un état partagé dans la racine de la connexion), qu'un changement de ligne exclue ne doit pas réveiller.
- JSON simple : tRPC et oRPC, WebSocket et SSE (vérifié par les tests de bout en bout des exemples).

## 6. Structure et publication

```
packages/reactivly/   ← seul paquet publié (src/shared/ : code interne commun aux adaptateurs de base de données)
examples/shared/      ← l'état (Solid), partagé par les deux exemples
examples/trpc/        ← utilisent @reactivly/core via workspace:*
examples/orpc/
```

| Sous-chemin                         | Contenu                                              | Peers nécessaires                                                    |
| ----------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------- |
| `@reactivly/core`                   | `live`, `LiveState`, `createSessions`                | `@solidjs/signals`                                                   |
| `@reactivly/core/pg`                | `createPgListener`, `notifyTriggerSql`, `channelFor` | `pg` (les tables Drizzle sont reconnues sans importer `drizzle-orm`) |
| `@reactivly/core/fs`                | `watchFile`                                          | —                                                                    |
| `@reactivly/core/sqlite`            | `createSqliteListener`, `changesTriggerSql`          | — (une fonction de requête, aucun pilote importé)                    |
| `@reactivly/core/client`            | `applyLiveUpdate`, `applyPatch`, `liveStates`, `createLiveClient`, `createLiveStore` | — (ni Node, ni Solid : navigateur ou tout runtime)                   |
| `@reactivly/core/react`             | `useLive`, `useLiveState`                            | `react`                                                              |
| `@reactivly/core/testing`           | `createTestSource`, `watchLive`                      | — (aucun lanceur de tests imposé)                                    |
| `@reactivly/core/devtools`          | `enableDevtools`                                     | — (développement)                                                    |
| `@reactivly/core/vue` (plus tard)   | Composable `LiveState`                               | `vue`                                                                |

Seul `@solidjs/signals` est une peer obligatoire ; les autres sont déclarées optionnelles dans `peerDependenciesMeta`.

### Règles d'isolation

Les utilisateurs ne paient que ce qu'ils importent, à condition de respecter ces règles :

1. **Pas de barrel** : l'entrée `@reactivly/core` ne réexporte aucun autre sous-chemin.
2. **Pas d'import croisé** : un sous-chemin n'importe que le cœur (`src/index.ts`, ou ses types), jamais un autre sous-chemin. En particulier, les sous-chemins client (`client`, `react`, `vue`) n'importent du cœur que des types (le protocole, `src/core/protocol.ts`, sans import), pour ne rien embarquer de Node ni de Solid dans le navigateur ; `client` n'importe rien d'autre, et `react` et `vue` s'appuient sur `client` (seconde exception à la règle). Seule exception : les adaptateurs de base de données (`pg`, puis `sqlite` et `mysql`) partagent `src/shared/`, un module interne non exporté qui ne dépend que de Solid (ni Node, ni pilote) et n'importe aucune entrée ni aucun sous-chemin. Le cœur, `fs`, `react` et `vue` ne l'importent pas. `testing` (outils de test) s'appuie sur l'entrée, `client` et `src/shared/` ; aucune autre entrée ne l'importe.
3. **`"sideEffects": false`** dans le `package.json`.
4. **Aucune dépendance Node** (`node:*`, `pg`, `fs`…) hors de `pg` et `fs`.

### Contrôles automatiques (en place, CI `ci.yml` et `release.yml`)

| Règle                | Contrôle                                                                                                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1, 2, 4              | ESLint `@typescript-eslint/no-restricted-imports` par dossier (`eslint.config.js`)                                                                                                       |
| 2 (client)           | Même règle avec `allowTypeImports` : seuls les imports de types vers le cœur passent ; `client` n'importe rien d'autre, `react` et `vue` peuvent importer `client`                       |
| 1, 2, 4 sur le build | `scripts/check-package.mjs` suit le graphe d'imports de chaque entrée de `dist` et refuse les spécifiers interdits ; une entrée sans règle fait échouer le contrôle                      |
| 3                    | Même script : `"sideEffects": false` obligatoire                                                                                                                                         |
| Peers optionnelles   | Même script : installation du paquet packé dans un dossier vide sans peers optionnelles, import de `@reactivly/core`, `/fs`, `/sqlite`, `/mysql`, `/eslint` et `/client` ; `/pg` doit réclamer `pg` et `/react` doit réclamer `react` |
| `exports`, types     | `publint --strict` et `attw --profile esm-only` sur le paquet packé                                                                                                                      |

Commande locale : `pnpm check:package`.

## 7. Jalons

1. ✅ **Mise en place** : branche `signals`, `packages/reactivly`, turbo supprimé, Vitest, contrôles d'isolation en CI.
2. ✅ **Vérifier Solid sur Node** : `test/solid-contract.test.ts` (8 tests de contrat, à relancer à chaque mise à jour de Solid).
3. ✅ **Pont `live`** : `test/live.test.ts` (11 tests : états, erreurs, consommateur lent, nettoyage, partage d'un memo lazy, isolation des sessions, projections).
4. ✅ **Adaptateurs** : `@reactivly/core/pg` (client simulé) et `@reactivly/core/fs` (vrais fichiers).
5. ✅ **Exemples** : `examples/shared` (l'état, écrit uniquement avec Solid, et un Postgres embarqué sans Docker), `examples/trpc` et `examples/orpc` (même état, chacun en WebSocket et en SSE sur le même port, session par cookie, client React). Tests de bout en bout (15 vérifications, pour chaque bibliothèque et chaque transport, dont la reprise de session sur l'autre transport), tests SSE autonomes et test d'annulation oRPC. Voir `examples/README.md`.
6. ✅ **Patches** : `live(fn, { patch })` émet la liste entière une fois, puis des patches (`added` avec index, `updated`, `removed`, `order` si des lignes ont bougé), voir la section 5. Opt-in, comparaison par contenu contre une copie de la dernière valeur envoyée à ce consommateur (utile aussi pour `createLiveQuery`, dont les lignes sont neuves) ; `live(fn, options)` avec une `key` élargie en `string` est une erreur de type, pas un flux sans patch. Côté client : `@reactivly/core/client` (`applyLiveUpdate`, `liveStates`, sans dépendance) et `@reactivly/core/react` (`useLiveState`), règles d'isolation et installation propre à jour. Tests : `test/patch.test.ts` (calcul et application, réordonnancement, repli sur la valeur entière, consommateur lent, erreur, aller-retour aléatoire) ; exemples : `posts` en patches, vérifiés pour tRPC et oRPC en WebSocket et SSE (insertion et suppression en patch, liste reconstruite identique à celle d'un nouvel abonné), clients React via `useLiveState` et `experimental_streamedQuery`. Mesure (`bench/src/patches.ts`, 1 000 lignes, 245 Ko) : 317 à 341 octets pour une ligne modifiée, ajoutée ou supprimée (99,9 % de moins), 2,5 Ko pour dix lignes, ~4 Ko quand l'ordre change ; 3 à 5 ms de plus côté serveur par mise à jour (copie et comparaison). Constat : une projection avec `key` coûte cher à lire sur 1 000 lignes (20 à 200 ms par mise à jour pour `reconcile` + `deep` + `snapshot`, contre 4 à 9 ms pour des lignes neuves). Reste : composable Vue ; ordre envoyé en entier (pas de déplacements unitaires) ; pas de patch dans les valeurs imbriquées d'une ligne.
7. **Publication** : ✅ README réécrit autour des motifs Solid (copié dans le paquet au `prepack`), ✅ `release.yml` automatisé avec Changesets : à chaque push sur `main`, une pull request « chore: version packages » est tenue à jour (version et `CHANGELOG.md`) ; sa fusion déclenche les contrôles complets, la publication par trusted publishing (OIDC, sans jeton npm), le tag et la release GitHub avec la section du changelog. Jobs séparés, comme le recommande Changesets (`select-mode`, `version`, `check`, `pack`, `publish`) : seul `publish` a le droit de publier, et il ne construit ni ne teste rien. Les tags sont au format de Changesets pour un monorepo, `@reactivly/core@X.Y.Z` (`vX.Y.Z` jusqu'à la 0.5.0). Flux idiomatique de Changesets, sur `main` seul (une branche `develop` alignée sur npm a été envisagée puis écartée) : chaque changement arrive par sa propre pull request, avec son changeset. La publication passe par `changeset publish`, qui appelle `pnpm publish` (`npm publish` jusqu'à la 0.5.0). Outillage (décembre 2026) : pnpm 12, Changesets CLI v3 et `changesets/action@v2` ; les scripts de build des dépendances sont bloqués sauf ceux listés dans `allowBuilds` (`pnpm-workspace.yaml` : esbuild et les binaires de Postgres embarqué). Outils de développement à jour (ESLint 10, Vitest 5, TypeScript 6.0 : typescript-eslint n'accepte pas encore TypeScript 7), `pnpm audit` sans vulnérabilité ; le paquet publié n'a aucune dépendance d'exécution. Nom publié : `@reactivly/core` (`reactivly` est refusé par npm, trop proche de `reactify`). ✅ `@reactivly/core@0.1.0` publié (décembre 2026).
8. **Adaptateurs de base de données** :
   - ✅ **Module commun** `src/shared/tables.ts` : `tableName` (texte ou table Drizzle, tout dialecte), citation SQL, compteurs de changements par nom en accessors paresseux (`createChannels` : `start` au premier lecteur, `stop` après le dernier), `tableAccessor`. `pg` refactoré dessus, comportement inchangé (tests unitaires et de bout en bout sur Postgres).
   - ✅ **SQLite** (`@reactivly/core/sqlite`, sans pilote imposé : une fonction de requête et le chemin du fichier). Triggers par table vers `_reactivly_changes` par défaut ; détection par `PRAGMA data_version` sur une connexion dédiée, déclenchée par `fs.watch` (fichier et `-wal`) avec un intervalle de secours ; mode sans trigger en option (tout commit invalide toutes les tables surveillées). Banc d'essai (Node 26, SQLite 3.54, WAL) : `data_version` ≈ 4 µs, relecture des compteurs ≈ 8 µs ; triggers invisibles pour des écritures applicatives (+0,04 à 0,35 ms par commit), mais ×2 à ×3 sur les écritures en masse, et `DELETE` sans `WHERE` perd son optimisation (1 ms → 60 à 280 ms pour 100 000 lignes). Testé sur de vrais fichiers (`node:sqlite`) : écritures depuis l'application et depuis une autre connexion, commits groupés, attente du commit, arrêt sans lecteur, table sans triggers signalée, intervalle de secours. Écarté : l'extension session de `node:sqlite` (ne voit que les écritures de sa propre connexion et les changements avant le commit).
   - ✅ **Regrouper les invalidations** : `createChannels({ batch })` dans le module commun, une fenêtre fixe ouverte par la première notification (pas un debounce, pour qu'un flux continu rafraîchisse quand même toutes les `batch` ms). Activé dans `pg` (option `batch`, 10 ms par défaut) ; `sqlite` regroupe déjà les événements de fichier (`debounce`).
   - ✅ **MySQL** (`@reactivly/core/mysql`) : deux modes. **binlog** (défaut) : `@vlasky/zongji` en peer optionnelle, chargée à la demande (le mode triggers ne la demande pas) ; un flux de réplication ouvert tant qu'une table est lue, `startAtEnd`, filtres zongji mis à jour pour ne décoder que les tables lues ; notification au commit (`xid`, ou `COMMIT` pour les tables non transactionnelles), DDL (`TRUNCATE`…) = toutes les tables lues. Prototype sur MySQL 8.4.9 (`mysql-memory-server`, sans Docker) : ~8 ms entre commit et événement, rien avant le commit ni pour un rollback. Prérequis : `binlog_format=ROW` (défaut), droits de réplication, `serverId` unique (aléatoire par défaut). **triggers** (repli) : compteurs répartis, 16 lignes par table choisies par `CONNECTION_ID() % 16`, lus toutes les `interval` ms (500). Mesure, 8 écrivains concurrents × 100 transactions : sans trigger 1,06 s, compteur unique 19,3 s (les écrivains se sérialisent sur la ligne), compteurs répartis 1,31 s ; le compteur n'est visible qu'au commit. Le journal en ajout seul envisagé a été écarté : un `AUTO_INCREMENT` est attribué à l'insertion et non au commit, un curseur raterait des changements. Limites : `TRUNCATE` invisible en mode triggers. Tests contre un vrai MySQL : téléchargé une fois en local, celui de l'image Ubuntu en CI (MySQL 8.4.13, signalé par une annotation).

9. ✅ **Retours d'un premier usage réel** (`docs/design/proposition-client-et-robustesse.md`) : client de flux, clients lents, nouveaux essais et relecture régulière des requêtes live, lectures non suivies, notifications Postgres ciblées, mesures, outils de test. Règle de lint `reactivly/no-read-after-await` : `eslint-plugin-solid` 0.20 a la même vérification pour les memos (`solid/reactivity`), mais ne connaît ni `createLiveQuery` ni les accessors des adaptateurs. Pas d'analyse de types : les accessors importés sont reconnus à leur nom en `$` ou par l'option `accessors`. Notifications ciblées (remplacées au jalon 12) : triggers par instruction avec tables de transition, un canal `<table>_changes:<colonne>=<valeur>` par valeur distincte (anciennes et nouvelles valeurs réunies pour un `UPDATE`), un canal `<table>_changes:<colonne>` commun pour `TRUNCATE` ; au-delà de 63 octets, un condensé md5, calculé pareil en SQL et en JS. Un trigger par ligne a été écarté : une fonction appelée par ligne, pour le même résultat. Vérifié contre un vrai Postgres (`test/pg-by.test.ts`). `createChannels` gardait pour toujours chaque nom de canal vu : il l'oublie maintenant avec son dernier lecteur.

### Plus tard (non prioritaire)

- Composable Vue.

## 8. Points ouverts et risques

1. ✅ **oRPC sur WebSocket** (1.17) : les générateurs passent par l'adaptateur `@orpc/server/ws`, et `signal` est déclenché quand le client arrête le flux comme quand il se déconnecte (`examples/orpc/test/cancellation.ts`). Côté client, arrêter un flux rejette la lecture en attente avec une `AbortError` : c'est normal, à ignorer.
2. ✅ **Solid côté serveur** (2.0.5) : fonctionne sur Node ; primitives au niveau du module sans avertissement ; memo `lazy` arrêté après le dernier lecteur ; memo non `lazy` calculé immédiatement.
3. ✅ **Frontières** : signatures confirmées. Piège trouvé : créer la frontière de chargement **une seule fois** (sinon elle repasse en `loading` à chaque recalcul) et ne pas lire `latest` dans le fallback d'erreur (l'état d'erreur est alors perdu). `live` garde lui-même la dernière valeur.
4. ✅ **`createProjection` async** : on peut renvoyer la valeur ; la réconciliation par `key` garde l'identité des lignes inchangées, y compris dans `snapshot`. `isPending` sur un store demande une lecture profonde (`deep`).
5. ✅ **Calcul remplacé** : `onCleanup` est appelé, le rejet du calcul abandonné n'est pas remonté.
6. **Erreur dans la phase « effet » d'un `createEffect`** : d'après les types de Solid, elle arrête **tout** le système réactif s'il n'y a pas de frontière d'erreur. Sur un serveur partagé, c'est tous les clients. `live` n'y est pas exposé (sa phase effet ne fait que stocker l'état), mais il faut le documenter pour les effets écrits par les utilisateurs.
12. ✅ **Un seul trigger par table** (`src/pg/trigger.ts`), pour que cibler une autre colonne ne demande plus de migration. Il remplace les triggers `by` du jalon 9. Chaque instruction envoie une notification sur `<table>_changes`, avec une empreinte (8 caractères de md5) de chaque valeur `colonne + texte`, avant et après ; le listener ne relance que les lecteurs de ces valeurs. Au-delà de 100 lignes ou de 8 000 octets, elle dit seulement « la table a changé » : tous les lecteurs repartent, jamais trop peu. Les colonnes sont lues au moment de l'écriture (`to_jsonb`), d'où un texte à normaliser des deux côtés (`T` des dates, espaces de `char(n)`). Coût : environ 0,1 ms par écriture d'une ligne. Écartés : un trigger par requête (schéma modifié en continu), une jointure dans le trigger (du SQL propre à l'application), la réplication logique (`wal_level`, droits, slots). Les canaux des tables Drizzle d'un `pgSchema` portent le nom du schéma.
13. ✅ **Triggers vérifiés, et installés sur demande** (`install: true` de `createPgListener`). Au `LISTEN` d'une table, le listener lit le catalogue : sans triggers, ses lecteurs reçoivent une erreur (avant : aucune, et des données figées), et il regarde de nouveau jusqu'à les trouver, sans toucher aux autres tables. Avec `install`, il les crée, dans une transaction, avec un verrou consultatif (serveurs qui démarrent ensemble) et un `lock_timeout` (1 s au plus). Un numéro de version dans la fonction : une version plus ancienne est remplacée, jamais une plus récente (vérifié de nouveau une fois le verrou pris), même s'il lui manque un trigger : c'est alors une erreur. Les lecteurs d'une table ont leur propre nom dans le listener : ceux qui lisent son canal avec `channel()` ne sont pas concernés. `CREATE OR REPLACE TRIGGER` (PostgreSQL 14) au lieu de `DROP` puis `CREATE` : les lectures ne sont jamais bloquées. Écarté : effacer les triggers après le dernier lecteur (verrou `ACCESS EXCLUSIVE`, comptage entre serveurs, pour 0,1 ms par écriture).
11. ✅ **Lignes d'un store dans une valeur ordinaire** (`live(() => store.liste.map((l) => l))`) : `deep` de Solid ne regarde pas dans un tableau simple, un changement de ligne n'était pas envoyé, sans erreur. Corrigé dans `src/core/stores.ts` : `live` cherche les stores dans les tableaux et objets simples (0,2 ms pour 1 000 lignes, une fois par mise à jour quel que soit le nombre d'abonnés). Repose sur `$PROXY`, vérifié par un test de contrat.
7. **Lectures après `await`** : non suivies, sans erreur ; signalées par la règle `reactivly/no-read-after-await`. Contrainte propre à Solid (et à toute bibliothèque de signaux à suivi synchrone), pas à Reactivly. Documenter l'idiome Solid 2 : une étape async par memo, enchaîner les étapes en lisant d'autres memos de façon synchrone (une valeur pas encore prête suspend le calcul, qui reprend quand elle l'est).
8. ✅ **Session perdue à la reconnexion, et SSE** : `live` fonctionne en SSE avec tRPC (`httpSubscriptionLink`) et oRPC (`@orpc/client/fetch`), streaming et annulation compris. `createSessions` garde une session par identifiant, tenue par les requêtes en cours puis libérée après `ttl` : elle survit aux reconnexions et au changement de transport. Reste à documenter : le cookie est à la charge du consommateur (les exemples en donnent une version minimale), et la sécurité de l'identifiant (aléatoire, `HttpOnly`, rotation à la connexion) aussi.
10. ✅ **Reprise après une perte de la source** : tous les adapters. Une erreur devient un état du canal (et non la fin du flux `from`) : les lecteurs la reçoivent avec leur dernière valeur, puis `recover()` relance tous les lecteurs, puisque les changements faits pendant la coupure n'ont pas été vus. `pg` et le binlog MySQL se reconnectent tant qu'un lecteur existe (250 ms, doublé jusqu'à 10 s, avec gigue ; `reconnect: false` pour abandonner), et `pg` vérifie sa connexion (`SELECT 1` toutes les 30 s tant qu'un lecteur existe, réponse attendue sous 10 s : option `heartbeat`), car une connexion morte sans signal ressemble à une base sans écriture ; même option pour MySQL (battements envoyés par le serveur dans le binlog, délai maximum sur `query` en mode triggers) ; les modes triggers de MySQL et SQLite continuent de sonder, et le premier succès relance ; `watchFile` relit et resurveille le fichier. Vérifié contre un vrai Postgres (`pg_terminate_backend` sur la connexion LISTEN : erreur, reconnexion ~300 ms plus tard, relance, notifications reçues de nouveau) et un vrai MySQL (`KILL` du flux binlog).
9. **Autorisation** : hors périmètre de Reactivly, laissée au middleware du transport. À montrer dans les exemples.

## Charge (décembre 2026)

Banc `bench/` (base → serveur, sans transport), jusqu'à 10 000 abonnements, voir `bench/README.md`. Requête partagée : une requête par écriture quel que soit le nombre de clients, plafond de diffusion vers 30 000 valeurs/s sur un cœur. Memos async par client invalidés par la table : effondrement dès 1 000 clients (aucune valeur livrée pendant les écritures, file de requêtes non annulées jusqu'à 1,7 Go). La cause principale est Solid 2 : les memos async invalidés ensemble forment une « lane » dont le coût croît plus vite que leur nombre (70 % du CPU dans `laneSeam`/`blockedBy`, reproduit sans base dans `bench/src/solid-async.ts`). Mémoire : 7 à 25 Ko de tas par abonnement.

Écarté : l'invalidation **automatique** par clé ou par `WHERE`, car elle suppose de savoir ce que lit chaque requête, ce que les jointures rendent impraticable. Reste possible : le développeur nomme la colonne et assume ce que lit sa requête (`{ by, value }` de `@reactivly/core/pg`).

Prototypes (décembre 2026, dans le banc seulement) : le regroupement des requêtes identiques (clé : SQL, paramètres, version de la table) et un lecteur sans memo async (un effet lance la requête hors de Solid, une à la fois par lecteur, fusionne les changements arrivés entre-temps, et écrit le résultat dans un signal). Ensemble, à 10 000 clients sur 20 paramètres distincts : tous servis, 1 à 10 requêtes par écriture, ~150 ms de latence médiane, tas < 100 Mo. Retenu : `createLiveQuery` (`docs/design/proposition-createLiveQuery.md`), déclaré au niveau du module, une requête par valeur d'arguments, jamais abandonnée en vol, avec la règle ESLint `reactivly/live-query-at-module-level` sous `@reactivly/core/eslint`. Reste à voir si le coût des lanes est un problème connu de Solid.
