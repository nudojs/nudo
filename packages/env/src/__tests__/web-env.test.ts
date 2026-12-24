/**
 * Web env face：ES globals + Fetch/URL/DOM；不声明会遮蔽宿主内建的全局。
 */
import { describe, it, expect } from "vitest";
import { defineEnv } from "../web.ts";
import { formatShape, litValue, getFnImpl, absOnly, strLit } from "@nudojs/core";
import type { Abs } from "@nudojs/core";
import { checkWeb } from "./env-helpers-globals.ts";

type Env = ReturnType<typeof defineEnv>;

const shapeOf = (a: Abs | undefined, label: string): string => {
  expect(a, `expected Abs at ${label}`).toBeTruthy();
  return formatShape(a!);
};

function walk(a: Abs | undefined, ...keys: string[]): Abs | undefined {
  let cur = a;
  for (const k of keys) {
    if (!cur) return undefined;
    if (cur.shape.k === "brand") cur = cur.shape.shape as Abs | undefined;
    if (!cur || cur.shape.k !== "obj") return undefined;
    cur = cur.shape.slots[k]?.value;
  }
  return cur;
}

const globalOf = (env: Env, name: string): Abs => {
  const g = env.globals[name];
  expect(g, `global "${name}" missing`).toBeTruthy();
  return g!;
};

const staticSlot = (a: Abs | undefined, name: string): Abs | undefined => {
  if (!a || a.shape.k !== "fn") return undefined;
  return (a.shape as { slots?: Record<string, { value: Abs }> }).slots?.[name]?.value;
};

const instanceOf = (a: Abs): Abs => (a.shape.k === "fn" && a.shape.returnType ? a.shape.returnType : a);

describe("web env", () => {
  const env = defineEnv();

  it("加载并合并 ES globals", () => {
    expect(env.globals).toBeTypeOf("object");
    for (const name of ["JSON", "Math", "Promise", "console"]) expect(env.globals[name], name).toBeTruthy();
  });

  it("fetch / Request / Response 面", () => {
    expect(shapeOf(globalOf(env, "fetch"), "fetch")).toContain("=>");
    const Request = instanceOf(globalOf(env, "Request"));
    for (const name of ["json", "text", "arrayBuffer", "clone"]) expect(shapeOf(walk(Request, name), `Request.${name}`)).toContain("=>");
    expect(shapeOf(walk(Request, "method"), "Request.method")).toContain("string");
    expect(walk(Request, "status"), "Request.status").toBeUndefined();
    expect(walk(Request, "ok"), "Request.ok").toBeUndefined();

    const ResponseCtor = globalOf(env, "Response");
    for (const name of ["json", "redirect", "error"]) expect(shapeOf(staticSlot(ResponseCtor, name), `Response.${name}`)).toContain("=>");
    const Response = instanceOf(ResponseCtor);
    expect(shapeOf(walk(Response, "status"), "Response.status")).toContain("number");
    expect(shapeOf(walk(Response, "ok"), "Response.ok")).toContain("bool");
  });

  it("URL / URLSearchParams 字面量折叠与成员", () => {
    const URLFn = globalOf(env, "URL");
    const folded = absOnly(getFnImpl(URLFn)!.apply!([strLit("https://example.com/a?b=1")]));
    expect(litValue(walk(folded, "href")!)).toEqual({ ok: true, value: "https://example.com/a?b=1" });
    expect(litValue(walk(folded, "origin")!)).toEqual({ ok: true, value: "https://example.com" });
    expect(shapeOf(walk(folded, "searchParams"), "URL.searchParams")).toBeTruthy();
    expect(shapeOf(walk(folded, "toString"), "URL.toString")).toContain("=>");

    const params = instanceOf(globalOf(env, "URLSearchParams"));
    for (const name of ["append", "get", "has", "set", "toString"]) expect(shapeOf(walk(params, name), `URLSearchParams.${name}`)).toContain("=>");
    expect(shapeOf(walk(params, "size"), "URLSearchParams.size")).toContain("number");
  });

  it("timers / storage / DOM / crypto / 未声明全局", () => {
    for (const name of ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"]) {
      expect(shapeOf(globalOf(env, name), name)).toContain("=>");
    }
    expect(env.globals["queueMicrotask"]).toBeUndefined();

    for (const name of ["localStorage", "sessionStorage"] as const) {
      const store = globalOf(env, name);
      for (const m of ["getItem", "setItem", "removeItem", "clear", "key"]) expect(shapeOf(walk(store, m), `${name}.${m}`)).toContain("=>");
      expect(shapeOf(walk(store, "length"), `${name}.length`)).toContain("number");
    }

    const document = globalOf(env, "document");
    for (const name of ["getElementById", "querySelector", "createElement"]) expect(shapeOf(walk(document, name), `document.${name}`)).toContain("=>");
    expect(shapeOf(walk(document, "title"), "document.title")).toContain("string");
    const navigator = globalOf(env, "navigator");
    expect(shapeOf(walk(navigator, "userAgent"), "navigator.userAgent")).toContain("string");
    expect(shapeOf(walk(navigator, "clipboard", "writeText"), "clipboard.writeText")).toContain("=>");
    expect(shapeOf(walk(globalOf(env, "history"), "pushState"), "history.pushState")).toContain("=>");
    expect(shapeOf(walk(globalOf(env, "location"), "href"), "location.href")).toContain("string");

    const crypto = globalOf(env, "crypto");
    expect(shapeOf(walk(crypto, "randomUUID"), "crypto.randomUUID")).toContain("=>");
    expect(shapeOf(walk(crypto, "subtle", "digest"), "crypto.subtle.digest")).toContain("=>");
    expect(shapeOf(walk(globalOf(env, "performance"), "now"), "performance.now")).toContain("=>");
    const AbortController = globalOf(env, "AbortController");
    expect(shapeOf(AbortController, "AbortController")).toContain("=>");
    expect(shapeOf(walk(instanceOf(AbortController), "abort"), "AbortController.abort")).toContain("=>");

    for (const name of ["atob", "btoa", "TextEncoder", "TextDecoder", "structuredClone"]) {
      expect(env.globals[name], `${name} must not be declared`).toBeUndefined();
    }
  });
});

describe("web env 的标准观察器与 Notification", () => {
  const env = defineEnv();
  const isOpenBrand = (a: Abs): boolean => {
    const inner = a.shape.k === "brand" ? (a.shape as { shape?: Abs }).shape : undefined;
    return !!inner && inner.shape.k === "obj" && (inner.shape as { open?: boolean }).open === true;
  };

  it("四个全局已声明为可构造器，实例面成员齐备且是开放对象", () => {
    for (const name of ["MutationObserver", "ResizeObserver", "ReportingObserver", "Notification"] as const) {
      const ctor = globalOf(env, name);
      expect(ctor.shape.k, name).toBe("fn");
      expect((ctor.shape as { ctor?: boolean }).ctor, name).toBe(true);
      expect((ctor.shape as { returnType?: Abs }).returnType?.shape.k, name).toBe("brand");
      expect(isOpenBrand(instanceOf(ctor)), `${name} instance`).toBe(true);
    }

    const mutation = instanceOf(globalOf(env, "MutationObserver"));
    for (const name of ["observe", "disconnect", "takeRecords"]) {
      expect(shapeOf(walk(mutation, name), `MutationObserver.${name}`)).toContain("=>");
    }
    const resize = instanceOf(globalOf(env, "ResizeObserver"));
    for (const name of ["observe", "unobserve", "disconnect"]) {
      expect(shapeOf(walk(resize, name), `ResizeObserver.${name}`)).toContain("=>");
    }
    const reporting = instanceOf(globalOf(env, "ReportingObserver"));
    for (const name of ["observe", "disconnect", "takeRecords"]) {
      expect(shapeOf(walk(reporting, name), `ReportingObserver.${name}`)).toContain("=>");
    }
    const notification = instanceOf(globalOf(env, "Notification"));
    for (const name of ["close", "addEventListener", "removeEventListener", "dispatchEvent"]) {
      expect(shapeOf(walk(notification, name), `Notification.${name}`)).toContain("=>");
    }
    expect(shapeOf(walk(notification, "title"), "Notification.title")).toContain("string");
    expect(shapeOf(walk(notification, "silent"), "Notification.silent")).toContain("bool");
    expect(shapeOf(staticSlot(globalOf(env, "Notification"), "permission"), "Notification.permission")).toContain("string");
    expect(shapeOf(staticSlot(globalOf(env, "Notification"), "requestPermission"), "Notification.requestPermission")).toContain("=>");
  });

  it("引擎：构造与调用零 ReferenceError / 零 may-throw", () => {
    const out = checkWeb(`
      export function observeMutations() { const mo = new MutationObserver(() => {}); mo.observe(document.body); return mo; }
      export function observeResize() { const ro = new ResizeObserver(() => {}); ro.observe(document.body); return ro; }
      export function report() { const ro = new ReportingObserver(() => {}); ro.observe(); return ro.takeRecords(); }
      export function notify() { return new Notification("x"); }
      export function permission() { return [Notification.permission, Notification.requestPermission()]; }
      export function closeIt() { return new Notification("x").close(); }
    `);
    expect(out.errorCodes).toEqual([]);
    expect(out.throwBrands).toEqual([]);
    expect(out.issues.filter((i) => /ReferenceError/.test(i.message))).toEqual([]);
    const byName = new Map(out.signatures.map((s) => [s.name, s.display]));
    expect(byName.get("observeMutations")).toContain("MutationObserver");
    expect(byName.get("observeResize")).toContain("ResizeObserver");
    expect(byName.get("notify")).toContain("Notification");
    expect(byName.get("closeIt")).toBe("undefined");
  });
});

describe("window / self 共享 DOM 全局对象", () => {
  const env = defineEnv();
  type HostSurfaceFacet = { props: readonly string[]; methods: readonly string[] };
  const surfaceOf = (a: Abs | undefined): HostSurfaceFacet | undefined =>
    (a as { facets?: { hostSurface?: HostSurfaceFacet } } | undefined)?.facets?.hostSurface;

  it("window 与 self 是同一对象，成员复用已建模全局 Abs", () => {
    const win = globalOf(env, "window");
    const self = globalOf(env, "self");
    expect(win).toBe(self);
    expect(win.shape.k).toBe("obj");

    const shared = [
      "document",
      "navigator",
      "location",
      "history",
      "localStorage",
      "sessionStorage",
      "console",
      "crypto",
      "performance",
      "screen",
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "alert",
      "matchMedia",
      "getComputedStyle",
      "fetch",
      "indexedDB",
      "caches",
    ] as const;
    for (const name of shared) {
      expect(walk(win, name), `window.${name}`).toBe(globalOf(env, name));
    }

    const surface = surfaceOf(win);
    expect(surface, "window hostSurface").toBeTruthy();
    expect(surface?.props).toContain("innerWidth");
    expect(surface?.methods).toContain("addEventListener");
    expect(surface?.methods).toContain("requestIdleCallback");
    expect(surface?.props).not.toContain("document");
    expect(surface?.methods).not.toContain("setTimeout");
  });

  it("documentElement / body / head 与 style 是宿主对象面", () => {
    const doc = globalOf(env, "document");
    const style = walk(doc, "documentElement", "style");
    expect(style, "document.documentElement.style").toBeTruthy();
    for (const name of ["documentElement", "body", "head"] as const) {
      const el = walk(doc, name);
      expect(el?.shape.k, name).toBe("obj");
      expect(walk(el, "style"), `${name}.style`).toBe(style);
    }
    const elSurface = surfaceOf(walk(doc, "documentElement"));
    expect(elSurface?.props).toContain("offsetWidth");
    expect(elSurface?.methods).toContain("getBoundingClientRect");
    const styleSurface = surfaceOf(style);
    expect(styleSurface?.props).toContain("webkitAppearance");
    // Blink / WebKit 的历史大写厂商别名不在 lib.dom，但浏览器实有：名字集必须覆盖，
    // 否则会被折成 exact undefined。
    expect(styleSurface?.props).toContain("WebkitAppearance");
    expect(shapeOf(walk(style, "setProperty"), "style.setProperty")).toContain("=>");
    expect(shapeOf(walk(doc, "createElement"), "document.createElement")).toContain("=>");
    expect(shapeOf(globalOf(env, "getComputedStyle"), "getComputedStyle")).toContain("=>");
  });
});
