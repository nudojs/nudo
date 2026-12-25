/**
 * Govern residual mutable Abs side tables under fork/switch heap transactions.
 *
 * Migrated with monotonic identity codecs (snapshot/path-copy views inherit
 * them; rollback never deletes or rebinds an established identity):
 * - `key/symbol-id.ts` symbolMeta
 * - `len-sharing.ts` domainShared
 * - `state/class-registry.ts` fnParentNames / knownEmptyInstanceCtors /
 *   fnProtos / fnProtoObjs
 * - `builtins/ctor.ts` builtinCtorByAbs / protoBrandSpecs
 * - `exec/runtime/containers/member.ts` genProtoByFn
 *
 * Retained outside transactions as stable identity/cache/session tables:
 * - `builtins/ctor.ts` protoBrandByIdentity / protoBrandByName / builtinCtorByName
 * - `exec/runtime/containers/member.ts` classMethodValues
 * - `exec/runtime/containers/obj.ts` liveContainers / liveCopyRoots
 */
import { describe, it, expect, beforeEach } from "vitest";
import { abs, anyAbs, numLit, strLit, type Abs } from "../abs.ts";
import { absFunction, fnTypePredicateOf, setFnTypePredicate } from "../abs-fn.ts";
import { formatAbs } from "../format/format.ts";
import { objOf, type ObjShape } from "../objects.ts";
import { $get } from "../exec/runtime/containers/member.ts";
import {
  $snap,
  beginHeapFork,
  endHeapFork,
  materializePendingSnapshots,
  noteHeapWrite,
  popHeapArm,
  pushHeapArm,
  resetHeapTransactionForTest,
} from "../exec/runtime/heap-transaction.ts";
import {
  isAbstractKeySymbol,
  markSymbolAbstractKey,
  registerSymbolMeta,
  symbolDescriptionAbs,
  symbolIdOf,
} from "../key/symbol-id.ts";
import { isDomainShared, markDomainShared } from "../len-sharing.ts";
import {
  attachClassSpec,
  ensureFnParentName,
  fnProtoOf,
  getEvalClass,
  isFnProtoAbs,
  markKnownEmptyInstanceCtor,
  type EvalClassSpec,
} from "../state/class-registry.ts";
import { markClassValue } from "../class-mark.ts";
import {
  builtinCtorAbs,
  builtinCtorNameOf,
  protoBrandForSpec,
  protoBrandSpecOf,
} from "../builtins/ctor.ts";
import { $copy, $syncLive, markLiveContainer } from "../exec/runtime/containers/obj.ts";
import { call, resetEngineCaches } from "./eval-helpers.ts";

function unionValues(r: { result: Abs }): string[] {
  const text = (formatAbs(r.result) ?? "").replace(/\s+#[a-z]+.*$/, "").trim();
  return text
    .split(/\s+\|\s+/)
    .map((s) => s.trim())
    .sort();
}

function symbolAbs(): Abs {
  return abs({ k: "prim", type: "symbol" }, undefined, undefined, "path");
}

beforeEach(() => {
  resetEngineCaches();
  resetHeapTransactionForTest();
});

describe("migrated symbolMeta codec", () => {
  it("restores identity/description on rollback and keeps abstract-key conservative on merge", () => {
    const sym = symbolAbs();
    const desc = strLit("sym");
    registerSymbolMeta(sym, desc);
    const id = symbolIdOf(sym);
    expect(id).toBeDefined();

    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(sym);
    // A re-registration in the arm must not steal the baseline identity.
    registerSymbolMeta(sym, strLit("changed"));
    markSymbolAbstractKey(sym);
    expect(isAbstractKeySymbol(sym)).toBe(true);
    popHeapArm();

    expect(symbolIdOf(sym)).toBe(id);
    expect(symbolDescriptionAbs(sym)).toBe(desc);
    // Conservative marker is retained even though baseline lacked it.
    expect(isAbstractKeySymbol(sym)).toBe(true);

    pushHeapArm();
    noteHeapWrite(sym);
    popHeapArm();
    endHeapFork();

    expect(symbolIdOf(sym)).toBe(id);
    expect(symbolDescriptionAbs(sym)).toBe(desc);
    expect(isAbstractKeySymbol(sym)).toBe(true);
  });

  it("does not delete metadata created in an arm (interned symbol identity is monotonic)", () => {
    const sym = symbolAbs();
    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(sym);
    registerSymbolMeta(sym, strLit("created-in-arm"));
    const id = symbolIdOf(sym);
    expect(id).toBeDefined();
    popHeapArm();

    expect(symbolIdOf(sym)).toBe(id);
    expect(symbolDescriptionAbs(sym)).toBeDefined();

    pushHeapArm();
    popHeapArm();
    endHeapFork();
    expect(symbolIdOf(sym)).toBe(id);
  });
});

describe("migrated monotonic identity markers", () => {
  it("domainShared rides snapshot views and is never dropped by rollback/merge", () => {
    const el = objOf({ x: { value: numLit(0) } });
    markDomainShared(el);

    const view = $snap(el);
    expect(view).not.toBe(el);
    expect(isDomainShared(view)).toBe(true);

    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(el);
    (el.shape as ObjShape).slots.x = { value: numLit(1) };
    popHeapArm();
    expect(isDomainShared(el)).toBe(true);

    pushHeapArm();
    popHeapArm();
    endHeapFork();
    expect(isDomainShared(el)).toBe(true);
    expect(isDomainShared(view)).toBe(true);
  });

  it("fn identity tables (parent name / known-empty / fnProtos / fnProtoObjs) ride snapshot views", () => {
    const fn = absFunction([], { apply: () => numLit(0) });
    const proto = fnProtoOf(fn);
    expect(isFnProtoAbs(proto)).toBe(true);
    markKnownEmptyInstanceCtor(fn);
    const fnName = ensureFnParentName(fn);
    expect(getEvalClass(fnName)?.knownEmptyInstance).toBe(true);

    const fnView = $snap(fn);
    expect(fnProtoOf(fnView)).toBe(proto);
    expect(ensureFnParentName(fnView)).toBe(fnName);

    const protoView = $snap(proto);
    expect(isFnProtoAbs(protoView)).toBe(true);

    // known-empty marker alone (no fnParentNames entry yet) still rides views.
    const emptyFn = absFunction([], { apply: () => numLit(1) });
    markKnownEmptyInstanceCtor(emptyFn);
    const emptyView = $snap(emptyFn);
    const emptyName = ensureFnParentName(emptyView);
    expect(getEvalClass(emptyName)?.knownEmptyInstance).toBe(true);
  });

  it("fnTypePredicates ride snapshot views and survive rollback/merge", () => {
    const fn = absFunction([], { apply: () => numLit(0) });
    const predicate = { paramIndex: 0, typeOf: "number" };
    setFnTypePredicate(fn, predicate);
    expect(fnTypePredicateOf(fn)).toEqual(predicate);

    const view = $snap(fn);
    expect(fnTypePredicateOf(view)).toEqual(predicate);

    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(fn);
    popHeapArm();
    expect(fnTypePredicateOf(fn)).toEqual(predicate);

    pushHeapArm();
    popHeapArm();
    endHeapFork();
    expect(fnTypePredicateOf(fn)).toEqual(predicate);
    expect(fnTypePredicateOf(view)).toEqual(predicate);
  });

  it("fnProtos mapping first materialized in an arm survives rollback with stable identity", () => {
    const fn = absFunction([], { apply: () => numLit(0) });
    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(fn);
    const proto = fnProtoOf(fn);
    popHeapArm();

    expect(fnProtoOf(fn)).toBe(proto);
    pushHeapArm();
    popHeapArm();
    endHeapFork();
    expect(fnProtoOf(fn)).toBe(proto);
    expect(isFnProtoAbs(proto)).toBe(true);
  });
});

describe("migrated brand/ctor/gen-proto identity tables", () => {
  it("builtinCtorByAbs and protoBrandSpecs ride snapshot views and survive merge", () => {
    const spec: EvalClassSpec = { name: "CodecProbeClass", methods: { m: () => numLit(0) } };
    const proto = protoBrandForSpec(spec);
    expect(protoBrandSpecOf(proto)).toBe(spec);

    const protoView = $snap(proto);
    expect(protoBrandSpecOf(protoView)).toBe(spec);

    const ctor = builtinCtorAbs("Array");
    expect(builtinCtorNameOf(ctor)).toBe("Array");
    const ctorView = $snap(ctor);
    expect(builtinCtorNameOf(ctorView)).toBe("Array");

    beginHeapFork();
    pushHeapArm();
    noteHeapWrite(proto);
    popHeapArm();
    expect(protoBrandSpecOf(proto)).toBe(spec);
    expect(builtinCtorNameOf(ctor)).toBe("Array");

    pushHeapArm();
    popHeapArm();
    endHeapFork();
    expect(protoBrandSpecOf(proto)).toBe(spec);
    expect(builtinCtorNameOf(ctor)).toBe("Array");
  });

  it("protoBrandByIdentity cache stays stable across arms (not rolled back)", () => {
    const spec: EvalClassSpec = { name: "CodecCacheProbe" };
    beginHeapFork();
    pushHeapArm();
    const first = protoBrandForSpec(spec);
    popHeapArm();

    pushHeapArm();
    const second = protoBrandForSpec(spec);
    popHeapArm();
    endHeapFork();

    expect(second).toBe(first);
    expect(protoBrandForSpec(spec)).toBe(first);
  });

  it("classMethodValues cache identity resolves through a class value snapshot view", () => {
    const spec: EvalClassSpec = {
      name: "CodecMethodProbe",
      staticMethods: { m: () => numLit(0) },
      staticMethodParams: { m: [] },
    };
    const cls = abs(
      { k: "brand", name: "CodecMethodProbe", shape: objOf({}) },
      undefined,
      undefined,
      "exact",
    );
    markClassValue(cls as object, "CodecMethodProbe");
    attachClassSpec(cls, spec);
    const method = $get(cls, "m");
    expect(method.shape.k).toBe("fn");

    // Same spec identity through the snapshot view hits the same cached method.
    const clsView = $snap(cls);
    expect($get(clsView, "m")).toBe(method);
    expect($get(cls, "m")).toBe(method);
  });

  it("genProtoByFn mapping rides generator function snapshot views", () => {
    const gen = absFunction([], {
      apply: () => numLit(0),
      fnKind: "generator",
    });
    const proto = $get(gen, "prototype");
    expect(proto.shape.k).toBe("brand");
    const genView = $snap(gen);
    expect($get(genView, "prototype")).toBe(proto);
  });
});

describe("retained session/cache tables do not leak bad state", () => {
  it("live-iterator bridge keeps snapshot interactions safe; live views are not live roots", () => {
    const root = abs({ k: "arr", element: numLit(0) }, undefined, undefined, "exact");
    markLiveContainer(root);
    const copy = $copy(root);
    const view = $snap(root);
    materializePendingSnapshots();

    const joined = abs({ k: "arr", element: numLit(5) }, undefined, undefined, "exact");
    expect($syncLive(joined, copy)).toBe(joined);
    expect(root.shape).toBe(joined.shape);

    // `view` is a snapshot/path-copy representation; it must not inherit the
    // live-root marker, otherwise `$syncLive` would write into the view.
    const viewShape = view.shape;
    const joined2 = abs({ k: "arr", element: numLit(6) }, undefined, undefined, "exact");
    expect($syncLive(joined2, view)).toBe(joined2);
    expect(view.shape).toBe(viewShape);
  });

  it("arm-created symbol/ctor/brand markers never reset shared identity cache", () => {
    const spec: EvalClassSpec = { name: "CodecArmMarker" };
    beginHeapFork();
    pushHeapArm();
    const p = protoBrandForSpec(spec);
    popHeapArm();
    pushHeapArm();
    popHeapArm();
    endHeapFork();
    expect(protoBrandForSpec(spec)).toBe(p);
    expect(protoBrandSpecOf(p)).toBe(spec);
  });

  it("switch arms isolate lazy class prototype/method cache writes and keep cache identity", () => {
    const src = `export function f(x) {
      class A { m() {} }
      const p = A.prototype;
      const m = p.m;
      switch (x) {
        case 1:
          p.x = 1;
          m.y = 1;
          return p.x + m.y + (p === A.prototype ? 0 : 10) + (m === A.prototype.m ? 0 : 20);
        default:
          p.x = 2;
          m.y = 2;
          return p.x + m.y + (p === A.prototype ? 0 : 10) + (m === A.prototype.m ? 0 : 20);
      }
    }`;
    expect(unionValues(call(src, "f", [anyAbs]))).toEqual(["2", "4"]);
  });
});
