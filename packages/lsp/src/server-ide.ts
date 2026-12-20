/**
 * IDE 特性面：hover / completion / codeLens / inlayHint / signatureHelp / semanticTokens。
 * 自 server.ts 机械拆出；语义未改。
 */
import { dirname } from "node:path";
import {
  MarkupKind,
  CompletionItemKind,
  type Connection,
  type CodeLens,
  type InlayHint,
  InlayHintKind,
  type CompletionItem as LspCompletionItem,
} from "vscode-languageserver/node";
import type { TextDocument } from "vscode-languageserver-textdocument";
import {
  getAbsAtPosition,
  getHoverAtPosition,
  getCompletionsAtPosition,
} from "./lsp-surface.ts";
import {
  cursorLexicalContext,
  sanitizeSourceForParsing,
  completionBranchAt,
  type CompletionContext,
} from "./lsp-surface/completions.ts";
import { lookupScopedBinding, reuseBinding, scopeHasDeclaration } from "./lsp-surface/replay.ts";
import { checkSignatureLine } from "./lsp-surface/hover.ts";
import { buildSemanticTokens } from "./semantic-tokens.ts";
import {
  shouldAnalyzeFile,
  findProjectConfig,
  contractConfig,
  analyzeFile,
} from "@nudojs/service";
import type { LoadModule } from "@nudojs/service";
import { formatContractTierLine } from "@nudojs/core";
import { generalizeFromAst, type PolyFn, type Abs } from "@nudojs/core";
import { collectAbsInlays } from "@nudojs/core/internal";
import { parse } from "@nudojs/parser";
import { traverseEsm } from "./traverse-esm.ts";
import { parseForNavigation } from "./symbols.ts";
import type { CallExpression, File, Identifier, NewExpression, Node } from "@babel/types";
import {
  buildSignatureHelp,
  buildSignatureHelpFromPolyFn,
  buildDegradedSignatureHelp,
  calleeDisplayName,
  calleeMemberPath,
  memberCalleeNames,
  memberSlotAbs,
  type CalleeMemberPath,
} from "./signature-help.ts";
import {
  getCachedOrAnalyze,
  cachedAstFor,
  evalAnalysisModules,
  uriToFilePath,
  type ValidateTextDeps,
} from "./validation.ts";
import {
  buildLspInjection,
  computeContractLenses,
  computeObservationLenses,
  type AgentToolDeps,
} from "./agent-tools.ts";


export type IdeDeps = {
  connection: Connection;
  getDocument: (uri: string) => TextDocument | undefined;
  listDocuments: () => TextDocument[];
  /**
   * 门禁谓词（**真源在 `server.ts` 的 `isNudoFile`**）：本模块的 hover /
   * completion / inlayHint / signatureHelp / semanticTokens 五个门禁点与
   * `server-navigation.ts` 共用**同一个实例** ⇒ 两侧口径必然一致
   * （Bug 751：此前各写各的 ⇒ 同一坐标六种请求三种结论）。
   *
   * ⚠ **不得另写一份谓词**；需要更宽的口径（见 `isNudoTargetPathWithToolchain`）时在
   *   调用点**显式**写明理由。
   */
  isNudoFile: (uri: string) => boolean;
  /**
   * 门禁谓词的**路径层**（`isNudoFile` 的第一层，同一真源）：按**文件路径**
   * 判定「是否 nudo 推断目标」。codeLens（contract 档）用它——contract 档的
   * 主路径正是**零注解**文件（同名侧车绑定），不能用带 analysis.mode 的
   * `isNudoFile`。⚠ 两者都**排除**侧车契约文件（`*.nudo.js` 等）；
   * `.jsx`/`.tsx` 仅在项目已配置 Babel 或 Vite/esbuild/SWC 工具链时纳入。
   */
  isNudoTargetPathWithToolchain: (filePath: string) => boolean;
  getActiveCases: (uri: string) => Map<string, number>;
  activeLoadModule: LoadModule;
  /** 参数约束 inlay（`where …`）开关：项目配置 > 宿主设置 > false（关） */
  inlayParamsEnabled: (filePath: string) => boolean;
  agentToolDeps: AgentToolDeps;
};

export function attachHover(deps: IdeDeps): void {
  const connection = deps.connection;
  const documents = { get: deps.getDocument };
  const isNudoFile = deps.isNudoFile;
  const getActiveCasesForUri = deps.getActiveCases;
  const activeLoadModule = deps.activeLoadModule;

  connection.onHover((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    if (!isNudoFile(params.textDocument.uri)) return null;

    const filePath = uriToFilePath(params.textDocument.uri);
    const source = document.getText();
    const line = params.position.line + 1;
    const column = params.position.character;
    const cases = getActiveCasesForUri(params.textDocument.uri);
    const autoBind = contractConfig(findProjectConfig(dirname(filePath))?.config).autoBind;

    try {
      // P-IDE1：先过 getCachedOrAnalyze——同一未变文件的连续 hover 只跑一次
      // 全量分析；lsp-surface 直接复用 result.bindings + 条目 AST，
      // 不再每次 transpile + new Function 整文件求值。
      const result = getCachedOrAnalyze(
        filePath,
        source,
        document.version,
        cases,
        activeLoadModule,
      );
      const ast = cachedAstFor(filePath, source);
      // intension generalize 需要模块图：缺图 → 跨模块调用 unknown
      const analysisModules = evalAnalysisModules(filePath, source, activeLoadModule);
      // BUG-024：**协议面**必须与 agent 工具面同源装配注入包
      // （`@nudo:mock` / `@nudo:as` / `@nudo:replace` / env 全局）——
      // 此前只有 agent 面建了 inject，协议 hover 不传 ⇒ 覆盖表缺席 ⇒
      // 推导链塌缩成 `unknown`（= 推断失败）⇒ IDE 显示 unknown、CLI 精确。
      // 模块图随 buffer-aware loader 装配：未保存 buffer 里的依赖改动可见。
      const inject = buildLspInjection(filePath, source, activeLoadModule);
      // A7：contract 档与 CodeLens 同源——default 走 symbolic + entryReqs；
      // 选 case 时 body 仍走 activeCases 重放，contract 标注不变
      const hover = getHoverAtPosition(filePath, source, line, column, cases, {
        loadModule: activeLoadModule,
        ...(autoBind === false ? { autoBind: false } : {}),
        ...(Object.keys(inject).length > 0 ? { inject } : {}),
      }, {
        ...(ast !== undefined ? { ast } : {}),
        result,
        ...(analysisModules ? { modules: analysisModules } : {}),
      });
      if (!hover) return null;

      const lines: string[] = [];
      // 与 CodeLens `● contract / <source>` 同源首行（A7 验收）
      if (hover.contractSource) {
        // 724：激活态与 CodeLens 同源（选中 case ⇒ 契约档 ○）——不传
        // active 会走默认 true（恒 ●），与同一文件的 CodeLens 打架。
        lines.push(
          formatContractTierLine(hover.contractSource, hover.contractActive ?? true),
        );
      }
      if (hover.signature) {
        // 函数名 hover：check 同口径签名一行——builder 模板 / symbolic 多行 /
        // display 签名不再重复（nudo.hover payload 保留无损面）
        lines.push("```nudo", hover.signature, "```");
      } else if (!hover.linkedText) {
        if (hover.contractDisplay && hover.contractSource !== "implicit") {
          lines.push("```nudo", hover.contractDisplay, "```");
        }
        // 无损 Abs 优先（类型即计算本体）
        if (hover.absMultiline) {
          lines.push("```nudo", hover.absMultiline, "```");
        } else if (hover.abs) {
          lines.push("```nudo", hover.abs, "```");
        }
        if (hover.intension && hover.intension !== hover.abs) {
          lines.push("```nudo", hover.intension, "```");
        }
        // 外延 TypeValue 仅作对照，且与内涵不同时才显示
        if (hover.typeText && hover.typeText !== hover.intension && hover.typeText !== hover.abs) {
          lines.push("```nudo", `ext: ${hover.typeText}`, "```");
        }
      }
      if (lines.length === 0 && !hover.linkedText) {
        lines.push("```nudo", hover.typeText, "```");
      }
      // 类型值变量链接面：折叠展示中的引用标识符（如
      // `astNode`）包为 markdown 链接（跳定义行）——
      // plain markdown 推送（代码块内链接不渲染）
      if (hover.linkedText) {
        lines.push(hover.linkedText);
      }
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: lines.join("\n"),
        },
      };
    } catch (err) {
      connection.console.error(
        `nudo hover failed for ${params.textDocument.uri}: ${(err as Error).message}`,
      );
      return null;
    }
  });
}

/**
 * 指令补全的**前缀过滤**（前缀匹配语义）。
 *
 * 语义：**typed 文本必须是 label 的前缀**（`label.startsWith(typed)`）——
 * **不是子串匹配**。子串匹配把「label 内部含有 typed」也算命中
 * （`@nudo:mock` 里含 `c` ⇒ typed `c` 会把 `@nudo:mock` 也带出来）。
 *
 * 例（typed = 用户已输入的 `@nudo[:…]`）：
 * - typed `@nudo:ca` ⇒ 只命中 `@nudo:case`（`@nudo:contract` 的前缀是 `@nudo:co`）；
 * - typed `@nudo:c` ⇒ 命中**所有**以 `@nudo:c` 开头的指令 —— `@nudo:case` 与
 *   `@nudo:contract` **都**命中：两者都真前缀于 `@nudo:c`（前缀语义 ⇒ 不是
 *   「只能命中一个」；子串语义才会多带出 `@nudo:mock` 这类假命中）。
 */
export function matchesDirectivePrefix(label: string, typed: string): boolean {
  if (typed === "") return true;
  return label.startsWith(typed);
}

export function attachCompletion(deps: IdeDeps): void {
  const connection = deps.connection;
  const documents = { get: deps.getDocument };
  const isNudoFile = deps.isNudoFile;
  const activeLoadModule = deps.activeLoadModule;

  const NUDO_DIRECTIVE_COMPLETIONS: Array<{ label: string; detail: string; insert?: string }> = [
    { label: "@nudo:contract", detail: "L1 contract — param / return obligation", insert: "@nudo:contract " },
    { label: "@nudo:case", detail: "Debug witness (nudo test / LSP only)", insert: '@nudo:case "' },
    { label: "@nudo:as", detail: "Override next statement type", insert: "@nudo:as " },
    { label: "@nudo:replace", detail: "Replace sub-expression type", insert: "@nudo:replace " },
    { label: "@nudo:mock", detail: "Mock dependency implementation", insert: "@nudo:mock " },
    { label: "@nudo:mock-module", detail: "Replace imported module with mocks", insert: "@nudo:mock-module " },
    { label: "@nudo:pure", detail: "Memoize pure function evaluation", insert: "@nudo:pure" },
    { label: "@nudo:skip", detail: "Skip inference; use declared type", insert: "@nudo:skip " },
    {
      label: "@nudo:sample",
      // @nudo:sample 目前**只被解析、不被消费**（reserved / no-op）——
      // 如实说明，别再吹成「Control loop iteration sampling」（Bug 700）。
      detail: "Reserved / no-op (parsed, not consumed)",
      // 带上 count 占位：接受补全后 `@nudo:sample ` 会因缺 count 报诊断，
      // `@nudo:sample 1` 才合法 ⇒ 接受即干净。
      insert: "@nudo:sample 1",
    },
    { label: "@nudo:import", detail: "Import constraint templates from *.nudo.js", insert: "@nudo:import " },
    { label: "@nudo:env", detail: "Declare runtime env (es / web / node)", insert: "@nudo:env " },
    // live 指令（Bug 68）：分析器会消费并发诊断，补全表必须给出全集。
    { label: "@nudo:assume", detail: "Cross-variable bound lemma over params / top-level locals", insert: "@nudo:assume " },
    { label: "@nudo:invariant", detail: "Loop-carried bound lemma over params / top-level locals", insert: "@nudo:invariant " },
    { label: "@nudo:throws", detail: "Declare allowed thrown types (L2 entry-may-throw)", insert: "@nudo:throws " },
    { label: "@nudo:budget", detail: "Analysis budget control", insert: "@nudo:budget " },
  ];

  connection.onCompletion((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    if (!isNudoFile(params.textDocument.uri)) return [];

    const filePath = uriToFilePath(params.textDocument.uri);
    const source = document.getText();
    const line = params.position.line + 1;
    const column = params.position.character;

    // 词法上下文（code / comment / string）——**单次计算**，指令面与成员 /
    // 变量面共用同一份（Bug 952：光标落在字符串 / 模板字面量**内部**时照样
    // 弹候选，接受任一项即把标识符写进字面量内部 ⇒ 静默改写运行时值）。
    const lexical = cursorLexicalContext(source, params.position.line, params.position.character);
    // 补全面分支（member = 成员面 / variable = 变量面）——与
    // getCompletionsAtPosition 同一份触发点文法（片 A 的 completionBranchAt）：
    // 只有成员面需要作用域感知的接收者绑定（绑定下沉）。
    const branch = completionBranchAt(source, line, column);

    // 指令面优先：**光标确实落在注释里**（词法上下文，见 cursorLexicalContext）
    // 且光标前是 `@nudo[:…]` 前缀。旧口径是「前面出现过 `*` 或 `nudo`」的子串
    // 匹配 ⇒ 乘号之后 / 字符串字面量里也弹指令项（Bug 708）。
    const curLine = source.split("\n")[params.position.line] ?? "";
    const before = curLine.slice(0, params.position.character);
    const inComment = lexical === "comment";
    const directivePrefix = /@nudo:?[\w-]*$/.exec(before)?.[0] ?? "";
    // 注释标记后（`// ` / ` * `）⇒ 给出指令全集；`@nudo[:partial]` ⇒ 前缀过滤
    const atCommentMarker = /(\/\/|\/\*|\*)\s*$/.test(before);
    if (inComment && (directivePrefix !== "" || atCommentMarker)) {
      // textEdit 区间 = [前缀起点, 光标]：客户端默认只替换「当前单词」，而
      // `@nudo:case` 里的 ':' 会把单词切开 ⇒ 不给 textEdit 会插出
      // `@nudo:@nudo:case`（接受即语法错）。区间两端都按请求位置算。
      const startCharacter = Math.max(
        0,
        params.position.character - directivePrefix.length,
      );
      const range = {
        start: { line: params.position.line, character: startCharacter },
        end: { line: params.position.line, character: params.position.character },
      };
      return NUDO_DIRECTIVE_COMPLETIONS.filter((d) =>
        matchesDirectivePrefix(d.label, directivePrefix),
      ).map((d): LspCompletionItem => ({
        label: d.label,
        kind: CompletionItemKind.Keyword,
        detail: d.detail,
        insertText: d.insert ?? d.label,
        textEdit: { range, newText: d.insert ?? d.label },
      }));
    }

    // 词法闸：光标不在代码位（字符串 / 模板字面量内部、注释里）⇒ 成员面与
    // 变量面**都不出候选**——那些位置的候选接受即改写字面量 / 注释内容
    // （Bug 952）。
    if (lexical !== "code") return [];

    try {
      // P-IDE1：completion 走同源 analysisCache——接收者/变量绑定直接读
      // result.bindings，不再每次整文件求值
      //
      // 编辑中间态（用户刚敲下 `.`）buffer 此刻**语法非法** ⇒ 原文分析直接抛
      // ⇒ 补全在最需要的那一刻全灭（Bug 698）。口径：**缓存 key 仍按真实源码
      // 算**——消毒文本只喂给一次性分析，不写回 analysisCache（否则缓存
      // 与真实源码串味）。
      let result;
      try {
        result = getCachedOrAnalyze(
          filePath,
          source,
          document.version,
          undefined,
          activeLoadModule,
        );
      } catch {
        result = analyzeFile(
          filePath,
          sanitizeSourceForParsing(source),
          undefined,
          undefined,
          activeLoadModule,
          "none",
        );
      }
      // 同源复用载荷：hover 用的 ast / 模块图 / inject / autoBind 一并装配，
      // 供补全 detail 的 signature 面走与 hover 完全相同的 check 签名公式
      // （Bug 83：此前补全只拿绑定面 fnOf() 的 arity-only Abs ⇒ 全塌 any）。
      const analysisModules = evalAnalysisModules(filePath, source, activeLoadModule);
      const ast = cachedAstFor(filePath, source);
      const fullReuse = {
        result,
        ...(ast !== undefined ? { ast } : {}),
        ...(analysisModules ? { modules: analysisModules } : {}),
      };
      const autoBind = contractConfig(findProjectConfig(dirname(filePath))?.config).autoBind;
      // 语法非法 buffer（编辑中间态 `obj.`）上 buildLspInjection 会 parse
      // 原文 ⇒ 抛 ⇒ 整个补全面清零（Bug 698）。注入包只是 signature 面的
      // 增强，装配失败 ⇒ 空注入（signature 面自行 fail-closed），不拖垮补全。
      let inject: ReturnType<typeof buildLspInjection> | undefined;
      try {
        inject = buildLspInjection(filePath, source, activeLoadModule);
      } catch {
        inject = undefined;
      }
      const signatureOpts = {
        loadModule: activeLoadModule,
        ...(autoBind === false ? { autoBind: false } : {}),
        ...(inject && Object.keys(inject).length > 0 ? { inject } : {}),
      };
      const context: CompletionContext = {
        lexical,
        signature: (name) =>
          checkSignatureLine(filePath, source, name, signatureOpts, fullReuse),
      };
      if (branch === "member") {
        // 绑定下沉（Bug 789）：接收者 Abs 先查**光标所在作用域**（函数体内
        // 的局部量 / 形参）⇒ 作用域里查不到才回落模块级绑定面。作用域面用
        // **消毒后**的源码（与引擎重放的插桩记录同坐标系——消毒不改标识符
        // 位置）。
        const parseText = sanitizeSourceForParsing(source);
        let scopeAst: ReturnType<typeof parse> | undefined;
        try {
          scopeAst = parse(parseText);
        } catch {
          scopeAst = undefined;
        }
        context.lookupBinding = (name) => {
          const scoped = lookupScopedBinding(
            filePath,
            parseText,
            line,
            column,
            name,
            fullReuse,
            {
              loadModule: activeLoadModule,
              ...(autoBind === false ? { autoBind: false } : {}),
            },
          );
          if (scoped !== undefined) return scoped;
          // Bug 33：作用域内确实声明了这个名字（被遮蔽的形参 / 局部量）
          // ⇒ 不借用模块级同名绑定（无约束形参 any 无成员 ⇒ 成员面为空）。
          // 只有「作用域内根本没这个声明」才回落模块级绑定面。
          if (scopeHasDeclaration(scopeAst, line, column, name)) return undefined;
          return reuseBinding(fullReuse, name);
        };
      }
      const items = getCompletionsAtPosition(filePath, source, line, column, fullReuse, context);
      return items.map((item): LspCompletionItem => ({
        label: item.label,
        kind:
          item.kind === "function"
            ? CompletionItemKind.Function
            : item.kind === "method"
              ? CompletionItemKind.Method
              : item.kind === "property"
                ? CompletionItemKind.Property
                : CompletionItemKind.Variable,
        detail: item.detail,
      }));
    } catch (err) {
      connection.console.error(
        `nudo completion failed for ${params.textDocument.uri}: ${(err as Error).message}`,
      );
      return [];
    }
  });
}

export function attachCodeLens(deps: IdeDeps): void {
  const connection = deps.connection;
  const documents = { get: deps.getDocument };
  const getActiveCasesForUri = deps.getActiveCases;
  const activeLoadModule = deps.activeLoadModule;
  const agentToolDeps = deps.agentToolDeps;
  const isNudoTargetPathWithToolchain = deps.isNudoTargetPathWithToolchain;

  connection.onCodeLens((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    // contract 档的目标场景就是零注解文件（侧车同名绑定，§2.1 主路径），
    // 因此这里放宽为**路径层**门禁（isNudoTargetPathWithToolchain）而非 isNudoFile——case
    // 副层只依赖指令，注解文件行为不变；hover/inlayHint/semanticTokens 仍走
    // isNudoFile。⚠ 两者都排除侧车契约文件（*.nudo.js 等）⇒ 口径一致。
    if (!isNudoTargetPathWithToolchain(uriToFilePath(params.textDocument.uri))) return [];

    const filePath = uriToFilePath(params.textDocument.uri);
    const source = document.getText();
    const cases = getActiveCasesForUri(params.textDocument.uri);

    try {
      // contract 档在前（契约选项 + 固化动作），case 选项跟随其后
      // （design-refine-derivation §8）。观察选择器互斥：`●/○ contract / …` 与
      // `●/○ case "…"` 恰好一项激活——点击契约选项（nudo.selectContract）取消
      // 激活 case，点击 case（nudo.selectCase）则契约转 ○。
      const lenses: CodeLens[] = [];
      const autoBind = contractConfig(findProjectConfig(dirname(filePath))?.config).autoBind;
      for (const lens of computeContractLenses(source, filePath, {
        loadModule: activeLoadModule,
        activeCases: cases,
        ...(autoBind === false ? { autoBind: false } : {}),
      })) {
        const range = {
          start: { line: lens.line - 1, character: 0 },
          end: { line: lens.line - 1, character: 0 },
        };
        if (lens.kind === "contract") {
          lenses.push({
            range,
            // 契约选项：点击切换回契约观察（取消激活 case；无激活时为幂等默认态）
            command: {
              title: formatContractTierLine(lens.source, lens.active),
              command: "nudo.selectContract",
              arguments: [params.textDocument.uri, lens.fn],
            },
          });
        } else if (lens.kind === "emit") {
          lenses.push({
            range,
            command: {
              title: lens.mode === "add" ? "⚡ persist contract" : "↻ update contract",
              command: "nudo.contract.emit",
              arguments: [params.textDocument.uri, lens.fn, lens.mode],
            },
          });
        } else if (lens.kind === "draft") {
          lenses.push({
            range,
            command: {
              title: "⚡ draft contract",
              command: "nudo.contract.draft",
              arguments: [params.textDocument.uri, lens.fn],
            },
          });
        } else if (lens.kind === "case") {
          lenses.push({
            range,
            command: {
              title: lens.active ? `● case "${lens.caseName}"` : `○ case "${lens.caseName}"`,
              command: "nudo.selectCase",
              arguments: [params.textDocument.uri, lens.fn, lens.caseIndex, lens.caseName],
            },
          });
        } else if (lens.kind === "callsite" || lens.kind === "entry") {
          lenses.push({
            range,
            command: {
              title: lens.title,
              command: "nudo.trace",
              arguments: [params.textDocument.uri, lens.fn],
            },
          });
        }
      }

      // 合成 call@ / entry@ 观察层（CLI `nudo test` 的源码内投影）
      for (const lens of computeObservationLenses(source, filePath)) {
        lenses.push({
          range: {
            start: { line: lens.line - 1, character: 0 },
            end: { line: lens.line - 1, character: 0 },
          },
          command: {
            title: lens.title,
            command: "nudo.trace",
            arguments: [params.textDocument.uri, lens.fn],
          },
        });
      }

      return lenses;
    } catch (err) {
      connection.console.error(
        `nudo codeLens failed for ${params.textDocument.uri}: ${(err as Error).message}`,
      );
      return [];
    }
  });
}

// ---------------------------------------------------------------------------
// any / unknown 责任区分（inlay 面）
// ---------------------------------------------------------------------------

/**
 * 返回位渲染「恰为 unknown」判定（含 conf 标注形如 `unknown#opaque`）。
 *
 * 产品契约（docs/design/cli-semantics.md §2）：`any` = 无约束（**开发者**责任）、
 * `unknown` = 推导失败（**引擎**债），两者永不得混用 ⇒ inlay 面在视觉上分开：
 * 纯 unknown 返回位挂 `⚠` 前缀 + 责任说明 tooltip；union 里的 unknown 成员
 * （`unknown | "light"`）不是「推导整体失败」⇒ 不挂。
 */
const UNKNOWN_DISPLAY_RE = /^unknown(?:#[A-Za-z]+)?$/;

/** 参数约束「显式无约束」形（`where any()` / `where any`）——不加警示前缀 */
const ANY_DISPLAY_RE = /^any(?:\(\))?$/;

const UNKNOWN_INLAY_NOTE =
  "⚠ unknown = inference failure (engine debt) — not an annotation. " +
  "Fix the source of failure: @nudo:mock for host/module effects, " +
  "@nudo:env for globals, or an explicit @nudo:contract.";

const ANY_INLAY_NOTE =
  "any = no contract on this param — narrow with guards or @nudo:contract.";

/** 返回位 inlay label（`: <display>  · derived  `）里的类型文本 */
function returnDisplayOf(label: string): string | undefined {
  const m = /^:\s*(\S.*?)(?:\s*·\s*derived)?\s*$/u.exec(label);
  return m?.[1];
}

/** tooltip 合并：既有 pred 展开等信息**不得丢失**（责任说明追加在后） */
function mergeInlayTooltip(existing: string | undefined, note: string): string {
  return existing && existing.length > 0 ? `${existing}\n\n${note}` : note;
}

/**
 * 责任区分装饰：**只叠加前缀 / tooltip**，不改 `formatShape` 口径的 label
 * 生成路径（显示契约——无约束参数显示 `any` 不显示 `unknown`——由上游渲染
 * 保证，本函数不触碰渲染文本本身）。
 */
function decorateResponsibilityInlay(abs: {
  kind: string;
  label: string;
  tooltip?: string;
}): { label: string; tooltip?: string } {
  if (abs.kind === "parameter") {
    // 参数位 where-inlay：`any()` = 显式无约束（开发者责任）⇒ 不加警示前缀，
    // 仅在 tooltip 追加责任说明（既有 pred 展开保留在前）。
    const text = abs.label.trim().replace(/^where\s+/, "");
    if (ANY_DISPLAY_RE.test(text)) {
      return { label: abs.label, tooltip: mergeInlayTooltip(abs.tooltip, ANY_INLAY_NOTE) };
    }
    return { label: abs.label, tooltip: abs.tooltip };
  }
  // 返回位 inlay：渲染恰为 unknown（= 推导失败）⇒ `⚠` 前缀 + 引擎债说明
  const display = returnDisplayOf(abs.label);
  if (display !== undefined && UNKNOWN_DISPLAY_RE.test(display)) {
    return {
      label: abs.label.replace(/^:\s*/, ": ⚠ "),
      tooltip: mergeInlayTooltip(abs.tooltip, UNKNOWN_INLAY_NOTE),
    };
  }
  return { label: abs.label, tooltip: abs.tooltip };
}

export function attachInlayHint(deps: IdeDeps): void {
  const connection = deps.connection;
  const documents = { get: deps.getDocument };
  const isNudoFile = deps.isNudoFile;
  const getActiveCasesForUri = deps.getActiveCases;
  const activeLoadModule = deps.activeLoadModule;

  connection.languages.inlayHint.on((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    if (!isNudoFile(params.textDocument.uri)) return [];

    const filePath = uriToFilePath(params.textDocument.uri);
    const source = document.getText();
    const cases = getActiveCasesForUri(params.textDocument.uri);
    // 722：CRLF 源文件的行尾 `\r` **不属于该行**（LSP `Position.character`
    // 是行内 UTF-16 偏移，行终止符除外）⇒ 切行必须剥掉 `\r`，否则行宽
    // 比客户端的可见行长多 1，end-of-line hint 越界 1 列。
    const lines = source.split(/\r\n|\r|\n/);
    const autoBind = contractConfig(findProjectConfig(dirname(filePath))?.config).autoBind;
    const showParamInlays = deps.inlayParamsEnabled(filePath);

    try {
      const result = getCachedOrAnalyze(
        filePath,
        source,
        document.version,
        cases,
        activeLoadModule,
      );
      const hints: InlayHint[] = [];

      for (const hint of result.caseHints) {
        const lineIdx = hint.line - 1;
        if (lineIdx < 0 || lineIdx >= lines.length) continue;
        const lineLen = lines[lineIdx].length;

        hints.push({
          position: { line: lineIdx, character: lineLen },
          label: `  ${hint.label}`,
          kind: InlayHintKind.Type,
          paddingLeft: true,
        });
      }

      // Abs inlay：参数约束 + 返回 term/pred（类型即计算，无损）
      // A7：default 走 symbolic + entryReqs；与 CodeLens contract 档同源
      // modules：缺图时 generalize 看不到跨模块 import → 调用塌缩 unknown
      const analysisModules = evalAnalysisModules(filePath, source, activeLoadModule);
      // BUG-024：inlayHint 与 hover 同源装配注入包（缺 inject ⇒ 被 mock /
      // replace 的推导链塌缩 unknown ⇒ IDE 显示 unknown）
      const inject = buildLspInjection(filePath, source, activeLoadModule);
      try {
        for (const abs of collectAbsInlays(source, {
          loadModule: activeLoadModule,
          fromFile: filePath,
          ...(autoBind === false ? { autoBind: false } : {}),
          ...(analysisModules ? { modules: analysisModules } : {}),
          ...(Object.keys(inject).length > 0 ? { inject } : {}),
        })) {
          // 参数约束 inlay（`where …`）：nudo.inlayHints.parameters
          // 默认关——契约判别联合外延展开可达数万字符；返回 inlay
          // （`: …`，短）不受影响
          if (abs.kind === "parameter" && !showParamInlays) continue;
          const lineIdx = abs.line - 1;
          if (lineIdx < 0 || lineIdx >= lines.length) continue;
          // any/unknown 责任区分：unknown（推导失败）挂 ⚠；any（无约束）不加
          // 警示——两者是不同的责任主体，不得混用同一视觉。
          const decorated = decorateResponsibilityInlay(abs);
          hints.push({
            position: { line: lineIdx, character: abs.character },
            label: decorated.label,
            kind:
              abs.kind === "parameter"
                ? InlayHintKind.Parameter
                : InlayHintKind.Type,
            paddingLeft: true,
            // 折叠展示（表达式原文）的完整 pred：hover 展开
            ...(decorated.tooltip !== undefined ? { tooltip: decorated.tooltip } : {}),
          });
        }
      } catch (err) {
        // Abs inlay 失败不影响 caseHints（但必须可观测，不静默吞）
        connection.console.error(
          `nudo abs inlay failed for ${document.uri}: ${(err as Error).message}`,
        );
      }

      // LSP-G2：CodeLens 不可见的客户端（Helix 等）用 inlay 投影同源 contract 档
      // （`●/○ contract / hw|gen|imp`，与 CodeLens 同 computeContractLenses）
      try {
        for (const lens of computeContractLenses(source, filePath, {
          loadModule: activeLoadModule,
          activeCases: cases,
          ...(autoBind === false ? { autoBind: false } : {}),
        })) {
          if (lens.kind !== "contract") continue;
          const lineIdx = lens.line - 1;
          if (lineIdx < 0 || lineIdx >= lines.length) continue;
          const lineLen = (lines[lineIdx] ?? "").length;
          hints.push({
            position: { line: lineIdx, character: lineLen },
            label: `  ${formatContractTierLine(lens.source, lens.active)}`,
            kind: InlayHintKind.Type,
            paddingLeft: true,
          });
        }
      } catch (err) {
        // contract inlay 失败不影响 case/Abs inlay（但必须可观测，不静默吞）
        connection.console.error(
          `nudo contract inlay failed for ${document.uri}: ${(err as Error).message}`,
        );
      }

      // 716：`textDocument/inlayHint` 的 `params.range` 是**必填**且表示
      // 「只请求该区间」⇒ 返回的 hint 必须落在区间内（否则客户端的
      // 局部刷新被无视，无关区段的 hint 反复重绘）。
      // 区间缺省（不合规客户端）⇒ 整文件集（fail-open，不丢内容）。
      const range = params.range;
      if (!range) return hints;
      return hints.filter((h) => inRange(h.position, range.start, range.end));
    } catch (err) {
      connection.console.error(
        `nudo inlayHint failed for ${params.textDocument.uri}: ${(err as Error).message}`,
      );
      return [];
    }
  });
}

/**
 * hint 位置是否落在请求区间内（716）。
 * LSP `Position` 是 (line, character) 0 基；字典序比较。闭区间
 * （start ≤ pos ≤ end）——与客户端 `Range.contains` 同口径。
 */
function inRange(
  pos: { line: number; character: number },
  start: { line: number; character: number },
  end: { line: number; character: number },
): boolean {
  const after =
    pos.line > start.line ||
    (pos.line === start.line && pos.character >= start.character);
  const before =
    pos.line < end.line || (pos.line === end.line && pos.character <= end.character);
  return after && before;
}

export function attachSignatureHelp(deps: IdeDeps): void {
  const connection = deps.connection;
  const documents = { get: deps.getDocument };
  const isNudoFile = deps.isNudoFile;
  const getActiveCasesForUri = deps.getActiveCases;
  const activeLoadModule = deps.activeLoadModule;

  connection.onSignatureHelp((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    if (!isNudoFile(params.textDocument.uri)) return null;

    const filePath = uriToFilePath(params.textDocument.uri);
    const source = document.getText();
    const line = params.position.line + 1;
    const column = params.position.character;
    const cases = getActiveCasesForUri(params.textDocument.uri);

    try {
      // P-IDE1：callee 类型查询走同源 analysisCache（result.bindings + 条目 AST）
      const result = getCachedOrAnalyze(
        filePath,
        source,
        document.version,
        cases,
        activeLoadModule,
      );
      const ast = cachedAstFor(filePath, source) ?? parse(source);
      const callInfo = findEnclosingCall(ast, line, column);
      if (!callInfo) return null;

      // 被调者解析（同一份源码给同一份签名）：
      //  ① 裸标识符 → 同源绑定面（getAbsAtPosition：模块级绑定 / import 本地名）
      //  ② 成员表达式 `obj.method(…)` / `this.method(…)`（与 ① 同序）：
      //     绑定面**完整**（带返回位、形参类型齐或零参）⇒ 采信；空壳 ⇒
      //     **声明域** generalizeFromAst（与 hover / check 同源；类方法 / 对象
      //     字面量方法的形参类型与返回域只有这里有全），miss 才拿空壳兜底
      //     （沿接收者 Abs 形状逐段下钻，Bug 720 的绑定面）
      //  ③ ①② miss → **AST 定位回落** generalizeFromAst（与 hover 面同源）：
      //     `export default function defFn`（Bug 985）与函数体内的局部 callee
      //     （Bug 986）都不在模块级绑定表里 ⇒ 绑定面必然 miss。
      //  ④ 仍 miss → **可观测降级**（被调者标识符 + 空参数表），不是 null。
      const callee = callInfo.callee ?? null;
      const memberPath = calleeMemberPath(callee);
      if (memberPath) {
        // 接收者的绑定 Abs（`this` 没有绑定 Abs ⇒ undefined）：绑定面下钻的
        // 起点 + 声明域候选名的 brand 名，**只解析一次**。
        const base = memberPath.thisReceiver
          ? undefined
          : getAbsAtPosition(
              filePath,
              source,
              memberPath.receiverLine,
              memberPath.receiverCol,
              cases,
              { result, ast },
            );
        const memberAbs = resolveMemberCalleeAbs(memberPath, base);
        // 绑定面完整（与裸标识符分支同款的两道闸：非 arity-only、非观测面
        // 空壳）⇒ 采信。零参成员（`helper.zero(` 的 `() => 42`）落在这一档：
        // 让位声明域会退成 `() => unknown`，而裸标识符对照是 `() => 42`。
        if (
          memberAbs &&
          memberAbs.shape.k === "fn" &&
          !isArityOnlyFnAbs(memberAbs) &&
          !isObservationOnlyFnAbs(memberAbs)
        ) {
          const help = buildSignatureHelp(memberAbs, callInfo.currentParamIndex);
          if (help) return help;
        }
        // 空壳 ⇒ 声明域。此前成员被调者整体进不了这条通道（入口闸只收裸
        // 标识符）⇒ 类实例 Abs 没有方法槽表 ⇒ `this.bump(` 无弹窗、`c.bump(`
        // 空参数表、`obj.bump(` 形参丢成 any。候选名按**接收者**定（`c.bump`
        // ⇒ `Counter.bump`、`this.bump` ⇒ `<所属类>.bump`、`obj.bump` ⇒
        // `obj.bump`）⇒ `nudo check` 的 `Counter.bump(step: number) => number`
        // 原样进弹窗。
        const poly = resolveCalleePolyFn(
          filePath,
          source,
          callee,
          ast,
          activeLoadModule,
          {
            path: memberPath,
            receiver: {
              // 接收者 Abs 是 brand ⇒ 用它；是注解映射出的结构（`c: Counter` 形参 /
              // `const c: Counter`）⇒ 用注解里的类型名（否则候选名退成 `c.bump` ⇒ 降级弹窗）
              brand:
                base?.shape.k === "brand"
                  ? base.shape.name
                  : memberPath.segments.length === 2
                    ? annotatedReceiverType(
                        source,
                        memberPath.segments[0]!,
                        memberPath.receiverLine,
                        memberPath.receiverCol,
                      )
                    : undefined,
              thisOwner: callInfo.thisOwner,
              thisStatic: callInfo.thisStatic,
            },
          },
        );
        if (poly) return buildSignatureHelpFromPolyFn(poly, callInfo.currentParamIndex);
        // 空壳兜底（声明域 miss：跨模块 / 动态键 …）。
        // BUG-056：成员分支缺裸标识符分支已有的 arity-only 闸 ⇒ 采信「调用点
        // 观测过的 fn Abs」（对象字面量方法槽在模块初始化求值中被
        // `helper.twice(3)` 观测过 ⇒ `returnType = 6` 而 `paramTypes` 仍空）
        // ⇒ 渲染成 `(q: any) => 6`：既断言 q 无约束、又断言任意 q 都返回 6，
        // 且随实参漂移（`twice(5)` ⇒ `=> 10`），与 hover / check 的
        // `(q: any) => unknown` 直接矛盾。与裸标识符分支同款：让位
        // `resolveCalleePolyFn`（声明域签名）。
        if (memberAbs && memberAbs.shape.k === "fn") {
          // 观测面空壳（有形参名、无 `paramTypes`、返回位是某次调用的观测值）
          // ⇒ **丢掉观测返回位**再渲染：形参名照用，返回位回落 `unknown`
          // （与 hover / check 的声明域签名同口径），绝不输出 `(q: any) => 6`
          // 这种「随实参漂移的假精确」。
          const shown = isObservationOnlyFnAbs(memberAbs)
            ? hideObservedReturnType(memberAbs)
            : memberAbs;
          const help = buildSignatureHelp(shown, callInfo.currentParamIndex);
          if (help) return help;
        }
      } else {
        const fnAbs = getAbsAtPosition(
          filePath,
          source,
          callInfo.calleeLine,
          callInfo.calleeCol,
          cases,
          { result, ast },
        );
        // BUG-104：绑定面里的 fn Abs 常是 `fnOf()` 造的**声明空壳**
        // （`{ k: "fn", params }`，无 `paramTypes` / `returnType`）⇒ 会把它
        // 渲染成「形参一律 any、返回 unknown」的假签名，并**抢占**下方
        // generalize 内涵面（同一时刻 hover 给精确签名 ⇒ 同一 LSP 面自相矛盾）。
        // 与 hover 的 `deferIfArityOnlyFn` 同款闸门：`returnType` 槽空的
        // arity-only fn **不采纳**，回落路径③（`resolveCalleePolyFn`）。
        if (fnAbs && fnAbs.shape.k === "fn" && !isArityOnlyFnAbs(fnAbs)) {
          const help = buildSignatureHelp(fnAbs, callInfo.currentParamIndex);
          if (help) return help;
        }
      }

      const poly = resolveCalleePolyFn(filePath, source, callee, ast, activeLoadModule);
      if (poly) return buildSignatureHelpFromPolyFn(poly, callInfo.currentParamIndex);

      const name = calleeDisplayName(callee);
      return name ? buildDegradedSignatureHelp(name) : null;
    } catch (err) {
      connection.console.error(
        `nudo signatureHelp failed for ${params.textDocument.uri}: ${(err as Error).message}`,
      );
      return null;
    }
  });
}

/**
 * `fnOf()` 造的 **arity-only 声明空壳**（无 `returnType` 槽）判定。
 *
 * BUG-104（裸标识符分支）/ BUG-056（成员分支）：这种 fn Abs 只有形参个数，
 * 没有形参类型也没有返回域 ⇒ 渲染成「形参一律 any、返回 unknown」的假签名
 * （或采信调用点观测值 ⇒ 随实参漂移的 `(q: any) => 6`）⇒ 必须让位声明域
 * 签名（`resolveCalleePolyFn`）。
 */
function isArityOnlyFnAbs(a: { shape: { k: string } } | undefined): boolean {
  if (!a || a.shape.k !== "fn") return false;
  return (a.shape as { returnType?: unknown }).returnType === undefined;
}

/**
 * **观测面 fn Abs**（BUG-056）：成员被调者从模块图拿到的那份 Abs 可能只是
 * 「这次调用观测到的值」，**没有形参域**（`paramTypes` 槽缺席）——形参一律
 * 回落 `any`，返回位却是观测值（`exact`）⇒ 渲染成 `(q: any) => 6`：既断言
 * `q` 无约束、又断言任意 `q` 都返回 6，且随实参漂移（`twice(5)` ⇒ `=> 10`），
 * 与声明域签名（hover / check 的 `(q: any) => unknown`）自相矛盾。
 *
 * 判据比 `isArityOnlyFnAbs` 多一条：**`paramTypes` 缺席也算观测面空壳**。
 * 只在成员分支用（裸标识符分支的既有闸门不动）。
 */
function isObservationOnlyFnAbs(a: { shape: { k: string } } | undefined): boolean {
  if (!a || a.shape.k !== "fn") return false;
  const shape = a.shape as {
    params?: readonly unknown[];
    returnType?: unknown;
    paramTypes?: readonly unknown[];
  };
  // 零参函数没有「随实参漂移」的可能（调用点观测值就是声明域返回位）
  // ⇒ 不按观测面空壳降级，与裸标识符分支同口径渲染。
  if ((shape.params?.length ?? 0) === 0) return false;
  if (shape.returnType === undefined) return true;
  return shape.paramTypes === undefined || shape.paramTypes.length === 0;
}

/** 抹掉**观测到的**返回位（`returnType`），保留形参名 ⇒ 渲染回落 `unknown` */
function hideObservedReturnType<T extends { shape: { k: string } }>(a: T): T {
  return { ...a, shape: { ...a.shape, returnType: undefined } };
}

/**
 * 成员被调者的 Abs（`obj.method` / `a.b.c`）：接收者 Abs → 沿形状逐段下钻。
 * 接收者 Abs 由调用方给出（声明域候选也要用它取 brand 名 ⇒ 只解析一次）；
 * 接收者解析不出 ⇒ null。
 */
function resolveMemberCalleeAbs(
  path: CalleeMemberPath,
  receiverAbs: Abs | null | undefined,
): Abs | null {
  let cur: Abs | null | undefined = receiverAbs;
  for (let i = 1; i < path.segments.length; i++) {
    cur = memberSlotAbs(cur, path.segments[i]!) ?? null;
    if (!cur) return null;
  }
  return cur ?? null;
}

/**
 * AST 定位：`generalizeFromAst`（hover 面同源）——按**声明**找被调者，
 * 与模块级绑定表的键口径无关 ⇒ `export default function defFn` 与函数体内的
 * 局部 callee 都能解析（Bug 985 / 986）；成员被调者按接收者定的声明域名
 * 逐个试（`memberCalleeNames`，先解析得出者用）。
 */
function resolveCalleePolyFn(
  filePath: string,
  source: string,
  callee: Node | null,
  ast: File,
  loadModule: LoadModule,
  member?: {
    path: CalleeMemberPath;
    receiver: { brand?: string; thisOwner?: string; thisStatic?: boolean };
  },
): PolyFn | undefined {
  const names = member
    ? memberCalleeNames(member.path, member.receiver)
    : callee?.type === "Identifier"
      ? [callee.name]
      : [];
  if (names.length === 0) return undefined;
  try {
    // BUG-028：signatureHelp 的 generalize 装配必须与 hover / check 同源。
    // 缺 modules ⇒ 跨模块被调者全绑 unknown；缺 inject ⇒ @nudo:mock /
    // @nudo:as / @nudo:replace 失真；缺 autoBind ⇒ 项目显式关掉的侧车绑定
    // 被重新绑上。三者缺一都会让签名弹窗塌成 unknown 或给出错值。
    const analysisModules = evalAnalysisModules(filePath, source, loadModule);
    let inject: ReturnType<typeof buildLspInjection> | undefined;
    try {
      inject = buildLspInjection(filePath, source, loadModule);
    } catch {
      inject = undefined; // 语法非法的编辑中间态 ⇒ 空注入，不拖垮签名面
    }
    const autoBind = contractConfig(findProjectConfig(dirname(filePath))?.config).autoBind;
    for (const name of names) {
      const poly = generalizeFromAst(name, source, {
        file: ast,
        refine: {
          fromFile: filePath,
          loadModule,
          ...(autoBind === false ? { autoBind: false } : {}),
        },
        ...(analysisModules ? { modules: analysisModules } : {}),
        ...(inject && Object.keys(inject).length > 0 ? { inject } : {}),
      });
      if (poly) return poly;
    }
    return undefined;
  } catch {
    // fail-closed：泛化失败 → 无签名面（调用方降级）
    return undefined;
  }
}

/**
 * 光标所在的（**最内层**）调用表达式 + 当前参数下标。
 * Babel traverse 实现（P-IDE7）：区间判定含列（旧手写 visitor 只比行号），
 * 参数下标看完整区间（cursor 落在参数 i 内 → i；在其结尾/逗号后 → i+1），
 * 跨行参数不再被「start 在前 → +1」误判。
 *
 * **最内层**（Bug 711）：命中第一个（外层）`CallExpression` 就停 +
 * `path.skip()` ⇒ 内层调用永不被访问 ⇒ 嵌套调用弹**外层**函数的签名
 * （与 LSP 签名帮助的语义相反：用户正在编辑的是内层实参）。
 * ⇒ 不再 `path.skip()`，改为在多个命中里保留**最内层**者（含光标 ⇒
 * 起点更靠后 / 终点更靠前者更内层）。
 * 导出供测试（monorepo 内部面，非 npm 公共契约）。
 */
export function findEnclosingCall(
  ast: Node,
  line: number,
  column: number,
): {
  calleeLine: number;
  calleeCol: number;
  currentParamIndex: number;
  /** 被调者节点（裸标识符 / 成员表达式）——签名面据此解析被调者 */
  callee?: Node;
  /** 被调者是 `this.<key>` 时：`this` 的词法所属名（类名 / 对象字面量绑定名） */
  thisOwner?: string;
  /** 被调者是 `this.<key>` 写在 `static` 成员体里（`this` 是类本身）：同名静态 / 实例方法分流 */
  thisStatic?: boolean;
} | null {
  const traverseFn = traverseEsm();
  if (typeof traverseFn !== "function") return null;
  let result: {
    calleeLine: number;
    calleeCol: number;
    currentParamIndex: number;
    callee?: Node;
    thisOwner?: string;
    thisStatic?: boolean;
  } | null = null;
  // BUG-144：`new K(1, |)` 的 AST 是 NewExpression（不是 CallExpression）。
  // 两种节点同带 `callee` / `arguments` / `loc`，签名面也同源（check 的
  // `K(a,b) => K`）⇒ 同一游标判定，不得只扫普通调用。
  const visitCall = (node: CallExpression | NewExpression, path: AstPath): void => {
    const loc = node.loc;
    const calleeLoc = node.callee?.loc;
    if (!loc || !calleeLoc) return;
    // 完整区间包含（行列）；旧实现只比行号，同行调用尾/换行处会误命中
    const contains =
      (loc.start.line < line || (loc.start.line === line && loc.start.column <= column)) &&
      (loc.end.line > line || (loc.end.line === line && loc.end.column >= column));
    if (!contains) return;
    // 命中后**继续下降**：内层调用也要参与竞争（取最内层）
    if (result && !isInnererCall(node, result.callee)) return;
    const callee = node.callee as Node;
    const thisMember =
      (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
      callee.object.type === "ThisExpression";
    // `this.m(…)`：所属名在这唯一一次遍历里顺带取（调用点的祖先链）——
    // 签名面据此拼声明域名 `Owner.m`。
    const owner = thisMember ? thisOwnerOf(path) : undefined;
    result = {
      calleeLine: calleeLoc.start.line,
      calleeCol: calleeLoc.start.column,
      currentParamIndex: currentParamIndexOf(node, line, column),
      callee,
      ...(owner ? { thisOwner: owner.name, thisStatic: owner.isStatic } : {}),
    };
  };
  try {
    traverseFn(ast, {
      CallExpression(path) {
        visitCall(path.node, path);
      },
      NewExpression(path) {
        visitCall(path.node, path);
      },
    });
  } catch {
    return null;
  }
  return result;
}

/** 标识符的类型注解是裸类型名（`c: Counter`）时它的名字；联合 / 泛型实参 / 限定名 ⇒ undefined */
function annotationTypeName(id: Node): string | undefined {
  const ann = (id as { typeAnnotation?: { typeAnnotation?: Node } }).typeAnnotation?.typeAnnotation;
  if (ann?.type !== "TSTypeReference") return undefined;
  const typeName = (ann as { typeName?: Node }).typeName;
  return typeName?.type === "Identifier" ? (typeName as { name: string }).name : undefined;
}

/** 带形参表的函数形态（普通函数 / 箭头 / 对象方法 / 类方法） */
function isParamsOwner(type: string): boolean {
  return (
    type === "FunctionDeclaration" ||
    type === "FunctionExpression" ||
    type === "ArrowFunctionExpression" ||
    type === "ObjectMethod" ||
    type === "ClassMethod" ||
    type === "ClassPrivateMethod"
  );
}

/** 形参节点绑定的标识符（裸名 / 默认值 / TS 形参属性）；解构模式 ⇒ undefined */
function bindingIdentifierOf(param: Node): Identifier | undefined {
  if (param.type === "Identifier") return param as Identifier;
  if (param.type === "AssignmentPattern" && param.left.type === "Identifier") {
    return param.left as Identifier;
  }
  if (param.type === "TSParameterProperty") {
    const inner = (param as unknown as { parameter?: Node }).parameter;
    if (inner?.type === "Identifier") return inner as Identifier;
    if (inner?.type === "AssignmentPattern" && inner.left.type === "Identifier") {
      return inner.left as Identifier;
    }
  }
  return undefined;
}

/**
 * 成员被调者的接收者绑定**声明处的类型注解名**（`c.m(…)` 的 `c`）：
 * - 形参：声明了同名形参的函数里**最内层**的那个（`function use(c: Counter)`；内层
 *   重新声明同名形参即遮蔽外层）；
 * - 变量：该位置之前最近的同名带注解声明（`const c: Counter`）。
 * 注解只在保留 TS 节点的树上 ⇒ 走 `parseForNavigation`。接收者 Abs 是注解映射出的
 * 结构（没有 brand）⇒ 声明域候选名只能从这里定（`Counter.m`）。
 */
function annotatedReceiverType(
  source: string,
  receiverName: string,
  line: number,
  column: number,
): string | undefined {
  const traverseFn = traverseEsm();
  if (typeof traverseFn !== "function") return undefined;
  let ast: Node;
  try {
    ast = parseForNavigation(source);
  } catch {
    return undefined; // 语法非法的编辑中间态 ⇒ 没有注解名（调用方走其余候选）
  }
  const contains = (loc: Node["loc"]): boolean =>
    !!loc &&
    (loc.start.line < line || (loc.start.line === line && loc.start.column <= column)) &&
    (loc.end.line > line || (loc.end.line === line && loc.end.column >= column));
  const isAfter = (loc: Node["loc"]): boolean =>
    !loc || loc.start.line > line || (loc.start.line === line && loc.start.column > column);
  let paramHit: { name: string | undefined; loc: { line: number; column: number } } | undefined;
  const visitFn = (node: Node): void => {
    if (!isParamsOwner(node.type) || !contains(node.loc)) return;
    for (const param of (node as { params?: Node[] }).params ?? []) {
      const id = bindingIdentifierOf(param);
      if (id?.name !== receiverName) continue;
      const start = node.loc!.start;
      // 最内层优先：起点更靠后的函数后声明 ⇒ 遮蔽外层
      if (paramHit && (paramHit.loc.line > start.line || (paramHit.loc.line === start.line && paramHit.loc.column > start.column))) {
        return;
      }
      paramHit = { name: annotationTypeName(id), loc: { line: start.line, column: start.column } };
      return;
    }
  };
  const vars: Array<{ typeName: string; line: number; column: number }> = [];
  const visitOwner = (path: AstPath): void => visitFn(path.node);
  try {
    traverseFn(ast, {
      FunctionDeclaration: visitOwner,
      FunctionExpression: visitOwner,
      ArrowFunctionExpression: visitOwner,
      ObjectMethod: visitOwner,
      ClassMethod: visitOwner,
      ClassPrivateMethod: visitOwner,
      VariableDeclarator(path) {
        const id = path.node.id;
        if (id.type !== "Identifier" || id.name !== receiverName || isAfter(id.loc)) return;
        const typeName = annotationTypeName(id);
        if (typeName !== undefined) vars.push({ typeName, line: id.loc!.start.line, column: id.loc!.start.column });
      },
    });
  } catch {
    return undefined;
  }
  if (paramHit) return paramHit.name;
  let best: (typeof vars)[number] | undefined;
  for (const v of vars) {
    if (!best || v.line > best.line || (v.line === best.line && v.column >= best.column)) best = v;
  }
  return best?.typeName;
}

/** traverse 回调里的路径（只取签名面用到的结构） */
type AstPath = { node: Node; parentPath: AstPath | null };

/**
 * `this` 的词法所属（`this.m(…)` 的声明域名前缀 + 所在成员是否 `static`）：
 * 沿调用点的祖先链上溯——类体 ⇒ 类名（`ClassDeclaration` / `ClassExpression`
 * 的 id；匿名类表达式取持有它的变量名）；对象字面量方法 ⇒ 持有该字面量的
 * 具名绑定（`const o = { m() { this.n() } }` ⇒ `o`）。遇到普通 function
 * （`this` 被重新绑定，不再是方法接收者）⇒ undefined。
 *
 * `isStatic`：最近一层类成员（方法 / 字段）带 `static` ⇒ `this` 是类本身。
 */
function thisOwnerOf(path: AstPath): { name: string; isStatic: boolean } | undefined {
  let isStatic = false;
  for (let p = path.parentPath; p; p = p.parentPath) {
    const node = p.node;
    if (
      node.type === "ClassMethod" ||
      node.type === "ClassPrivateMethod" ||
      node.type === "ClassProperty" ||
      node.type === "ClassPrivateProperty"
    ) {
      isStatic = (node as unknown as { static?: boolean }).static === true;
    }
    if (node.type === "ClassBody") {
      const owner = p.parentPath?.node;
      if (owner?.type !== "ClassDeclaration" && owner?.type !== "ClassExpression") return undefined;
      const name = owner.id?.name ?? assignedBindingName(p.parentPath);
      return name === undefined ? undefined : { name, isStatic };
    }
    if (node.type === "ObjectMethod") {
      const name = objectLiteralBindingName(p.parentPath);
      return name === undefined ? undefined : { name, isStatic: false };
    }
    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") return undefined;
  }
  return undefined;
}

/**
 * 对象字面量的具名绑定名：`const o = {…}` / `o = {…}` ⇒ `o`；嵌套属性
 * （`const o = { p: { m() { this.n() } } }`）上溯到顶层字面量 ⇒ 同样是 `o`
 * （与声明域命名 `owner.key` 一致：嵌套方法的绑定名也是 `o.n`）。
 */
function objectLiteralBindingName(objectPath: AstPath | null | undefined): string | undefined {
  for (let p = objectPath?.parentPath; p; p = p.parentPath) {
    const node = p.node;
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier") return node.id.name;
    if (node.type === "AssignmentExpression" && node.left.type === "Identifier") return node.left.name;
    if (node.type !== "ObjectProperty" && node.type !== "ObjectExpression") return undefined;
  }
  return undefined;
}

/** 值所属的具名绑定（`const K = class {…}` / `K = class {…}` ⇒ `K`） */
function assignedBindingName(valuePath: AstPath | null | undefined): string | undefined {
  const node = valuePath?.parentPath?.node;
  if (node?.type === "VariableDeclarator" && node.id.type === "Identifier") return node.id.name;
  if (node?.type === "AssignmentExpression" && node.left.type === "Identifier") return node.left.name;
  return undefined;
}

/**
 * 候选调用是否比当前保留的调用**更内层**。
 * 两个都含光标 ⇒ 必是祖先/后代关系；后代起点更靠后（同行则列更大），
 * 起点相同时终点更靠前者更内层。
 */
function isInnererCall(cand: Node, kept: Node | undefined): boolean {
  const cLoc = cand.loc;
  const kLoc = kept?.loc;
  if (!cLoc || !kLoc) return true;
  if (cLoc.start.line !== kLoc.start.line) return cLoc.start.line > kLoc.start.line;
  if (cLoc.start.column !== kLoc.start.column) return cLoc.start.column > kLoc.start.column;
  if (cLoc.end.line !== kLoc.end.line) return cLoc.end.line < kLoc.end.line;
  return cLoc.end.column <= kLoc.end.column;
}

/**
 * 参数下标：cursor 在参数 i 区间内 → i；在第 i 个参数结尾（含其后逗号）→ i+1。
 *
 * 返回的是**实参侧**的序号（光标前有几个实参），**不**按实参个数截断——
 * 截断到**形参个数**是签名面的职责（`buildSignatureHelp` 按签名参数表夹住
 * `activeParameter`，协议要求下标落在参数表内）。
 */
function currentParamIndexOf(
  node: CallExpression | NewExpression,
  line: number,
  column: number,
): number {
  let idx = 0;
  for (let i = 0; i < node.arguments.length; i++) {
    const argLoc = node.arguments[i]!.loc;
    if (!argLoc) continue;
    const beforeStart =
      line < argLoc.start.line ||
      (line === argLoc.start.line && column < argLoc.start.column);
    const atOrAfterEnd =
      line > argLoc.end.line ||
      (line === argLoc.end.line && column >= argLoc.end.column);
    if (!beforeStart && !atOrAfterEnd) return i;
    if (atOrAfterEnd) idx = i + 1;
  }
  return idx;
}

export function attachSemanticTokens(deps: IdeDeps): void {
  const connection = deps.connection;
  const documents = { get: deps.getDocument };
  const isNudoFile = deps.isNudoFile;
  const activeLoadModule = deps.activeLoadModule;

  connection.languages.semanticTokens.on((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return { data: [] };
    if (!isNudoFile(params.textDocument.uri)) return { data: [] };

    try {
      const filePath = uriToFilePath(document.uri);
      const autoBind = contractConfig(findProjectConfig(dirname(filePath))?.config).autoBind;
      // A7：export 函数绑定带 contract/generated/derived modifier，与 CodeLens 同源
      return {
        data: buildSemanticTokens(filePath, document.getText(), {
          loadModule: activeLoadModule,
          ...(autoBind === false ? { autoBind: false } : {}),
        }),
      };
    } catch (err) {
      connection.console.error(
        `nudo semanticTokens failed for ${document.uri}: ${(err as Error).message}`,
      );
      return { data: [] };
    }
  });
}

