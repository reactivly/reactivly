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
interface RuleContext {
  options: unknown[];
  report(descriptor: { node: Node; messageId: string; data?: Record<string, string> }): void;
}

const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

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
    // Local names bound to createLiveQuery by an import of the core entry, aliased or not.
    const names = new Set<string>();
    return {
      ImportDeclaration(node: ImportDeclaration) {
        if (node.source.value !== "@reactivly/core") return;
        for (const s of node.specifiers) {
          const imported = s.imported?.name ?? s.imported?.value;
          if (s.type === "ImportSpecifier" && imported === "createLiveQuery")
            names.add(s.local.name);
        }
      },
      CallExpression(node: CallExpression) {
        const callee = node.callee as Identifier;
        if (callee.type !== "Identifier" || !names.has(callee.name)) return;
        for (let p = node.parent; p; p = p.parent)
          if (FUNCTIONS.has(p.type))
            return context.report({ node, messageId: "nested" });
      },
    };
  },
};

/** The primitives whose function is tracked until its first `await`, by module. */
const TRACKED: Record<string, readonly string[]> = {
  "@reactivly/core": ["createLiveQuery"],
  "@solidjs/signals": ["createMemo", "createProjection"],
  "solid-js": ["createMemo", "createProjection"],
};
/** What returns an accessor (or, for the first two, a pair starting with one). */
const PAIRS = new Set(["createSignal", "createOptimistic"]);
const ACCESSORS = new Set(["createMemo", "createLiveQuery", "watchFile"]);
/** `listener.table(…)`, `listener.channel(…)`. */
const SOURCES = new Set(["table", "channel"]);
/** Array methods that call their function at once: it is part of the function around it. */
const SYNC = /^(map|flatMap|filter|forEach|find|findIndex|findLast|some|every|reduce|sort|toSorted)$/;

/** Name called: `f(…)` or `x.f(…)`. */
function calleeName(node: Node): string | undefined {
  const callee = (node as CallExpression).callee as Node & { name?: string; property?: { name?: string } };
  return callee.type === "Identifier"
    ? callee.name
    : callee.type === "MemberExpression"
      ? callee.property?.name
      : undefined;
}

/** The function `node` runs in, through the callbacks of array methods. */
function enclosingFunction(node: Node): Node | undefined {
  for (let p = node.parent; p; p = p.parent) {
    if (!FUNCTIONS.has(p.type)) continue;
    const call = p.parent as (CallExpression & { arguments?: Node[] }) | undefined;
    const sync =
      call?.type === "CallExpression" &&
      call.callee.type === "MemberExpression" &&
      call.arguments?.includes(p) &&
      SYNC.test(calleeName(call) ?? "");
    if (!sync) return p;
  }
  return undefined;
}

type Branch = Node & { consequent?: Node; alternate?: Node | null; body?: Node[] };

/** Whether the code after `node`, inside `block`, never goes on: it ends with a return or a throw. */
function leaves(block: Node | null | undefined): boolean {
  const last = block?.type === "BlockStatement" ? (block as Branch).body?.at(-1) : block;
  return last?.type === "ReturnStatement" || last?.type === "ThrowStatement";
}

/** Whether `read` can run after `pause`, which is before it in the text, in the same function. */
function follows(pause: Node, read: Node): boolean {
  const above = new Set<Node>();
  for (let p: Node | undefined = read; p; p = p.parent) above.add(p);
  let child = pause;
  for (let p = pause.parent; p; child = p, p = p.parent) {
    const branch = p as Branch;
    const isBranch = (p.type === "IfStatement" || p.type === "ConditionalExpression") && child !== (p as { test?: Node }).test;
    if (above.has(p)) return !isBranch || above.has(child); // the read is in the other branch
    if (isBranch && p.type === "IfStatement" && leaves(child === branch.consequent ? branch.consequent : branch.alternate))
      return false; // `if (…) { await …; return }`
  }
  return true;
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
    const tracked = new Set<string>(); // local names of the primitives above
    const makers = new Map<string, "pair" | "accessor">(); // local names of what returns accessors
    const accessors = new Set<string>(options.accessors);
    const calls: { node: Node; name: string; direct: boolean }[] = [];
    const pauses: { node: Node; end: number }[] = [];
    const starts = (node: Node) => node.range![0];

    return {
      ImportDeclaration(node: ImportDeclaration) {
        const module = String(node.source.value);
        if (!/^(@reactivly\/core|@solidjs\/signals|solid-js)(\/|$)/.test(module)) return;
        for (const s of node.specifiers) {
          const imported = String(s.imported?.name ?? s.imported?.value);
          if (TRACKED[module]?.includes(imported)) tracked.add(s.local.name);
          if (PAIRS.has(imported)) makers.set(s.local.name, "pair");
          if (ACCESSORS.has(imported)) makers.set(s.local.name, "accessor");
        }
      },
      VariableDeclarator(node: Node & { id: Node; init?: Node | null }) {
        if (node.init?.type !== "CallExpression") return;
        const callee = (node.init as CallExpression).callee;
        const made = callee.type === "Identifier" ? makers.get((callee as Identifier).name) : undefined;
        if (made === "pair" && node.id.type === "ArrayPattern") {
          const first = (node.id as Node & { elements: (Node | null)[] }).elements[0];
          if (first?.type === "Identifier") accessors.add((first as Identifier).name);
        } else if (
          node.id.type === "Identifier" &&
          (made === "accessor" || (callee.type === "MemberExpression" && SOURCES.has(calleeName(node.init) ?? "")))
        ) {
          accessors.add((node.id as Identifier).name);
        }
      },
      AwaitExpression(node: Node) {
        pauses.push({ node, end: node.range![1] }); // what it awaits is read before the pause
      },
      ForOfStatement(node: Node & { await?: boolean; right: Node }) {
        if (node.await) pauses.push({ node: node.right, end: node.right.range![1] });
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
        for (const { node, name, direct } of calls) {
          // `items$`: the usual name of a table accessor, often imported from another file.
          if (!direct && !accessors.has(name) && !name.endsWith("$")) continue;
          const fn = enclosingFunction(node);
          const call = fn?.parent as (CallExpression & { arguments?: Node[] }) | undefined;
          if (!fn || call?.type !== "CallExpression" || call.arguments?.[0] !== fn) continue;
          if (call.callee.type !== "Identifier" || !tracked.has((call.callee as Identifier).name)) continue;
          const late = pauses.some(
            (p) => p.end <= starts(node) && enclosingFunction(p.node) === fn && follows(p.node, node),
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
