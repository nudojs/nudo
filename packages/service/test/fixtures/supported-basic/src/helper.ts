export function add(a: number, b: number): number {
  return a + b;
}

export function overloaded(value: string): number;
export function overloaded(value: number): string;
export function overloaded(value: string | number): string | number {
  return typeof value === "number" ? String(value) : Number(value);
}

declare function ambientHook(x: string): void;

// @nudo:pure
export function pureAdd(a: number, b: number): number {
  return add(a, b);
}

export const keepComment = true; // trailing comment
