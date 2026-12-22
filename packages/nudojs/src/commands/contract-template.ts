/**
 * `nudo contract --template <kind>` — official starter templates for contracts.
 *
 * Read-only: prints a syntax-valid sidecar/source snippet to stdout so
 * `nudo contract --template fn > api.nudo.js` works directly (comments explain
 * each construct; nothing is invented for an existing project).
 */

export const CONTRACT_TEMPLATE_KINDS = [
  "fn",
  "shapes",
  "klass",
  "package",
  "directive",
] as const;

export type ContractTemplateKind = (typeof CONTRACT_TEMPLATE_KINDS)[number];

export type ContractTemplate = {
  kind: ContractTemplateKind;
  /** One-line description shown in usage errors and `--json`. */
  summary: string;
  /** Suggested filename when copying the template into a project. */
  filename: string;
  source: string;
};

const TEMPLATES: Record<ContractTemplateKind, ContractTemplate> = {
  fn: {
    kind: "fn",
    summary: "function sidecar (fn param shape, return, optional/rest, throws)",
    filename: "api.nudo.js",
    source: `// api.nudo.js — sidecar for api.js (auto-loaded by \`nudo check\` / \`nudo contract\`).
import { array, fn, number, string } from "@nudojs/core";

export const add = fn({ a: number(), b: number() }, number());

// Optional parameters use .optional(); a rest parameter is a quoted "..." key
// and must bind an array(...) constraint:
export const join = fn({ sep: string().optional(), "...parts": array(string()) }, string());

// Declare intentional throws instead of leaving the entry non-total:
export const parse = fn({ text: string() }, number(), { throws: "SyntaxError" });
`,
  },
  shapes: {
    kind: "shapes",
    summary: "shared value templates (for @nudo:import and sidecar reuse)",
    filename: "shapes.nudo.js",
    source: `// shapes.nudo.js — reusable shared templates.
// Import in source with  /// @nudo:import { positive, id } from "./shapes.nudo.js"
// or from another sidecar with  import { positive } from "./shapes.nudo.js";
import { number, string } from "@nudojs/core";

export const positive = number().gt(0);
export const id = string().min(1);
`,
  },
  klass: {
    kind: "klass",
    summary: "class contracts with single inheritance ({ extends })",
    filename: "models.nudo.js",
    source: `// models.nudo.js — class contracts (single inheritance via { extends }).
import { fn, klass, number, shape, string } from "@nudojs/core";

export const Base = klass(
  "Base",
  shape({ id: string(), describe: fn({}, string()) }),
  fn({ id: string() }),
  { kind: string() },
);

export const Derived = klass(
  "Derived",
  shape({ label: number() }),
  undefined, // omitting the constructor inherits Base's constructor
  undefined,
  { extends: Base },
);
`,
  },
  package: {
    kind: "package",
    summary: "published package contract entry (.nudo.js) with manifest hint",
    filename: "index.nudo.js",
    source: `// index.nudo.js — package contract entry declared in package.json:
//   "nudo": { "contracts": { ".": "dist/index.nudo.js" } }
// Consumers resolve it through nudo.contracts / exports.nudo; list it in
// "files" and record its hash with \`nudo contract --api-hash\`.
import { fn, number, string } from "@nudojs/core";

export const version = string();
export const add = fn({ a: number(), b: number() }, number());
export const legacyAdd = fn({ a: number(), b: number() }, number()).deprecated("use add()");
`,
  },
  directive: {
    kind: "directive",
    summary: "in-source @nudo:contract directives with a shared template import",
    filename: "api.js",
    source: `/// @nudo:import { positive } from "./shapes.nudo.js"

/**
 * @nudo:contract x positive
 * @nudo:contract return positive
 */
export function inc(x) {
  return x + 1;
}
`,
  },
};

export function contractTemplate(kind: string): ContractTemplate | undefined {
  return (TEMPLATES as Record<string, ContractTemplate | undefined>)[kind];
}

export type ContractTemplateResult =
  | { kind: "ok"; template: ContractTemplate }
  | { kind: "error"; error: { path: string; code: string; message: string; suggestion?: string } };

/** Validation + lookup shared by CLI and tests (no process/console side effects). */
export function resolveContractTemplate(
  kind: string | undefined,
  usageErrorCode: string,
): ContractTemplateResult {
  const trimmed = kind?.trim() ?? "";
  if (trimmed.length === 0) {
    return {
      kind: "error",
      error: {
        path: "",
        code: usageErrorCode,
        message: "Usage error: --template needs a template kind",
        suggestion: `choose one of: ${CONTRACT_TEMPLATE_KINDS.join(", ")}`,
      },
    };
  }
  const template = contractTemplate(trimmed);
  if (template === undefined) {
    return {
      kind: "error",
      error: {
        path: "",
        code: usageErrorCode,
        message: `Usage error: unknown contract template '${trimmed}'`,
        suggestion: `choose one of: ${CONTRACT_TEMPLATE_KINDS.join(", ")}`,
      },
    };
  }
  return { kind: "ok", template };
}
