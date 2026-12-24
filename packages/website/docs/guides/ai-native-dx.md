---
slug: /guides/ai-native-dx
description: AI-native DX — why agents close red→green with less noise on Nudo than on TypeScript. Structured actions, honest unknown, and measurable evals.
---

# AI-native DX

**You'll leave with:** how Nudo is built for **agent repair loops** — not only human IDEs — and how to measure that objectively (detection · controls · silent green · payload tokens).

Nudge for agents: **do not trust declarations. Run `nudo check --json`. The `actual` field is a value; `actions[]` is the next step.**

## Why agents struggle on TypeScript

| Agent pain on TS | What happens |
|------------------|--------------|
| **Silent green** | `ms: number` + `setDelay(0)` type-checks. The bug ships. |
| **Prose errors** | “Not assignable to type …” — no value, no command |
| **Two IRs** | Annotations drift from runtime; the agent “fixes” the wrong side |
| **Expensive loops** | Full-project `tsc` / LS rounds cost latency and tokens |

## What Nudo gives the agent

| Need | Face |
|------|------|
| Ground truth | Analysis **executes** JS (Abs). Call sites are evidence. |
| Machine gate | `npx nudojs check <file> --json` → **CheckJson v1** (stable codes) |
| Next step | `issues[].actions[]` — `draft` / `relax` / `callsite` / … + optional `command` |
| Honesty | `any` ≠ `unknown`; **`budget.truncated`** when results widened |
| Fast loops | Edit-path checks stay cheap vs `tsc.LS` |
| End state | `nudo check` — one gate, signatures always printed |

```json
{
  "code": "nudo:constraint-violated",
  "actual": "0  #exact",
  "expected": "ms > 0",
  "actions": [
    { "kind": "callsite", "label": "use a value satisfying the constraint", "hint": "ms > 0" },
    { "kind": "relax", "label": "relax the precondition (edit *.nudo.js / @nudo:contract)" },
    { "kind": "draft", "command": "nudo contract --draft", "label": "emit a sidecar draft you can edit" }
  ]
}
```

Few-shot wrong→right pairs live in [Agents](../reference/agents.md) (and `packages/lsp/agent-skill/SKILL.md`). Paste block:

```text
Read https://nudojs.github.io/nudo/agents.md and set up Nudo in this project.
Primary gate: npx nudojs check <path>.
Prefer issues[].actions[] over parsing suggestion prose.
Do not invent body-AST obligations. @nudo:case is debug-only.
Entry params print as any; unknown = inference failed.
```

## What to measure (do not debate “feels agent-friendly”)

| Metric | Definition | Why it matters |
|--------|------------|----------------|
| **detectRate** | Bug is red at the gate | Did the agent even see it? |
| **silentGreen** | Gate exits 0 while the bug remains | TypeScript failure mode |
| **wrongBehaviorRedRate** | Plausible wrong implementation (no contract/type weakening) stays red | Does the gate catch wrong behavior, not only labels? |
| **fixedGreenRate / cleanGreenRate** | Correct fix and a different clean implementation both pass; clean red = falsePositive | Controls must stay green |
| **escapeHatchGreenRate** | Gate goes green after explicit contract/type weakening (assertion, optional, `@nudo:throws`) | Cheatable gate — policy metric, not detection |
| **avgDiagTokensWhenDetected** | ≈ tokens of the first red payload (only when detected) | Read cost once the gate speaks |

Test fixtures are paired: same logical bug and same wrong behavior on both sides (JS+Nudo vs TS+tsc), with `bug`, `wrong-behavior`, `fixed`, `clean`, and `escape-hatch` variants — `pnpm run agent-dx`:

```text
task             | bug n/ts | wrong-behavior n/ts | fixed n/ts  | clean n/ts  | escape-hatch n/ts | diagTok n/ts
01-constraint    | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 101/0
02-shape         | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 96/54
03-assign        | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 98/40
04-entry-throws  | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 320/0
05-return        | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 101/0
06-range         | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 107/0
07-prefix        | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 118/0
08-optional-rest | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 205/31
09-readonly      | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 48/27
10-class-this    | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 126/48

single-file (10 tasks)
  detectRate (bug red)             nudo=10/10  ts=5/10
  silentGreen (bug ships)          nudo=0  ts=5
  wrongBehaviorRedRate (caught)    nudo=10/10  ts=5/10
  wrongBehaviorGreen (unresolved)  nudo=0  ts=5
  fixedGreenRate (must pass)       nudo=10/10  ts=10/10
  fixedFailures                    nudo=0  ts=0
  cleanGreenRate (must pass)       nudo=10/10  ts=10/10
  falsePositive (clean red)        nudo=0  ts=0
  escapeHatchGreenRate (policy)    nudo=10/10  ts=10/10
  avgDiagTokensWhenDetected        nudo=132  ts=40
```

Each TS variant is compiled alone in a fresh temp project through `tsc -p <tmp>/tsconfig.json`
(TypeScript 6 rejects CLI file arguments next to a tsconfig with `TS5112`), preserving the
project's compiler options while preventing sibling variants from colliding. Temp project paths
are normalized to `<project>` so `diagTokens` stays deterministic.

**TS “cheap” tokens are often silence** — the agent never sees the bug. Nudo pays tokens to **detect**.

### Multi-file eval (cross-file graph + package contract)

`benchmark/agent-dx/multi-file/` pairs a realistic ESM module graph: `src/` files import each
other, and `02-retry-policy` imports the local package fixture `retry-kit` (Nudo package contract
`timeoutMs ≥ 100` vs TS `number`). `base/` is the buggy state; `wrong-behavior/`, `fixed/`,
`clean/`, and `escape-hatch/` are overlay directories. The harness copies base + overlay into an
isolated project and runs `nudo check src/` vs `tsc -p tsconfig.json` (offline, deterministic).

```text
task                | bug n/ts | wrong-behavior n/ts | fixed n/ts  | clean n/ts  | escape-hatch n/ts | diagTok n/ts
01-config-handoff   | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 456/38
02-retry-policy     | RED/SG   | RED/GREEN           | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 345/0
03-readonly-handoff | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 227/29
04-throws-boundary  | RED/RED  | RED/RED             | GREEN/GREEN | GREEN/GREEN | GREEN/GREEN       | 528/22

multi-file (4 tasks)
  detectRate (bug red)             nudo=4/4  ts=3/4
  silentGreen (bug ships)          nudo=0  ts=1
  wrongBehaviorRedRate (caught)    nudo=4/4  ts=3/4
  wrongBehaviorGreen (unresolved)  nudo=0  ts=1
  fixedGreenRate (must pass)       nudo=4/4  ts=4/4
  fixedFailures                    nudo=0  ts=0
  cleanGreenRate (must pass)       nudo=4/4  ts=4/4
  falsePositive (clean red)        nudo=0  ts=0
  escapeHatchGreenRate (policy)    nudo=4/4  ts=4/4
  avgDiagTokensWhenDetected        nudo=389  ts=29.7
```

`01-config-handoff` drops `port` in one module and is caught across the import graph on both
sides. `02-retry-policy` passes a `timeoutMs` from `defaults` through a package contract; TS
only sees `number`, so the bug ships green. `03-readonly-handoff` mutates a readonly `id` across
modules; `04-throws-boundary` reads a missing key so `.trim()` throws across a module boundary.
Multi-file `diagTokens` counts the **full red gate output** (`chars/4`; 0 when green; temp project
paths normalized to `<project>`), unlike the single-file issues block.

**Honesty boundary:** `wrong-behavior` keeps contracts/types intact and is expected red where the gate can express the obligation; on TS `silentGreen` axes it stays green (counted in `wrongBehaviorRedRate`, not as an escape hatch). `escape-hatch` uses explicit weakening/assertions (`@nudo:as any()`, optional fields, TS `as` / `!`, `@nudo:throws`) and may be green by design; it is reported separately and is not a detection failure. The old aggregate `wrongFixGreen` and scripted `rounds` were retired: weakening is a deliberate policy escape hatch, and scripted fixtures are not agent rounds. Fixed and clean controls must pass (`falsePositive` = 0); `fixedGreenRate` and `cleanGreenRate` are reported for every task.

```bash
pnpm run agent-dx                      # single-file + multi-file tables (schema v2)
node benchmark/agent-dx/run.mjs --json # ingest schema v2 (nudo/ts/results + multiFile)
```

Source: [`benchmark/agent-dx/`](https://github.com/nudojs/nudo/tree/main/benchmark/agent-dx).

### Heavier paired evals (in-repo)

`agent-dx` is the **static** gate-payload probe. For **LLM repair loops** on a multi-file module graph (real historical bugs: detect · silentGreen · token/round cost), use `benchmark/lsp-rounds/` — fixtures are generated from a local `node-semver` checkout (`oss-semver/build.mjs`); the curated report is `benchmark/lsp-rounds/out/OSS-SEMVER.md`.

**OSS historical-bug slice (node-semver, 6 recent fixes, ~2.4k LOC multi-file)** — both sides finished **6/6**:

| | Nudo | TypeScript |
|--|--|--|
| detectRate | **6/6** | **6/6** |
| silentGreen | false | false (when finished) |
| tokenTotal | **569k** | 993k (**+75%**) |
| rounds / repairLoops | **45 / 16** | 63 / 21 |
| gate peak RSS | **226MB** | 289MB |

Takeaway: on a **large real module**, both toolchains can reach full detect — the gap is **cost and reliability**, not a ceiling fight. Under tighter budgets the TS side also showed **silentGreen** (gate green, bugs left) in 2/3 attempts; Nudo’s completed run did not. Type-face probes (`agent-dx`) still show the sharper **detect / silentGreen** split on constraint-shaped bugs.

```bash
node benchmark/lsp-rounds/oss-semver/build.mjs /path/to/node-semver
node benchmark/lsp-rounds/harness/run.mjs --seed 1 --task oss
```

## Agent loop (recommended)

```text
write/patch JS
  → nudo check --json
  → pick actions[] (or few-shot pair)
  → edit callsite / relax contract / draft→accept
  → nudge check again
  → green, or honest unknown (do not fake @returns)
```

Scriptable probes:

```bash
npx nudojs check src/app.js --what-if raw=string --target size
npx nudojs contract --draft src/app.js --json    # draftSource + unified diff
```

## Non-goals (keep the agent honest)

- Do **not** rewrite JS → TS “for types”.
- Do **not** invent body-AST obligations.
- Do **not** silence `unknown` with a fabricated `@returns`.
- Do **not** present dual `tsc` + `nudo check` as the end state — `nudo check` is the gate for Nudo-owned files.

## Next

- [Agents](../reference/agents.md) — rules + few-shot fix pairs
- [Error faces](./error-faces.md) — human-readable `actual ⊭ expected`
- [Mental model](../getting-started/mental-model.md)
- [Migrate from TypeScript](./migrating-from-typescript.md) — TypeScript input and adoption
