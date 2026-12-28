import type { Preset } from './types';

export const GROUP_CONTRACTS = 'Contracts & Check';
export const GROUP_BASIC = 'Language Examples';
export const GROUP_CALLSITE = 'Call-site Contracts';
export const GROUP_SEMANTICS = 'Language Semantics';

// 预设名/分组名的 i18n 文案在 preset-labels.ts（那才是唯一依赖 @docusaurus/Translate
// 的地方）——本模块保持纯数据，测试与别处可无框架导入。

export const presets: Preset[] = [
  {
    mode: 'single',
    group: GROUP_CONTRACTS,
    id: 'refine-positive',
    name: 'Start here — contract + check',
    code: `/// @nudo:import { positive } from "./shapes.nudo.js"
// virtual template: positive = number().gt(0)

/**
 * @nudo:contract x positive
 */
export function needsPositive(x) {
  return x;
}

needsPositive(3);
needsPositive(42);
needsPositive(-1); // ⊭ x > 0 → check gate error
// Contract surface shows handwritten (x: number().gt(0)); evidence shows each call`,
  },
  {
    mode: 'single',
    group: GROUP_CONTRACTS,
    id: 'contract-pass',
    name: 'Passing check — contract satisfied',
    code: `/// @nudo:import { positive, percent } from "./shapes.nudo.js"
/**
 * @nudo:contract price positive
 * @nudo:contract rate percent
 */
export function applyDiscount(price, rate) {
  return price - price * rate;
}

applyDiscount(100, 20);
applyDiscount(50, 10);
// Every call satisfies the handwritten contract: check gate is green`,
  },
  {
    mode: 'single',
    group: GROUP_CONTRACTS,
    id: 'observe-scale',
    name: 'Observe — call sites are evidence',
    code: `// Call sites are evidence: each call folds to its own concrete result.
export function scale(x) {
  return x + 1;
}

export function area(width, height) {
  return width * height;
}

scale(5);
scale(0);
area(3, 4);`,
  },
  {
    mode: 'single',
    group: GROUP_CONTRACTS,
    id: 'debug-case',
    name: 'Debug witness — @nudo:case is optional',
    code: `/**
 * @nudo:case "premium discount" (100, 0.2)
 * @nudo:case "small order" (10, 0.1)
 */
export function discount(price, rate) {
  return price - price * rate;
}`,
  },
  {
    mode: 'sidecar',
    group: GROUP_CONTRACTS,
    id: 'sidecar-scale',
    name: 'Sidecar contract — gate call sites',
    mainFile: 'calc.js',
    mainCode: `export function scale(x) {
  return x + 1;
}

export function discount(price) {
  return price * 0.9;
}

scale(5);
scale(0); // violates the sidecar — x must be > 0
discount(100);
discount(0); // violates the sidecar — price must be > 0`,
    sidecarFile: 'calc.nudo.js',
    sidecarCode: `import { number, fn } from "@nudojs/core";

export const scale = fn({ x: number().gt(0) }, number());
export const discount = fn({ price: number().gt(0) }, number());`,
  },
  { mode: 'single', group: GROUP_BASIC, id: 'basic-subtract', name: 'Call-site subtraction', code: `export function orderTotal(price, qty, coupon = 0) {
  return price * qty - coupon;
}

orderTotal(12, 3);
orderTotal(12, 3, 5);
orderTotal(0.5, 4, 0);` },
  { mode: 'single', group: GROUP_BASIC, id: 'string-transform', name: 'String Transform', code: `export function label(input) {
  if (typeof input === "string") return "#" + input.trim().toLowerCase();
  if (typeof input === "number") return "#" + input.toFixed(1);
  if (Array.isArray(input)) return "#" + input.join("-");
  return "#unknown";
}

label("  Hello World  ");
label(42);
label(["a", "b"]);` },
  { mode: 'single', group: GROUP_BASIC, id: 'array-map', name: 'Array Map', code: `export function tagNames(names) {
  return names.map((name) => "user:" + name.toLowerCase());
}

tagNames(["Ada", "Grace"]);
tagNames([]);
tagNames(["Linus"]);` },
  { mode: 'single', group: GROUP_BASIC, id: 'object-property', name: 'Object Property', code: `export function profileCard(user) {
  return user.name + " (" + user.role + ")";
}

profileCard({ name: "Ada", role: "admin" });
profileCard({ name: "Bob", role: "member", active: true });` },
  { mode: 'single', group: GROUP_BASIC, id: 'conditional-return', name: 'Conditional Return', code: `export function shipping(weight, express) {
  if (express) return weight > 5 ? 25 : 12;
  return weight > 10 ? 10 : 5;
}

shipping(2, true);
shipping(8, true);
shipping(12, false);` },
  { mode: 'single', group: GROUP_BASIC, id: 'function-compose', name: 'Function Composition', code: `function trim(x) { return x.trim(); }
function lower(x) { return x.toLowerCase(); }
function slug(x) { return "item-" + x; }

export function sku(raw) {
  return slug(lower(trim(raw)));
}

sku("  Widget Pro  ");
sku("  Pro  ");` },
  { mode: 'single', group: GROUP_BASIC, id: 'null-handling', name: 'Null Handling', code: `export function displayName(user) {
  const name = user?.name || "Anonymous";
  return "Hello, " + name;
}

displayName({ name: "Ada" });
displayName({});
displayName(null);` },
  { mode: 'single', group: GROUP_BASIC, id: 'type-guard', name: 'Type Guard', code: `export function coerce(value) {
  if (typeof value === "string") return value + "!";
  if (typeof value === "number") return value * 2;
  if (typeof value === "boolean") return value ? "yes" : "no";
  return "other";
}

coerce("hi");
coerce(21);
coerce(false);` },
  { mode: 'single', group: GROUP_BASIC, id: 'recursion', name: 'Recursion', code: `export function factorial(n) {
  if (n <= 1) return 1;
  return n * factorial(n - 1);
}

factorial(3);` },
  { mode: 'single', group: GROUP_BASIC, id: 'spread-operator', name: 'Spread Operator', code: `export function mergeConfig(defaults, overrides) {
  return { ...defaults, ...overrides };
}

const defaults = { host: "localhost", port: 8080, tls: false };
mergeConfig(defaults, { port: 3000 });
mergeConfig(defaults, { host: "api.example.com", tls: true });` },
  { mode: 'single', group: GROUP_BASIC, id: 'ternary-operator', name: 'Ternary Operator', code: `export function ticketPrice(age) {
  return age < 6 ? 0 : age < 65 ? 18 : 12;
}

ticketPrice(3);
ticketPrice(30);
ticketPrice(70);` },
  { mode: 'single', group: GROUP_BASIC, id: 'default-param', name: 'Default Parameter', code: `export function formatPrice(amount, currency = "USD", rate = 1) {
  return (amount * rate).toFixed(2) + " " + currency;
}

formatPrice(12.5);
formatPrice(12.5, "EUR", 0.9);` },
  { mode: 'single', group: GROUP_BASIC, id: 'discriminated-union', name: 'Discriminated Union', code: `export function area(shape) {
  switch (shape.kind) {
    case "circle":
      return Math.round(Math.PI * shape.radius ** 2);
    case "rect":
      return shape.width * shape.height;
    case "triangle":
      return (shape.base * shape.height) / 2;
  }
}

area({ kind: "circle", radius: 3 });
area({ kind: "rect", width: 4, height: 5 });
area({ kind: "triangle", base: 6, height: 4 });` },
  { mode: 'single', group: GROUP_BASIC, id: 'optional-chaining', name: 'Optional Chaining', code: `export function contactEmail(config) {
  return config.user?.profile?.email ?? config.user?.email ?? "n/a";
}

contactEmail({ user: { profile: { email: "ada@example.com" } } });
contactEmail({ user: { email: "bob@example.com" } });
contactEmail({});` },
  { mode: 'single', group: GROUP_BASIC, id: 'truthiness-narrowing', name: 'Truthiness Narrowing', code: `export function cleanNote(note) {
  if (!note) return "(empty)";
  return note.trim().toLowerCase();
}

cleanNote("  Hello  ");
cleanNote("");
cleanNote(null);` },
  { mode: 'single', group: GROUP_BASIC, id: 'isarray-narrowing', name: 'Array.isArray Narrowing', code: `export function countItems(items) {
  if (!Array.isArray(items)) return items === null ? 0 : 1;
  return items.length;
}

countItems([1, 2, 3]);
countItems("single");
countItems(null);` },
  { mode: 'single', group: GROUP_BASIC, id: 'in-operator', name: 'in Operator Narrowing', code: `export function handleEvent(event) {
  if ("payload" in event) return "payload: " + event.payload;
  if ("error" in event) return "error: " + event.error;
  return "ping";
}

handleEvent({ type: "data", payload: 42 });
handleEvent({ type: "fail", error: "timeout" });
handleEvent({ type: "ping" });` },

  {
    mode: 'callsite',
    group: GROUP_CALLSITE,
    id: 'cs-formatname',
    name: 'formatName — implicit contract from call sites',
    libFile: 'util.js',
    libCode: `export function formatName(first, last) {
  return first.charAt(0) + ". " + last;
}`,
    testFile: 'test.js',
    testCode: `import { formatName } from './util';

const ada = formatName('Ada', 'Lovelace');
const grace = formatName('Grace', 'Hopper');`,
    exportName: 'formatName',
    paramCount: 2,
  },
  {
    mode: 'callsite',
    group: GROUP_CALLSITE,
    id: 'cs-wait',
    name: 'wait — Promise observed contract',
    libFile: 'util.js',
    libCode: `export function wait(fn) {
  return new Promise((resolve) => resolve(fn()));
}`,
    testFile: 'test.js',
    testCode: `import { wait } from './util';

const p = wait(() => 'done');
const q = wait(() => 42);`,
    exportName: 'wait',
    paramCount: 1,
  },
  {
    mode: 'callsite',
    group: GROUP_CALLSITE,
    id: 'cs-uniq',
    name: 'uniq — Set iteration contract',
    libFile: 'util.js',
    libCode: `export function uniq(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}`,
    testFile: 'test.js',
    testCode: `import { uniq } from './util';

const tags = uniq(['api', 'web', 'api', 'cli']);
const ids = uniq([3, 1, 3]);`,
    exportName: 'uniq',
    paramCount: 1,
  },
  {
    mode: 'callsite',
    group: GROUP_CALLSITE,
    id: 'cs-flat',
    name: 'flatten — recursive call contract',
    libFile: 'util.js',
    libCode: `export function flatten(items, out = []) {
  for (const item of items) {
    if (Array.isArray(item)) flatten(item, out);
    else out.push(item);
  }
  return out;
}`,
    testFile: 'test.js',
    testCode: `import { flatten } from './util';

const list = flatten([1, [2, 3], [4]]);`,
    exportName: 'flatten',
    paramCount: 2,
  },

  { mode: 'single', group: GROUP_SEMANTICS, id: 'promise-resolve-scan', name: 'Promise Resolve Scan', code: `export function wait(fn) {
  return new Promise((resolve) => {
    const result = fn();
    resolve(result);
  });
}

wait(() => "done");
wait(() => 42);` },
  { mode: 'single', group: GROUP_SEMANTICS, id: 'set-iteration', name: 'Set Iteration (for-of)', code: `export function uniqueTags(tags) {
  const seen = new Set();
  const result = [];
  for (const tag of tags) {
    if (!seen.has(tag)) {
      seen.add(tag);
      result.push(tag);
    }
  }
  return result;
}

uniqueTags(["api", "web", "api", "cli"]);
uniqueTags([3, 1, 3]);` },
  { mode: 'single', group: GROUP_SEMANTICS, id: 'recursive-flatten', name: 'Recursive Flatten', code: `export function flatten(items, out = []) {
  for (const item of items) {
    if (Array.isArray(item)) flatten(item, out);
    else out.push(item);
  }
  return out;
}

flatten([1, [2, 3], [4]]);` },
  { mode: 'single', group: GROUP_SEMANTICS, id: 'in-brand-check', name: 'in-operator Brand Check', code: `export function readCache(entry) {
  if ("cachedAt" in entry) return "cached:" + entry.cachedAt;
  return "miss";
}

readCache({ cachedAt: 1700000000, value: "x" });
readCache({ value: "x" });` },
];
