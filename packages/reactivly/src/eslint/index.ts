// ESLint plugin for @reactivly/core. No runtime dependency: ESLint passes the AST, and the few
// node shapes used here are typed locally.

interface Node {
  type: string;
  parent?: Node;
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
  report(descriptor: { node: Node; messageId: string }): void;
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

const plugin = {
  meta: { name: "@reactivly/core/eslint" },
  rules: { "live-query-at-module-level": liveQueryAtModuleLevel },
  configs: {} as Record<string, unknown>,
};

/** `export default [reactivly.configs.recommended]` in `eslint.config.js`. */
plugin.configs.recommended = {
  name: "reactivly/recommended",
  plugins: { reactivly: plugin },
  rules: { "reactivly/live-query-at-module-level": "error" },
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
