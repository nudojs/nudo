// A minimal host model for React used by this example's `@nudo:mock-module`.
// It is ordinary JavaScript analyzed by nudo; it is not a browser/runtime shim.
export function createElement(type, props, ...children) {
  return { type, props, children };
}

export function useState(initial) {
  function setState(next) {
    return next;
  }
  return [initial, setState];
}

export function useCallback(fn) {
  return fn;
}

export function useEffect(_effect) {
  return undefined;
}

export function memo(component) {
  return component;
}

export const Fragment = "Fragment";

export default {
  createElement,
  useState,
  useCallback,
  useEffect,
  memo,
  Fragment,
};
