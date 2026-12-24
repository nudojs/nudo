/// @nudo:mock-module "react" from "./react.nudo.js"
import React, { useCallback, useEffect, useState } from "react";

export function Counter() {
  const [count, setCount] = useState(0);
  const increment = useCallback(() => setCount(count + 1), [count]);
  useEffect(() => {
    increment();
  }, [increment]);

  return (
    <button type="button" onClick={increment}>
      {count}
    </button>
  );
}
