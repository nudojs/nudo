#!/usr/bin/env node
// @nudo:pure
import { add, overloaded } from "./helper";
import type { ID } from "./types";
import { type Shape, VALUE } from "./types";
export { Shape, VALUE } from "./types";

interface LocalOnly {
  tag: string;
}
export { LocalOnly };

class Base {
  constructor(public readonly name: string) {}
}

class Derived extends Base {
  constructor(name: string, private count: number = 2) {
    super(name);
  }

  total(): number {
    return this.count + VALUE;
  }
}

export function describeShape(shape: Shape): number {
  const label: ID = shape.area().toString();
  const meta = { label } satisfies { label: string };
  const count = (VALUE as number) + 1;
  return add(overloaded(label), count) as number;
}

export function runDerived(): Derived {
  const instance = new Derived("demo");
  return instance!;
}

export function callWithThis(this: { n: number }, extra: number): number {
  return this.n + extra;
}

export function metaOf(): { name: string } {
  return { name: metaName() };
}

function metaName(): string {
  return "ok";
}
