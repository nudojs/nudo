/**
 * 类方法 / getter 见证不得只按「构造器写完的 fresh 实例」投影：其他成员
 * 对实例字段的直接赋值、动态键写、容器 mutator、继承链写与未知调用传
 * `this` 都可能改变目标方法读到的状态。这里钉住变异后状态被纳入见证：
 * 构造器初值不再单独折成 exact 错值，同时不破坏已有的精确投影。
 */
import { describe, it, expect } from "vitest";
import { checkSource, pTrue } from "../index.ts";

function entryDisplay(source: string, name: string): string {
  const file = `/test/${name.replace(/\W+/g, "_")}.js`;
  const report = checkSource(file, source, pTrue, {
    entryThrows: "off",
    fromFile: file,
    loadModule: () => undefined,
  });
  const sig = report.signatures.find((s) => s.entry === true && s.name === name);
  expect(sig, `missing entry ${name}`).toBeDefined();
  return sig!.display;
}

describe("class method/getter witness accounts for other-member instance mutations", () => {
  const COMMAND_LIKE = `export class Command {
  constructor() {
    this.commands = [];
    this._optionValues = {};
    this._helpCommand = undefined;
  }
  opts() { return this._optionValues; }
  getOptionValue(key) { return this._optionValues[key]; }
  setOptionValueWithSource(key, value) { this._optionValues[key] = value; }
  addCommand(cmd) { this.commands.push(cmd); }
  _findCommand(name) {
    if (!name) return undefined;
    return this.commands.find((cmd) => cmd._name === name);
  }
  _getHelpCommand() {
    if (this._helpCommand === undefined) { this.helpCommand(); }
    return this._helpCommand;
  }
  helpCommand(h) { this._helpCommand = h; }
}`;

  it("dynamic member write + array push widen opts/getOptionValue/_findCommand/_getHelpCommand", () => {
    const opts = entryDisplay(COMMAND_LIKE, "Command.opts");
    expect(opts).not.toBe("{}");
    expect(opts).not.toBe("Record<string, never>");
    expect(opts).toContain("[k:");
    expect(entryDisplay(COMMAND_LIKE, "Command.getOptionValue")).not.toBe("undefined");
    expect(entryDisplay(COMMAND_LIKE, "Command._findCommand")).not.toBe("undefined");
    expect(entryDisplay(COMMAND_LIKE, "Command._getHelpCommand")).not.toBe("null");
  });

  it("assignments in other methods and inherited base writes join with constructor state", () => {
    const src = `class Base {
  constructor() { this.v = 1; }
  set() { this.v = 2; }
}
export class Sub extends Base {
  get() { return this.v; }
}`;
    expect(entryDisplay(src, "Sub.get")).toBe("1 | 2");
  });

  it("callback reads through `_getCommandAndAncestors` / `cmd._optionValueSources` select option-source mutations", () => {
    const src = `export class Command {
  constructor() {
    this._optionValues = {};
    this._optionValueSources = {};
    this._storeOptionsAsProperties = false;
    this.parent = null;
  }
  getOptionValueSource(key) { return this._optionValueSources[key]; }
  setOptionValueWithSource(key, value, source) {
    if (this._storeOptionsAsProperties) { this[key] = value; }
    else { this._optionValues[key] = value; }
    this._optionValueSources[key] = source;
    return this;
  }
  _getCommandAndAncestors() {
    const result = [];
    for (let command = this; command; command = command.parent) {
      result.push(command);
    }
    return result;
  }
  getOptionValueSourceWithGlobals(key) {
    let source;
    this._getCommandAndAncestors().forEach((cmd) => {
      if (Object.hasOwn(cmd._optionValueSources, key)) {
        source = cmd.getOptionValueSource(key);
      }
    });
    return source;
  }
}`;
    const display = entryDisplay(src, "Command.getOptionValueSourceWithGlobals");
    expect(display).not.toBe("undefined");
    expect(display).toContain("unknown");
  });

  it("direct dynamic `this[k] = v` write and unknown call taking `this` do not stay exact", () => {
    const dyn = `export class C {
  constructor() { this.x = 1; }
  set(k, v) { this[k] = v; }
  get() { return this.x; }
}`;
    expect(entryDisplay(dyn, "C.get")).not.toBe("1");
    expect(entryDisplay(dyn, "C.get")).toContain("unknown");

    const unknownCall = `export class C {
  constructor() { this.x = 1; }
  touch() { mutate(this); }
  get() { return this.x; }
}`;
    expect(entryDisplay(unknownCall, "C.get")).not.toBe("1");
    expect(entryDisplay(unknownCall, "C.get")).toContain("unknown");
  });
});
