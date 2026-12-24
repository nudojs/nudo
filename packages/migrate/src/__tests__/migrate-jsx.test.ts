import { parse as babelParse } from "@babel/parser";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigration, planMigration } from "../index.ts";
import { MIGRATE_DIAG } from "../types.ts";
import { createTempProject, type TempProject } from "./tmp-project.ts";

const temps: TempProject[] = [];

afterEach(() => {
  for (const t of temps.splice(0)) t.remove();
});

function makeProject(extra: Record<string, string> = {}): TempProject {
  const project = createTempProject({
    "package.json": JSON.stringify({ name: "jsx-case", private: true, type: "module" }),
    ...extra,
  });
  temps.push(project);
  return project;
}

function parseJsx(code: string): void {
  babelParse(code, { sourceType: "unambiguous", plugins: ["jsx"] });
}

function parseStrictJs(code: string): void {
  babelParse(code, { sourceType: "unambiguous", plugins: [] });
}

describe("migrate toolchain-backed TSX/JSX", () => {
  it("rewrites TSX to .jsx with JSX preserved, TS stripped, and .tsx specifiers rewritten", () => {
    const project = makeProject({
      "vite.config.ts": "export default {};\n",
      "src/ui/Button.tsx": [
        'import type { ReactNode } from "react";',
        "",
        "export interface ButtonProps {",
        "  label: string;",
        "  children?: ReactNode;",
        "}",
        "",
        "// @nudo:pure",
        "export function Button({ label, children }: ButtonProps) {",
        '  const suffix: string = "!";',
        "  return (",
        '    <button className="btn" type="button">',
        "      {label}",
        "      {suffix}",
        "      {children}",
        "    </button>",
        "  );",
        "}",
        "",
      ].join("\n"),
      "src/ui/Label.tsx": [
        "export function Label({ text }: { text: string }) {",
        "  const value = text.trim();",
        '  return <span className="label">{value}</span>;',
        "}",
        "",
      ].join("\n"),
      "src/LegacyBadge.jsx": [
        "export function LegacyBadge() {",
        "  return <em>legacy</em>;",
        "}",
        "",
      ].join("\n"),
      "src/App.tsx": [
        'import { Button } from "./ui/Button";',
        'import { Label } from "./ui/Label.tsx";',
        'import { LegacyBadge } from "./LegacyBadge.jsx";',
        "",
        'const title: string = "Hello";',
        "",
        "export function App() {",
        "  return (",
        "    <main>",
        "      <h1>{title}</h1>",
        "      <Button label={title}>world</Button>",
        "      <Label text={title} />",
        "      <LegacyBadge />",
        "    </main>",
        "  );",
        "}",
        "",
      ].join("\n"),
      "src/main.ts": [
        'import { App } from "./App";',
        "export const root = App();",
        "",
      ].join("\n"),
    });

    const plan = planMigration(["src"], { cwd: project.root });
    expect(plan.ok).toBe(true);
    expect(plan.summary).toMatchObject({ targets: 5, rewrite: 4, skip: 1, reject: 0, errors: 0, warnings: 0 });

    const app = plan.files.find((f) => f.source === "src/App.tsx")!;
    expect(app.action).toBe("rewrite");
    expect(app.target).toBe("src/App.jsx");
    expect(app.specifiers).toEqual({
      "./ui/Button": "./ui/Button.jsx",
      "./ui/Label.tsx": "./ui/Label.jsx",
    });
    expect(app.diagnostics.some((d) => d.code === MIGRATE_DIAG.unsupportedJsx)).toBe(false);
    expect(app.diagnostics.some((d) => d.code === MIGRATE_DIAG.specifierOutsideTarget)).toBe(false);

    const main = plan.files.find((f) => f.source === "src/main.ts")!;
    expect(main.action).toBe("rewrite");
    expect(main.target).toBe("src/main.js");
    expect(main.specifiers).toEqual({ "./App": "./App.jsx" });

    const legacy = plan.files.find((f) => f.source === "src/LegacyBadge.jsx")!;
    expect(legacy.action).toBe("skip");
    expect(legacy.target).toBeNull();
    expect(legacy.reason).toBe("already-jsx");
    expect(legacy.diagnostics).toEqual([]);

    const legacyBefore = project.read("src/LegacyBadge.jsx");
    const applied = applyMigration(["src"], { cwd: project.root, write: true, verify: false });
    expect(applied.ok).toBe(true);
    expect(applied.summary).toMatchObject({ written: 4, unchanged: 1, errors: 0 });

    // Sources are never deleted; existing .jsx is untouched.
    for (const src of ["src/App.tsx", "src/ui/Button.tsx", "src/ui/Label.tsx", "src/LegacyBadge.jsx", "src/main.ts"]) {
      expect(project.exists(src), src).toBe(true);
    }
    expect(project.read("src/LegacyBadge.jsx")).toBe(legacyBefore);

    // TSX emits .jsx targets, never .js.
    expect(project.exists("src/App.js")).toBe(false);
    expect(project.exists("src/ui/Button.js")).toBe(false);
    expect(project.exists("src/ui/Label.js")).toBe(false);
    expect(project.exists("src/App.jsx")).toBe(true);
    expect(project.exists("src/ui/Button.jsx")).toBe(true);
    expect(project.exists("src/ui/Label.jsx")).toBe(true);
    expect(project.exists("src/main.js")).toBe(true);

    const appJsx = project.read("src/App.jsx");
    parseJsx(appJsx);
    expect(appJsx).toContain("<main>");
    expect(appJsx).toContain("<h1>{title}</h1>");
    expect(appJsx).toContain("<Button label={title}>world</Button>");
    expect(appJsx).toContain("<Label text={title} />");
    expect(appJsx).toContain("<LegacyBadge />");
    expect(appJsx).toContain('from "./ui/Button.jsx"');
    expect(appJsx).toContain('from "./ui/Label.jsx"');
    expect(appJsx).toContain('from "./LegacyBadge.jsx"');
    expect(appJsx).not.toMatch(/from "[^"]*\.tsx"/);
    expect(appJsx).not.toContain(": string");

    const buttonJsx = project.read("src/ui/Button.jsx");
    parseJsx(buttonJsx);
    expect(buttonJsx).toContain("<button className=\"btn\" type=\"button\">");
    expect(buttonJsx).toContain("{label}");
    expect(buttonJsx).toContain("{children}");
    expect(buttonJsx).toContain("// @nudo:pure");
    expect(buttonJsx).not.toContain("ButtonProps");
    expect(buttonJsx).not.toContain("ReactNode");
    expect(buttonJsx).not.toContain("interface");
    expect(buttonJsx).not.toContain(": string");
    expect(buttonJsx).not.toContain("import type");

    const labelJsx = project.read("src/ui/Label.jsx");
    parseJsx(labelJsx);
    expect(labelJsx).toContain('<span className="label">{value}</span>');
    expect(labelJsx).not.toContain(": string");

    const mainJs = project.read("src/main.js");
    parseStrictJs(mainJs);
    expect(mainJs).toContain('from "./App.jsx"');
  });

  it("rejects .tsx and .jsx without a supported toolchain and writes nothing", () => {
    const project = makeProject({
      "src/view.tsx": "export function View() { return <div />; }\n",
      "src/widget.jsx": "export function Widget() { return <span />; }\n",
      "src/plain.ts": "export const plain: number = 1;\n",
    });

    const plan = planMigration(["src"], { cwd: project.root });
    expect(plan.ok).toBe(false);
    const bySource = new Map(plan.files.map((f) => [f.source, f]));
    for (const source of ["src/view.tsx", "src/widget.jsx"]) {
      const file = bySource.get(source)!;
      expect(file.action, source).toBe("reject");
      expect(file.target, source).toBeNull();
      expect(file.diagnostics.some((d) => d.code === MIGRATE_DIAG.unsupportedJsx), source).toBe(true);
    }
    expect(bySource.get("src/plain.ts")!.action).toBe("rewrite");

    const applied = applyMigration(["src"], { cwd: project.root, write: true, verify: false });
    expect(applied.ok).toBe(false);
    expect(project.exists("src/view.js")).toBe(false);
    expect(project.exists("src/view.jsx")).toBe(false);
    expect(project.exists("src/widget.js")).toBe(false);
    expect(project.exists("src/plain.js")).toBe(false);
  });

  it("rewrites .tsx specifiers only for targets in the migration set and keeps fail-safe warnings", () => {
    const project = makeProject({
      "vite.config.ts": "export default {};\n",
      "src/Widget.tsx": "export function Widget() { return <div />; }\n",
      "src/consumer.ts": 'import { Widget } from "./Widget.tsx";\nexport const widget = Widget;\n',
      "src/outside.ts": 'import { Widget } from "./Widget.tsx";\nexport const widget = Widget;\n',
      "src/missing.ts": 'import { Gone } from "./Gone.jsx";\nexport const gone = Gone;\n',
    });

    const inSet = planMigration(["src/consumer.ts", "src/Widget.tsx"], { cwd: project.root });
    expect(inSet.ok).toBe(true);
    const consumer = inSet.files.find((f) => f.source === "src/consumer.ts")!;
    expect(consumer.specifiers).toEqual({ "./Widget.tsx": "./Widget.jsx" });
    expect(consumer.diagnostics.some((d) => d.code === MIGRATE_DIAG.specifierOutsideTarget)).toBe(false);
    expect(inSet.files.find((f) => f.source === "src/Widget.tsx")!.target).toBe("src/Widget.jsx");

    const outOfSet = planMigration(["src/outside.ts"], { cwd: project.root });
    expect(outOfSet.ok).toBe(true);
    const outside = outOfSet.files.find((f) => f.source === "src/outside.ts")!;
    expect(outside.action).toBe("rewrite");
    expect(outside.specifiers).toEqual({});
    expect(outside.diagnostics.some((d) => d.code === MIGRATE_DIAG.specifierOutsideTarget)).toBe(true);
    expect(outside.diagnostics.some((d) => d.code === MIGRATE_DIAG.unsupportedJsx)).toBe(false);

    const missing = planMigration(["src/missing.ts"], { cwd: project.root });
    expect(missing.ok).toBe(true);
    const missingFile = missing.files.find((f) => f.source === "src/missing.ts")!;
    expect(missingFile.specifiers).toEqual({});
    expect(missingFile.diagnostics.some((d) => d.code === MIGRATE_DIAG.specifierUnresolved)).toBe(true);
  });

  it("skips existing .jsx inputs when a toolchain is present", () => {
    const project = makeProject({
      "tsup.config.ts": "export default {};\n",
      "src/widget.jsx": "export function Widget() { return <span />; }\n",
    });
    const plan = planMigration(["src"], { cwd: project.root });
    expect(plan.ok).toBe(true);
    expect(plan.files).toHaveLength(1);
    expect(plan.files[0]!.action).toBe("skip");
    expect(plan.files[0]!.target).toBeNull();
    expect(plan.files[0]!.reason).toBe("already-jsx");

    const before = project.read("src/widget.jsx");
    const applied = applyMigration(["src"], { cwd: project.root, write: true, verify: false });
    expect(applied.ok).toBe(true);
    expect(applied.summary.written).toBe(0);
    expect(applied.summary.unchanged).toBe(1);
    expect(project.read("src/widget.jsx")).toBe(before);
  });
});
