/** service 模块加载时注册项目源工具链编译器（Babel / Vite-esbuild / SWC 隐式钩子）。 */
import { registerToolchainSourceCompiler } from "../source-toolchain.ts";

registerToolchainSourceCompiler();
