import { describe, expect, it } from "vitest";
import * as babelTypes from "@babel/types";
import { isExpressionNode, isStatementNode, VISITOR_KEYS } from "../scan/ast-keys.ts";

describe("local AST tables", () => {
  it("match the installed @babel/types visitor keys and guard aliases", () => {
    const keys = Object.keys(babelTypes.VISITOR_KEYS).sort();
    expect(Object.keys(VISITOR_KEYS).sort()).toEqual(keys);
    for (const type of keys) {
      expect(VISITOR_KEYS[type]).toEqual(babelTypes.VISITOR_KEYS[type]);
      const probe = { type } as never;
      expect(isExpressionNode(probe)).toBe(babelTypes.isExpression(probe));
      expect(isStatementNode(probe)).toBe(babelTypes.isStatement(probe));
    }
  });
});
