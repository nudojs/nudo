import React, { lazy, useCallback, useRef, useState, useEffect, Suspense } from 'react';
import Translate, { translate } from '@docusaurus/Translate';
import { useColorMode } from '@docusaurus/theme-common';
import type {
  Abs,
  CheckIssue,
  CheckReport,
} from '@nudojs/core';
import type {
  DiscoveredCall,
  CallsiteResult,
  CaseInfo,
} from './types';
import {
  presets,
  GROUP_CONTRACTS,
  GROUP_BASIC,
  GROUP_CALLSITE,
  GROUP_SEMANTICS,
} from './presets';
import { tGroup, tPresetName } from './preset-labels';
import {
  buildShareLink,
  parseShareParams,
  decodeShareValue,
} from './share';
import {
  PLAYGROUND_FILE,
  PLAYGROUND_LOAD_OPTS,
  playgroundLoadModule,
  PLAYGROUND_HOVER_OPTS,
  isPrecise,
  setPlaygroundSidecar,
} from './engine-lite';
import { registerNudoJsLanguage } from './monaco-lang';

type EngineRuntime = typeof import('./engine-runtime.ts');

/**
 * 自托管 monaco（jsdelivr CDN → 本地 chunk）；必须先于首个 <Editor> 挂载。
 * monaco 自身也走二次懒加载：/playground 首屏先渲染页面壳与工具栏，编辑器
 * 与引擎（parser/core/service/lsp + Babel）都不再阻塞 PlaygroundApp 执行。
 */
const MonacoEditor = lazy(async () => {
  await import('./monaco-local');
  return import('@monaco-editor/react');
});

/** Providers are global to the Monaco instance; remounts/dual panes/HMR replace them. */
const PROVIDER_REGISTRY_KEY = Symbol.for('nudo.playground.providers');
const SEMANTIC_REGISTRY_KEY = Symbol.for('nudo.playground.semanticTokens');

function replacePlaygroundProviders(next: { dispose(): void }[]): void {
  const registry = globalThis as Record<PropertyKey, unknown>;
  const previous = registry[PROVIDER_REGISTRY_KEY] as { dispose(): void }[] | undefined;
  for (const provider of previous ?? []) {
    try {
      provider.dispose();
    } catch { /* already disposed */ }
  }
  registry[PROVIDER_REGISTRY_KEY] = next;
}

function replaceSemanticTokensProvider(
  monaco: any,
  rt: EngineRuntime,
  roleOf: (model: any) => string,
): void {
  const registry = globalThis as Record<PropertyKey, unknown>;
  const previous = registry[SEMANTIC_REGISTRY_KEY] as
    | { rt: EngineRuntime; dispose(): void }
    | undefined;
  if (previous?.rt === rt) return;
  try {
    previous?.dispose();
  } catch { /* already disposed */ }
  const cache = new WeakMap<
    object,
    { version: number; data: Uint32Array; resultId: string }
  >();
  const provider = {
    getLegend: () => ({
      tokenTypes: [...rt.lsp.SEMANTIC_TOKEN_TYPES],
      tokenModifiers: [...rt.lsp.SEMANTIC_TOKEN_MODIFIERS],
    }),
    provideDocumentSemanticTokens: (model: any) => {
      const version = model.getVersionId?.() ?? 0;
      const cached = cache.get(model);
      if (cached && cached.version === version) {
        return { data: cached.data, resultId: cached.resultId };
      }
      let data = new Uint32Array(0);
      try {
        if (roleOf(model) !== 'sidecar') {
          const encoded = rt.lsp.buildSemanticTokens(
            PLAYGROUND_FILE,
            model.getValue(),
            PLAYGROUND_LOAD_OPTS,
          );
          data = Uint32Array.from(encoded);
        }
      } catch {
        // Incomplete buffer while typing: drop tokens rather than throw.
      }
      const resultId = `${model.uri?.toString?.() ?? 'model'}:${version}`;
      cache.set(model, { version, data, resultId });
      return { data, resultId };
    },
    releaseDocumentSemanticTokens: () => {},
  };
  registry[SEMANTIC_REGISTRY_KEY] = {
    rt,
    dispose: monaco.languages.registerDocumentSemanticTokensProvider('nudo-js', provider),
  };
}

type ContractSurfaceEntry = Awaited<
  ReturnType<EngineRuntime['engine']['runPlaygroundContractSurface']>
>[number];

interface ContractEntryView {
  key: string;
  name: string;
  tier: 'handwritten' | 'generated' | 'implicit';
  params: Array<{ name: string; display: string }>;
  returns?: string;
  clauses?: Array<{
    params: Array<{ name: string; display: string }>;
    returns: string;
  }>;
  local?: boolean;
}

interface ObservedCase {
  name: string;
  fnName: string;
  source: 'directive' | 'callsite';
  args: Abs[];
  result: Abs;
  throws: Abs;
  expected?: Abs;
}

function contractViewOf(entry: ContractSurfaceEntry, index: number): ContractEntryView {
  return {
    key: `${entry.identity ?? entry.fn}:${index}`,
    name: entry.identity ?? entry.fn,
    tier: entry.source,
    params: entry.params.map((param) => ({ name: param.name, display: param.display })),
    returns: entry.returns,
    ...(entry.clauses && entry.clauses.length > 0
      ? {
          clauses: entry.clauses.map((clause) => ({
            params: clause.params.map((param) => ({
              name: param.name,
              display: param.display,
            })),
            returns: clause.returns,
          })),
        }
      : {}),
    local: entry.kind === 'local',
  };
}

function formatClauseText(
  name: string,
  clauses: Array<{
    params: Array<{ name: string; display: string }>;
    returns: string;
  }>,
): string {
  return clauses
    .map(
      (clause) =>
        `(${name}(${clause.params
          .map((param) => `${param.name}: ${param.display}`)
          .join(', ')}) => ${clause.returns})`,
    )
    .join(' | ');
}

function contractsFromReport(report: CheckReport): ContractEntryView[] {
  return report.signatures.map((sig, index) => {
    const ret = sig.display.replace(/\s+throws\s+[\s\S]+$/, '').trim();
    return {
      key: `${sig.name}:${index}`,
      name: sig.name,
      tier: sig.contract ?? 'implicit',
      params: sig.params.map((name, i) => ({
        name,
        display: sig.paramTypes?.[i] ?? 'any',
      })),
      returns: sig.throws ? `${ret}  throws ${sig.throws}` : ret || undefined,
    };
  });
}

function emptyCallsiteResult(error: string): CallsiteResult {
  return {
    records: [],
    implicitContract: null,
    beforeArgs: [],
    before: null,
    afterArgs: null,
    after: null,
    afterSource: '',
    error,
  };
}

/** First-run example: the contract surface + failed check gate. */
const DEFAULT_PRESET = presets.find((p) => p.id === 'refine-positive') ?? presets[0];

// 分享链接从 location.hash 读取（#code=&sidecar=&preset=）；已发布站点的旧
// ?code= 链接仍可打开：hash 命中优先，search 只做外链兜底（读取后防抖同步
// 会把 URL 规范成 hash 形态）。
function readSharedState(): { code: string | null; sidecar: string | null; presetId: string | null } {
  if (typeof window === 'undefined') return { code: null, sidecar: null, presetId: null };
  const fromHash = parseShareParams(window.location.hash);
  if (fromHash.code !== null || fromHash.sidecar !== null || fromHash.preset !== null) {
    return { code: fromHash.code, sidecar: fromHash.sidecar, presetId: fromHash.preset };
  }
  const search = new URLSearchParams(window.location.search);
  return {
    code: decodeShareValue(search.get('code')),
    sidecar: decodeShareValue(search.get('sidecar')),
    presetId: search.get('preset'),
  };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** tsc 对照面板的一条 monaco marker（TypeScript 诊断） */
interface TscDiag {
  line: number;
  col: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

export default function PlaygroundApp() {
  const { colorMode } = useColorMode();
  const editorTheme = colorMode === 'dark' ? 'nudo-dark' : 'nudo-light';
  const [code, setCode] = useState(() => {
    const shared = readSharedState().code;
    if (shared !== null && shared !== '') return shared;
    return DEFAULT_PRESET.mode === 'single' ? DEFAULT_PRESET.code : '';
  });
  const [testCode, setTestCode] = useState('');
  const [selectedPreset, setSelectedPreset] = useState(DEFAULT_PRESET.id);
  const [isRunning, setIsRunning] = useState(false);
  const [activeCaseIndex, setActiveCaseIndex] = useState(0);
  const activeCaseIndexRef = useRef(activeCaseIndex);
  const [copied, setCopied] = useState(false);
  const [cases, setCases] = useState<CaseInfo[]>([]);
  const [engineReady, setEngineReady] = useState(false);
  const [isNarrow, setIsNarrow] = useState<boolean>(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches,
  );
  const runtimeRef = useRef<EngineRuntime | null>(null);
  const runtimePromiseRef = useRef<Promise<EngineRuntime> | null>(null);
  /** Latest analyzed source/result pair shared by results pane and hover. */
  const analysisCacheRef = useRef<{
    source: string;
    result: ReturnType<EngineRuntime['service']['analyzeFile']>;
  } | null>(null);
  const ensureRuntime = useCallback((): Promise<EngineRuntime> => {
    if (!runtimePromiseRef.current) {
      runtimePromiseRef.current = import('./engine-runtime.ts').then((rt) => {
        runtimeRef.current = rt;
        setEngineReady(true);
        return rt;
      });
    }
    return runtimePromiseRef.current;
  }, []);
  const fmtShape = (abs: Abs): string =>
    runtimeRef.current ? runtimeRef.current.core.formatShape(abs) : '…';
  const [callsiteResult, setCallsiteResult] = useState<CallsiteResult | null>(null);
  const [sidecarCode, setSidecarCode] = useState('');
  const [checkResult, setCheckResult] = useState<CheckReport | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [contractEntries, setContractEntries] = useState<ContractEntryView[] | null>(null);
  const [observedCases, setObservedCases] = useState<ObservedCase[] | null>(null);
  const runSeqRef = useRef(0);
  // 分享链接：截断提示（保留的源码字符数）/ 复制失败提示
  const [linkNoticeChars, setLinkNoticeChars] = useState<number | null>(null);
  const [linkCopyFailed, setLinkCopyFailed] = useState(false);
  // tsc 对照面板（默认关：开启才拉取 TS 语言服务 worker chunk）
  const [tscOn, setTscOn] = useState(false);
  const [tscStatus, setTscStatus] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [tscDiags, setTscDiags] = useState<TscDiag[] | null>(null);

  const preset = presets.find((p) => p.id === selectedPreset) ?? DEFAULT_PRESET;
  const isCallsiteMode = preset.mode === 'callsite';
  const isSidecarMode = preset.mode === 'sidecar';

  // Refs read by the Monaco providers (they are registered once on mount)
  const testCodeRef = useRef(testCode);
  const sidecarCodeRef = useRef(sidecarCode);
  const presetRef = useRef(preset);
  const usageRecordsRef = useRef<DiscoveredCall[]>([]);
  presetRef.current = preset;
  sidecarCodeRef.current = sidecarCode;

  useEffect(() => {
    activeCaseIndexRef.current = activeCaseIndex;
  }, [activeCaseIndex]);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 768px)');
    const update = () => setIsNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    const shared = readSharedState();
    const linked = shared.presetId ? presets.find((p) => p.id === shared.presetId) : undefined;
    if (shared.sidecar !== null) {
      // 显式 sidecar 参数：sidecar 布局（优先链接里的 preset，否则首个 sidecar 预设）
      const sidecarPreset = linked?.mode === 'sidecar' ? linked : presets.find((p) => p.mode === 'sidecar');
      if (sidecarPreset) {
        setSelectedPreset(sidecarPreset.id);
        setCode(shared.code && shared.code !== '' ? shared.code : sidecarPreset.mainCode);
        setSidecarCode(shared.sidecar);
        setPlaygroundSidecar(sidecarPreset.sidecarFile, shared.sidecar);
        return;
      }
    }
    if (linked) {
      // preset 参数决定布局；code 填进该布局的可编辑源码位
      setSelectedPreset(linked.id);
      if (linked.mode === 'callsite') {
        setPlaygroundSidecar(null, '');
        setTestCode(shared.code ?? linked.testCode);
      } else if (linked.mode === 'sidecar') {
        setCode(shared.code ?? linked.mainCode);
        setSidecarCode(linked.sidecarCode);
        setPlaygroundSidecar(linked.sidecarFile, linked.sidecarCode);
      } else {
        setPlaygroundSidecar(null, '');
        setCode(shared.code ?? linked.code);
      }
      return;
    }
    if (shared.code) setCode(shared.code);
    else if (presets[0].mode === 'sidecar') {
      // 首个预设即 sidecar 时：主/侧车内容 + 虚拟模块注册一次到位
      setCode(presets[0].mainCode);
      setSidecarCode(presets[0].sidecarCode);
      setPlaygroundSidecar(presets[0].sidecarFile, presets[0].sidecarCode);
    }
  }, []);
  useEffect(() => {
    testCodeRef.current = testCode;
  }, [testCode]);

  useEffect(() => {
    if (preset.mode === 'callsite') {
      setCases([]);
      return;
    }
    if (!engineReady || !runtimeRef.current) return;
    setCases(runtimeRef.current.engine.extractCases(code));
  }, [code, preset.mode, engineReady]);

  /**
   * One contract-centric run for single and sidecar workspaces:
   * - check gate (`nudo check`): status + actual ⊭ expected issues
   * - contract surface (`nudo contract`): handwritten / generated / implicit rows
   * - observation cases: call-site evidence and optional @nudo:case witnesses
   */
  const executeRun = useCallback(async () => {
    const seq = ++runSeqRef.current;
    setIsRunning(true);
    try {
      const rt = await ensureRuntime();
      if (seq !== runSeqRef.current) return;
      if (preset.mode === 'callsite') {
        const res = rt.callsites.discoverCallsites(
          preset.libCode,
          testCode,
          preset.exportName,
          preset.paramCount,
        );
        if (seq !== runSeqRef.current) return;
        usageRecordsRef.current = res.records.filter((r) => !r.internal);
        setCallsiteResult(res);
        setCheckError(null);
        return;
      }
      const source = code;
      const report = rt.engine.runPlaygroundCheck(source);
      const analysis = rt.service.analyzeFile(
        PLAYGROUND_FILE,
        source,
        undefined,
        undefined,
        playgroundLoadModule,
      );
      analysisCacheRef.current = { source, result: analysis };
      let contracts: ContractEntryView[] = [];
      try {
        contracts = (await rt.engine.runPlaygroundContractSurface(source)).map(contractViewOf);
      } catch {
        // Contract surface is a presentation face over the same analysis; fall
        // back to the check signatures if the surface cannot be assembled.
      }
      if (seq !== runSeqRef.current) return;
      if (contracts.length === 0) contracts = contractsFromReport(report);
      const observed: ObservedCase[] = [];
      for (const fn of analysis.functions) {
        for (const c of fn.cases) {
          if (c.source !== 'callsite' && c.source !== 'directive') continue;
          observed.push({
            name: c.name,
            fnName: fn.name,
            source: c.source,
            args: c.argAbs,
            result: c.abs,
            throws: c.throwsAbs,
            expected: c.expected,
          });
        }
      }
      setCheckResult(report);
      setCheckError(null);
      setContractEntries(contracts);
      setObservedCases(observed);
      setCallsiteResult(null);
    } catch (error) {
      if (seq !== runSeqRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      if (preset.mode === 'callsite') {
        setCallsiteResult(emptyCallsiteResult(message));
      } else {
        setCheckError(message);
        setCheckResult(null);
        setContractEntries(null);
        setObservedCases(null);
      }
    } finally {
      if (seq === runSeqRef.current) setIsRunning(false);
    }
  }, [preset, code, testCode, ensureRuntime]);

  // Auto-run on load, preset switch, and edits (debounced). The gate updates
  // live instead of waiting for the button; the button remains for immediate re-run.
  useEffect(() => {
    if (!engineReady) return;
    const timer = setTimeout(() => {
      void executeRun();
    }, 350);
    return () => clearTimeout(timer);
  }, [engineReady, selectedPreset, code, sidecarCode, testCode, executeRun]);

  const handlePresetChange = (presetId: string) => {
    const next = presets.find((p) => p.id === presetId);
    if (!next) return;
    runSeqRef.current += 1;
    setSelectedPreset(presetId);
    setActiveCaseIndex(0);
    setCallsiteResult(null);
    setCheckResult(null);
    setCheckError(null);
    setContractEntries(null);
    setObservedCases(null);
    usageRecordsRef.current = [];
    if (next.mode === 'single') {
      setPlaygroundSidecar(null, '');
      setCode(next.code);
    } else if (next.mode === 'sidecar') {
      setCode(next.mainCode);
      setSidecarCode(next.sidecarCode);
      setPlaygroundSidecar(next.sidecarFile, next.sidecarCode);
    } else {
      setPlaygroundSidecar(null, '');
      setCode('');
      setTestCode(next.testCode);
    }
  };

  const runCheckNow = () => {
    void executeRun();
  };

  // 分享链接：源码 + 预设 id 编码进 location.hash。超长按预算截断（share.ts），
  // 截断/复制失败都在工具栏给提示；同时把地址栏规范成 hash 形态（清掉旧 ?code=）。
  const copyLink = () => {
    const base = window.location.origin + window.location.pathname;
    const link = buildShareLink(base, {
      preset: selectedPreset,
      code: isCallsiteMode ? testCode : code,
      sidecar: isSidecarMode ? sidecarCode : undefined,
    });
    window.history.replaceState(null, '', link.url);
    navigator.clipboard.writeText(link.url).then(
      () => {
        setCopied(true);
        setLinkCopyFailed(false);
        setTimeout(() => setCopied(false), 2000);
        if (link.truncatedCode || link.truncatedSidecar) {
          setLinkNoticeChars(link.codeChars);
          setTimeout(() => setLinkNoticeChars(null), 6000);
        } else {
          setLinkNoticeChars(null);
        }
      },
      () => setLinkCopyFailed(true),
    );
  };

  // hash 防抖回写：编辑/切预设 600ms 后把当前状态写回地址栏（replaceState 不产生
  // 历史条目）。恢复路径与此收敛：载入分享链接后重算的 hash 与现状一致则不动。
  const shareCode = isCallsiteMode ? testCode : code;
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const base = window.location.origin + window.location.pathname;
        const link = buildShareLink(base, {
          preset: selectedPreset,
          code: shareCode,
          sidecar: isSidecarMode ? sidecarCode : undefined,
        });
        if (window.location.href !== link.url) {
          window.history.replaceState(null, '', link.url);
        }
      } catch {
        // 链接同步失败绝不打断编辑
      }
    }, 600);
    return () => clearTimeout(timer);
  }, [shareCode, sidecarCode, selectedPreset, isSidecarMode]);

  // tsc 对照面板：离屏 monaco model（javascript）跑 TypeScript 语言服务，
  // markers 即 tsc 诊断，与 Nudo 输出并列渲染。开关关闭时不占用 worker。
  const tscSource = isCallsiteMode ? testCode : code;
  const tscSourceRef = useRef(tscSource);
  const tscModelRef = useRef<any>(null);
  const tscActiveRef = useRef(false);
  useEffect(() => {
    tscSourceRef.current = tscSource;
  }, [tscSource]);
  useEffect(() => {
    if (!tscOn) {
      tscActiveRef.current = false;
      tscModelRef.current = null;
      setTscDiags(null);
      return;
    }
    tscActiveRef.current = true;
    let cancelled = false;
    let sub: { dispose(): void } | undefined;
    let model: any = null;
    let jsDefaults: any = null;
    (async () => {
      const { monaco } = await import('./monaco-local');
      if (cancelled) return;
      // monaco 0.57 布局：TS defaults 在顶层 monaco.typescript 命名空间
      // （languages.typescript 已随 ESM 重构移除）；旧布局路径留兜底
      const ts = (monaco as any).typescript ?? (monaco.languages as any).typescript;
      if (!ts?.javascriptDefaults) {
        setTscStatus('unavailable');
        tscActiveRef.current = false;
        return;
      }
      jsDefaults = ts.javascriptDefaults;
      setTscStatus('loading');
      jsDefaults.setEagerModelSync?.(true);
      jsDefaults.setDiagnosticsOptions({
        noSemanticValidation: false,
        noSyntaxValidation: false,
        noSuggestionDiagnostics: false,
      });
      jsDefaults.setCompilerOptions({
        allowJs: true,
        checkJs: true,
        noEmit: true,
        strict: true,
        target: ts.ScriptTarget.ESNext,
      });
      model = monaco.editor.createModel(
        tscSourceRef.current,
        'javascript',
        monaco.Uri.parse('file:///playground-tsc.js'),
      );
      tscModelRef.current = model;
      sub = monaco.editor.onDidChangeMarkers(() => {
        if (cancelled || !model) return;
        const markers = monaco.editor.getModelMarkers({ resource: model.uri });
        setTscStatus('ready');
        setTscDiags(
          markers.map((mk: any): TscDiag => ({
            line: mk.startLineNumber,
            col: mk.startColumn,
            severity:
              mk.severity === monaco.MarkerSeverity.Error
                ? 'error'
                : mk.severity === monaco.MarkerSeverity.Warning
                  ? 'warning'
                  : 'info',
            message: mk.message,
          })),
        );
      });
    })().catch((error) => {
      if (cancelled) return;
      console.error('Failed to initialize tsc panel', error);
      setTscStatus('unavailable');
    });
    return () => {
      cancelled = true;
      sub?.dispose();
      model?.dispose();
      tscModelRef.current = null;
      tscActiveRef.current = false;
      try {
        jsDefaults?.setEagerModelSync?.(false);
        jsDefaults?.setDiagnosticsOptions({
          noSemanticValidation: true,
          noSyntaxValidation: true,
          noSuggestionDiagnostics: true,
        });
      } catch {
        // ignore
      }
    };
  }, [tscOn]);
  // 面板开着时把编辑中的源码同步进离屏 model，markers 异步回推
  useEffect(() => {
    if (!tscOn || !tscModelRef.current) return;
    if (tscModelRef.current.getValue() !== tscSource) {
      setTscStatus('loading');
      tscModelRef.current.setValue(tscSource);
    }
  }, [tscSource, tscOn]);

  const handleEditorBeforeMount = (monaco: any) => {
    try {
      registerNudoJsLanguage(monaco);
    } catch (e) {
      console.error('Failed to register nudo-js language', e);
    }
  };

  /**
   * Mirrors IDE file roles: sidecar `*.nudo.js` files are excluded from Nudo
   * hover/inlay/semantic tokens; callsite usage files get their own role.
   */
  const modelRoleOf = (model: any): 'main' | 'sidecar' | 'lib' | 'test' => {
    const now = presetRef.current;
    const modelPath = model?.uri?.path ?? '';
    const source = model?.getValue?.() ?? '';
    if (/\.nudo\.js$/i.test(modelPath)) return 'sidecar';
    if (now.mode === 'sidecar' && source === sidecarCodeRef.current) return 'sidecar';
    if (now.mode === 'callsite') {
      if (modelPath.endsWith(`/${now.testFile}`) || source === testCodeRef.current) return 'test';
      if (modelPath.endsWith(`/${now.libFile}`)) return 'lib';
    }
    return 'main';
  };

  const handleEditorDidMount = (editor: any, monaco: any) => {
    try {
      const LANG = 'nudo-js';
      registerNudoJsLanguage(monaco);
      try {
        const model = editor?.getModel?.();
        if (model) monaco.editor.setModelLanguage(model, LANG);
      } catch {
        // keep whatever language Monaco already assigned
      }

      // Mute TS/JS language service — Monarch on nudo-js still colors tokens.
      // monaco 0.57：defaults 在顶层 monaco.typescript（languages.typescript 已移除）。
      // tsc 面板开着时不静音（编辑器重挂载，如切换预设，不得把面板的 worker 静掉）
      const ts = (monaco as any).typescript ?? (monaco.languages as any).typescript;
      const mute = {
        noSemanticValidation: true,
        noSyntaxValidation: true,
        noSuggestionDiagnostics: true,
      };
      if (!tscActiveRef.current) {
        try {
          ts?.javascriptDefaults?.setDiagnosticsOptions?.(mute);
          ts?.typescriptDefaults?.setDiagnosticsOptions?.(mute);
        } catch { /* ignore */ }
      }
      try {
        editor?.updateOptions?.({
          parameterHints: { enabled: false },
          quickSuggestions: false,
          suggestOnTriggerCharacters: false,
          acceptSuggestionOnEnter: 'off',
        });
      } catch { /* ignore */ }

      const provideHover = async (model: any, position: any) => {
        if (modelRoleOf(model) === 'sidecar') return null;
        const source = model.getValue();
        const word = model.getWordAtPosition(position);
        const currentCaseIndex = activeCaseIndexRef.current;
        let rt: EngineRuntime;
        try {
          rt = await ensureRuntime();
        } catch {
          return null;
        }

        try {
          let cached = analysisCacheRef.current;
          if (!cached || cached.source !== source) {
            try {
              const result = rt.service.analyzeFile(
                PLAYGROUND_FILE,
                source,
                undefined,
                undefined,
                playgroundLoadModule,
              );
              cached = { source, result };
              analysisCacheRef.current = cached;
            } catch {
              cached = null;
            }
          }
          const hover = rt.lsp.getHoverAtPosition(
            PLAYGROUND_FILE,
            source,
            position.lineNumber,
            Math.max(0, position.column - 1),
            rt.engine.buildActiveCases(source, currentCaseIndex),
            PLAYGROUND_HOVER_OPTS,
            cached ? { result: cached.result } : undefined,
          );
          if (hover) {
            return { contents: [{ value: rt.lsp.formatHoverMarkdown(hover) }] };
          }
        } catch { /* fallback */ }

        const currentCases = rt.engine.extractCases(source);
        const activeCase = currentCases[currentCaseIndex];
        if (!activeCase || !word) return null;
        try {
          const functions = rt.parser.extractDirectives(rt.parser.parse(source));
          for (const fn of functions) {
            const node = fn.node as any;
            if (
              node.type === 'FunctionDeclaration' ||
              node.type === 'FunctionExpression' ||
              node.type === 'ArrowFunctionExpression'
            ) {
              const params = node.params || [];
              for (let i = 0; i < params.length; i++) {
                const param = params[i];
                if (param.type === 'Identifier' && param.name === word.word && i < activeCase.args.length) {
                  const arg = activeCase.args[i];
                  return {
                    contents: [
                      {
                        value: [
                          `**${word.word}** — active case \`${activeCase.name}\``,
                          '```nudo',
                          rt.core.formatAbs(arg),
                          '```',
                        ].join('\n'),
                      },
                    ],
                  };
                }
              }
            }
          }
        } catch {
          // Hover 是尽力而为的编辑器增强：输入中的代码常处于语法未完状态，
          // 解析/分析失败时返回 null（不显示 hover）是预期降级，不应打断编辑。
        }
        return null;
      };

      const provideInlayHints = async (model: any) => {
        const hints: any[] = [];
        const role = modelRoleOf(model);
        if (role === 'sidecar') return { hints, dispose() {} };
        const source = model.getValue();
        let rt: EngineRuntime;
        try {
          rt = await ensureRuntime();
        } catch {
          return { hints, dispose() {} };
        }
        try {
          if (role === 'test') {
            hints.push(...rt.engine.collectLspInlays(source, monaco));
            for (const record of usageRecordsRef.current) {
              if (record.line === undefined) continue;
              const lineLength = model.getLineLength(record.line);
              hints.push({
                kind: monaco.languages.InlayHintKind.Type,
                position: { lineNumber: record.line, column: lineLength + 1 },
                label: `=> ${rt.core.formatAbs(record.result)}`,
                paddingLeft: true,
              });
            }
            return { hints, dispose() {} };
          }
          hints.push(...rt.engine.collectLspInlays(source, monaco));
          const ast = rt.parser.parse(source);
          const functions = rt.parser.extractDirectives(ast);
          const caseLines = new Map<string, number>();
          for (const fn of functions) {
            for (const d of fn.directives) {
              if (d.kind === 'case' && d.commentLine !== undefined) {
                caseLines.set(d.name, d.commentLine);
              }
            }
          }
          const analysis = rt.service.analyzeFile(
            PLAYGROUND_FILE,
            source,
            undefined,
            undefined,
            playgroundLoadModule,
          );
          for (const fn of analysis.functions) {
            for (const c of fn.cases) {
              if (!c.name) continue;
              // 只有带 commentLine 的指令见证能定位到源码行；合成 call@ 用例无行号。
              const line = caseLines.get(c.name);
              if (line === undefined) continue;
              const lineLength = model.getLineLength(line);
              hints.push({
                kind: monaco.languages.InlayHintKind.Type,
                position: { lineNumber: line, column: lineLength + 1 },
                label: `=> ${rt.core.formatAbs(c.abs)}`,
                paddingLeft: true,
              });
            }
          }
        } catch {
          // Inlay hints 同上：分析失败时返回已收集到的 hints（可能为空），
          // 不打断输入；provider 注册本身失败才走下面的 console.error。
        }
        return { hints, dispose() {} };
      };

      replacePlaygroundProviders([
        monaco.languages.registerHoverProvider(LANG, { provideHover }),
        monaco.languages.registerInlayHintsProvider(LANG, { provideInlayHints }),
      ]);
      // 编辑器挂载后再异步拉引擎（不再阻塞 PlaygroundApp / 编辑器首帧）。
      void ensureRuntime()
        .then((rt) => replaceSemanticTokensProvider(monaco, rt, modelRoleOf))
        .catch((error) => {
          console.error('Failed to load playground engine', error);
        });
    } catch (error) {
      console.error('Failed to register providers:', error);
    }
  };

  const editorOptions = (readOnly: boolean) => ({
    minimap: { enabled: false },
    fontSize: 14,
    lineNumbers: 'on' as const,
    scrollBeyondLastLine: false,
    automaticLayout: true,
    // Hover widgets must escape .cs-pane { overflow: hidden }, otherwise tall
    // Nudo hover markdown is clipped at the editor pane edge.
    fixedOverflowWidgets: true,
    // Standalone themes default semanticHighlighting=false; enable Nudo tokens.
    'semanticHighlighting.enabled': true as const,
    wordWrap: (isNarrow ? 'on' : 'off') as 'on' | 'off',
    readOnly,
    inlayHints: { enabled: 'on' as const },
  });

  const renderObservationCard = (
    keyId: string,
    label: string,
    argsStr: string,
    resultStr: string,
    precise: boolean,
    active = false,
  ) => (
    <div key={keyId} className={`cs-case-card${active ? ' cs-case-active' : ''}${precise ? ' cs-precise' : ' cs-unknown'}`}>
      <span className="cs-case-label">{label}</span>
      <span className="cs-case-sig">
        ({argsStr}) <span className="cs-arrow">=&gt;</span>{' '}
        <span className={precise ? 'cs-type-precise' : 'cs-type-unknown'}>{resultStr}</span>
      </span>
      <span className={`cs-badge ${precise ? 'cs-badge-precise' : 'cs-badge-unknown'}`}>
        {precise ? 'precise' : 'unknown'}
      </span>
    </div>
  );

  const renderContractCard = (entry: ContractEntryView) => (
    <div key={entry.key} className={`cs-contract-card cs-contract-${entry.tier}`}>
      <div className="cs-contract-head">
        <span className="cs-contract-fn">
          {entry.name}
          {entry.local ? <span className="cs-contract-local"> (local)</span> : null}
        </span>
        <span className={`cs-tier cs-tier-${entry.tier}`}>{entry.tier}</span>
      </div>
      <code className="cs-contract-sig">
        {entry.clauses && entry.clauses.length > 0
          ? formatClauseText(entry.name, entry.clauses)
          : `${`(${entry.params.map((param) => `${param.name}: ${param.display}`).join(', ')})`}${
              entry.returns !== undefined ? ` → ${entry.returns}` : ''
            }`}
      </code>
    </div>
  );

  // check 门禁违规卡片：L 行号 · 函数 + actual ⊭ expected + 修复建议
  const renderIssueCard = (keyId: string, issue: CheckIssue) => (
    <div key={keyId} className={`cs-case-card cs-issue-${issue.severity}`}>
      <span className="cs-case-label">
        [{issue.severity.toUpperCase()}
        {issue.line !== undefined ? ` L${issue.line}` : ''}
        {issue.fn ? ` · ${issue.fn}` : ''}]
      </span>
      <span className="cs-case-sig">
        {issue.message}
        {issue.actual !== undefined && (
          <>
            {' — '}
            <span className="cs-issue-actual">{issue.actual}</span>{' '}
            <span className="cs-arrow">⊭</span>{' '}
            <span className="cs-issue-expected">{issue.expected}</span>
          </>
        )}
      </span>
      <span className={`cs-badge cs-badge-${issue.severity}`}>{issue.code}</span>
      {issue.suggestion && <div className="cs-issue-fix">→ {issue.suggestion}</div>}
    </div>
  );

  // tsc 对照面板：TypeScript 语言服务对同一源码的诊断，与 Nudo 输出并列
  const renderTscSection = () =>
    tscOn ? (
      <div className="cs-section">
        <div className="cs-section-title">
          <Translate id="playground.tsc.title">TypeScript (tsc)</Translate>{' '}
          <span className="cs-count">{tscDiags?.length ?? 0}</span>
        </div>
        {tscStatus === 'unavailable' && (
          <div className="cs-hint">
            <Translate id="playground.tsc.unavailable">
              tsc unavailable — monaco TypeScript language service not loaded
            </Translate>
          </div>
        )}
        {tscStatus === 'loading' && (
          <div className="cs-hint">
            <Translate id="playground.tsc.loading">
              TypeScript worker computing… (first toggle downloads the worker)
            </Translate>
          </div>
        )}
        {tscStatus === 'ready' && tscDiags && tscDiags.length > 0 && (
          tscDiags.map((d, i) => (
            <div key={`tsc-${i}`} className={`cs-case-card cs-issue-${d.severity}`}>
              <span className="cs-case-label">
                [TS L{d.line}:{d.col}]
              </span>
              <span className="cs-case-sig">{d.message}</span>
            </div>
          ))
        )}
        {tscStatus === 'ready' && tscDiags && tscDiags.length === 0 && (
          <div className="cs-hint">
            <Translate id="playground.tsc.none">no TypeScript diagnostics</Translate>
          </div>
        )}
      </div>
    ) : null;

  const renderContractResults = () => {
    const evidence = observedCases?.filter((r) => r.source === 'callsite') ?? [];
    const debugCases = observedCases?.filter((r) => r.source === 'directive') ?? [];
    const safeCaseIndex = cases.length > 0 ? Math.min(activeCaseIndex, cases.length - 1) : 0;
    const activeDebug =
      cases.length > 0
        ? debugCases.find((r) => r.name === cases[safeCaseIndex]?.name) ??
          debugCases[safeCaseIndex] ??
          debugCases[0]
        : debugCases[0];
    return (
      <>
        {checkError && (
          <div className="cs-error">
            <Translate id="playground.error" values={{ message: checkError }}>
              {`Error: {message}`}
            </Translate>
          </div>
        )}
        {!checkError && checkResult && (
          <>
            <div className={`cs-check-status ${checkResult.ok ? 'cs-check-ok' : 'cs-check-fail'}`}>
              <span className="cs-check-command">nudo check</span>{' '}
              {checkResult.ok
                ? <Translate id="playground.check.ok">OK</Translate>
                : <Translate id="playground.check.failed">FAILED</Translate>}
              <span className="cs-check-meta">
                {'  '}
                {checkResult.summary.errors} error · {checkResult.summary.warnings} warning ·{' '}
                {checkResult.summary.infos} info · {checkResult.summary.functions} fn
              </span>
            </div>

            <div className="cs-section">
              <div className="cs-section-title">
                <Translate id="playground.results.contracts">Contract surface</Translate>{' '}
                <span className="cs-count">{contractEntries?.length ?? 0}</span>
              </div>
              {contractEntries && contractEntries.length > 0 ? (
                contractEntries.map((entry) => renderContractCard(entry))
              ) : (
                <div className="cs-hint">
                  <Translate id="playground.results.noContracts">
                    No contract rows to show yet.
                  </Translate>
                </div>
              )}
              {contractEntries?.some((entry) => entry.tier === 'implicit') && (
                <div className="cs-contract-note">
                  <Translate id="playground.results.implicitSurfaceNote">
                    Implicit rows are observations, not obligations — check gates the entry face
                    until you add a sidecar or @nudo:contract.
                  </Translate>
                </div>
              )}
            </div>

            <div className="cs-section">
              <div className="cs-section-title">
                <Translate id="playground.results.issues">Check issues</Translate>{' '}
                <span className="cs-count">{checkResult.issues.length}</span>
              </div>
              {checkResult.issues.length > 0 ? (
                checkResult.issues.map((issue, i) => renderIssueCard(`issue-${i}`, issue))
              ) : (
                <div className="cs-hint">
                  <Translate id="playground.results.noIssues">
                    no issues — the check gate is clean
                  </Translate>
                </div>
              )}
            </div>

            {evidence.length > 0 && (
              <div className="cs-section">
                <div className="cs-section-title">
                  <Translate id="playground.results.evidence">Call-site evidence</Translate>{' '}
                  <span className="cs-count">{evidence.length}</span>
                </div>
                {evidence.map((r, i) =>
                  renderObservationCard(
                    `evidence-${i}`,
                    `${r.name} — ${r.fnName}`,
                    r.args.map((a) => fmtShape(a)).join(', '),
                    fmtShape(r.result),
                    isPrecise(fmtShape(r.result)),
                  ),
                )}
              </div>
            )}

            {debugCases.length > 0 && (
              <div className="cs-section cs-debug-section">
                <div className="cs-section-title">
                  <Translate id="playground.results.debug">
                    Debug witnesses · optional (@nudo:case)
                  </Translate>
                </div>
                {cases.length > 0 && (
                  <select
                    value={safeCaseIndex}
                    onChange={(e) => setActiveCaseIndex(parseInt(e.target.value))}
                    className="case-select cs-debug-select"
                  >
                    {cases.map((c, i) => (
                      <option key={i} value={i}>
                        <Translate
                          id="playground.caseLabel"
                          values={{ index: i + 1, name: c.name, args: c.args.map((a) => fmtShape(a)).join(', ') }}
                        >
                          {`Case {index}: "{name}" ({args})`}
                        </Translate>
                      </option>
                    ))}
                  </select>
                )}
                <div className="cs-contract-note">
                  <Translate id="playground.results.debugNote">
                    Scenario debugging only — @nudo:case is not a contract obligation.
                  </Translate>
                </div>
                {activeDebug &&
                  renderObservationCard(
                    'debug-active',
                    `${activeDebug.name} — ${activeDebug.fnName}`,
                    activeDebug.args.map((a) => fmtShape(a)).join(', '),
                    fmtShape(activeDebug.result),
                    isPrecise(fmtShape(activeDebug.result)),
                    true,
                  )}
              </div>
            )}
          </>
        )}
        {!checkError && !checkResult && (
          <div className="cs-hint">
            <Translate id="playground.hint.observe">Running check…</Translate>
          </div>
        )}
        {renderTscSection()}
      </>
    );
  };

  return (
    <div className="cs-playground">
        <h1>Nudo Playground</h1>
        <p className="cs-subtitle">
          <Translate id="playground.subtitle">
            Contracts first: write plain JavaScript plus optional @nudo:contract or sidecar
            contracts. Check shows the contract surface (handwritten · generated · implicit),
            actual ⊭ expected issues, and the call-site evidence behind implicit contracts.
            Hover any identifier for term / pred / conf.
          </Translate>
        </p>

        <div className="cs-controls">
          <select
            value={selectedPreset}
            onChange={(e) => handlePresetChange(e.target.value)}
            className="preset-select"
          >
            {[GROUP_CONTRACTS, GROUP_BASIC, GROUP_CALLSITE, GROUP_SEMANTICS].map((group) => (
              <optgroup key={group} label={tGroup(group)}>
                {presets
                  .filter((p) => p.group === group)
                  .map((p) => (
                    <option key={p.id} value={p.id}>{tPresetName(p)}</option>
                  ))}
              </optgroup>
            ))}
          </select>

          <button onClick={copyLink} className="share-button">
            {copied
              ? <Translate id="playground.copied">Copied!</Translate>
              : <Translate id="playground.copyLink">Copy link</Translate>}
          </button>

          <button
            onClick={() => setTscOn((v) => !v)}
            className={`share-button cs-toggle${tscOn ? ' cs-toggle-on' : ''}`}
            aria-pressed={tscOn}
            title={translate({
              id: 'playground.tsc.toggleTitle',
              message: 'Toggle TypeScript (tsc) diagnostics side-by-side with Nudo output',
            })}
          >
            <Translate id="playground.tsc.toggle">Compare tsc</Translate>
          </button>

          {linkNoticeChars !== null && (
            <span className="cs-share-note">
              <Translate
                id="playground.shareTruncated"
                values={{ count: linkNoticeChars }}
              >
                {'link truncated — source kept to {count} chars'}
              </Translate>
            </span>
          )}
          {linkCopyFailed && (
            <span className="cs-share-note">
              <Translate id="playground.shareClipboardFail">
                copy failed — copy the URL from the address bar
              </Translate>
            </span>
          )}

          <button onClick={runCheckNow} disabled={isRunning} className="run-button">
            {isRunning
              ? <Translate id="playground.observing">Checking…</Translate>
              : <Translate id="playground.observe">Check</Translate>}
          </button>
        </div>

        {isCallsiteMode && preset.mode === 'callsite' && (
          <>
            <div className="cs-explainer">
              <strong>
                <Translate id="playground.explainerLead">Call-site contracts.</Translate>
              </strong>{' '}
              <Translate id="playground.explainer">
                The library (left) stays plain JavaScript. Calls in the usage site (right) are
                evidence: Nudo folds each real call into parameter and return domains and renders
                the implicit contract. Add a sidecar or @nudo:contract to turn observation into an
                obligation.
              </Translate>
            </div>

            <div className="cs-dual">
              <div className="cs-pane">
                <div className="cs-pane-header">
                  <span className="cs-pane-file">{preset.libFile}</span>
                  <span className="cs-pane-tag"><Translate id="playground.tag.libReadOnly">library · read-only</Translate></span>
                </div>
                <Suspense fallback={<div className="editor-loading"><Translate id="playground.loadingEditor">Loading editor…</Translate></div>}>
                  <MonacoEditor
                    height={isNarrow ? "min(260px, 36vh)" : "min(420px, calc(100vh - 320px))"}
                    defaultLanguage="nudo-js"
                    path={`/playground/${preset.id}/${preset.libFile}`}
                    beforeMount={handleEditorBeforeMount}
                    value={preset.libCode}
                    theme={editorTheme}
                    options={editorOptions(true)}
                  />
                </Suspense>
              </div>
              <div className="cs-pane">
                <div className="cs-pane-header">
                  <span className="cs-pane-file">{preset.testFile}</span>
                  <span className="cs-pane-tag"><Translate id="playground.tag.usageEditable">usage site · editable</Translate></span>
                </div>
                <Suspense fallback={<div className="editor-loading"><Translate id="playground.loadingEditor">Loading editor…</Translate></div>}>
                  <MonacoEditor
                    height={isNarrow ? "min(260px, 36vh)" : "min(420px, calc(100vh - 320px))"}
                    defaultLanguage="nudo-js"
                    path={`/playground/${preset.id}/${preset.testFile}`}
                    beforeMount={handleEditorBeforeMount}
                    value={testCode}
                    onChange={(value) => setTestCode(value || '')}
                    onMount={handleEditorDidMount}
                    theme={editorTheme}
                    options={editorOptions(false)}
                  />
                </Suspense>
              </div>
            </div>

            <div className="cs-results">
              {callsiteResult?.error && (
                <div className="cs-error"><Translate id="playground.error" values={{ message: callsiteResult.error }}>{`Error: {message}`}</Translate></div>
              )}

              {callsiteResult && !callsiteResult.error && (
                <>
                  {callsiteResult.implicitContract && (
                    <div className="cs-section">
                      <div className="cs-section-title">
                        <Translate id="playground.results.implicitContract">
                          Implicit contract from call sites
                        </Translate>
                      </div>
                      {renderContractCard({
                        key: 'implicit-contract',
                        name: preset.exportName,
                        tier: 'implicit',
                        params: callsiteResult.implicitContract.params,
                        returns: callsiteResult.implicitContract.returns,
                        ...(callsiteResult.implicitContract.clauses
                          ? { clauses: callsiteResult.implicitContract.clauses }
                          : {}),
                      })}
                      <div className="cs-contract-note">
                        <Translate
                          id="playground.results.implicitNote"
                          values={{
                            count: callsiteResult.records.filter((r) => !r.internal).length,
                          }}
                        >
                          {
                            'Observed from {count} usage-site calls. Add a sidecar or @nudo:contract to turn this observation into an obligation.'
                          }
                        </Translate>
                      </div>
                    </div>
                  )}

                  {callsiteResult.records.length > 0 && (
                    <div className="cs-section">
                      <div className="cs-section-title">
                        <Translate id="playground.results.evidence">Call-site evidence</Translate>{' '}
                        <span className="cs-count">{callsiteResult.records.length}</span>
                      </div>
                      {callsiteResult.records.map((r, i) =>
                        renderObservationCard(
                          `rec-${i}`,
                          r.internal
                            ? `internal · util.js:${r.line ?? '?'}`
                            : `call@test.js:${r.line ?? '?'}`,
                          r.args.map((a) => fmtShape(a)).join(', '),
                          fmtShape(r.result),
                          isPrecise(fmtShape(r.result)),
                        ),
                      )}
                    </div>
                  )}

                  {callsiteResult.records.length === 0 && (
                    <div className="cs-hint">
                      <Translate
                        id="playground.hint.noRecords"
                        values={{ exportName: preset.exportName }}
                      >
                        {`No call records collected — make sure the usage site imports ./util and calls {exportName}.`}
                      </Translate>
                    </div>
                  )}
                </>
              )}

              {renderTscSection()}
            </div>
          </>
        )}

        {isSidecarMode && preset.mode === 'sidecar' && (
          <>
            <div className="cs-explainer">
              <strong>
                <Translate id="playground.sidecarLead">Sidecar Contract.</Translate>
              </strong>{' '}
              <Translate id="playground.sidecarExplainer">
                The source (left) stays plain JavaScript — zero annotations. The .nudo.js sidecar
                (right) declares obligations; Nudo binds it by file adjacency and gates every call
                site through check. Results show the contract surface and actual ⊭ expected
                issues — fix the call or relax the contract.
              </Translate>
            </div>

            <div className="cs-dual">
              <div className="cs-pane">
                <div className="cs-pane-header">
                  <span className="cs-pane-file">{preset.mainFile}</span>
                  <span className="cs-pane-tag"><Translate id="playground.tag.mainEditable">source · editable</Translate></span>
                </div>
                <Suspense fallback={<div className="editor-loading"><Translate id="playground.loadingEditor">Loading editor…</Translate></div>}>
                  <MonacoEditor
                    height={isNarrow ? "min(260px, 36vh)" : "min(420px, calc(100vh - 320px))"}
                    defaultLanguage="nudo-js"
                    path={`/playground/${preset.id}/${preset.mainFile}`}
                    beforeMount={handleEditorBeforeMount}
                    value={code}
                    onChange={(value) => setCode(value || '')}
                    onMount={handleEditorDidMount}
                    theme={editorTheme}
                    options={editorOptions(false)}
                  />
                </Suspense>
              </div>
              <div className="cs-pane">
                <div className="cs-pane-header">
                  <span className="cs-pane-file">{preset.sidecarFile}</span>
                  <span className="cs-pane-tag"><Translate id="playground.tag.sidecarEditable">sidecar · editable</Translate></span>
                </div>
                <Suspense fallback={<div className="editor-loading"><Translate id="playground.loadingEditor">Loading editor…</Translate></div>}>
                  <MonacoEditor
                    height={isNarrow ? "min(260px, 36vh)" : "min(420px, calc(100vh - 320px))"}
                    defaultLanguage="nudo-js"
                    path={`/playground/${preset.id}/${preset.sidecarFile}`}
                    beforeMount={handleEditorBeforeMount}
                    value={sidecarCode}
                    onChange={(value) => {
                      const next = value || '';
                      setSidecarCode(next);
                      // 立即重注册：主编辑器悬停/inlay 与下次检查都读到最新契约
                      setPlaygroundSidecar(preset.sidecarFile, next);
                    }}
                    onMount={handleEditorDidMount}
                    theme={editorTheme}
                    options={editorOptions(false)}
                  />
                </Suspense>
              </div>
            </div>

            <div className="cs-results">
              {renderContractResults()}
            </div>
          </>
        )}

        {!isCallsiteMode && !isSidecarMode && (
          <>
            <div className="cs-dual cs-dual-editor-out">
              <div className="cs-pane">
                <div className="cs-pane-header">
                  <span className="cs-pane-file">source.js</span>
                  <span className="cs-pane-tag"><Translate id="playground.tag.editable">editable</Translate></span>
                </div>
                <Suspense fallback={<div className="editor-loading"><Translate id="playground.loadingEditor">Loading editor…</Translate></div>}>
                  <MonacoEditor
                    height={isNarrow ? "min(300px, 40vh)" : "min(640px, calc(100vh - 220px))"}
                    defaultLanguage="nudo-js"
                    path={`/playground/${preset.id}/source.js`}
                    beforeMount={handleEditorBeforeMount}
                    value={code}
                    onChange={(value) => setCode(value || '')}
                    onMount={handleEditorDidMount}
                    theme={editorTheme}
                    options={editorOptions(false)}
                  />
                </Suspense>
              </div>
              <div className="cs-pane">
                <div className="cs-pane-header">
                  <span className="cs-pane-file"><Translate id="playground.pane.results">contract &amp; check</Translate></span>
                  <span className="cs-pane-tag"><Translate id="playground.tag.liveResults">live check</Translate></span>
                </div>
                <div className="cs-results-pane">
                  {renderContractResults()}
                </div>
              </div>
            </div>
          </>
        )}
    </div>
  );
}
