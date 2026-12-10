import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import {
  Node,
  SyntaxKind,
  type ArrayLiteralExpression,
  type CallExpression,
  type ClassDeclaration,
  type ObjectLiteralExpression,
  type SourceFile,
} from "ts-morph";
import type { RouteInfo, RouteSource, SourceLocation, TacetConfig } from "@tacet-api/core";
import { isFunctionLike, resolveFunctionNode, type FunctionLike } from "./analyzer.js";
import { decoratorMetadata, isImported, ngModuleImports, strip } from "./angular.js";

export interface RouteContext {
  root: string;
  files: SourceFile[];
  config: TacetConfig;
  rel(sf: SourceFile): string;
  locationOf(node: Node): SourceLocation;
  functionId(fn: FunctionLike): string;
  functionName(fn: FunctionLike): string;
  isComponent(fn: FunctionLike): boolean;
  /** The component of a .vue file's generated source, or null for other files. */
  vueComponent(sf: SourceFile): { id: string; name: string } | null;
  /** The component an Angular `@Component` class declares, or null for any other class. */
  angularComponent(cls: ClassDeclaration): { id: string; name: string } | null;
}

const PAGE_DIRS = new Set(["pages", "views", "screens", "routes"]);
const COMPONENT_PROPS = ["element", "Component", "component", "lazy"];
const SOURCE_EXT = /\.(tsx|ts|jsx|js)$/;

/**
 * Finds the pages of a frontend: router declarations (React Router JSX and route objects, Angular Router
 * route arrays), file-system
 * routing (Next.js, Remix / React Router framework mode) and `routes` from tacet.config.json. Only when
 * none of these exist are exported components in pages/ views/ screens/ directories taken as pages.
 */
export function extractRoutes(ctx: RouteContext): RouteInfo[] {
  const routes = new Map<string, RouteInfo>();
  const add = (route: RouteInfo | null): void => {
    if (route && !routes.has(route.id)) routes.set(route.id, route);
  };
  const objects: ObjectLiteralExpression[] = [];
  const spreads = new Map<Node, Node[]>();
  for (const file of ctx.files) {
    for (const node of file.getDescendants()) {
      if (Node.isJsxOpeningElement(node) || Node.isJsxSelfClosingElement(node)) add(jsxRoute(ctx, node));
      else if (Node.isObjectLiteralExpression(node)) objects.push(node);
      else if (Node.isSpreadElement(node) && Node.isArrayLiteralExpression(node.getParent())) {
        const decl = declarationOf(node.getExpression());
        if (decl) (spreads.get(decl) ?? spreads.set(decl, []).get(decl)!).push(node);
      }
    }
  }
  const angular = angularRoutes(ctx);
  for (const route of angular.routes) add(route);
  for (const object of objects) if (!angular.handled.has(object)) add(objectRoute(ctx, object, spreads));
  for (const route of fileSystemRoutes(ctx)) add(route);
  for (const route of configRoutes(ctx)) add(route);
  if (routes.size === 0) for (const route of conventionRoutes(ctx)) add(route);
  return [...routes.values()].sort(
    (a, b) => (a.path ?? "\uffff").localeCompare(b.path ?? "\uffff") || a.file.localeCompare(b.file) || a.id.localeCompare(b.id),
  );
}

// ---------------------------------------------------------------------------
// React Router
// ---------------------------------------------------------------------------

type JsxTag = import("ts-morph").JsxOpeningElement | import("ts-morph").JsxSelfClosingElement;

/** <Route path="users/:id" element={<UserPage />} />, nested inside parent <Route path> elements. */
function jsxRoute(ctx: RouteContext, tag: JsxTag): RouteInfo | null {
  if (!isRouteTag(tag)) return null;
  const component = attributeComponent(ctx, tag);
  if (!component) return null;
  const segments: (string | null)[] = [jsxRoutePath(tag)];
  for (const ancestor of tag.getAncestors()) {
    if (Node.isJsxElement(ancestor) && isRouteTag(ancestor.getOpeningElement())) {
      segments.unshift(jsxRoutePath(ancestor.getOpeningElement()));
    }
  }
  return route(ctx, tag, joinRoute(segments), component, "react-router");
}

/** The variable an identifier refers to, following imports (`...datacenterRoutes`). */
function declarationOf(expr: Node): Node | undefined {
  if (!Node.isIdentifier(expr)) return undefined;
  const symbol = expr.getSymbol();
  const resolved = symbol?.isAlias() ? symbol.getAliasedSymbol() ?? symbol : symbol;
  const decl = resolved?.getDeclarations()[0];
  return Node.isVariableDeclaration(decl) ? decl : undefined;
}

function isRouteTag(tag: JsxTag): boolean {
  return /(^|\.)Route$/.test(tag.getTagNameNode().getText());
}

function jsxRoutePath(tag: JsxTag): string | null {
  const path = tag.getAttribute("path");
  if (Node.isJsxAttribute(path)) {
    const init = path.getInitializer();
    if (Node.isStringLiteral(init)) return init.getLiteralValue();
    if (Node.isJsxExpression(init)) return literal(init.getExpression());
    return null;
  }
  return tag.getAttribute("index") ? "" : null;
}

function attributeComponent(ctx: RouteContext, tag: JsxTag): ResolvedComponent | null {
  for (const name of COMPONENT_PROPS) {
    const attr = tag.getAttribute(name);
    if (!Node.isJsxAttribute(attr)) continue;
    const init = attr.getInitializer();
    const expr = Node.isJsxExpression(init) ? init.getExpression() : undefined;
    const component = expr ? componentFrom(ctx, expr) : null;
    if (component) return component;
  }
  return null;
}

/**
 * { path: "users/:id", element: <UserPage /> } (React Router) or { path, component: () => import("./X.vue") }
 * (vue-router), with `children` nested under parent route objects. A route array kept in its own variable and
 * spread into a parent (`children: [...datacenterRoutes]`, also across files) is joined under that parent.
 */
function objectRoute(ctx: RouteContext, object: ObjectLiteralExpression, spreads: Map<Node, Node[]>): RouteInfo | null {
  const own = objectRoutePath(object);
  if (own === undefined) return null;
  let component: ResolvedComponent | null = null;
  for (const name of COMPONENT_PROPS) {
    const prop = object.getProperty(name);
    const init = Node.isPropertyAssignment(prop) ? prop.getInitializer() : undefined;
    component = init ? componentFrom(ctx, init) : null;
    if (component) break;
  }
  if (!component) return null;

  const segments: (string | null)[] = [own];
  const visited = new Set<Node>();
  let array: Node | undefined = object.getParent();
  while (Node.isArrayLiteralExpression(array) && !visited.has(array)) {
    visited.add(array);
    let holder = array.getParent();
    while (holder && (Node.isAsExpression(holder) || Node.isSatisfiesExpression(holder) || Node.isParenthesizedExpression(holder))) {
      holder = holder.getParent();
    }
    const parent = holder?.getParent();
    if (Node.isPropertyAssignment(holder) && holder.getName() === "children" && Node.isObjectLiteralExpression(parent)) {
      segments.unshift(objectRoutePath(parent) ?? null);
      array = parent.getParent();
    } else if (Node.isVariableDeclaration(holder)) {
      array = spreads.get(holder)?.[0]?.getParent();
    } else {
      break;
    }
  }
  return route(ctx, object, joinRoute(segments), component, component.vue ? "vue-router" : "react-router");
}

/** The route path of a route object; undefined when the object is not a route. */
function objectRoutePath(object: ObjectLiteralExpression): string | null | undefined {
  const path = object.getProperty("path");
  if (Node.isPropertyAssignment(path)) {
    const value = literal(path.getInitializer());
    return value ?? undefined;
  }
  const index = object.getProperty("index");
  return Node.isPropertyAssignment(index) && index.getInitializer()?.getText() === "true" ? "" : undefined;
}

// ---------------------------------------------------------------------------
// Angular Router
// ---------------------------------------------------------------------------

const ROUTER_MODULE = "@angular/router";

/** One route object with its full path: parents and the prefix a lazy module is mounted under included. */
interface RouteEntry {
  object: ObjectLiteralExpression;
  path: string;
}

/**
 * Routes of `RouterModule.forRoot(routes)` / `forChild(routes)` / `provideRouter(routes)`, with `routes` an inline
 * array or a variable (also imported). `children` nest, and a route's `loadChildren` (`'./a/a.module#AModule'` or
 * `() => import('./a.module').then(m => m.AModule)`) mounts the routes the lazy module declares with `forChild`
 * under the route's path. A `forChild` array no route loads is an eagerly imported module's: its routes are root routes.
 * `handled` holds every route object seen, so the generic route-object detection skips them.
 */
function angularRoutes(ctx: RouteContext): { routes: RouteInfo[]; handled: Set<Node> } {
  const roots: ArrayLiteralExpression[] = [];
  const children: ArrayLiteralExpression[] = [];
  for (const file of ctx.files) {
    const text = file.getFullText();
    if (!text.includes("RouterModule") && !text.includes("provideRouter")) continue;
    for (const call of file.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const kind = routerCall(call);
      const array = kind ? routeArray(call.getArguments()[0]) : undefined;
      if (kind && array) (kind === "forChild" ? children : roots).push(array);
    }
  }
  const handled = new Set<Node>();
  const routes: RouteInfo[] = [];
  if (roots.length === 0 && children.length === 0) return { routes, handled };

  const mounted = new Set<ArrayLiteralExpression>();
  for (const array of [...roots, ...children]) {
    for (const entry of routeEntries(array, "")) for (const lazy of lazyRouteArrays(ctx, entry.object)) mounted.add(lazy);
  }

  const emitted = new Map<string, number>();
  const emit = (array: ArrayLiteralExpression, prefix: string, stack: ArrayLiteralExpression[]): void => {
    for (const entry of routeEntries(array, prefix)) {
      handled.add(entry.object);
      const component = angularRouteComponent(ctx, entry.object);
      if (component) {
        const location = ctx.locationOf(entry.object);
        const base = `route:${location.file}:${location.line}:${location.column}`;
        const count = emitted.get(base) ?? 0;
        emitted.set(base, count + 1);
        routes.push({
          id: count === 0 ? base : `${base}#${count}`,
          path: entry.path,
          componentId: component.id,
          component: component.name,
          source: "angular-router",
          file: location.file,
          location,
        });
      }
      for (const lazy of lazyRouteArrays(ctx, entry.object)) {
        if (!stack.includes(lazy) && lazy !== array) emit(lazy, entry.path, [...stack, array]);
      }
    }
  };
  for (const array of [...roots, ...children.filter((a) => !mounted.has(a))]) emit(array, "", []);
  return { routes, handled };
}

/** `RouterModule.forRoot(...)` / `forChild(...)` / `provideRouter(...)`: which kind of route array its argument is. */
function routerCall(call: CallExpression): "forRoot" | "forChild" | null {
  const callee = call.getExpression();
  if (Node.isIdentifier(callee)) return isImported(callee, "provideRouter", ROUTER_MODULE) ? "forRoot" : null;
  if (!Node.isPropertyAccessExpression(callee) || !isImported(callee.getExpression(), "RouterModule", ROUTER_MODULE)) return null;
  const name = callee.getName();
  return name === "forRoot" || name === "forChild" ? name : null;
}

/** An inline route array, or the variable holding one (`const routes: Routes = [...]`, also imported). */
function routeArray(expr: Node | undefined): ArrayLiteralExpression | undefined {
  if (!expr) return undefined;
  const e = unwrapParens(expr);
  if (Node.isArrayLiteralExpression(e)) return e;
  const decl = declarationOf(e);
  const init = Node.isVariableDeclaration(decl) ? decl.getInitializer() : undefined;
  const value = init ? unwrapParens(init) : undefined;
  return Node.isArrayLiteralExpression(value) ? value : undefined;
}

/** The route objects of an array: nested `children` and spread arrays included, each with its full path. */
function routeEntries(array: ArrayLiteralExpression, prefix: string, seen = new Set<Node>()): RouteEntry[] {
  if (seen.has(array)) return [];
  seen.add(array);
  const entries: RouteEntry[] = [];
  for (const element of array.getElements()) {
    if (Node.isSpreadElement(element)) {
      const inner = routeArray(element.getExpression());
      if (inner) entries.push(...routeEntries(inner, prefix, seen));
      continue;
    }
    if (!Node.isObjectLiteralExpression(element)) continue;
    const path = element.getProperty("path");
    const own = Node.isPropertyAssignment(path) ? literal(path.getInitializer()) : "";
    const full = joinRoute([prefix, own]);
    entries.push({ object: element, path: full });
    const nested = element.getProperty("children");
    const nestedArray = Node.isPropertyAssignment(nested) ? routeArray(nested.getInitializer()) : undefined;
    if (nestedArray) entries.push(...routeEntries(nestedArray, full, seen));
  }
  return entries;
}

/** The route's page: `component: X`, or the class a `loadComponent: () => import(...)` names. */
function angularRouteComponent(ctx: RouteContext, object: ObjectLiteralExpression): { id: string; name: string } | null {
  const component = object.getProperty("component");
  const direct = Node.isPropertyAssignment(component) ? component.getInitializer() : undefined;
  if (direct) {
    const symbol = direct.getSymbol();
    const decl = (symbol?.isAlias() ? symbol.getAliasedSymbol() ?? symbol : symbol)?.getDeclarations()[0];
    return Node.isClassDeclaration(decl) ? ctx.angularComponent(decl) : null;
  }
  const lazy = object.getProperty("loadComponent");
  const target = Node.isPropertyAssignment(lazy) ? lazyImport(ctx, lazy.getInitializer()) : null;
  const cls = target?.name ? target.file.getClass(target.name) : undefined;
  return cls ? ctx.angularComponent(cls) : null;
}

/** The route arrays a route's `loadChildren` brings in: a lazy module's `forChild` routes, or an exported routes array. */
function lazyRouteArrays(ctx: RouteContext, object: ObjectLiteralExpression): ArrayLiteralExpression[] {
  const prop = object.getProperty("loadChildren");
  const target = Node.isPropertyAssignment(prop) ? lazyImport(ctx, prop.getInitializer()) : null;
  if (!target) return [];
  const { file, name } = target;
  const cls = name ? file.getClass(name) : file.getClasses().find((c) => decoratorMetadata(c, "NgModule"));
  if (cls) return moduleRouteArrays(cls, new Set());
  const exported = name ? file.getVariableDeclaration(name)?.getInitializer() : file.getExportAssignment((e) => !e.isExportEquals())?.getExpression();
  const array = routeArray(exported);
  return array ? [array] : [];
}

/** Route arrays an NgModule declares itself or through the modules it imports (`AnalysisRoutingModule`). */
function moduleRouteArrays(cls: ClassDeclaration, seen: Set<ClassDeclaration>): ArrayLiteralExpression[] {
  if (seen.has(cls)) return [];
  seen.add(cls);
  const arrays: ArrayLiteralExpression[] = [];
  for (const element of ngModuleImports(cls)) {
    const imported = strip(element);
    if (Node.isCallExpression(imported)) {
      const array = routerCall(imported) ? routeArray(imported.getArguments()[0]) : undefined;
      if (array) arrays.push(array);
    } else if (Node.isIdentifier(imported)) {
      const symbol = imported.getSymbol();
      const decl = (symbol?.isAlias() ? symbol.getAliasedSymbol() ?? symbol : symbol)?.getDeclarations()[0];
      if (Node.isClassDeclaration(decl)) arrays.push(...moduleRouteArrays(decl, seen));
    }
  }
  return arrays;
}

/**
 * The file and exported name behind a lazy reference: `'./a/a.module#AModule'` (Angular up to 7) or
 * `() => import('./a.module').then(m => m.AModule)`. No name means the default export or the file's only module.
 */
function lazyImport(ctx: RouteContext, value: Node | undefined): { file: SourceFile; name: string | null } | null {
  if (!value) return null;
  const init = unwrapParens(value);
  const text = literal(init);
  if (text !== null) {
    const [specifier, name] = text.split("#");
    const file = moduleFile(ctx, init.getSourceFile(), specifier);
    return file ? { file, name: name || null } : null;
  }
  if (!isFunctionLike(init)) return null;
  const importCall = importedModule(init);
  if (!importCall || !Node.isCallExpression(importCall)) return null;
  const file = moduleFile(ctx, init.getSourceFile(), literal(importCall.getArguments()[0]));
  if (!file) return null;
  const then = init
    .getDescendantsOfKind(SyntaxKind.CallExpression)
    .find((c) => {
      const callee = c.getExpression();
      return Node.isPropertyAccessExpression(callee) && callee.getName() === "then";
    });
  const callback = then?.getArguments()[0];
  const body = callback && isFunctionLike(callback) ? callback.getBody() : undefined;
  const result = body && Node.isBlock(body) ? undefined : body;
  const name = Node.isPropertyAccessExpression(result) ? result.getName() : null;
  return { file, name: name === "default" ? null : name };
}

// ---------------------------------------------------------------------------
// File-system routing, config and convention
// ---------------------------------------------------------------------------

function fileSystemRoutes(ctx: RouteContext): RouteInfo[] {
  const deps = dependencies(ctx.root);
  const next = deps.has("next");
  const remix = [...deps].some((d) => d.startsWith("@remix-run/") || d === "@react-router/dev");
  if (!next && !remix) return [];

  const routes: RouteInfo[] = [];
  for (const file of ctx.files) {
    const rel = ctx.rel(file);
    const path = (next ? nextRoute(rel) : null) ?? (remix ? remixRoute(rel) : null);
    if (path === null) continue;
    const component = defaultExportComponent(ctx, file);
    if (!component) continue;
    routes.push({
      id: `route:${rel}`,
      path,
      componentId: component.id,
      component: component.name,
      source: "file-system",
      file: rel,
      location: component.location,
    });
  }
  return routes;
}

/** pages/users/[id].tsx → /users/[id]; app/(shop)/users/[id]/page.tsx → /users/[id]. */
export function nextRoute(rel: string): string | null {
  const pages = /^(?:src\/)?pages\/(.+)$/.exec(rel);
  if (pages && SOURCE_EXT.test(pages[1])) {
    const segments = pages[1].replace(SOURCE_EXT, "").split("/");
    if (segments[0] === "api" || segments.some((s) => s.startsWith("_"))) return null;
    if (segments.at(-1) === "index") segments.pop();
    return `/${segments.join("/")}`;
  }
  const app = /^(?:src\/)?app\/(?:(.*)\/)?page\.(tsx|ts|jsx|js)$/.exec(rel);
  if (app) {
    const segments = (app[1] ?? "").split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@"));
    return `/${segments.join("/")}`;
  }
  return null;
}

/** app/routes/users.$id.tsx → /users/:id; app/routes/_index.tsx → /; app/routes/users/route.tsx → /users. */
export function remixRoute(rel: string): string | null {
  const match = /^app\/routes\/(.+)$/.exec(rel);
  if (!match || !SOURCE_EXT.test(match[1])) return null;
  let name = match[1].replace(SOURCE_EXT, "");
  if (name.endsWith("/route")) name = name.slice(0, -"/route".length);
  else if (name.includes("/")) return null;
  const segments = name
    .split(".")
    .filter((s) => s !== "_index" && !s.startsWith("_"))
    .map((s) => s.replace(/_$/, "").replace(/^\$$/, "*").replace(/^\$/, ":").replace(/^\((.+)\)$/, "$1?"));
  return `/${segments.join("/")}`;
}

function configRoutes(ctx: RouteContext): RouteInfo[] {
  const routes: RouteInfo[] = [];
  for (const [path, target] of Object.entries(ctx.config.routes ?? {})) {
    const [file, name] = target.split("#");
    const normalized = file.replace(/^\.\//, "");
    const sf = ctx.files.find((f) => ctx.rel(f) === normalized);
    if (!sf) continue;
    const component = name
      ? namedComponent(ctx, sf, name)
      : defaultExportComponent(ctx, sf) ?? onlyExportedComponent(ctx, sf);
    routes.push({
      id: `route:config:${path}`,
      path,
      componentId: component ? component.id : null,
      component: component?.name ?? name ?? normalized,
      source: "config",
      file: normalized,
      location: component ? component.location : { file: normalized, line: 1, column: 1 },
    });
  }
  return routes;
}

function conventionRoutes(ctx: RouteContext): RouteInfo[] {
  const routes: RouteInfo[] = [];
  for (const file of ctx.files) {
    const rel = ctx.rel(file);
    if (!rel.split("/").slice(0, -1).some((dir) => PAGE_DIRS.has(dir.toLowerCase()))) continue;
    for (const component of exportedComponents(ctx, file)) {
      routes.push({
        id: `route:${rel}#${component.name}`,
        path: null,
        componentId: component.id,
        component: component.name,
        source: "convention",
        file: rel,
        location: component.location,
      });
    }
  }
  return routes;
}

// ---------------------------------------------------------------------------
// Component resolution
// ---------------------------------------------------------------------------

interface ResolvedComponent {
  id: string;
  name: string;
  location: SourceLocation;
  /** A .vue component (no function node of its own). */
  vue?: boolean;
}

function fnComponent(ctx: RouteContext, fn: FunctionLike, name: string): ResolvedComponent {
  return { id: ctx.functionId(fn), name, location: ctx.locationOf(fn) };
}

function vueComponent(ctx: RouteContext, sf: SourceFile): ResolvedComponent | null {
  const component = ctx.vueComponent(sf);
  return component ? { ...component, location: { file: ctx.rel(sf), line: 1, column: 1 }, vue: true } : null;
}

function route(
  ctx: RouteContext,
  node: Node,
  path: string,
  component: ResolvedComponent,
  source: RouteSource,
): RouteInfo {
  const location = ctx.locationOf(node);
  return {
    id: `route:${location.file}:${location.line}:${location.column}`,
    path,
    componentId: component.id,
    component: component.name,
    source,
    file: location.file,
    location,
  };
}

/**
 * The page component a route value refers to: a JSX element (the innermost project component, so
 * `<RequireAuth><Dashboard /></RequireAuth>` is Dashboard), a component reference, a `React.lazy`
 * component, or a `lazy: () => import("./page")` module.
 */
function componentFrom(ctx: RouteContext, value: Node): ResolvedComponent | null {
  const expr = unwrapParens(value);
  if (Node.isJsxElement(expr) || Node.isJsxSelfClosingElement(expr) || Node.isJsxFragment(expr)) {
    const tags = [expr, ...expr.getDescendants()]
      .map((n) => (Node.isJsxElement(n) ? n.getOpeningElement() : n))
      .filter((n): n is JsxTag => Node.isJsxOpeningElement(n) || Node.isJsxSelfClosingElement(n));
    const resolved = tags
      .map((tag) => ({ tag, component: componentFrom(ctx, tag.getTagNameNode()) }))
      .filter((r): r is { tag: JsxTag; component: ResolvedComponent } => r.component !== null);
    const elementOf = (tag: JsxTag): Node => (Node.isJsxOpeningElement(tag) ? tag.getParentOrThrow() : tag);
    const leaf = resolved.find((r) => {
      const element = elementOf(r.tag);
      return !resolved.some((other) => other !== r && other.tag.getFirstAncestor((a) => a === element) !== undefined);
    });
    return leaf?.component ?? null;
  }
  if (Node.isIdentifier(expr) || Node.isPropertyAccessExpression(expr)) {
    const lazy = lazyTarget(expr);
    if (lazy) return lazyModuleComponent(ctx, lazy, expr.getText());
    const fn = resolveFunctionNode(expr);
    if (fn) return fnComponent(ctx, fn, expr.getText());
    // import UserList from "./UserList.vue"
    const symbol = expr.getSymbol();
    const decl = (symbol?.isAlias() ? symbol.getAliasedSymbol() ?? symbol : symbol)?.getDeclarations()[0];
    return decl ? vueComponent(ctx, decl.getSourceFile()) : null;
  }
  if (isFunctionLike(expr)) {
    const imported = importedModule(expr);
    if (imported) return lazyModuleComponent(ctx, imported, null);
  }
  return null;
}

/** For `const Page = lazy(() => import("./Page"))`: the import call. */
function lazyTarget(identifier: Node): Node | null {
  const symbol = identifier.getSymbol();
  const resolved = symbol?.isAlias() ? symbol.getAliasedSymbol() ?? symbol : symbol;
  for (const decl of resolved?.getDeclarations() ?? []) {
    if (!Node.isVariableDeclaration(decl)) continue;
    const init = decl.getInitializer();
    if (!Node.isCallExpression(init) || !/(^|\.)lazy$/.test(init.getExpression().getText())) continue;
    const loader = init.getArguments()[0];
    if (loader && isFunctionLike(loader)) return importedModule(loader);
  }
  return null;
}

/** `() => import("./Page")` → the import call. */
function importedModule(fn: FunctionLike): Node | null {
  return (
    fn
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .find((c) => c.getExpression().getKind() === SyntaxKind.ImportKeyword) ?? null
  );
}

function lazyModuleComponent(ctx: RouteContext, importCall: Node, name: string | null): ResolvedComponent | null {
  if (!Node.isCallExpression(importCall)) return null;
  const sf = moduleFile(ctx, importCall.getSourceFile(), literal(importCall.getArguments()[0]));
  if (!sf) return null;
  const vue = vueComponent(ctx, sf);
  if (vue) return vue;
  const component = defaultExportComponent(ctx, sf) ?? namedComponent(ctx, sf, "Component");
  if (!component) return null;
  return { ...component, name: name ?? (component.name === "Component" ? defaultName(ctx.rel(sf)) : component.name) };
}

/** The project file a relative import specifier (`./pages/Users`, `./users.vue`) names, as seen from `from`. */
function moduleFile(ctx: RouteContext, from: SourceFile, specifier: string | null | undefined): SourceFile | undefined {
  if (!specifier?.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(ctx.rel(from)), specifier)).replace(SOURCE_EXT, "");
  const candidates = base.endsWith(".vue")
    ? [base]
    : [".tsx", ".ts", ".jsx", ".js", "/index.tsx", "/index.ts"].map((ext) => base + ext);
  return ctx.files.find((f) => candidates.includes(ctx.rel(f)));
}

function defaultExportComponent(ctx: RouteContext, sf: SourceFile): ResolvedComponent | null {
  const symbol = sf.getDefaultExportSymbol();
  for (const decl of symbol?.getDeclarations() ?? []) {
    let fn: FunctionLike | null = null;
    if (isFunctionLike(decl)) fn = decl;
    else if (Node.isExportAssignment(decl)) {
      const expr = unwrapParens(decl.getExpression());
      fn = isFunctionLike(expr) ? expr : resolveFunctionNode(expr);
      if (!fn && Node.isCallExpression(expr)) {
        // export default memo(Page) / withRouter(Page)
        const inner = expr.getArguments()[0];
        fn = inner ? (isFunctionLike(inner) ? inner : resolveFunctionNode(inner)) : null;
      }
    }
    if (fn) {
      const name = ctx.functionName(fn);
      return fnComponent(ctx, fn, name === "default" || name === "<anonymous>" ? defaultName(ctx.rel(sf)) : name);
    }
  }
  return null;
}

function namedComponent(ctx: RouteContext, sf: SourceFile, name: string): ResolvedComponent | null {
  const fn = sf.getDescendants().filter(isFunctionLike).find((f) => ctx.functionName(f) === name);
  return fn ? fnComponent(ctx, fn, name) : null;
}

function exportedComponents(ctx: RouteContext, sf: SourceFile): ResolvedComponent[] {
  const found = new Map<FunctionLike, ResolvedComponent>();
  for (const symbol of sf.getExportSymbols()) {
    for (const decl of symbol.getDeclarations()) {
      let fn: FunctionLike | null = null;
      if (isFunctionLike(decl)) fn = decl;
      else if (Node.isVariableDeclaration(decl) || Node.isExportAssignment(decl)) {
        const nameNode = Node.isVariableDeclaration(decl) ? decl.getNameNode() : decl.getExpression();
        fn = resolveFunctionNode(nameNode);
      }
      if (fn && ctx.isComponent(fn) && !found.has(fn)) {
        const name = ctx.functionName(fn);
        found.set(fn, fnComponent(ctx, fn, name === "default" || name === "<anonymous>" ? defaultName(ctx.rel(sf)) : name));
      }
    }
  }
  return [...found.values()];
}

function onlyExportedComponent(ctx: RouteContext, sf: SourceFile): ResolvedComponent | null {
  const components = exportedComponents(ctx, sf);
  return components.length === 1 ? components[0] : null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function joinRoute(segments: (string | null)[]): string {
  let path = "";
  for (const segment of segments) {
    if (segment === null || segment === "") continue;
    path = segment.startsWith("/") ? segment : `${path.replace(/\/$/, "")}/${segment}`;
  }
  return path.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1") || "/";
}

function literal(node: Node | undefined): string | null {
  return node && (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node))
    ? node.getLiteralValue()
    : null;
}

function unwrapParens(node: Node): Node {
  let current = node;
  while (Node.isParenthesizedExpression(current) || Node.isAsExpression(current) || Node.isSatisfiesExpression(current)) {
    current = current.getExpression();
  }
  return current;
}

/** src/pages/users/[id].tsx → "[id]"; .../page.tsx → its directory name. */
function defaultName(rel: string): string {
  const parts = rel.replace(SOURCE_EXT, "").split("/");
  const last = parts.pop()!;
  return (last === "page" || last === "route" || last === "index") && parts.length ? `${parts.at(-1)}/${last}` : last;
}

function dependencies(root: string): Set<string> {
  for (let dir = root; ; dir = dirname(dir)) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const json = JSON.parse(readFileSync(pkg, "utf8")) as Record<string, Record<string, string> | undefined>;
        return new Set([...Object.keys(json.dependencies ?? {}), ...Object.keys(json.devDependencies ?? {})]);
      } catch {
        return new Set();
      }
    }
    if (dirname(dir) === dir) return new Set();
  }
}
