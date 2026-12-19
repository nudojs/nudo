/**
 * 模块表上的依赖解析器元数据（service 内部）。
 *
 * Babel 等外部工具链可能在转换后新增/改写模块依赖（自动 JSX runtime、
 * `@babel/runtime` helpers、core-js、自定义插件注入 import/require）。模块图
 * 把「按当前图的 loader/depth/cache 装载这些依赖」的回调挂在 modules 表上，
 * core 运行时在调用源编译器时读取并触发它。
 *
 * 回调挂在 `Symbol.for` 键上且为可枚举属性：`Object.keys` / JSON 等字符串
 * 面完全不可见，而常见的浅拷贝（`{ ...modules }`）会保留该元数据；手工
 * 构造新 modules 表的合并函数（如 `mergeHarvestUnderEnv`）必须显式调用
 * `inheritModuleDependencyResolver`。
 *
 * key 字符串必须与 core `exec/run.ts` 的 `nudo.moduleDependencyResolver`
 * 保持一致（core 不能反向依赖 service 包，故双方使用 Symbol.for 注册表）。
 */
const MODULE_DEPENDENCY_RESOLVER_KEY = Symbol.for("nudo.moduleDependencyResolver");

export type ModuleDependencyEntry = {
  spec: string;
  mode: "import" | "require";
};

export type ModuleDependencyResolver = (
  deps: readonly ModuleDependencyEntry[],
  targetModules: Record<string, unknown>,
) => void;

export function setModuleDependencyResolver(
  modules: object,
  resolver: ModuleDependencyResolver,
): void {
  Object.defineProperty(modules, MODULE_DEPENDENCY_RESOLVER_KEY, {
    value: resolver,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function getModuleDependencyResolver(
  modules: unknown,
): ModuleDependencyResolver | undefined {
  if (modules === null || typeof modules !== "object") return undefined;
  const value = (modules as Record<PropertyKey, unknown>)[MODULE_DEPENDENCY_RESOLVER_KEY];
  return typeof value === "function" ? (value as ModuleDependencyResolver) : undefined;
}

export function inheritModuleDependencyResolver(from: unknown, to: object): void {
  const resolver = getModuleDependencyResolver(from);
  if (resolver !== undefined) setModuleDependencyResolver(to, resolver);
}
