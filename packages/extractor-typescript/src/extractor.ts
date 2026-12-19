import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  Node,
  Project,
  SyntaxKind,
  ts,
  type CallExpression,
  type ClassDeclaration,
  type ElementAccessExpression,
  type PropertyAccessExpression,
  type ResolutionHost,
  type SourceFile,
} from "ts-morph";
import {
  loadConfig,
  type TacetConfig,
  type FileInfo,
  type AccessSource,
  type ApiCallInfo,
  type FrontendManifest,
  type LanguageExtractor,
  type PropertyAccessInfo,
  type SourceLocation,
} from "@tacet-api/core";
import { addAngularTemplates, type AngularTemplateSource } from "./angular-template.js";
import { ANGULAR_ASYNC, ANGULAR_PIPE, isAngularComponent } from "./angular.js";
import {
  DataFlowAnalyzer,
  isBody,
  isFunctionLike,
  nodeLocation,
  resolveFunctionNode,
  type FunctionLike,
  type TrackedValue,
} from "./analyzer.js";
import type { GraphqlTarget } from "./apollo.js";
import { extractRoutes } from "./routes.js";
import { isStaticAssetPattern } from "./endpoint.js";
import { arrayInsertions, assignmentTo, spreadWrites } from "./writes.js";
import {
  VUE_RENDER,
  vueComponentFunctionId,
  vueComponentName,
  vueDisplayCode,
  vueToTypeScript,
  vueVirtualPath,
} from "./vue.js";

/** In-memory TypeScript files generated from .vue files (see vue.ts). */
const vueSourceFiles = new WeakSet<SourceFile>();

export function isVueSourceFile(sf: SourceFile): boolean {
  return vueSourceFiles.has(sf);
}

/** In-memory TypeScript files generated from Angular component templates (see angular-template.ts). */
const angularTemplates = new WeakMap<SourceFile, AngularTemplateSource>();

function addAngularFiles(project: Project, root: string): SourceFile[] {
  return addAngularTemplates(project, root, (file, template) => angularTemplates.set(file, template));
}

const MAX_CODE_LENGTH = 200;

export interface TypeScriptExtractOptions {
  configPath?: string;
  config?: TacetConfig;
}

export class TypeScriptExtractor implements LanguageExtractor<FrontendManifest> {
  readonly language = "typescript" as const;

  async extract(rootDir: string, options: TypeScriptExtractOptions = {}): Promise<FrontendManifest> {
    return extractTypeScriptManifest(rootDir, options.config ?? loadConfig(options.configPath));
  }
}

export function extractTypeScriptManifest(
  rootDir: string,
  config: TacetConfig = {},
): FrontendManifest {
  return TypeScriptProject.load(rootDir, config).extract();
}

/**
 * A loaded frontend project. Long-lived callers (e.g. an MCP server) keep one
 * instance and call `refresh()` with changed files instead of reloading, so
 * unchanged files keep their parsed ASTs.
 */
export class TypeScriptProject {
  /** Generated files of Angular component templates; rebuilt whenever a component or template changes. */
  private angularFiles: SourceFile[] = [];

  private constructor(
    readonly root: string,
    private readonly project: Project,
    private readonly config: TacetConfig,
  ) {}

  static load(rootDir: string, config: TacetConfig = {}): TypeScriptProject {
    const root = resolve(rootDir);
    const loaded = new TypeScriptProject(root, loadProject(root), config);
    loaded.angularFiles = addAngularFiles(loaded.project, root);
    return loaded;
  }

  /** Re-reads files from disk, picking up edits, new files and deletions. Paths may be relative to the root. */
  refresh(paths: string[]): void {
    let templatesChanged = false;
    for (const path of paths) {
      const absolute = isAbsolute(path) ? path : join(this.root, path);
      if (absolute.endsWith(".html")) {
        templatesChanged = true;
        continue;
      }
      if (absolute.endsWith(".vue")) {
        if (existsSync(absolute)) addVueFile(this.project, absolute);
        else this.project.getSourceFile(vueVirtualPath(absolute))?.delete();
        continue;
      }
      const existing = this.project.getSourceFile(absolute);
      if (!existsSync(absolute)) {
        if (existing) this.project.removeSourceFile(existing);
      } else if (existing) {
        existing.refreshFromFileSystemSync();
      } else if (isSourcePath(absolute)) {
        this.project.addSourceFileAtPath(absolute);
      }
      templatesChanged ||= this.angularFiles.length > 0 || !!this.project.getSourceFile(absolute)?.getFullText().includes("@Component");
    }
    if (templatesChanged) {
      for (const file of this.angularFiles) this.project.removeSourceFile(file);
      this.angularFiles = addAngularFiles(this.project, this.root);
    }
  }

  extract(): FrontendManifest {
    return extractFrom(this.root, sourceFiles(this.project), this.config);
  }
}

function extractFrom(root: string, files: SourceFile[], config: TacetConfig): FrontendManifest {
  const relPath = (path: string): string => relative(root, path).split(sep).join("/");
  const rel = (sf: SourceFile): string => {
    const path = sf.getFilePath();
    // A .vue file is analyzed as an in-memory `X.vue.ts`; report it as the .vue file. An Angular template is
    // analyzed as `X.html.__tacet.ts` (or `X.ts.__tacet.ts` when inline); report it as the template's own file.
    const shown = vueSourceFiles.has(sf) ? path.slice(0, -3) : angularTemplates.get(sf)?.displayPath ?? path;
    return relPath(shown);
  };
  const angularClassId = (cls: ClassDeclaration): string => `fn:${rel(cls.getSourceFile())}:${cls.getName()}`;
  /** The component whose code `node` belongs to when it is outside every function: its template, or its class body. */
  const angularComponentIdOf = (node: Node): string | null => {
    const template = angularTemplates.get(node.getSourceFile());
    if (template) return `fn:${relPath(template.componentFile)}:${template.className}`;
    const cls = Node.isClassDeclaration(node) ? node : node.getFirstAncestor(Node.isClassDeclaration);
    return cls?.getName() && isAngularComponent(cls) ? angularClassId(cls) : null;
  };

  const locationOf = (node: Node): SourceLocation => ({
    file: rel(node.getSourceFile()),
    ...nodeLocation(node),
  });
  const idOf = (prefix: string, node: Node): string => {
    const { file, line, column } = locationOf(node);
    return `${prefix}:${file}:${line}:${column}`;
  };
  // Chained calls (`axios.get(url).then(...)`) share a start position, so key calls by where the callee ends.
  const callIdOf = (call: CallExpression): string => {
    const sf = call.getSourceFile();
    const { line, column } = sf.getLineAndColumnAtPos(call.getExpression().getEnd());
    return `call:${rel(sf)}:${line}:${column}`;
  };
  const functionIdOf = (node: Node): string | null => {
    const fn = isFunctionLike(node) ? node : node.getFirstAncestor(isFunctionLike);
    if (fn) return idOf("fn", fn);
    // Module-level code of a .vue file (script setup, template) belongs to the component.
    if (vueSourceFiles.has(node.getSourceFile())) return vueComponentFunctionId(rel(node.getSourceFile()));
    return angularComponentIdOf(node);
  };
  /** The component a value passed to `__tacetRender` refers to: a Vue component or a function component. */
  const renderedComponentId = (expr: Node | undefined): string | null => {
    if (!expr) return null;
    const fn = resolveFunctionNode(expr);
    if (fn) return idOf("fn", fn);
    const symbol = expr.getSymbol();
    const decl = (symbol?.isAlias() ? symbol.getAliasedSymbol() ?? symbol : symbol)?.getDeclarations()[0];
    if (Node.isClassDeclaration(decl) && decl.getName() && isAngularComponent(decl)) return angularClassId(decl);
    const sf = decl?.getSourceFile();
    return sf && vueSourceFiles.has(sf) ? vueComponentFunctionId(rel(sf)) : null;
  };

  const analyzer = new DataFlowAnalyzer(config, callIdOf, loadEnv(root, config));
  // A value crosses a template, a child's input and its template: more hops than one pass in file order covers.
  analyzer.propagate(files, files.some((f) => angularTemplates.has(f)) ? 5 : 2);

  const manifest: FrontendManifest = {
    language: "typescript",
    rootDir: root,
    generatedAt: new Date().toISOString(),
    files: [],
    functions: [],
    apiCalls: [],
    propertyAccesses: [],
    routes: [],
  };
  const accesses = new Map<string, PropertyAccessInfo>();
  const recordAccess = (
    node: Node,
    value: TrackedValue,
    object: string,
    code: string,
    mode?: "write",
  ): void => {
    const id = idOf("prop", node);
    accesses.set(id, {
      id,
      apiCallId: value.apiCallId,
      object: truncate(object),
      path: value.path,
      flow: value.flow,
      ...(mode ? { mode } : {}),
      file: rel(node.getSourceFile()),
      location: locationOf(node),
      containingFunctionId: functionIdOf(node),
      containingComponent: componentOf(node),
      code: truncate(code),
      ...fallbackGroupOf(node, idOf),
      ...(!mode ? alternativesOf(value) : {}),
      ...(!mode && value.untypedIndexes?.length ? { untypedIndexes: value.untypedIndexes } : {}),
    });
  };

  // Shared across files: an Angular component's code is split between its class file and its template file.
  const callsByFunction = new Map<string, Set<string>>();
  const invokesByFunction = new Map<string, Set<string>>();
  const rendersByFunction = new Map<string, Set<string>>();
  const addTo = (map: Map<string, Set<string>>, owner: string, value: string): void => {
    (map.get(owner) ?? map.set(owner, new Set()).get(owner)!).add(value);
  };

  /** An Apollo call: one api call per root field of its operation, plus the fields its selection sets read. */
  const recordGraphqlCall = (node: CallExpression, call: ApiCallInfo, graphql: GraphqlTarget): void => {
    const { operation, template } = graphql;
    if (!operation) {
      manifest.apiCalls.push({ ...call, protocol: "graphql", method: "POST", endpointPattern: null });
      return;
    }
    const sf = template?.getSourceFile();
    const lines = sf?.getFullText().split(/\r?\n/);
    const start = template ? sf!.getLineAndColumnAtPos(template.getStart()) : null;
    for (const field of operation.rootFields) {
      const apiCallId = `${call.id}#${field.responseKey}`;
      manifest.apiCalls.push({
        ...call,
        id: apiCallId,
        protocol: "graphql",
        method: "POST",
        endpointPattern: `/graphql/${operation.opType}/${field.fieldName}`,
        request: { queryKeys: field.args, bodyKeys: [] },
        ...(field.aliases.length ? { fieldAliases: field.aliases } : {}),
      });
      if (!sf || !start || !lines) continue;
      for (const selection of field.selections) {
        // Line 1 of the document starts after the opening backtick.
        const line = start.line + selection.line - 1;
        const column = selection.line === 1 ? start.column + selection.column : selection.column;
        const id = `gql:${apiCallId}:${selection.path.join(".")}`;
        accesses.set(id, {
          id,
          apiCallId,
          source: "graphql-selection",
          object: `data.${field.responseKey}`,
          path: selection.path,
          flow: "direct",
          file: rel(sf),
          location: { file: rel(sf), line, column },
          containingFunctionId: functionIdOf(node),
          containingComponent: componentOf(node),
          code: truncate(lines[line - 1] ?? ""),
        });
      }
    }
  };

  for (const file of files) {
    const template = angularTemplates.get(file);
    // A template in its own .html file is a file of the project; an inline one is part of its component's file.
    if (!template) manifest.files.push(fileInfo(file, rel, locationOf));
    else if (template.separateFile) manifest.files.push({ path: rel(file), imports: [], exports: [] });
    file.forEachDescendant((node) => {
      if (Node.isJsxOpeningElement(node) || Node.isJsxSelfClosingElement(node)) {
        const owner = functionIdOf(node);
        const component = resolveFunctionNode(node.getTagNameNode());
        if (owner && component) addTo(rendersByFunction, owner, idOf("fn", component));
      }
      if (Node.isCallExpression(node) && node.getExpression().getText() === VUE_RENDER) {
        const owner = functionIdOf(node);
        const component = renderedComponentId(node.getArguments()[0]);
        if (owner && component) addTo(rendersByFunction, owner, component);
      } else if (Node.isCallExpression(node)) {
        const owner = functionIdOf(node);
        if (owner) {
          const calleeText = node.getExpression().getText();
          if (calleeText !== ANGULAR_ASYNC && calleeText !== ANGULAR_PIPE) addTo(callsByFunction, owner, truncate(calleeText));
          const callee = resolveFunctionNode(node.getExpression());
          if (callee) addTo(invokesByFunction, owner, idOf("fn", callee));
        }
        const target = analyzer.classifyCall(node);
        // The bundle's own files are not backend endpoints (an axios `baseURL` means the request leaves the bundle).
        if (target && !(target.baseUrl === null && isStaticAssetPattern(target.endpoint.pattern))) {
          const info: ApiCallInfo = {
            id: callIdOf(node),
            endpointPattern: target.endpoint.pattern,
            method: target.endpoint.method,
            calleeExpression: truncate(node.getExpression().getText()),
            resolution: target.resolution,
            wrapperFunctionId: target.wrapper ? idOf("fn", target.wrapper) : null,
            callerFunctionId: functionIdOf(node),
            file: rel(file),
            location: locationOf(node),
            arguments: node.getArguments().map((a) => truncate(a.getText())),
            request: target.request,
            returnVarType: boundVariableType(node),
            code: truncate(node.getText()),
          };
          if (target.graphql) recordGraphqlCall(node, info, target.graphql);
          else manifest.apiCalls.push(info);
        }
      }

      if (Node.isCallExpression(node)) {
        for (const w of arrayInsertions(node, (e) => analyzer.evaluate(e))) {
          recordAccess(w.node, w.value, w.object, w.code, "write");
        }
      }

      if (Node.isObjectLiteralExpression(node)) {
        for (const w of spreadWrites(node, (e) => analyzer.evaluate(e))) {
          recordAccess(w.node, w.value, w.object, w.code, "write");
        }
      }

      const assigned = isOutermostMemberAccess(node) && isAssignedTo(node);
      const write = assigned
        ? assignmentTo(node as PropertyAccessExpression | ElementAccessExpression, (e) => analyzer.evaluate(e))
        : null;
      if (write && write !== "read") {
        recordAccess(write.node, write.value, write.object, write.code, "write");
      } else if (isOutermostMemberAccess(node) && (!assigned || write === "read")) {
        // For `user.name.toUpperCase()` the accessed field is `user.name`, not `toUpperCase`.
        const parent = node.getParent();
        const target =
          Node.isCallExpression(parent) && parent.getExpression() === node
            ? (node as PropertyAccessExpression | ElementAccessExpression).getExpression()
            : node;
        const read = analyzer.evaluateRead(target);
        if (read && isBody(read.value) && read.value.path.length > 0) {
          recordAccess(read.node, read.value, memberRoot(read.node).getText(), read.node.getText());
        }
      }
    });

    for (const fn of file.getDescendants().filter(isFunctionLike)) {
      const id = idOf("fn", fn);
      manifest.functions.push({
        id,
        name: functionName(fn),
        file: rel(file),
        params: fn.getParameters().map((p) => ({
          name: p.getName(),
          type: p.getTypeNode()?.getText() ?? null,
        })),
        returnType: fn.getReturnTypeNode()?.getText() ?? null,
        calls: [...(callsByFunction.get(id) ?? [])],
        location: locationOf(fn),
        containingComponent: componentOf(fn),
        parentId: functionIdOf(fn.getParentOrThrow()),
        invokes: [...(invokesByFunction.get(id) ?? [])].filter((target) => target !== id),
        renders: [...(rendersByFunction.get(id) ?? [])],
      });
    }
    if (vueSourceFiles.has(file)) {
      const id = vueComponentFunctionId(rel(file));
      const name = vueComponentName(file.getFilePath());
      manifest.functions.push({
        id,
        name,
        file: rel(file),
        params: [],
        returnType: null,
        calls: [...(callsByFunction.get(id) ?? [])],
        location: { file: rel(file), line: 1, column: 1 },
        containingComponent: name,
        parentId: null,
        invokes: [...(invokesByFunction.get(id) ?? [])],
        renders: [...(rendersByFunction.get(id) ?? [])].filter((target) => target !== id),
      });
    }
  }

  // An Angular component has no function node: its class stands in for it, owning its methods and its template.
  for (const file of files) {
    for (const cls of file.getClasses()) {
      const name = cls.getName();
      if (!name || !isAngularComponent(cls)) continue;
      const id = angularClassId(cls);
      manifest.functions.push({
        id,
        name,
        file: rel(file),
        params: [],
        returnType: null,
        calls: [...(callsByFunction.get(id) ?? [])],
        location: locationOf(cls),
        containingComponent: name,
        parentId: null,
        invokes: [...(invokesByFunction.get(id) ?? [])].filter((target) => target !== id),
        renders: [...(rendersByFunction.get(id) ?? [])].filter((target) => target !== id),
      });
    }
  }

  for (const access of analyzer.recordedDestructuringAccesses) {
    recordAccess(access.node, access.value, access.object, firstLine(access.code));
  }

  manifest.routes = extractRoutes({
    root,
    files,
    config,
    rel,
    locationOf,
    functionId: (fn) => idOf("fn", fn),
    functionName,
    isComponent,
    angularComponent: (cls) => (cls.getName() && isAngularComponent(cls) ? { id: angularClassId(cls), name: cls.getName()! } : null),
    vueComponent: (sf) =>
      vueSourceFiles.has(sf) ? { id: vueComponentFunctionId(rel(sf)), name: vueComponentName(sf.getFilePath()) } : null,
  });

  const apiCallIds = new Set(manifest.apiCalls.map((c) => c.id));
  // A source that is no reported api call (a static file) cannot be checked, so the value's sources are unknown.
  for (const a of accesses.values()) if (a.alternatives?.some((s) => !apiCallIds.has(s.apiCallId))) delete a.alternatives;
  manifest.propertyAccesses = [...accesses.values()]
    .filter((a) => apiCallIds.has(a.apiCallId))
    .sort((a, b) =>
      a.file === b.file
        ? a.location.line - b.location.line || a.location.column - b.location.column
        : a.file.localeCompare(b.file),
    );
  return manifest;
}

function loadProject(root: string): Project {
  const project = loadTypeScriptProject(root);
  for (const vueFile of findFiles(root, (name) => name.endsWith(".vue"))) addVueFile(project, vueFile);
  return project;
}

/** Vue single-file components are analyzed as generated TypeScript (see vue.ts). */
function addVueFile(project: Project, vuePath: string): void {
  const code = vueToTypeScript(readFileSync(vuePath, "utf8"));
  vueSourceFiles.add(project.createSourceFile(vueVirtualPath(vuePath), code, { overwrite: true }));
}

function findFiles(root: string, match: (name: string) => boolean): string[] {
  const found: string[] = [];
  const visit = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIPPED_DIRS.has(entry.name)) visit(join(dir, entry.name));
      } else if (match(entry.name)) {
        found.push(join(dir, entry.name));
      }
    }
  };
  visit(root);
  return found.sort();
}

function loadTypeScriptProject(root: string): Project {
  const tsConfigFilePath = join(root, "tsconfig.json");
  if (existsSync(tsConfigFilePath)) return new Project({ tsConfigFilePath });
  const project = new Project({
    compilerOptions: {
      allowJs: true,
      jsx: ts.JsxEmit.ReactJSX,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    resolutionHost: (host, getCompilerOptions) => nearestTsconfigResolution(root, host, getCompilerOptions),
  });
  project.addSourceFilesAtPaths([`${root}/**/*.{ts,tsx}`, `!${root}/**/node_modules/**`]);
  return project;
}

const NESTED_TSCONFIG_NAMES = ["tsconfig.json", "tsconfig.base.json"];

/**
 * Monorepos (Nx, pnpm workspaces) often have no root tsconfig.json; each package declares its own `paths`
 * (`@shared-api` → `../../libs/shared/api/src`). Resolve every import with the `paths`/`baseUrl` of the
 * tsconfig nearest to the importing file, so an alias means what it means in that package.
 */
function nearestTsconfigResolution(
  root: string,
  host: ts.ModuleResolutionHost,
  getCompilerOptions: () => ts.CompilerOptions,
): ResolutionHost {
  const optionsByDir = new Map<string, ts.CompilerOptions | null>();
  const parseHost: ts.ParseConfigFileHost = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} };

  const tsconfigOptions = (dir: string): ts.CompilerOptions | null => {
    if (optionsByDir.has(dir)) return optionsByDir.get(dir)!;
    let options: ts.CompilerOptions | null = null;
    const configPath = NESTED_TSCONFIG_NAMES.map((name) => join(dir, name)).find((p) => existsSync(p));
    if (configPath) {
      const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, parseHost);
      if (parsed?.options.paths || parsed?.options.baseUrl) {
        const { baseUrl, paths, pathsBasePath } = parsed.options;
        options = { baseUrl, paths, pathsBasePath };
      }
    }
    if (!options) {
      const parent = dirname(dir);
      options = dir !== root && parent !== dir && !relative(root, parent).startsWith("..") ? tsconfigOptions(parent) : null;
    }
    optionsByDir.set(dir, options);
    return options;
  };

  let packages: Map<string, WorkspacePackage> | undefined;
  const resolveWorkspaceImport = (name: string, containingFile: string, options: ts.CompilerOptions) => {
    packages ??= workspacePackages(root);
    const match = [...packages.values()].find((p) => name === p.name || name.startsWith(`${p.name}/`));
    if (!match) return undefined;
    const subpath = name.slice(match.name.length + 1);
    const candidates = subpath ? [subpath] : [...match.entries, "src/index", "index"];
    for (const candidate of candidates) {
      const target = join(match.dir, candidate.replace(/\.(d\.)?[cm]?[jt]sx?$/, ""));
      const resolved = ts.resolveModuleName(target, containingFile, options, host).resolvedModule;
      if (resolved) return resolved;
    }
    return undefined;
  };

  return {
    resolveModuleNames: (moduleNames, containingFile) => {
      const options = { ...getCompilerOptions(), ...tsconfigOptions(dirname(containingFile)) };
      return moduleNames.map(
        (name) =>
          ts.resolveModuleName(name, containingFile, options, host).resolvedModule ??
          resolveWorkspaceImport(name, containingFile, options),
      );
    },
  };
}

interface WorkspacePackage {
  name: string;
  dir: string;
  /** `types`/`main`/`module` entries from package.json, tried in order. */
  entries: string[];
}

const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage", "tmp"]);

/**
 * Packages of a pnpm/npm/yarn workspace (`"@shared-api": "workspace:*"`), found by their package.json, so
 * imports between them resolve to source even when node_modules is not installed (e.g. in CI).
 */
function workspacePackages(root: string): Map<string, WorkspacePackage> {
  const packages = new Map<string, WorkspacePackage>();
  for (const file of findFiles(root, (name) => name === "package.json")) {
    const dir = dirname(file);
    if (dir === root) continue;
    try {
      const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (typeof pkg.name !== "string" || packages.has(pkg.name)) continue;
      const fields = [pkg.types, pkg.typings, pkg.module, pkg.main];
      packages.set(pkg.name, {
        name: pkg.name,
        dir,
        entries: fields.filter((f): f is string => typeof f === "string"),
      });
    } catch {
      // not a usable package.json
    }
  }
  return packages;
}

/** `envFiles` (dotenv, relative to the frontend root) in order, then `env`. */
function loadEnv(root: string, config: TacetConfig): Record<string, string> {
  const env: Record<string, string> = {};
  for (const file of config.envFiles ?? []) {
    const path = isAbsolute(file) ? file : join(root, file);
    if (!existsSync(path)) throw new Error(`Env file not found: ${path}`);
    Object.assign(env, parseDotenv(readFileSync(path, "utf8")));
  }
  return { ...env, ...config.env };
}

function parseDotenv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    const quoted = value.match(/^(["'`])(.*)\1$/);
    value = quoted ? quoted[2] : value.replace(/\s+#.*$/, "");
    env[match[1]] = value;
  }
  return env;
}

/**
 * Reads that are alternatives of one another share a group, and the contract check downgrades a group in which one
 * member matches the response (the others are fallbacks for another response shape):
 * - the outermost `??` / `||` chain a read is an operand of, looking through parentheses, casts and one wrapping call
 *   (`num(a.memoryGb) ?? num(a.memory_gb)`);
 * - otherwise the outermost fallback conditional the read is a branch of: one whose condition tests the field one of
 *   its branches reads (`job.a ? job.a : job.b`, `job.a != null ? job.a + '' : job.b + ''`, nested ones included),
 *   restricted to reads of the same receiver. Any other conditional picks between two different values, not two
 *   spellings of one (`job.done ? job.finishedAt : job.startedAt`, `job.isActive ? job.name : '-'`), so its reads are
 *   checked on their own. A comparison or a template literal does not group either: grouping would excuse a typo.
 */
function fallbackGroupOf(
  node: Node,
  idOf: (prefix: string, node: Node) => string,
): { fallbackGroup: string } | Record<string, never> {
  let current = node;
  let chain: Node | null = null;
  let conditional: Node | null = null;
  let crossedCall = false;
  for (;;) {
    const parent = current.getParent();
    if (!parent) break;
    if (
      Node.isParenthesizedExpression(parent) ||
      Node.isAsExpression(parent) ||
      Node.isNonNullExpression(parent) ||
      Node.isSatisfiesExpression(parent)
    ) {
      current = parent;
    } else if (Node.isCallExpression(parent) && !crossedCall && parent.getArguments().includes(current)) {
      crossedCall = true;
      current = parent;
    } else if (
      Node.isBinaryExpression(parent) &&
      [SyntaxKind.QuestionQuestionToken, SyntaxKind.BarBarToken].includes(parent.getOperatorToken().getKind())
    ) {
      chain = parent;
      crossedCall = false;
      current = parent;
    } else if (!chain && Node.isConditionalExpression(parent) && isFallbackConditional(parent)) {
      conditional = parent;
      crossedCall = false;
      current = parent;
    } else if (!chain && isArithmeticWithLiteral(parent, current)) {
      // `job.a + ''` is still the value of `job.a`.
      current = parent;
    } else {
      break;
    }
  }
  if (chain) return { fallbackGroup: idOf("fallback", chain) };
  if (!conditional || !(Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node))) return {};
  return { fallbackGroup: `${idOf("fallback", conditional)}@${node.getExpression().getText()}` };
}

/** `a.x ? a.x : a.y`: the condition tests the field one branch reads, so the branches are two spellings of one value. */
function isFallbackConditional(conditional: import("ts-morph").ConditionalExpression): boolean {
  const tested = testedField(conditional.getCondition());
  return (
    tested !== null &&
    [conditional.getWhenTrue(), conditional.getWhenFalse()].some((branch) => branchField(branch)?.getText() === tested.getText())
  );
}

/** The member a condition tests for presence: `a.x`, `!a.x`, `a.x != null`, `a.x !== undefined`. */
function testedField(condition: Node): Node | null {
  const e = unwrapExpression(condition);
  if (Node.isPrefixUnaryExpression(e) && e.getOperatorToken() === SyntaxKind.ExclamationToken) return testedField(e.getOperand());
  if (Node.isBinaryExpression(e) && NULL_CHECKS.has(e.getOperatorToken().getKind())) {
    const [left, right] = [e.getLeft(), e.getRight()];
    if (isNullish(right)) return testedField(left);
    if (isNullish(left)) return testedField(right);
    return null;
  }
  return Node.isPropertyAccessExpression(e) || Node.isElementAccessExpression(e) ? e : null;
}

/** The member a branch yields: `a.x`, `a.x + ''`. */
function branchField(branch: Node): Node | null {
  let e = unwrapExpression(branch);
  if (Node.isBinaryExpression(e) && isArithmeticWithLiteral(e, e.getLeft())) e = unwrapExpression(e.getLeft());
  return Node.isPropertyAccessExpression(e) || Node.isElementAccessExpression(e) ? e : null;
}

const NULL_CHECKS = new Set<SyntaxKind>([
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
]);

function isNullish(node: Node): boolean {
  const e = unwrapExpression(node);
  return Node.isNullLiteral(e) || (Node.isIdentifier(e) && e.getText() === "undefined");
}

function unwrapExpression(node: Node): Node {
  let e = node;
  while (Node.isParenthesizedExpression(e) || Node.isAsExpression(e) || Node.isNonNullExpression(e)) e = e.getExpression();
  return e;
}

/** The other sources of an ambiguous read, when each is a response body Tacet can check. */
function alternativesOf(value: TrackedValue): { alternatives: AccessSource[] } | Record<string, never> {
  if (value.flow !== "ambiguous" || !value.alternatives?.every(isBody)) return {};
  return { alternatives: value.alternatives.map((a) => ({ apiCallId: a.apiCallId, path: a.path })) };
}

const ARITHMETIC_OPERATORS = new Set<SyntaxKind>([
  SyntaxKind.PlusToken,
  SyntaxKind.MinusToken,
  SyntaxKind.AsteriskToken,
  SyntaxKind.SlashToken,
]);

/** `operand` is one side of `x + ''` / `x * 1`: an arithmetic or concatenation whose other side is a literal. */
function isArithmeticWithLiteral(parent: Node, operand: Node): boolean {
  if (!Node.isBinaryExpression(parent) || !ARITHMETIC_OPERATORS.has(parent.getOperatorToken().getKind())) return false;
  const other = parent.getLeft() === operand ? parent.getRight() : parent.getLeft();
  return Node.isStringLiteral(other) || Node.isNoSubstitutionTemplateLiteral(other) || Node.isNumericLiteral(other);
}

function isSourcePath(path: string): boolean {
  return /\.(tsx?|vue)$/.test(path) && !path.endsWith(".d.ts") && !path.includes(`${sep}node_modules${sep}`);
}

function sourceFiles(project: Project): SourceFile[] {
  return project
    .getSourceFiles()
    .filter((sf) => !sf.isDeclarationFile() && !sf.getFilePath().includes("/node_modules/"));
}

function fileInfo(
  file: SourceFile,
  rel: (sf: SourceFile) => string,
  locationOf: (node: Node) => SourceLocation,
): FileInfo {
  return {
    path: rel(file),
    imports: file.getImportDeclarations().map((decl) => {
      const target = decl.getModuleSpecifierSourceFile();
      return {
      source: decl.getModuleSpecifierValue(),
      resolvedFile:
        target && !target.isDeclarationFile() && !target.getFilePath().includes("/node_modules/")
          ? rel(target)
          : null,
      specifiers: [
        ...(decl.getDefaultImport() ? [decl.getDefaultImport()!.getText()] : []),
        ...(decl.getNamespaceImport() ? [`* as ${decl.getNamespaceImport()!.getText()}`] : []),
        ...decl.getNamedImports().map((n) => n.getName()),
      ],
      location: locationOf(decl),
      };
    }),
    exports: file.getExportSymbols().map((s) => s.getName()),
  };
}

function isOutermostMemberAccess(node: Node): boolean {
  if (!Node.isPropertyAccessExpression(node) && !Node.isElementAccessExpression(node)) return false;
  const parent = node.getParent();
  return !(
    (Node.isPropertyAccessExpression(parent) || Node.isElementAccessExpression(parent)) &&
    parent.getExpression() === node
  );
}

/** The left side of `a.b = x` writes the property; it is not a read of the value bound to it (`this.rows = res.items`). */
function isAssignedTo(node: Node): boolean {
  const parent = node.getParent();
  return Node.isBinaryExpression(parent) && parent.getLeft() === node && parent.getOperatorToken().getKind() === SyntaxKind.EqualsToken;
}

function memberRoot(node: Node): Node {
  let current = node;
  while (Node.isPropertyAccessExpression(current) || Node.isElementAccessExpression(current)) {
    current = current.getExpression();
  }
  return current;
}

function functionName(fn: FunctionLike): string {
  if (Node.isFunctionDeclaration(fn) || Node.isMethodDeclaration(fn)) {
    return fn.getName() ?? "default";
  }
  if (Node.isFunctionExpression(fn) && fn.getName()) return fn.getName()!;
  let parent: Node | undefined = fn.getParent();
  // const UserCard = memo(() => ...)
  if (Node.isCallExpression(parent)) parent = parent.getParent();
  if (Node.isVariableDeclaration(parent)) return parent.getName();
  if (Node.isPropertyAssignment(parent)) {
    // export const userApi = { getUser: () => ... }  ->  "userApi.getUser"
    const owner = parent.getParent().getParent();
    return Node.isVariableDeclaration(owner) ? `${owner.getName()}.${parent.getName()}` : parent.getName();
  }
  return "<anonymous>";
}

function isComponent(fn: FunctionLike): boolean {
  return (
    /^[A-Z]/.test(functionName(fn)) &&
    (fn.getFirstDescendantByKind(SyntaxKind.JsxElement) !== undefined ||
      fn.getFirstDescendantByKind(SyntaxKind.JsxSelfClosingElement) !== undefined ||
      fn.getFirstDescendantByKind(SyntaxKind.JsxFragment) !== undefined)
  );
}

function componentOf(node: Node): string | null {
  let fn: FunctionLike | undefined = isFunctionLike(node) ? node : node.getFirstAncestor(isFunctionLike);
  while (fn) {
    if (isComponent(fn)) return functionName(fn);
    fn = fn.getFirstAncestor(isFunctionLike);
  }
  const file = node.getSourceFile();
  const template = angularTemplates.get(file);
  if (template) return template.className;
  const cls = Node.isClassDeclaration(node) ? node : node.getFirstAncestor(Node.isClassDeclaration);
  if (cls?.getName() && isAngularComponent(cls)) return cls.getName()!;
  return vueSourceFiles.has(file) ? vueComponentName(file.getFilePath()) : null;
}

function boundVariableType(call: CallExpression): string | null {
  let node: Node = call;
  while (Node.isAwaitExpression(node.getParent()) || Node.isParenthesizedExpression(node.getParent())) {
    node = node.getParentOrThrow();
  }
  const decl = node.getParent();
  if (!Node.isVariableDeclaration(decl) || decl.getInitializer() !== node) return null;
  const typeText = decl.getType().getText(decl);
  return typeText === "any" ? null : truncate(typeText);
}

function firstLine(text: string): string {
  return text.split("\n")[0].trim();
}

function truncate(text: string): string {
  const oneLine = vueDisplayCode(text).replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_CODE_LENGTH ? `${oneLine.slice(0, MAX_CODE_LENGTH - 1)}…` : oneLine;
}
