# Proposition : client prêt à l'emploi et robustesse

Statut : implémentée, décembre 2026. Neuf ajouts nés d'un premier usage dans une vraie application
(tRPC en WebSocket, Postgres). Tous sont des options ou de nouveaux exports : rien ne change pour
un code écrit avec la 0.5.

## Ce que cela change dans les principes

- « Aucun lien avec tRPC ni oRPC » tient toujours : le client reçoit une fonction qui ouvre la
  connexion et une fonction qui démarre un abonnement. Il n'importe aucun transport.
- « Rien d'autre » devient : ce que Solid et le transport ne font pas, et que chaque application
  devrait sinon réécrire. Reprendre un abonnement refusé, couper un client lent et réessayer une
  requête en font partie.
- « Pas de signal maison » tient toujours : le point 7 est un motif documenté, pas une primitive.
- L'invalidation automatique par clé reste écartée : au point 5, le développeur désigne la colonne.

## 1. Client : `createLiveClient` (`@reactivly/core/client`)

```ts
createLiveClient<C>({ connect: (lost: () => void) => C, close?: (connection: C) => void, idle?, retry? }): LiveClient<C>
client.follow(start: (connection: C, on: LiveSubscriber<T>) => LiveSubscription<T>, onState: (state: LiveState<T>) => void): () => void
client.restart(); client.close();
```

```ts
const feed = createLiveClient({
  connect: () => {
    const socket = createWSClient({ url });
    return { socket, api: createTRPCClient<AppRouter>({ links: [wsLink({ client: socket })] }) };
  },
  close: ({ socket }) => socket.close(),
});
const stop = feed.follow(({ api }, on) => api.posts.subscribe(undefined, on), render); // tRPC
// oRPC, avec un client dont `connect` renvoie `{ socket, api: createORPCClient(…) }` : start renvoie un itérateur
orpcFeed.follow(({ api }, on) => api.posts(undefined, { signal: on.signal }), render);
```

- L'application reçoit des `LiveState` entiers, le format déjà commun au serveur et aux hooks. Pas
  de sous-chemin tRPC : la forme `(connexion, on)` suffit aux deux transports.
- Un abonnement en erreur donne `{ status: "error", value: dernière valeur }`, puis repart.
- Un état identique au précédent n'est pas redonné ; après une erreur, la même valeur l'est.
- `lost` : pour un transport qui ne se reconnecte pas seul (WebSocket nu avec oRPC).
- `restart()` oublie les valeurs : celles de l'ancien compte ne doivent pas rester à l'écran.

## 2. Clients lents : `dropSlowClients` (`@reactivly/core`)

```ts
dropSlowClients(clients: Iterable<{ bufferedAmount: number; terminate(): void }>, { max?, grace?, interval? }): () => void
```

```ts
const stop = dropSlowClients(wss.clients); // 512 Ko, 5 s
```

Coupe une connexion restée au-dessus de `max` pendant `grace` sans se vider. Sans ce délai, une
première liste plus grosse que le seuil couperait un client en bonne santé, qui reviendrait la
redemander, sans fin.

## 3. `createLiveQuery(fn, { retry })`

```ts
retry?: boolean | { minDelay?, maxDelay?, attempts?, when?: (error: unknown) => boolean };
```

```ts
const ranking = createLiveQuery(readRanking, { retry: { when: (e) => !(e instanceof Refused) } });
```

`when` renvoie `false` pour un refus définitif, donné aussitôt aux lecteurs. `attempts` : après ce
nombre d'échecs de suite, les lecteurs reçoivent l'erreur, et les essais continuent.

## 4. Lectures non suivies

- Règle `reactivly/no-read-after-await`, en avertissement dans `recommended`.
  `eslint-plugin-solid` (0.20) a déjà ce contrôle (`solid/reactivity`, message `readAfterAwait`)
  pour les memos ; il ne connaît ni `createLiveQuery` ni les accessors de Reactivly (`items$`).
- `live(() => store.liste.map((l) => l))` est corrigé : `live` cherche les stores dans les tableaux
  et objets simples que renvoie `fn`.

## 5. Notifications ciblées (`@reactivly/core/pg`)

```ts
notifyTriggerSql(messages, { by: messages.ownerId });              // ou by: "owner_id"
listener.table(messages, { by: messages.ownerId, value: userId }); // Accessor<typeof messages>
```

La colonne est nommée des deux côtés : une table peut avoir plusieurs triggers ciblés (expéditeur,
destinataire). Triggers par instruction avec tables de transition : une écriture en masse envoie
une notification par valeur distincte. `TRUNCATE` relance tous les lecteurs ciblés.

## 6. Relecture régulière : un motif

Un signal changé par un minuteur (`setInterval`), lu avant le premier `await` de la requête. Partagé,
et sans exécution quand personne ne lit. Aucune option ajoutée.

## 7. Valeur relisible après écriture : un motif

Le setter renvoie la nouvelle valeur, `setN((n) => n + 1)` part toujours de la dernière, et
`flush(() => setN(5))` (Solid) rend l'écriture lisible partout au retour, sauf dans un effet, où un flush est déjà en cours : y
utiliser la valeur renvoyée par le setter. Aucune primitive ajoutée.

## 8. Mesures

```ts
liveStats(): { subscriptions, queries, runs, errors, retries }   // @reactivly/core, tout le processus
listener.stats(): { channels, reconnects }                       // pg, mysql, sqlite
```

Deux fonctions, car les règles d'isolation interdisent à un adaptateur d'importer le cœur.

## 9. Outils de test (`@reactivly/core/testing`)

```ts
const source = createTestSource();                   // table(), channel(), comme un listener
const posts = watchLive(() => postsByLength(5));     // ou un flux : watchLive(await caller.posts())
await posts.next();                                  // prochaine valeur, 1 s au plus
source.change(items);                                // ou change(items, { by, value }), fail(), recover()
await posts.stop();
```
