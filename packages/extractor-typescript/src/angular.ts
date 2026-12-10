import {
  Node,
  SyntaxKind,
  type CallExpression,
  type ClassDeclaration,
  type Identifier,
  type NewExpression,
  type ObjectLiteralExpression,
  type VariableDeclaration,
} from "ts-morph";
import type { HttpMethod, RequestShape } from "@tacet-api/core";
import type { ValueKind } from "./analyzer.js";
import { objectLiteralKeys, resolveStaticString, resolveUrlQueryKeys } from "./endpoint.js";

/**
 * Angular `HttpClient` call recognition and the RxJS operator table. Recognition is syntactic: the receiver's
 * declared type (or its `inject(HttpClient)` initializer) must be `HttpClient` imported from
 * `@angular/common/http`, so it works without node_modules installed.
 */

const HTTP_MODULE = "@angular/common/http";

type Env = Record<string, string>;

export interface AngularHttpCall {
  /** null when the method is not an `HttpMethod` (HEAD) or not static (`request(method, ...)`). */
  method: HttpMethod | null;
  url: Node | undefined;
  /** Index of `url` among the call's arguments, for wrappers that forward their own `url` parameter. */
  urlArgIndex: number;
  request: RequestShape;
  /** What the returned Observable emits. */
  resultKind: ValueKind;
}

interface MethodShape {
  /** `"arg0"`: `request(method, url, options)` takes the method as its first argument. */
  method: HttpMethod | "arg0" | null;
  url: number;
  /** Argument index of the request body; null for methods that carry none (a body may still sit in options). */
  body: number | null;
  options: number;
}

const HTTP_CLIENT_METHODS = new Map<string, MethodShape>([
  ["get", { method: "GET", url: 0, body: null, options: 1 }],
  ["delete", { method: "DELETE", url: 0, body: null, options: 1 }],
  ["head", { method: null, url: 0, body: null, options: 1 }],
  ["post", { method: "POST", url: 0, body: 1, options: 2 }],
  ["put", { method: "PUT", url: 0, body: 1, options: 2 }],
  ["patch", { method: "PATCH", url: 0, body: 1, options: 2 }],
  ["request", { method: "arg0", url: 1, body: null, options: 2 }],
]);

const HTTP_METHOD_NAMES = new Set<string>(["GET", "POST", "PUT", "DELETE", "PATCH"]);

/** `http.get(url, opts)` and friends on a receiver typed `HttpClient`; null for any other call. */
export function angularHttpCall(call: CallExpression, env: Env): AngularHttpCall | null {
  const callee = strip(call.getExpression());
  if (!Node.isPropertyAccessExpression(callee)) return null;
  const shape = HTTP_CLIENT_METHODS.get(callee.getName());
  if (!shape || !isHttpClient(callee.getExpression())) return null;

  const args = call.getArguments();
  const url = args[shape.url];
  const options = args[shape.options];
  const methodName = shape.method === "arg0" ? (args[0] ? resolveStaticString(args[0], env)?.toUpperCase() : undefined) : shape.method;
  const method = methodName && HTTP_METHOD_NAMES.has(methodName) ? (methodName as HttpMethod) : null;

  const params = optionValue(options, "params");
  const urlKeys = url ? resolveUrlQueryKeys(url) : [];
  const paramKeys = params === undefined ? [] : params === null ? null : staticKeys(params, env);
  const body = shape.body === null ? optionValue(options, "body") : args[shape.body];
  const bodyKeys = body === undefined ? [] : body === null ? null : staticKeys(body, env);

  // A form body (`HttpParams`, `FormData`) is read by servlet backends the way query parameters are
  // (Struts setters, Spring `@RequestParam`), so its keys count as query keys; JSON bodies stay body keys.
  const form = body ? isFormBody(body) : false;
  const formKeys = form ? bodyKeys : [];
  const queryKeys = urlKeys === null || paramKeys === null || formKeys === null ? null : unique([...urlKeys, ...paramKeys, ...formKeys]);

  return {
    method,
    url,
    urlArgIndex: shape.url,
    request: { queryKeys, bodyKeys: form ? [] : bodyKeys },
    resultKind: resultKind(options, env),
  };
}

/** The body is an `HttpParams` or a `FormData`: built inline, or held by a variable / property initialized with one. */
function isFormBody(node: Node, depth = 0): boolean {
  const e = strip(node);
  if (isNewOf(e, "FormData")) return true;
  if (Node.isNewExpression(e)) return isImported(e.getExpression(), "HttpParams", HTTP_MODULE);
  if (Node.isCallExpression(e)) {
    const callee = strip(e.getExpression());
    return Node.isPropertyAccessExpression(callee) && isFormBody(callee.getExpression(), depth + 1);
  }
  if (depth > 5) return false;
  const init = initializerOf(e);
  if (init) return isFormBody(init, depth + 1);
  const symbol = Node.isIdentifier(e) ? valueSymbol(e) : Node.isPropertyAccessExpression(e) ? e.getNameNode().getSymbol() : undefined;
  const decl = symbol?.getDeclarations()[0];
  const type = Node.isVariableDeclaration(decl) || Node.isPropertyDeclaration(decl) || Node.isParameterDeclaration(decl) ? decl.getTypeNode() : undefined;
  return Node.isTypeReference(type) && (type.getTypeName().getText() === "FormData" || isImported(type.getTypeName(), "HttpParams", HTTP_MODULE));
}

/**
 * `observe: 'response'` emits an `HttpResponse` (`.body` is the payload). `events`, a non-JSON `responseType`
 * (blob, text, arraybuffer) or options Tacet cannot read emit something without a body shape to follow; they
 * stay API calls but yield `fetchResponse`, a kind no member read steps into.
 */
function resultKind(options: Node | undefined, env: Env): ValueKind {
  if (options === undefined) return "body";
  const observe = optionValue(options, "observe");
  const responseType = optionValue(options, "responseType");
  if (observe === null || responseType === null) return "fetchResponse";
  if (responseType !== undefined && resolveStaticString(responseType, env) !== "json") return "fetchResponse";
  if (observe === undefined) return "body";
  const mode = resolveStaticString(observe, env);
  return mode === "body" ? "body" : mode === "response" ? "httpResponse" : "fetchResponse";
}

/** The receiver is a property, parameter property or local typed `HttpClient`, or created by `inject(HttpClient)`. */
export function isHttpClient(receiver: Node): boolean {
  const e = strip(receiver);
  const name = Node.isPropertyAccessExpression(e) ? e.getNameNode() : Node.isIdentifier(e) ? e : undefined;
  const decl = name?.getSymbol()?.getDeclarations()[0];
  if (!Node.isPropertyDeclaration(decl) && !Node.isParameterDeclaration(decl) && !Node.isVariableDeclaration(decl)) {
    return false;
  }
  const typeNode = decl.getTypeNode();
  if (typeNode) return Node.isTypeReference(typeNode) && isImported(typeNode.getTypeName(), "HttpClient", HTTP_MODULE);
  const init = decl.getInitializer();
  const call = init ? strip(init) : undefined;
  return (
    Node.isCallExpression(call) &&
    isImported(call.getExpression(), "inject", "@angular/core") &&
    isImported(call.getArguments()[0], "HttpClient", HTTP_MODULE)
  );
}

function isHttpClientCall(call: CallExpression): boolean {
  const callee = strip(call.getExpression());
  return Node.isPropertyAccessExpression(callee) && isHttpClient(callee.getExpression());
}

// ---------------------------------------------------------------------------
// Request keys
// ---------------------------------------------------------------------------

/**
 * Keys written into a statically known request container: an object literal, `new HttpParams()` chains and
 * `{ fromObject }`, or a `FormData` filled by `.append/.set` with literal keys. Follows local variables
 * (`let params = new HttpParams(); params = params.set(...)`). Null when any part cannot be known, because a
 * missing key would show up as a false "required but not sent" finding.
 */
function staticKeys(node: Node, env: Env, seen = new Set<Node>()): string[] | null {
  const e = strip(node);
  if (Node.isObjectLiteralExpression(e)) return objectLiteralKeys(e);
  if (Node.isNewExpression(e)) return newKeys(e, env, seen);
  if (Node.isCallExpression(e)) return chainKeys(e, env, seen);
  if (Node.isIdentifier(e)) return variableKeys(e, env, seen);
  return null;
}

function newKeys(expr: NewExpression, env: Env, seen: Set<Node>): string[] | null {
  const ctor = expr.getExpression();
  const [arg] = expr.getArguments();
  if (isNewOf(expr, "FormData")) return arg === undefined ? [] : null;
  if (!isImported(ctor, "HttpParams", HTTP_MODULE)) return null;
  if (arg === undefined) return [];
  const fromObject = optionValue(arg, "fromObject");
  const fromString = optionValue(arg, "fromString");
  if (fromObject === null || fromString === null) return null;
  if (fromObject !== undefined) return staticKeys(fromObject, env, seen);
  if (fromString === undefined) return [];
  const text = resolveStaticString(fromString, env);
  return text === null ? null : text.split("&").map((pair) => pair.split("=")[0]).filter((key) => key !== "");
}

/** `params.set(k, v).append(k, v)` / `.appendAll({...})`: the receiver's keys plus the literal ones added here. */
function chainKeys(call: CallExpression, env: Env, seen: Set<Node>): string[] | null {
  const callee = strip(call.getExpression());
  if (!Node.isPropertyAccessExpression(callee)) return null;
  const inner = staticKeys(callee.getExpression(), env, seen);
  if (inner === null) return null;
  const [arg] = call.getArguments();
  switch (callee.getName()) {
    case "set":
    case "append": {
      const key = arg ? resolveStaticString(arg, env) : null;
      return key === null ? null : [...inner, key];
    }
    case "appendAll": {
      const added = arg ? staticKeys(arg, env, seen) : null;
      return added === null ? null : [...inner, ...added];
    }
    default:
      return null;
  }
}

function variableKeys(id: Identifier, env: Env, seen: Set<Node>): string[] | null {
  const decl = valueSymbol(id)?.getDeclarations()[0];
  if (!Node.isVariableDeclaration(decl) || !Node.isIdentifier(decl.getNameNode())) return null;
  if (seen.has(decl)) return []; // `params = params.set(...)`: the receiver's keys are counted once, at the top
  seen.add(decl);

  const init = decl.getInitializer();
  const start = init ? staticKeys(init, env, seen) : [];
  if (start === null) return null;
  const keys = [...start];
  const stripped = init ? strip(init) : undefined;
  const mutable = isNewOf(stripped, "FormData") || Node.isObjectLiteralExpression(stripped);
  const isForm = isNewOf(stripped, "FormData");

  for (const ref of references(decl)) {
    if (ref === id) continue;
    const parent = ref.getParent();
    if (Node.isBinaryExpression(parent) && parent.getLeft() === ref) {
      if (parent.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) return null;
      const assigned = staticKeys(parent.getRight(), env, seen);
      if (assigned === null) return null;
      keys.push(...assigned);
    } else if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === ref) {
      const owner = parent.getParent();
      const calledName = Node.isCallExpression(owner) && owner.getExpression() === parent ? parent.getName() : undefined;
      if (isForm && (calledName === "append" || calledName === "set")) {
        const key = (owner as CallExpression).getArguments()[0];
        const resolved = key ? resolveStaticString(key, env) : null;
        if (resolved === null) return null;
        keys.push(resolved);
      } else if (isForm && calledName === "delete") {
        return null;
      } else if (mutable && isAssignmentTarget(parent)) {
        return null;
      }
    } else if (mutable && Node.isElementAccessExpression(parent) && isAssignmentTarget(parent)) {
      return null;
    } else if (mutable && Node.isCallExpression(parent) && parent.getArguments().includes(ref) && !isHttpClientCall(parent)) {
      return null; // another function may fill it
    }
  }
  return unique(keys);
}

function isAssignmentTarget(node: Node): boolean {
  const parent = node.getParent();
  if (!Node.isBinaryExpression(parent) || parent.getLeft() !== node) return false;
  const operator = parent.getOperatorToken().getKind();
  return operator >= SyntaxKind.FirstAssignment && operator <= SyntaxKind.LastAssignment;
}

/** Uses of a local variable inside its block, excluding the declaration. */
function references(decl: VariableDeclaration): Identifier[] {
  const scope = decl.getFirstAncestor((n) => Node.isBlock(n) || Node.isModuleBlock(n) || Node.isSourceFile(n)) ?? decl.getSourceFile();
  const symbol = decl.getSymbol()?.compilerSymbol;
  const name = decl.getName();
  return scope
    .getDescendantsOfKind(SyntaxKind.Identifier)
    .filter((id) => id.getText() === name && id !== decl.getNameNode() && valueSymbol(id)?.compilerSymbol === symbol);
}

/** The variable behind an identifier; for `{ params }` shorthand, the variable and not the property. */
export function valueSymbol(id: Identifier): import("ts-morph").Symbol | undefined {
  const parent = id.getParent();
  const symbol = Node.isShorthandPropertyAssignment(parent) && parent.getNameNode() === id ? parent.getValueSymbol() : id.getSymbol();
  return symbol?.isAlias() ? symbol.getAliasedSymbol() ?? symbol : symbol;
}

/**
 * Value of option `name` in an options argument (an object literal, or a variable / property holding one).
 * undefined: definitely absent; null: cannot be known (not a literal, spread, computed).
 */
function optionValue(options: Node | undefined, name: string, depth = 0): Node | null | undefined {
  if (options === undefined) return undefined;
  const e = strip(options);
  if (!Node.isObjectLiteralExpression(e)) {
    const init = depth < 5 ? initializerOf(e) : undefined;
    return init ? optionValue(init, name, depth + 1) : null;
  }
  const prop = e.getProperty(name);
  if (Node.isPropertyAssignment(prop)) return prop.getInitializer() ?? null;
  if (Node.isShorthandPropertyAssignment(prop)) return prop.getNameNode();
  if (prop) return null;
  return e.getProperties().some((p) => !Node.isPropertyAssignment(p) && !Node.isShorthandPropertyAssignment(p)) ? null : undefined;
}

/** Initializer of the variable or class property an identifier / member access names. */
function initializerOf(node: Node): Node | undefined {
  const symbol = Node.isIdentifier(node) ? valueSymbol(node) : Node.isPropertyAccessExpression(node) ? node.getNameNode().getSymbol() : undefined;
  const decl = symbol?.getDeclarations()[0];
  return Node.isVariableDeclaration(decl) || Node.isPropertyDeclaration(decl) ? decl.getInitializer() : undefined;
}

// ---------------------------------------------------------------------------
// Imports and small syntax helpers
// ---------------------------------------------------------------------------

/** Imported name and module of an identifier bound by `import { name } from "module"`. */
function importOf(node: Node | undefined): { name: string; source: string } | undefined {
  if (!node || !Node.isIdentifier(node)) return undefined;
  const decl = node.getSymbol()?.getDeclarations()[0];
  if (!Node.isImportSpecifier(decl)) return undefined;
  return { name: decl.getName(), source: decl.getImportDeclaration().getModuleSpecifierValue() };
}

export function isImported(node: Node | undefined, name: string, source: string): boolean {
  const imported = importOf(node);
  return imported?.name === name && imported.source === source;
}

function isNewOf(node: Node | undefined, className: string): boolean {
  return Node.isNewExpression(node) && node.getExpression().getText() === className;
}

export function strip(node: Node): Node {
  let current = node;
  while (
    Node.isParenthesizedExpression(current) ||
    Node.isAsExpression(current) ||
    Node.isNonNullExpression(current) ||
    Node.isTypeAssertion(current) ||
    Node.isSatisfiesExpression(current)
  ) {
    current = current.getExpression();
  }
  return current;
}

function unique(keys: string[]): string[] {
  return [...new Set(keys)];
}

// ---------------------------------------------------------------------------
// RxJS
// ---------------------------------------------------------------------------

/**
 * What a `pipe(...)` operator does to the tracked stream:
 * - pass:    same values come out
 * - tap:     the callback sees the values; they pass through
 * - map:     the callback's result is the new value
 * - flatten: the callback returns an Observable, which becomes the stream
 */
export type OperatorTransition = "pass" | "tap" | "map" | "flatten";

/** Operators Tacet knows. Any other operator ends tracking: it may change the value's shape. */
export const RX_OPERATORS: ReadonlyMap<string, OperatorTransition> = new Map<string, OperatorTransition>([
  ["map", "map"],
  ["switchMap", "flatten"],
  ["mergeMap", "flatten"],
  ["concatMap", "flatten"],
  ["exhaustMap", "flatten"],
  ["tap", "tap"],
  ...[
    "filter", "take", "first", "takeUntil", "catchError", "finalize", "shareReplay", "share",
    "distinctUntilChanged", "debounceTime", "delay", "retry", "startWith",
  ].map((name): [string, OperatorTransition] => [name, "pass"]),
]);

/** Functions that turn an Observable into a Promise of its value. */
export const RX_TO_PROMISE = new Set(["firstValueFrom", "lastValueFrom"]);

/** Name an identifier was imported under from `rxjs` or `rxjs/operators` (`map` for `import { map as m }`). */
export function rxjsImportName(node: Node): string | undefined {
  const imported = importOf(node);
  return imported && (imported.source === "rxjs" || imported.source.startsWith("rxjs/")) ? imported.name : undefined;
}

// ---------------------------------------------------------------------------
// Components, modules and inputs
// ---------------------------------------------------------------------------

const CORE_MODULE = "@angular/core";

/** Generated template code reads an `async` pipe through this helper; the analyzer unwraps the Observable. */
export const ANGULAR_ASYNC = "__tacetAsync";

/** Any other pipe: the value passes through, its arguments are still reads. */
export const ANGULAR_PIPE = "__tacetPipe";

/** The component instance in generated template code: `rows` in a template is `__ctx.rows`. */
export const TEMPLATE_CTX = "__ctx";

/** The object literal of `@Component({...})` / `@NgModule({...})` on a class, imported from `@angular/core`. */
export function decoratorMetadata(cls: ClassDeclaration, decorator: "Component" | "NgModule"): ObjectLiteralExpression | undefined {
  for (const d of cls.getDecorators()) {
    if (d.getName() !== decorator || !isImported(d.getNameNode(), decorator, CORE_MODULE)) continue;
    const arg = d.getArguments()[0];
    return Node.isObjectLiteralExpression(arg) ? arg : undefined;
  }
  return undefined;
}

const componentClasses = new WeakMap<ClassDeclaration, boolean>();

/** A class decorated with `@Component` from `@angular/core`. */
export function isAngularComponent(cls: ClassDeclaration): boolean {
  let known = componentClasses.get(cls);
  if (known === undefined) {
    known = cls.getDecorators().some((d) => d.getName() === "Component" && isImported(d.getNameNode(), "Component", CORE_MODULE));
    componentClasses.set(cls, known);
  }
  return known;
}

/** Elements of `imports: [...]` in a class's `@NgModule`. */
export function ngModuleImports(cls: ClassDeclaration): Node[] {
  const imports = decoratorMetadata(cls, "NgModule")?.getProperty("imports");
  const value = Node.isPropertyAssignment(imports) ? imports.getInitializer() : undefined;
  return value && Node.isArrayLiteralExpression(strip(value)) ? (strip(value) as import("ts-morph").ArrayLiteralExpression).getElements() : [];
}

/**
 * The members a parent template binds with `[name]="expr"`, by input name: `@Input() job`, `@Input('alias') job`,
 * an `@Input()` setter, `inputs: ['job', 'x: alias']`, and inputs inherited from a base class. A property is
 * bound directly; a setter's value is the setter's parameter.
 */
export function angularInputTargets(cls: ClassDeclaration): Map<string, Node> {
  const targets = new Map<string, Node>();
  const metadata = decoratorMetadata(cls, "Component")?.getProperty("inputs");
  const list = Node.isPropertyAssignment(metadata) ? metadata.getInitializer() : undefined;
  const listed = list && Node.isArrayLiteralExpression(strip(list)) ? (strip(list) as import("ts-morph").ArrayLiteralExpression).getElements() : [];

  for (const member of [...cls.getProperties(), ...cls.getSetAccessors()]) {
    const decorator = member.getDecorators().find((d) => d.getName() === "Input" && isImported(d.getNameNode(), "Input", CORE_MODULE));
    if (decorator) {
      const arg = decorator.getArguments()[0];
      const alias = Node.isStringLiteral(arg)
        ? arg.getLiteralValue()
        : Node.isObjectLiteralExpression(arg)
          ? stringProperty(arg, "alias")
          : undefined;
      targets.set(alias ?? member.getName(), member);
    }
  }
  for (const element of listed) {
    if (!Node.isStringLiteral(element)) continue;
    const [name, alias] = element.getLiteralValue().split(":").map((part) => part.trim());
    const member = cls.getProperty(name) ?? cls.getSetAccessor(name);
    if (member) targets.set(alias || name, member);
  }
  const base = cls.getBaseClass();
  if (base) for (const [name, target] of angularInputTargets(base)) if (!targets.has(name)) targets.set(name, target);
  return targets;
}

function stringProperty(object: ObjectLiteralExpression, name: string): string | undefined {
  const prop = object.getProperty(name);
  const init = Node.isPropertyAssignment(prop) ? prop.getInitializer() : undefined;
  return init && (Node.isStringLiteral(init) || Node.isNoSubstitutionTemplateLiteral(init)) ? init.getLiteralValue() : undefined;
}
