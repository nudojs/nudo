/** service 模块加载时注册 Babel 源编译器（隐式插件，内部钩子）。 */
import { registerBabelSourceCompiler } from "./transform.ts";

registerBabelSourceCompiler();
