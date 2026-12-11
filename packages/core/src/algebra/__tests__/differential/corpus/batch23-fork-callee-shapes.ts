/**
 * fork 臂内被调函数的写：别名被调 / 成员被调 / 遮蔽边界的访问器（batch23）。
 *
 * 背景：fork 快照集合沿「臂内被调的命名函数」展开其自由写；被调者经
 * `const g = set` 别名、`o.set()` 成员、或 fork 语句位于重声明同名绑定的
 * 词法边界之内时，按源名取到的快照绑定可能**不是**被调方实际写的那个：
 * - 别名 / 成员：作用域函数表要能解析出同一函数节点（表项 `g` / `o.set`）；
 * - 遮蔽边界：在边界**外侧**生成访问器 `[() => n, (v) => { n = v; }]`，
 *   fork 协议为该名字追加访问器槽，按访问器读写真正的绑定。
 *
 * 语料是**具体值**驱动（差分 harness 只喂无参入口）——它钉的是发射面：
 * 这些形态此前会 fail-closed（unsupported:fork-callee-shadowed）或漏快照，
 * 现在必须与原生同值且零回落。
 */
export const forkCalleeAliasAndMember = [
  // ① 别名被调：function 声明别名
  "let n = 0; function set() { n = 5; } const g = set; if (n === 0) { g(); } return n;",
  // ① 别名被调：箭头别名 + 传递别名
  "let n = 0; const set = () => { n = 5; }; const g = set; const h = g; if (n === 0) { h(); } return n;",
  // ② 成员被调：对象字面量方法
  "let n = 0; const o = { set() { n = 5; } }; if (n === 0) { o.set(); } return n;",
  // ② 成员被调：函数值属性
  "let n = 0; const o = { set: function () { n = 5; } }; if (n === 0) { o.set(); } return n;",
  // ② 成员被调：箭头属性
  "let n = 0; const o = { set: () => { n = 5; } }; if (n === 0) { o.set(); } return n;",
];

export const forkShadowBoundaryAccessors = [
  // ③ 独立块：块内重声明 n，被调 set 写的是块外那个绑定
  "let n = 0; function set() { n = 5; } { let n = 0; if (n === 0) { set(); } } return n;",
  // ③ 循环体（体语句摊平进 $for 回调）
  "let n = 0; function set() { n = 5; } for (let i = 0; i < 2; i++) { let n = 0; if (i === 1) { set(); } } return n;",
  // ③ switch case 体
  "let n = 0; function set() { n = 5; } switch (1) { case 1: { let n = 0; if (n === 0) { set(); } } } return n;",
  // ③ 嵌套函数体（访问器声明在包含该函数的语句表顶部）
  "let n = 0; function set() { n = 5; } function inner() { let n = 0; if (n === 0) { set(); } } inner(); return n;",
];

export const forkShadowBoundaryControls = [
  // 对照：遮蔽声明在**臂内**（fork 作用域之外）——快照本就解析到外层绑定
  "let n = 0; function set() { n = 5; } if (n === 0) { let n = 0; set(); } return n;",
  // 对照：被调函数声明在遮蔽块内——它写的是块内绑定，外层不受影响
  "let n = 0; if (n === 0) { let n = 0; function set() { n = 5; } set(); } return n;",
];
