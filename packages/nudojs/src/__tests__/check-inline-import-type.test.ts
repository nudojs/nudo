/**
 * Route A：TypeScript 类型注解在默认 `nudo check` 中被剥除并忽略。
 *
 * 这里此前用于钉住 `import("./sub/types").User` / `import type { User }` 等
 * 注解经 `annotationEnvForFile` 解析进入口域；路线 A 后默认分析不再读取
 * 任何 TS 注解，`.ts` 与剥除注解后的等价 `.js` 必须给出相同的签名与诊断，
 * 也不再产生 `nudo:annotation-unresolved`。注解只在显式场景使用
 * （`contract --from-dts` / LSP 展示；`export --format dts` 不读注解）。
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { type CheckJson } from "@nudojs/core";
import { runCheck } from "../commands/check.ts";
import { tmpProject } from "./helpers/tmp-project.ts";

const USER_TYPES = `export interface User {
  name: string;
  age: number;
}
`;

async function checkJson(files: Record<string, string>, entry: string): Promise<CheckJson> {
  const dir = tmpProject("nudo-inline-import-type-", files);
  const collected: CheckJson[] = [];
  await runCheck(join(dir, entry), { json: true, jsonCollect: collected });
  return collected[0];
}

function sigOf(json: CheckJson, name: string): string {
  const s = json.signatures.find((x) => x.name === name);
  if (!s) return `<no signature ${name}>`;
  const params = s.params.map((p, i) => `${p}: ${s.paramTypes?.[i] ?? "?"}`).join(", ");
  return `${s.name}(${params}) => ${s.display}`;
}

const codesOf = (json: CheckJson): string[] => json.issues.map((i) => i.code);

describe("TS annotations in nudo check (Route A: stripped and ignored)", () => {
  it("inline import type and import type do not seed entry domains and match stripped JS", async () => {
    const tsInline = await checkJson(
      {
        "lib.ts": `export function take(u: import("./sub/types").User): string {
  return u.name;
}
`,
        "sub/types.ts": USER_TYPES,
      },
      "lib.ts",
    );
    const tsNamed = await checkJson(
      {
        "lib.ts": `import type { User } from "./sub/types";
export function take(u: User): string {
  return u.name;
}
`,
        "sub/types.ts": USER_TYPES,
      },
      "lib.ts",
    );
    const js = await checkJson(
      {
        "lib.js": `export function take(u) {
  return u.name;
}
`,
      },
      "lib.js",
    );
    expect(codesOf(tsInline)).not.toContain("nudo:annotation-unresolved");
    expect(codesOf(tsNamed)).not.toContain("nudo:annotation-unresolved");
    expect(sigOf(tsInline, "take")).toContain("u: any");
    expect(sigOf(tsNamed, "take")).toBe(sigOf(tsInline, "take"));
    expect(sigOf(js, "take")).toBe(sigOf(tsInline, "take"));
    expect(codesOf(tsInline)).toEqual(codesOf(js));
    expect(tsInline.ok).toBe(js.ok);
  });

  it("missing inline import module is not an annotation error (annotations ignored)", async () => {
    const json = await checkJson(
      {
        "lib.ts": `export function take(u: import("./sub/missing").User): string {
  return u.name;
}
`,
      },
      "lib.ts",
    );
    expect(codesOf(json)).not.toContain("nudo:annotation-unresolved");
    expect(sigOf(json, "take")).toContain("u: any");
  });
});
