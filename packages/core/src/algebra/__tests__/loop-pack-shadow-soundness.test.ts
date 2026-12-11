import { describe, it, expect } from "vitest";
import { checkSource } from "@nudojs/core";

/**
 * 循环 pack 剔除名单 × shadow 健全性（PR #93 review 回归锁）。
 *
 * for/for-of/for-in/while/do-while 的 pack/unpack 名单按「循环体**顶层**
 * 词法声明名」剔除（collectLoopBodyTopLevelDeclNames）：
 * - 体顶层 `const re = …` 对整个循环体 shadow 外层绑定，而 pack 闭包发射
 * 在体作用域之外（外层无绑定 → ReferenceError）——必须剔除（#91）；
 * `re = $reStateCall(re, …)`（正则状态重绑）会把声明名带进 assigned。
 * - 嵌套块内 `if (…) { let x }` 只 shadow 该块——不得剔除，否则外层 x
 * 丢 pack → 跨迭代状态丢失 → 非健全精确（shadowPack 曾折 `1`，
 * a=[] 真值 0）。
 */
const shadowSrc = `
export function shadowPack(a) {
  let x = 0;
  for (const v of a) {
    x = x + 1;
    if (v > 1) { let x = 10; x = x + 1; }
  }
  return x;
}
export function forShadow(a) {
  let x = 0;
  for (let i = 0; i < a.length; i++) {
    x = x + 1;
    if (a[i] > 1) { let x = 10; x = x + 1; }
  }
  return x;
}
export function whileShadow(a) {
  let x = 0;
  let i = 0;
  while (i < a.length) {
    x = x + 1;
    i = i + 1;
    if (x > 5) { let x = 10; x = x + 1; }
  }
  return x;
}
export function doWhileShadow(a) {
  let x = 0;
  let i = 0;
  do {
    x = x + 1;
    i = i + 1;
    if (x > 5) { let x = 10; x = x + 1; }
  } while (i < a.length);
  return x;
}
`;

const issue91Src = `
function globToRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') { out += '[^/]*'; }
    else if (ch === '?') { out += '[^/]'; }
    else { out += ch.replace(/[.+^\${}()|[\\]\\\\]/g, '\\\\$&'); }
  }
  return new RegExp('^' + out + '$');
}
export function f4(path, files) {
  if (!files || files.length === 0) return true;
  let selected = false;
  for (const pattern of files) {
    const re = globToRegex(pattern);
    if (re.test(path)) selected = true;
  }
  return selected;
}
export function selectedByFiles(path, files) {
  if (!files || files.length === 0) return true;
  let selected = false;
  for (const pattern of files) {
    if (pattern.startsWith('!')) {
      if (globToRegex(pattern.slice(1)).test(path)) selected = false;
      continue;
    }
    const re = globToRegex(pattern);
    if (re.test(path) || (path.startsWith(pattern + '/') && !pattern.includes('*'))) selected = true;
  }
  return selected;
}
`;

describe("loop pack/unpack exclusion × shadowing", () => {
  const rep = checkSource("loop-pack-shadow.js", shadowSrc);
  const sig = (n: string) => {
    const s = rep.signatures.find((x) => x.name === n);
    expect(s, `signature ${n}`).toBeTruthy();
    return s!;
  };

  it("for-of: nested block `let x` does not evict outer pack var (sound widen, was unsound 1)", () => {
    // a=[] 真值 0；`=> 1` 即非健全。后单代表迭代出口按增长宽化到
    // 无上界域（native a=[2,2] → 2 ∉ {0,1}，number 是 sound 超集）。
    // throws TypeError：for-of over any 接收者 may TypeError（迭代守卫，原生语义）
    // ⚠ `display` 自此是人类面口径的 shape 渲染（不再带 `#conf` 段）
    // ⇒ 宽化证据（conf = widened）改看 `conf` 字段
    expect(sig("shadowPack").display).toBe("number throws TypeError");
    expect(sig("shadowPack").conf).toBe("widened");
  });

  it("for / while: same shadow soundness across loop forms", () => {
    // forShadow 的 throws：a[i] 计算成员读 any 接收者 may TypeError（$idx 守卫）
    // 后抽象条件预算耗尽按增长宽化（native a.length 任意 → 不再折
    // {0..8} 假上界）
    expect(sig("forShadow").display).toBe("number throws TypeError");
    expect(sig("forShadow").conf).toBe("widened");
    // whileShadow 的 throws：`i < a.length`（a.length:any）关系比较 may TypeError
    //（关系算子守卫，原生语义：a.length 可能为 Symbol）；值域不变
    expect(sig("whileShadow").display).toBe("number throws TypeError");
    expect(sig("whileShadow").conf).toBe("widened");
  });

  it("do-while: body-first semantics preserved (≥1 widen, no more 1..9 cap)", () => {
    // 同 whileShadow：`while (i < a.length)`（，a.length:any may Symbol）
    expect(sig("doWhileShadow").display).toBe("number throws TypeError");
    expect(sig("doWhileShadow").conf).toBe("widened");
  });

  it("top-level `const re` (regex state rebind) stays excluded — no ReferenceError", () => {
    const rep91 = checkSource("loop-pack-91.js", issue91Src);
    const f4 = rep91.signatures.find((s) => s.name === "f4");
    expect(f4).toBeTruthy();
    // #91 症状面：entry 不再报 may throw ReferenceError；签名保持 sound 布尔并集。
    // throws TypeError（非 ReferenceError）：for-of over any 接收者（files）may
    // TypeError（迭代守卫，原生语义）。
    // ⚠ `display` 自此是人类面口径的 shape 渲染（不再带 `#conf` /
    // pathNote 段）⇒ 置信度看 `conf`、join 证据看 `abs.pathNote`
    // ⚠ 断言强度：pathNote **精确相等**（`toContain` 会放过「前后多挂别的
    // join 证据」⇒ join 口径就没人钉了）。
    expect(f4!.display).toBe("true | false throws TypeError");
    expect(f4!.conf).toBe("exact");
    expect(String(f4!.abs.pathNote)).toBe("join(boolean | boolean|boolean)");
    expect(String(f4!.throws)).toContain("TypeError");
    expect(String(f4!.throws)).not.toContain("ReferenceError");
    const sel = rep91.signatures.find((s) => s.name === "selectedByFiles");
    expect(sel).toBeTruthy();
    // 体内 `continue`（抽象条件 fork 的 continue 臂）——§2.4 方案 B 后该臂
    // 的臂端态并入下一轮迭代头与出口 join（不再是「整条打断 + 盲宽化」），
    // 出口即 native 的真值域 `true | false`（selected 只在这两个字面量上取值）。
    // #91 的回归面是 ReferenceError——仍不得出现。
    expect(sel!.display).toBe("true | false throws TypeError");
    expect(sel!.conf).toBe("exact");
    expect(String(sel!.throws)).toContain("TypeError");
    expect(String(sel!.throws)).not.toContain("ReferenceError");
    const entryThrows = rep91.issues.filter(
      (i) => i.code === "nudo:entry-may-throw" && (i.fn === "f4" || i.fn === "selectedByFiles"),
    );
    // L2 gate 现在因 may TypeError 报错（迭代守卫，原生语义）；
    // #91 的回归面是 ReferenceError——不得再出现。
    expect(entryThrows.every((i) => !String(i.message).includes("ReferenceError"))).toBe(true);
    expect(entryThrows.length).toBeGreaterThan(0);
  });

  it("循环携带的绑定名叫 __proto__：pack 表仍带该键（改前解包读回 Object.prototype）", () => {
    // 原生（node 实测）：countProto([1,2,3]) → 6。pack 源是
    // `$obj({ "<绑定名>": $copy(…) })`——带引号的 "__proto__": <Abs> 在宿主
    // 对象字面量里是原型 setter（不建自有属性）⇒ 该绑定从 pack 表丢键。
    const rep = checkSource(
      "loop-pack-proto.js",
      `export function count(xs) {
  let total = 0;
  for (const x of xs) { total = total + x; }
  return total;
}
export function countProto(xs) {
  let __proto__ = 0;
  for (const x of xs) { __proto__ = __proto__ + x; }
  return __proto__;
}
`,
    );
    const disp = (n: string) => rep.signatures.find((x) => x.name === n)?.display;
    expect(disp("countProto")).toBe(disp("count"));
    expect(disp("count")).toContain("number");
    expect(disp("countProto")).toContain("number | string");
    expect(disp("countProto")).not.toContain("Object.prototype");
  });
});
