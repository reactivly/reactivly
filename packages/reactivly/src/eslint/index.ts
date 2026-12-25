// ESLint plugin for @reactivly/core. No runtime dependency: ESLint passes the AST, and the few
// node shapes used here are typed locally.

interface Node {
  type: string;
  parent?: Node;
  /** Set by ESLint on every node. */
  range?: [number, number];
}
interface Identifier extends Node {
  type: "Identifier";
  name: string;
}
interface CallExpression extends Node {
  type: "CallExpression";
  callee: Node;
}
interface ImportDeclaration extends Node {
  type: "ImportDeclaration";
  source: { value: unknown };
  specifiers: {
    type: string;
    imported?: { type: string; name?: string; value?: unknown };
    local: Identifier;
  }[];
}
interface Variable {
  /** `name`: the identifier that declares it. */
  defs: { name: Node }[];
}
interface Scope {
  set: Map<string, Variable>;
  upper: Scope | null;
}
interface RuleContext {
  sourceCode: { getScope(node: Node): Scope };
  options: unknown[];
  report(descriptor: { node: Node; messageId: string; data?: Record<string, string> }): void;
}

const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

type VariableDeclarator = Node & { id: Node; init?: Node | null };
type Key = Node & { name?: string; value?: unknown };

/**
 * The name of a property, as written: `x.name`, `x["name"]`. Not `x[name]`, known at run time only,
 * nor `x.#name`, another one.
 */
const keyName = (key: Key | undefined, computed: boolean | undefined) =>
  key?.type === "Literal" ? String(key.value) : key?.type === "Identifier" && !computed ? key.name : undefined;

/**
 * The names `createLiveQuery` gets from an import or a destructuring. Whatever they come from: the
 * one of `createReactivly` is usually exported by a file of the application.
 */
function liveQueryNames(node: ImportDeclaration | VariableDeclarator): Identifier[] {
  if (node.type === "ImportDeclaration")
    return (node as ImportDeclaration).specifiers
      .filter((s) => (s.imported?.name ?? s.imported?.value) === "createLiveQuery")
      .map((s) => s.local);
  const { id } = node as VariableDeclarator;
  if (id.type !== "ObjectPattern") return [];
  return (id as Node & { properties: (Node & { key?: Key; computed?: boolean; value?: Node })[] }).properties
    .filter((p) => keyName(p.key, p.computed) === "createLiveQuery")
    // `{ createLiveQuery: q = other }`: the name is on the left.
    .map(({ value }) => (value?.type === "AssignmentPattern" ? (value as Node & { left: Node }).left : value))
    .filter((v): v is Identifier => v?.type === "Identifier");
}

/** `app.createLiveQuery`: from the object `createReactivly` returns, or the whole module. */
function isLiveQueryMember(callee: Node): boolean {
  const { property, computed } = callee as Node & { property?: Key; computed?: boolean };
  return callee.type === "MemberExpression" && keyName(property, computed) === "createLiveQuery";
}

/** The identifiers that declare what `node` refers to: a name can be declared again in a function. */
function declarations(context: RuleContext, node: Node): Node[] {
  const { name } = node as Identifier;
  for (let scope: Scope | null = context.sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(name);
    if (variable) return variable.defs.map((d) => d.name);
  }
  return [];
}

/** `createLiveQuery` must be called at module level: a query declared per session is not shared. */
const liveQueryAtModuleLevel = {
  meta: {
    type: "problem" as const,
    docs: {
      description:
        "Declare live queries at module level, so that every session shares them.",
    },
    messages: {
      nested:
        "Declare createLiveQuery at module level: inside a function (a session), the query is " +
        "not shared. Pass what depends on the client as arguments.",
    },
    schema: [],
  },
  create(context: RuleContext) {
    const declared = new Set<Node>(); // the identifiers that name createLiveQuery, aliased or not
    const nested: CallExpression[] = [];
    const declare = (node: ImportDeclaration | VariableDeclarator) => {
      for (const id of liveQueryNames(node)) declared.add(id);
    };
    return {
      ImportDeclaration: declare,
      VariableDeclarator: declare,
      CallExpression(node: CallExpression) {
        for (let p = node.parent; p; p = p.parent) if (FUNCTIONS.has(p.type)) return void nested.push(node);
      },
      // At the end: the name may be declared after the function that uses it.
      "Program:exit"() {
        for (const node of nested) {
          const { callee } = node;
          if (isLiveQueryMember(callee) || (callee.type === "Identifier" && declarations(context, callee).some((d) => declared.has(d))))
            context.report({ node, messageId: "nested" });
        }
      },
    };
  },
};

/** The primitives whose function is tracked until its first `await`, by module. And `createLiveQuery`. */
const TRACKED: Record<string, readonly string[]> = {
  "@solidjs/signals": ["createMemo", "createProjection"],
  "solid-js": ["createMemo", "createProjection"],
};
/** What returns an accessor (or, for the first two, a pair starting with one). */
const PAIRS = new Set(["createSignal", "createOptimistic"]);
const ACCESSORS = new Set(["createMemo", "watchFile"]);
/** `listener.table(…)`, `listener.channel(…)`. */
const SOURCES = new Set(["table", "channel"]);
/** Array methods that call their function at once: it is part of the function around it. */
const SYNC = /^(map|flatMap|filter|forEach|find|findIndex|findLast|findLastIndex|some|every|reduce|reduceRight|sort|toSorted)$/;

/** Name called: `f(…)` or `x.f(…)`. */
function calleeName(node: Node): string | undefined {
  const callee = (node as CallExpression).callee as Node & { name?: string; property?: Key; computed?: boolean };
  return callee.type === "Identifier"
    ? callee.name
    : callee.type === "MemberExpression"
      ? keyName(callee.property, callee.computed)
      : undefined;
}

/**
 * The function `node` runs in, through the callbacks of array methods: the last one, after these
 * callbacks.
 */
function enclosingFunctions(node: Node): Node[] {
  const found: Node[] = [];
  for (let p = node.parent; p; p = p.parent) {
    if (!FUNCTIONS.has(p.type)) continue;
    found.push(p);
    const call = p.parent as (CallExpression & { arguments?: Node[] }) | undefined;
    const sync =
      call?.type === "CallExpression" &&
      call.callee.type === "MemberExpression" &&
      call.arguments?.includes(p) &&
      SYNC.test(calleeName(call) ?? "");
    if (!sync) return found;
  }
  return []; // module level
}

/** The function an `await` suspends: the nearest one, even the callback of an array method. */
function suspended(node: Node): Node | undefined {
  let p = node.parent;
  while (p && !FUNCTIONS.has(p.type)) p = p.parent;
  return p;
}

const within = (node: Node, outer: Node) => outer.range![0] <= node.range![0] && node.range![1] <= outer.range![1];

type Branch = Node & { consequent?: Node; alternate?: Node | null; body?: Node[] };
type Switch = Node & { cases: (Node & { consequent: Node[] })[] };
type Try = Node & { block: Node; finalizer?: Node | null; handler?: (Node & { body: Node }) | null };
type Loop = Node & { body: Node; init?: Node | null; left?: Node; right?: Node };

const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

/** Whether the code after `block` is never reached from it: it ends with a return or a throw. */
function leaves(block: Node | null | undefined, breaks = false): boolean {
  const last = block?.type === "BlockStatement" ? (block as Branch).body?.at(-1) : block;
  if (breaks && last?.type === "BreakStatement") return true;
  if (last?.type === "TryStatement") {
    const { block, handler, finalizer } = last as Try;
    return leaves(finalizer, breaks) || (leaves(block, breaks) && (!handler || leaves(handler.body, breaks)));
  }
  return last?.type === "ReturnStatement" || last?.type === "ThrowStatement";
}

/**
 * Whether `read` can run after `pause`, which is before it in the text, in the same function.
 * `read` can be a loop around `pause`: whether it goes on to its next turn.
 */
function follows(pause: Node, read: Node): boolean {
  const above = new Set<Node>();
  for (let p: Node | undefined = read; p; p = p.parent) above.add(p);
  // A `finally` runs whatever happened before, even a return; a `catch`, when the await fails.
  for (let p: Node | undefined = pause.parent, inner = pause; p && !FUNCTIONS.has(p.type); inner = p, p = p.parent) {
    if (p.type !== "TryStatement") continue;
    const { block, handler, finalizer } = p as Try;
    if (finalizer && inner !== finalizer && above.has(finalizer)) return true;
    if (handler && inner === block && above.has(handler)) return true;
  }
  let child = pause;
  /** Whether the code goes on after `child`: not after `if (…) { await …; return }`. */
  let goesOn = true;
  let nested = false; // in a loop or a switch, which a `break` leaves
  for (let p = pause.parent; p; child = p, p = p.parent) {
    const branch = p as Branch;
    const isBranch = (p.type === "IfStatement" || p.type === "ConditionalExpression") && child !== (p as { test?: Node }).test;
    if (above.has(p) && p.type === "SwitchStatement" && child.type === "SwitchCase" && !above.has(child)) {
      const { cases } = p as Switch;
      const from = cases.indexOf(child as Switch["cases"][number]);
      const to = cases.findIndex((c) => above.has(c));
      // From a case to a later one, unless one between them ends with a break.
      return goesOn && !cases.slice(from, to).some((c) => leaves(c.consequent.at(-1), true) || c.consequent.at(-1)?.type === "ContinueStatement");
    }
    if (above.has(p)) return goesOn && (!isBranch || above.has(child)); // the read is in the other branch
    if (isBranch && p.type === "IfStatement" && leaves(child === branch.consequent ? branch.consequent : branch.alternate, LOOPS.has(read.type) && !nested))
      goesOn = false;
    if (p.type === "TryStatement") {
      const { block, handler, finalizer } = p as Try;
      // The await may fail: the code goes on after the `catch`.
      if (handler && child === block && !leaves(handler.body)) goesOn = true;
      if (finalizer && leaves(finalizer)) goesOn = false;
    }
    if (LOOPS.has(p.type) || p.type === "SwitchStatement") nested = true;
  }
  return true;
}

/**
 * The loops whose next turn runs `read` after `pause`, which is after it in the text. The first
 * turn tracks `read`: this matters only when it does not read the same thing at each turn.
 */
function loopsBack(pause: Node, read: Node): Node[] {
  const loops: Node[] = [];
  for (let p = pause.parent; p && !FUNCTIONS.has(p.type); p = p.parent) {
    if (!LOOPS.has(p.type) || !within(read, p)) continue;
    const { body, init, right } = p as Loop;
    const once = (node: Node) => [init, right].some((part) => part && within(node, part));
    if (!once(pause) && !once(read) && !leaves(body, true) && follows(pause, p)) loops.push(p);
  }
  return loops;
}

/** In an async query or memo, a signal read after an `await` is not tracked: nothing re-runs it. */
const noReadAfterAwait = {
  meta: {
    type: "problem" as const,
    docs: { description: "Read signals before the first await: later reads are not tracked." },
    messages: {
      late:
        "'{{name}}' is read after an await: its changes do not re-run this function. Read it " +
        "before the first await and keep the result in a variable, or use untrack() if this is meant.",
    },
    schema: [
      {
        type: "object",
        properties: { accessors: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  create(context: RuleContext) {
    const options = (context.options[0] ?? {}) as { accessors?: string[] };
    const named = new Set<string>(options.accessors);
    // The identifiers that declare each of these.
    const tracked = new Set<Node>(); // the primitives above
    const makers = new Map<Node, "pair" | "accessor">(); // what returns accessors
    const accessors = new Set<Node>();
    const variables: VariableDeclarator[] = [];
    const calls: { node: Node; name: string; direct: boolean }[] = [];
    /** `loop`: of a `for await`, whose `node` is what it goes through. */
    const pauses: { node: Node; end: number; loop?: Loop }[] = [];
    const identifiers: Node[] = [];
    /** Whether `node` uses a variable declared in `loop`: it may be another one at each turn. */
    const varies = (node: Node, loop: Node) =>
      identifiers.some((id) => within(id, node) && declarations(context, id).some((d) => within(d, loop) && !within(d, node)));
    const starts = (node: Node) => node.range![0];
    const declareLiveQuery = (node: ImportDeclaration | VariableDeclarator) => {
      for (const id of liveQueryNames(node)) {
        tracked.add(id);
        makers.set(id, "accessor");
      }
    };

    /** Adds the accessor `node` declares, if any. Once `makers` is complete: an import may come last. */
    const declareAccessor = (node: VariableDeclarator) => {
      if (node.init?.type !== "CallExpression") return;
      const callee = (node.init as CallExpression).callee;
      const made = callee.type === "Identifier" ? declarations(context, callee).map((d) => makers.get(d)).find(Boolean) : undefined;
      if (made === "pair" && node.id.type === "ArrayPattern") {
        const first = (node.id as Node & { elements: (Node | null)[] }).elements[0];
        if (first?.type === "Identifier") accessors.add(first);
      } else if (
        node.id.type === "Identifier" &&
        (made === "accessor" || isLiveQueryMember(callee) || (callee.type === "MemberExpression" && SOURCES.has(calleeName(node.init) ?? "")))
      ) {
        accessors.add(node.id);
      }
    };

    return {
      ImportDeclaration(node: ImportDeclaration) {
        declareLiveQuery(node);
        const module = String(node.source.value);
        if (!/^(@reactivly\/core|@solidjs\/signals|solid-js)(\/|$)/.test(module)) return;
        for (const s of node.specifiers) {
          const imported = String(s.imported?.name ?? s.imported?.value);
          if (TRACKED[module]?.includes(imported)) tracked.add(s.local);
          if (PAIRS.has(imported)) makers.set(s.local, "pair");
          if (ACCESSORS.has(imported)) makers.set(s.local, "accessor");
        }
      },
      VariableDeclarator(node: VariableDeclarator) {
        declareLiveQuery(node);
        variables.push(node);
      },
      AwaitExpression(node: Node) {
        pauses.push({ node, end: node.range![1] }); // what it awaits is read before the pause
      },
      Identifier(node: Node) {
        identifiers.push(node);
      },
      ForOfStatement(node: Loop & { await?: boolean; right: Node }) {
        if (node.await) pauses.push({ node: node.right, end: node.right.range![1], loop: node });
      },
      CallExpression(node: CallExpression) {
        const { callee } = node;
        if (callee.type === "Identifier") {
          const { name } = callee as Identifier;
          calls.push({ node, name, direct: false });
        } else if (callee.type === "CallExpression" && SOURCES.has(calleeName(callee) ?? "")) {
          calls.push({ node, name: `${calleeName(callee)}(…)`, direct: true }); // listener.channel("x")()
        }
      },
      // At the end: an accessor may be declared after the function that reads it.
      "Program:exit"() {
        variables.forEach(declareAccessor);
        for (const { node, name, direct } of calls) {
          // `items$`: the usual name of a table accessor, often imported from another file.
          const known = () => declarations(context, (node as CallExpression).callee).some((d) => accessors.has(d));
          if (!direct && !named.has(name) && !name.endsWith("$") && !known()) continue;
          const fns = enclosingFunctions(node);
          const fn = fns.at(-1);
          const call = fn?.parent as (CallExpression & { arguments?: Node[] }) | undefined;
          if (!fn || call?.type !== "CallExpression" || call.arguments?.[0] !== fn) continue;
          const { callee } = call;
          if (!isLiveQueryMember(callee) && (callee.type !== "Identifier" || !declarations(context, callee).some((d) => tracked.has(d)))) continue;
          const late = pauses.some(
            // Before the call, or in its arguments: they are waited for, then it is called. What a
            // `for await` goes through is read before its first pause; its variables are set after.
            (p) => {
              if (!fns.includes(suspended(p.node)!)) return false;
              const after = p.end <= starts(node) || (p.loop ? within(node, p.loop.left!) : within(p.node, node));
              return (after && follows(p.node, node)) || loopsBack(p.node, node).some((loop) => varies(node, loop));
            },
          );
          if (late) context.report({ node, messageId: "late", data: { name } });
        }
      },
    };
  },
};

const plugin = {
  meta: { name: "@reactivly/core/eslint" },
  rules: {
    "live-query-at-module-level": liveQueryAtModuleLevel,
    "no-read-after-await": noReadAfterAwait,
  },
  configs: {} as Record<string, unknown>,
};

/** `export default [reactivly.configs.recommended]` in `eslint.config.js`. */
plugin.configs.recommended = {
  name: "reactivly/recommended",
  plugins: { reactivly: plugin },
  rules: {
    "reactivly/live-query-at-module-level": "error",
    "reactivly/no-read-after-await": "warn",
  },
};

export default plugin as typeof plugin & {
  configs: {
    recommended: {
      name: string;
      plugins: object;
      rules: Record<string, string>;
    };
  };
};
