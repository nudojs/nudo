/// @nudo:mock-module "react" from "./react.nudo.js"
import React from "react";
import { Counter } from "./Counter";

export function App() {
  return (
    <main>
      <h1>Nudo React demo</h1>
      <Counter />
    </main>
  );
}
