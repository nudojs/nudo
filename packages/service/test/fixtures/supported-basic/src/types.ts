/* Kept block comment before type-only declarations. */
export interface Shape {
  area(): number;
}

export type ID = string;

export const VALUE: number = 41;

// Native enum (with negative/string values covered in tests).
export enum Color {
  Red,
  Green = 5,
  Blue,
}

// Declaration-merged enum: the second block extends the first runtime object.
export enum Color {
  Extra = 10,
}

export enum Label {
  Default = "default",
  Custom = "custom",
}
