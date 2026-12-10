import { Node, SyntaxKind, ts, type CallExpression, type SourceFile } from "ts-morph";
import {
  normalizePath,
  type ApiCallResolution,
  type TacetConfig,
  type DataFlowKind,
  type RequestHelperConfig,
  type HttpMethod,
  type RequestShape,
} from "@tacet-api/core";
import { objectLiteralKeys, resolveEndpointExpression, resolveStaticString, resolveUrlQueryKeys } from "./endpoint.js";
import {
  ANGULAR_ASYNC,
  angularHttpCall,
  angularInputTargets,
  RX_OPERATORS,
  RX_TO_PROMISE,
  rxjsImportName,
  TEMPLATE_CTX,
} from "./angular.js";
import { apolloCall, type GraphqlTarget } from "./apollo.js";
import { CandidateLog, eachSource, isPlaceholder, merge, UNTRACKED, type Candidate } from "./candidates.js";
import { VUE_DEFINE_PROPS, VUE_RENDER, VUE_UNREF } from "./vue.js";
import { readsValue } from "./writes.js";

/**
 * - body:      (a sub-part of) the response body, located at `path`
 * - envelope:  an object whose `.data` is the body at `path` (axios response, useQuery/useSWR result)
 * - fetchResponse: a fetch() Response; `.json()` yields the body. Also the kind of an Angular call whose
 *                  result has no body shape to follow (`responseType: 'blob'`, `observe: 'events'`)
 * - httpResponse: an Angular `HttpResponse` (`observe: 'response'`); `.body` is the body
 * - graphqlResult: an Apollo result; `.data` is the `graphqlData`
 * - graphqlData:   an Apollo `data`; `.<responseKey>` is the body of the api call `<apiCallId>#<responseKey>`
 * - graphqlQueryRef: an `apollo.watchQuery()` handle; `.valueChanges` emits `graphqlResult`s
 */
export type ValueKind =
  | "body"
  | "envelope"
  | "fetchResponse"
  | "httpResponse"
  | "graphqlResult"
  | "graphqlData"
  | "graphqlQueryRef";

/**
 * Containers around a value, outermost first:
 * - query:    a React Query / SWR result; `.data` is the value
 * - vueQuery: a Vue Query result; `.data` is a ref to the value
 * - ref:      a Vue ref / computed; `.value` is the value
 * - observable: an RxJS stream; its emitted value is reached through subscribe / pipe / toPromise
 */
export type ValueWrapper = "query" | "vueQuery" | "ref" | "observable";

export interface TrackedValue {
  apiCallId: string;
  kind: ValueKind;
  path: string[];
  flow: DataFlowKind;
  wrappers?: ValueWrapper[];
  /**
   * With flow `ambiguous`: the other sources that reach this value, each a tracked value of the same place. Absent
   * when one of them is a value Tacet cannot follow.
   */
  alternatives?: TrackedValue[];
  /**
   * Positions in `path` of "[]" segments read through an index whose type says nothing (`any`, `unknown`, untyped
   * JavaScript). The response decides what each is: an element of an array, or a key of an object or map.
   */
  untypedIndexes?: number[];
}

/** The response body (or a part of it) itself, not wrapped in a query result or ref. */
export function isBody(value: TrackedValue | null | undefined): value is TrackedValue {
  return value?.kind === "body" && !value.wrappers?.length;
}

export interface Endpoint {
  pattern: string | null;
  method: HttpMethod | null;
}

export interface ApiCallTarget {
  endpoint: Endpoint;
  /** baseURL of the axios instance the request goes through, when known statically. */
  baseUrl: string | null;
  request: RequestShape;
  /** The API client function a `wrapper` call goes through. */
  wrapper: FunctionLike | null;
  resolution: ApiCallResolution;
  resultKind: ValueKind;
  resultPath: string[];
  resultWrappers?: ValueWrapper[];
  flow: DataFlowKind;
  /** Index of the URL among the call's arguments; 0 when absent. */
  urlArgIndex?: number;
  /** An Apollo call: the extractor emits one api call per root field of its operation instead of `endpoint`. */
  graphql?: GraphqlTarget;
  /** Response key of the root field a wrapper returns (`data.<key>`): values of the call are bodies of `<callId>#<key>`. */
  resultKey?: string;
}

export interface RecordedAccess {
  node: Node;
  object: string;
  code: string;
  value: TrackedValue;
}

export type FunctionLike =
  | import("ts-morph").FunctionDeclaration
  | import("ts-morph").FunctionExpression
  | import("ts-morph").ArrowFunction
  | import("ts-morph").MethodDeclaration;

interface WrapperInfo {
  endpointFor(call: CallExpression): Endpoint;
  baseUrl: string | null;
  resultKind: ValueKind;
  resultPath: string[];
  resultWrappers?: ValueWrapper[];
  flow: DataFlowKind;
  graphql?: GraphqlTarget;
  resultKey?: string;
}

const AXIOS_METHODS = new Set(["get", "post", "put", "delete", "patch"]);
const AXIOS_BODY_METHODS = new Set(["post", "put", "patch"]);
const UNKNOWN_REQUEST: RequestShape = { queryKeys: null, bodyKeys: null };
const ELEMENT_CALLBACK_METHODS = new Set([
  "map", "forEach", "filter", "find", "findLast", "some", "every", "flatMap",
]);
const SAME_ARRAY_METHODS = new Set(["filter", "slice", "sort", "reverse", "toSorted", "toReversed"]);
const ELEMENT_RESULT_METHODS = new Set(["find", "findLast", "at"]);
const QUERY_HOOKS = new Set(["useQuery", "useSuspenseQuery", "useSWR", "useSWRImmutable"]);
const STATE_HOOKS = new Set(["useState", "React.useState"]);
const VUE_REF_FUNCTIONS = new Set(["ref", "shallowRef", "computed", "toRef", "readonly", "shallowReadonly"]);
const VUE_UNREF_FUNCTIONS = new Set(["unref", "toValue"]);

export function isFunctionLike(node: Node): node is FunctionLike {
  return (
    Node.isFunctionDeclaration(node) ||
    Node.isFunctionExpression(node) ||
    Node.isArrowFunction(node) ||
    Node.isMethodDeclaration(node)
  );
}

/**
 * An index naming a field Tacet cannot know: a key typed as a string or a union of string literals (`row[key]`, a map
 * lookup). A number, or an index whose type says nothing (`any`, `unknown`, untyped JavaScript: `rows[index]`), is an
 * array element.
 */
function isDynamicKey(arg: Node): boolean {
  if (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg)) return false;
  const type = arg.getType();
  const members = (type.isUnion() ? type.getUnionTypes() : [type]).filter(
    (t) => (t.getFlags() & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) === 0,
  );
  return members.length > 0 && members.every((t) => (t.getFlags() & ts.TypeFlags.StringLike) !== 0);
}

/** An index whose type says nothing about it: `any`, `unknown`, or untyped JavaScript. */
function isUntyped(arg: Node): boolean {
  return (arg.getType().getFlags() & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
}

/** The receiver of the innermost dynamic-key access in a member chain (`data.lookup` for `data.lookup[key].x`). */
function dynamicKeyBase(expr: Node): Node | null {
  let base: Node | null = null;
  for (let e = unwrap(expr); Node.isPropertyAccessExpression(e) || Node.isElementAccessExpression(e); e = unwrap(e.getExpression())) {
    const arg = Node.isElementAccessExpression(e) ? e.getArgumentExpression() : undefined;
    if (arg && isDynamicKey(arg)) base = e.getExpression();
  }
  return base;
}

export function nodeLocation(node: Node): { line: number; column: number } {
  return node.getSourceFile().getLineAndColumnAtPos(node.getStart());
}

type SymbolKey = ts.Symbol;

/**
 * Tracks where API response values flow. Values are keyed by TypeScript
 * symbols (not names), so shadowing and cross-file imports resolve
 * correctly. Evaluation is deterministic: anything Tacet cannot follow is
 * either dropped or marked `derived`, never guessed.
 */
export class DataFlowAnalyzer {
  private readonly env = new Map<SymbolKey, TrackedValue>();
  private readonly propsEnv = new Map<SymbolKey, Map<string, TrackedValue>>();
  private readonly setterToState = new Map<SymbolKey, SymbolKey>();
  private readonly callTargets = new Map<Node, ApiCallTarget | null>();
  private readonly wrappers = new Map<Node, WrapperInfo | null>();
  private readonly evaluatingFunctions = new Set<Node>();
  private readonly destructuredAccesses = new Map<Node, RecordedAccess>();
  private readonly candidates = new CandidateLog();
  /**
   * Parameters of the user functions whose result is being evaluated for one call site. Inside that evaluation a
   * parameter holds what this call passed, not every value its other call sites bind.
   */
  private readonly pinned = new Set<SymbolKey>();
  /**
   * Per call site being evaluated, the other symbols its body bound, with the value each held before. They are put
   * back afterwards and never logged as sources: a local of the helper is bound by the helper's own code, with the
   * value every caller may pass.
   */
  private readonly frames: Map<SymbolKey, TrackedValue | undefined>[] = [];

  constructor(
    private readonly config: TacetConfig,
    private readonly callIdOf: (call: CallExpression) => string,
    /** Build-time env variables (`import.meta.env.X`) used to resolve axios baseURLs. */
    private readonly envVars: Record<string, string> = {},
  ) {}

  /**
   * Propagates tracked values through the given files. Run to a fixpoint so declaration order does not matter, then
   * resolve the candidate log once: bindings more than one source reaches become `ambiguous`, and a second run to the
   * fixpoint carries that to the values derived from them. With one source everywhere the second run is skipped.
   */
  propagate(files: SourceFile[], maxIterations = 2): void {
    this.runToFixpoint(files, maxIterations);
    if (this.candidates.resolve()) this.runToFixpoint(files, maxIterations);
  }

  private runToFixpoint(files: SourceFile[], maxIterations: number): void {
    let previous = "";
    for (let i = 0; i < maxIterations; i++) {
      for (const file of files) {
        file.forEachDescendant((node) => this.visitForPropagation(node));
      }
      // Stop at the fixpoint: a pass that bound nothing new would leave every later pass identical too.
      const state = this.stateFingerprint();
      if (i >= 1 && state === previous) break;
      previous = state;
    }
  }

  private stateFingerprint(): string {
    const props = [...this.propsEnv.values()].map((bag) => JSON.stringify([...bag]));
    return JSON.stringify([[...this.env.values()], props, this.setterToState.size]);
  }

  get recordedDestructuringAccesses(): RecordedAccess[] {
    return [...this.destructuredAccesses.values()];
  }

  classifyCall(call: CallExpression): ApiCallTarget | null {
    if (this.callTargets.has(call)) return this.callTargets.get(call)!;
    this.callTargets.set(call, null);
    const target = this.computeCallTarget(call);
    this.callTargets.set(call, target);
    return target;
  }

  /**
   * Value bound to the class property a member access names, whatever its receiver. `evaluate` only calls this for
   * `this.x`; a caller that knows the receiver is the owning instance (an Angular template's `__ctx`) calls it directly.
   */
  readClassProperty(access: import("ts-morph").PropertyAccessExpression): TrackedValue | null {
    const property = classPropertySymbol(access);
    return property ? this.candidates.symbolValue(property, this.env.get(property)) : null;
  }

  /**
   * `this.x` as the read sees it. A class property that more than one source reaches still holds one known value
   * right after `this.x = rhs`: when an earlier statement of a block enclosing the read (in the same function) assigns
   * it, and nothing in between may assign it again, the read sees that assignment's value.
   */
  private readThisProperty(access: import("ts-morph").PropertyAccessExpression): TrackedValue | null {
    const property = classPropertySymbol(access);
    if (!property) return null;
    const rhs = this.candidates.isAmbiguous(property) ? precedingAssignment(access, property) : null;
    const local = rhs ? this.evaluate(rhs) : null;
    return local ?? this.candidates.symbolValue(property, this.env.get(property));
  }

  /**
   * The field a member chain reads: the whole chain, or the part before the first key Tacet cannot know
   * (`data.lookup[key].x` reads `data.lookup`, so `lookup` is still checked; nothing past the key is).
   */
  evaluateRead(expr: Node): { node: Node; value: TrackedValue } | null {
    const value = this.evaluate(expr);
    if (value) return { node: expr, value };
    const base = dynamicKeyBase(expr);
    const baseValue = base ? this.evaluate(base) : null;
    return base && baseValue ? { node: base, value: baseValue } : null;
  }

  evaluate(expr: Node): TrackedValue | null {
    return this.candidates.pathValue(this.evaluateExpression(expr));
  }

  private evaluateExpression(expr: Node): TrackedValue | null {
    const e = unwrap(expr);
    if (Node.isIdentifier(e)) {
      const sym = symbolOf(e);
      if (sym && this.pinned.has(sym)) return this.env.get(sym) ?? null;
      return sym ? this.candidates.symbolValue(sym, this.env.get(sym)) : null;
    }
    if (Node.isPropertyAccessExpression(e)) {
      const base = e.getExpression();
      const props = this.propsBagOf(unwrap(base));
      if (props) return props.get(e.getName()) ?? null;
      const baseValue = this.evaluate(base);
      if (baseValue) return step(baseValue, e.getName());
      // Class state is read through `this`, or through the typed `__ctx` parameter of Angular template code.
      if (Node.isThisExpression(unwrap(base))) return this.readThisProperty(e);
      return isTemplateContext(base) ? this.readClassProperty(e) : null;
    }
    if (Node.isElementAccessExpression(e)) {
      const base = this.evaluate(e.getExpression());
      if (!base) return null;
      const arg = e.getArgumentExpression();
      if (arg && (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg))) {
        return step(base, arg.getLiteralValue());
      }
      // `rows[i]` is an element; `row[key]` or a map lookup names a field Tacet cannot know, so tracking ends.
      if (!arg || isDynamicKey(arg)) return null;
      const element = step(base, "[]");
      return element && isUntyped(arg)
        ? eachSource(element, (v) => ({ ...v, untypedIndexes: [...(v.untypedIndexes ?? []), v.path.length - 1] }))
        : element;
    }
    if (Node.isCallExpression(e)) return this.evaluateCall(e);
    if (Node.isConditionalExpression(e)) return merge(this.candidatesOf([e.getWhenTrue(), e.getWhenFalse()]));
    if (Node.isBinaryExpression(e)) {
      const op = e.getOperatorToken().getKind();
      // `a && a.b` yields its right operand; `a ?? b` / `a || b` yield the left one unless it is missing.
      if (op === SyntaxKind.AmpersandAmpersandToken) {
        return this.evaluate(e.getRight()) ?? this.evaluate(e.getLeft());
      }
      if (op === SyntaxKind.QuestionQuestionToken || op === SyntaxKind.BarBarToken) {
        return this.evaluate(e.getLeft()) ?? this.evaluate(e.getRight());
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Propagation
  // -------------------------------------------------------------------------

  private visitForPropagation(node: Node): void {
    if (Node.isVariableDeclaration(node)) {
      this.bindDeclaration(node);
    } else if (
      Node.isBinaryExpression(node) &&
      node.getOperatorToken().getKind() === SyntaxKind.EqualsToken &&
      Node.isIdentifier(node.getLeft())
    ) {
      const value = this.evaluate(node.getRight());
      const sym = symbolOf(node.getLeft());
      if (value && sym) this.bind(sym, value, node);
    } else if (
      Node.isBinaryExpression(node) &&
      node.getOperatorToken().getKind() === SyntaxKind.EqualsToken &&
      Node.isPropertyAccessExpression(node.getLeft())
    ) {
      const left = node.getLeft() as import("ts-morph").PropertyAccessExpression;
      const property = Node.isThisExpression(unwrap(left.getExpression())) ? classPropertySymbol(left) : undefined;
      if (property) {
        // Angular: `this.rows = res.items` carries the value to every read of `this.rows`. Other receivers (`p.x = v`
        // on a shared model class) would link every instance in the app, so they bind nothing.
        this.bindExpression(property, node.getRight(), node);
        return;
      }
      // `group.padList = other.rows`: reads under `padList` may see the other value.
      const receiver = this.evaluate(left.getExpression());
      const written = isBody(receiver) ? this.evaluate(left) : null;
      if (written) {
        // `data.items = data.items.map(...)` keeps the value's source: what it writes is computed from what was there.
        const fromItself = readsValue(node.getRight(), written, (e) => this.evaluate(e));
        this.candidates.write(node, written, this.evaluate(node.getRight()), node.getRight(), fromItself);
      }
      // Vue: `items.value = res.data` makes `items` a ref to the response.
      const target = unwrap(left.getExpression());
      const value = left.getName() === "value" && Node.isIdentifier(target) ? this.evaluate(node.getRight()) : null;
      const sym = value ? symbolOf(target) : undefined;
      if (value && sym) this.bind(sym, wrap(value, "ref"), node);
    } else if (Node.isPropertyDeclaration(node)) {
      // `jobs$ = this.service.getJobs();`
      const init = node.getInitializer();
      const sym = init ? symbolOf(node) : undefined;
      if (init && sym) this.bindExpression(sym, init, node);
    } else if (Node.isCallExpression(node)) {
      this.evaluate(node);
    } else if (Node.isJsxAttribute(node)) {
      this.bindJsxProp(node);
    } else if (Node.isForOfStatement(node)) {
      const init = node.getInitializer();
      const value = step(this.evaluate(node.getExpression()), "[]");
      if (value && Node.isVariableDeclarationList(init)) {
        for (const decl of init.getDeclarations()) {
          this.bindTarget(decl.getNameNode(), value, node.getExpression().getText(), decl, node);
        }
      }
    }
  }

  private bindDeclaration(decl: import("ts-morph").VariableDeclaration): void {
    const init = decl.getInitializer();
    if (!init) return;
    const nameNode = decl.getNameNode();
    const unwrapped = unwrap(init);
    if (
      Node.isArrayBindingPattern(nameNode) &&
      Node.isCallExpression(unwrapped) &&
      STATE_HOOKS.has(unwrapped.getExpression().getText())
    ) {
      const [state, setter] = nameNode.getElements();
      if (Node.isBindingElement(state) && Node.isBindingElement(setter)) {
        const stateSym = symbolOf(state.getNameNode());
        const setterSym = symbolOf(setter.getNameNode());
        if (stateSym && setterSym) this.setterToState.set(setterSym, stateSym);
      }
      return;
    }
    const value = this.evaluate(init);
    if (value) this.bindTarget(nameNode, value, init.getText(), decl, decl);
  }

  /** Binds `symbol` to `value` and logs it as one of the symbol's sources, bound at `site` (null: not a new source). */
  private bind(symbol: SymbolKey, value: TrackedValue, site: Node | null): void {
    const frame = this.frames.at(-1);
    if (frame && !this.pinned.has(symbol)) {
      if (!frame.has(symbol)) frame.set(symbol, this.env.get(symbol));
      this.env.set(symbol, value);
      return;
    }
    this.env.set(symbol, value);
    if (site) this.candidates.bind(symbol, site, value);
  }

  /**
   * `site` binds `symbol` to `expr`: its value, or an untracked source unless it holds no data (`this.rows = []`) or is
   * computed from the property itself (`this.rows = this.rows.map(...)`), which keeps the sources it already has.
   */
  private bindExpression(symbol: SymbolKey, expr: Node, site: Node): void {
    const value = this.evaluate(expr);
    if (value) this.bind(symbol, value, site);
    else if (!isPlaceholder(expr) && !readsClassProperty(expr, symbol)) this.candidates.bind(symbol, site, UNTRACKED);
  }

  /** `site` binds the names in `nameNode` to `expr`, which Tacet cannot follow. */
  private bindUntracked(nameNode: Node, expr: Node, site: Node): void {
    if (isPlaceholder(expr)) return;
    for (const id of boundIdentifiers(nameNode)) {
      const sym = symbolOf(id);
      if (sym) this.candidates.bind(sym, site, UNTRACKED);
    }
  }

  /** The sources the alternatives of an expression (`c ? a : b`) yield; one that holds no data is none. */
  private candidatesOf(alternatives: Node[]): Candidate[] {
    return alternatives.flatMap((alt): Candidate[] => {
      const value = this.evaluate(alt);
      return value ? [value] : isPlaceholder(alt) ? [] : [UNTRACKED];
    });
  }

  /**
   * Binds a name or destructuring pattern to a value, recording destructured field reads as accesses. `origin` is the
   * binding site the candidate log keys the value by (a call site for a parameter); null binds without logging.
   */
  private bindTarget(nameNode: Node, value: TrackedValue, objectText: string, site: Node, origin: Node | null): void {
    if (Node.isIdentifier(nameNode)) {
      const sym = symbolOf(nameNode);
      if (sym) this.bind(sym, value, origin);
      return;
    }
    if (Node.isObjectBindingPattern(nameNode)) {
      for (const element of nameNode.getElements()) {
        if (element.getDotDotDotToken()) {
          this.bindTarget(element.getNameNode(), value, objectText, site, origin);
          continue;
        }
        const key = element.getPropertyNameNode()?.getText() ?? element.getName();
        const child = step(value, key);
        if (!child) continue;
        if (isBody(child) && child.path.length > 0 && !this.inHelperLocal(element.getNameNode())) {
          this.destructuredAccesses.set(element, {
            node: element,
            object: objectText,
            code: site.getText(),
            value: child,
          });
        }
        this.bindTarget(element.getNameNode(), child, objectText, site, origin);
      }
      return;
    }
    if (Node.isArrayBindingPattern(nameNode)) {
      const child = step(value, "[]");
      if (!child) return;
      for (const element of nameNode.getElements()) {
        if (Node.isBindingElement(element)) {
          this.bindTarget(element.getNameNode(), child, objectText, site, origin);
        }
      }
    }
  }

  /** A name a helper's body binds while one call site is evaluated: its reads are recorded from the helper's own pass. */
  private inHelperLocal(nameNode: Node): boolean {
    return this.frames.length > 0 && !boundIdentifiers(nameNode).some((id) => {
      const sym = symbolOf(id);
      return sym && this.pinned.has(sym);
    });
  }

  private bindParam(fn: FunctionLike, index: number, value: TrackedValue, objectText: string, origin: Node | null): void {
    const param = fn.getParameters()[index];
    if (param) this.bindTarget(param.getNameNode(), value, objectText, param, origin);
  }

  private bindJsxProp(attr: import("ts-morph").JsxAttribute): void {
    const init = attr.getInitializer();
    if (!Node.isJsxExpression(init)) return;
    const expr = init.getExpression();
    const value = expr ? this.evaluate(expr) : null;
    if (!value || !expr) return;

    const opening = attr.getParent().getParent();
    if (!Node.isJsxOpeningElement(opening) && !Node.isJsxSelfClosingElement(opening)) return;
    const component = resolveFunctionNode(opening.getTagNameNode());
    const propsParam = component?.getParameters()[0];
    if (!propsParam) return;
    this.bindProp(propsParam.getNameNode(), attr.getNameNode().getText(), value, expr);
  }

  /**
   * `__tacetRender(Comp, { user: ... })` from a Vue template: binds the values to Comp's `defineProps()`.
   * From an Angular template, Comp is a component class and the values go to its `@Input()` members.
   */
  private bindVueComponentProps(args: Node[]): void {
    const [componentExpr, propsExpr] = args;
    if (!componentExpr || !Node.isObjectLiteralExpression(propsExpr)) return;
    const decl = targetSymbol(componentExpr)?.getDeclarations()[0];
    if (Node.isClassDeclaration(decl)) return this.bindAngularInputs(decl, propsExpr);
    const propsTarget = decl ? vuePropsDeclaration(decl.getSourceFile()) : undefined;
    if (!propsTarget) return;
    for (const prop of propsExpr.getProperties()) {
      if (!Node.isPropertyAssignment(prop)) continue;
      const init = prop.getInitializer();
      const value = init ? this.evaluate(init) : null;
      const nameNode = prop.getNameNode();
      const name = Node.isStringLiteral(nameNode) ? nameNode.getLiteralValue() : nameNode.getText();
      if (value && init) this.bindProp(propsTarget, name, value, init);
    }
  }

  /** A parent template binding `[job]="row"`: the value goes to the child's `@Input() job` property, or its setter's parameter. */
  private bindAngularInputs(component: import("ts-morph").ClassDeclaration, props: import("ts-morph").ObjectLiteralExpression): void {
    const inputs = angularInputTargets(component);
    for (const prop of props.getProperties()) {
      if (!Node.isPropertyAssignment(prop)) continue;
      const target = inputs.get(propertyKey(prop.getNameNode()));
      const init = prop.getInitializer();
      if (!target || !init) continue;
      const param = Node.isSetAccessorDeclaration(target) ? target.getParameters()[0] : undefined;
      if (param) {
        const value = this.evaluate(init);
        if (value) this.bindTarget(param.getNameNode(), value, init.getText(), param, prop);
        else this.bindUntracked(param.getNameNode(), init, prop);
      } else {
        const sym = Node.isSetAccessorDeclaration(target) ? undefined : symbolOf(target);
        if (sym) this.bindExpression(sym, init, prop);
      }
    }
  }

  /** Props bound to a component's props object, also through a plain alias (`const p = props`). */
  private propsBagOf(node: Node, depth = 0): Map<string, TrackedValue> | undefined {
    if (!Node.isIdentifier(node) || depth > 5) return undefined;
    const sym = symbolOf(node);
    if (!sym) return undefined;
    const bag = this.propsEnv.get(sym);
    if (bag) return bag;
    const decl = node.getSymbol()?.getDeclarations()[0];
    const init = Node.isVariableDeclaration(decl) ? decl.getInitializer() : undefined;
    return init ? this.propsBagOf(unwrap(init), depth + 1) : undefined;
  }

  /** Binds one prop value to a component's props: a destructuring pattern or a props object. */
  private bindProp(propsName: Node, propName: string, value: TrackedValue, expr: Node): void {
    if (Node.isObjectBindingPattern(propsName)) {
      const element = propsName
        .getElements()
        .find((el) => (el.getPropertyNameNode()?.getText() ?? el.getName()) === propName);
      if (element) this.bindTarget(element.getNameNode(), value, expr.getText(), element, expr);
    } else if (Node.isIdentifier(propsName)) {
      const sym = symbolOf(propsName);
      if (!sym) return;
      const bag = this.propsEnv.get(sym) ?? new Map<string, TrackedValue>();
      bag.set(propName, value);
      this.propsEnv.set(sym, bag);
    }
  }

  // -------------------------------------------------------------------------
  // Call evaluation
  // -------------------------------------------------------------------------

  private evaluateCall(call: CallExpression): TrackedValue | null {
    const target = this.classifyCall(call);
    if (target) {
      const callId = this.callIdOf(call);
      return {
        apiCallId: target.resultKey ? `${callId}#${target.resultKey}` : callId,
        kind: target.resultKind,
        path: target.resultPath,
        flow: target.flow,
        ...(target.resultWrappers?.length ? { wrappers: target.resultWrappers } : {}),
      };
    }

    const callee = unwrap(call.getExpression());
    const args = call.getArguments();
    const calleeText = callee.getText();

    if (calleeText === VUE_UNREF) {
      const value = args[0] ? this.evaluate(args[0]) : null;
      return value ? unwrapRef(value) : null;
    }
    if (calleeText === VUE_RENDER) {
      this.bindVueComponentProps(args);
      return null;
    }
    if (calleeText === ANGULAR_ASYNC) {
      // `rows$ | async`: the template subscribes, so it sees what the Observable emits.
      const stream = args[0] ? this.evaluate(args[0]) : null;
      return stream?.wrappers?.[0] === "observable" ? unwrapObservable(stream) : null;
    }
    if (Node.isIdentifier(callee) && RX_TO_PROMISE.has(rxjsImportName(callee) ?? "")) {
      const stream = args[0] ? this.evaluate(args[0]) : null;
      return stream?.wrappers?.[0] === "observable" ? unwrapObservable(stream) : null;
    }
    if (QUERY_HOOKS.has(calleeText)) {
      return this.evaluateQueryHook(args, /vue-query$/.test(importSource(callee) ?? "") ? "vueQuery" : "query");
    }
    if (Node.isIdentifier(callee) && isVueImport(callee)) {
      const name = importedName(callee) ?? calleeText;
      if (VUE_REF_FUNCTIONS.has(name) || VUE_UNREF_FUNCTIONS.has(name)) {
        const arg = args[0];
        const value = !arg ? null : isFunctionLike(arg) ? this.evaluateFunctionResult(arg) : this.evaluate(arg);
        if (!value) return null;
        return VUE_REF_FUNCTIONS.has(name) ? wrap(value, "ref") : unwrapRef(value);
      }
    }

    if (Node.isIdentifier(callee)) {
      const sym = symbolOf(callee);
      const stateSym = sym ? this.setterToState.get(sym) : undefined;
      if (stateSym) {
        const value = args[0] ? this.evaluate(args[0]) : null;
        if (value) this.bind(stateSym, value, call);
        return null;
      }
    }

    if (Node.isPropertyAccessExpression(callee)) {
      const method = callee.getName();
      const receiver = this.evaluate(callee.getExpression());
      if (receiver) return this.evaluateMethodCall(receiver, method, args, callee);
    }

    return this.evaluateUserFunctionCall(call, args);
  }

  private evaluateMethodCall(
    receiver: TrackedValue,
    method: string,
    args: Node[],
    callee: Node,
  ): TrackedValue | null {
    if (receiver.wrappers?.[0] === "observable") return this.evaluateObservableMethod(receiver, method, args, callee);
    if (receiver.wrappers?.length) return null;
    if (receiver.kind === "fetchResponse" && method === "json") {
      return eachSource(receiver, (r) => ({ ...r, kind: "body", path: [] }));
    }
    if (method === "then") {
      const callback = args[0];
      if (callback && isFunctionLike(callback)) {
        this.bindParam(callback, 0, receiver, callee.getText(), callee);
        return this.evaluateFunctionResult(callback);
      }
      if (callback && Node.isIdentifier(callback)) {
        const sym = symbolOf(callback);
        const stateSym = sym ? this.setterToState.get(sym) : undefined;
        if (stateSym) this.bind(stateSym, receiver, callee);
      }
      return null;
    }
    if (receiver.kind !== "body") return null;

    const element = step(receiver, "[]")!;
    if (ELEMENT_CALLBACK_METHODS.has(method)) {
      const callback = args[0];
      if (callback && isFunctionLike(callback)) {
        this.bindParam(callback, 0, element, callee.getText(), callee);
      }
    }
    if (SAME_ARRAY_METHODS.has(method)) return receiver;
    if (ELEMENT_RESULT_METHODS.has(method)) return element;
    return null;
  }

  private evaluateObservableMethod(stream: TrackedValue, method: string, args: Node[], callee: Node): TrackedValue | null {
    if (method === "toPromise") return unwrapObservable(stream);
    if (method === "pipe") {
      let current: TrackedValue | null = stream;
      for (const operator of args) {
        current = current && this.applyOperator(current, operator);
      }
      return current;
    }
    if (method === "subscribe") {
      const observer = args[0];
      const next = observer && Node.isObjectLiteralExpression(observer) ? observer.getProperty("next") : observer;
      const callback = Node.isPropertyAssignment(next) ? callbackOf(next.getInitializer()) : callbackOf(next);
      if (callback) this.bindParam(callback, 0, unwrapObservable(stream), callee.getText(), callee);
    }
    return null;
  }

  /** One `pipe(...)` argument applied to the stream. Null (tracking ends) for an operator not in `RX_OPERATORS`. */
  private applyOperator(stream: TrackedValue, operator: Node): TrackedValue | null {
    const call = unwrap(operator);
    if (!Node.isCallExpression(call)) return null;
    const name = rxjsImportName(unwrap(call.getExpression()));
    const transition = name ? RX_OPERATORS.get(name) : undefined;
    if (!transition) return null;
    if (transition === "pass") return stream;

    const callback = callbackOf(call.getArguments()[0]);
    if (!callback) return transition === "tap" ? stream : null;
    this.bindParam(callback, 0, unwrapObservable(stream), call.getText(), call);
    if (transition === "tap") return stream;
    const result = this.evaluateFunctionResult(callback);
    if (transition === "map") return result ? wrap(result, "observable") : null;
    return result?.wrappers?.[0] === "observable" ? result : null;
  }

  /** Follows a tracked argument into a function defined in the project; falls back to a `derived` value. */
  private evaluateUserFunctionCall(call: CallExpression, args: Node[]): TrackedValue | null {
    const trackedArgs = args.map((arg) => this.evaluate(arg));
    const fn = resolveFunctionNode(call.getExpression());
    // A recursive call (`walk(node.children[i])`) passes on a value derived from the parameter, not a new source.
    const site = fn && !call.getFirstAncestor((n) => n === fn) ? call : null;
    if (fn && site) this.logUntrackedArguments(fn, site, args, trackedArgs);
    const firstTracked = trackedArgs.find(isBody);
    if (!firstTracked) return null;

    if (fn) {
      // Evaluate the result for this call's arguments, then restore earlier bindings: a helper called with
      // many values (`toRecord(a)`, `toRecord(b)`) or recursively (`walk(node.children[i])`) keeps the
      // binding its body reads are recorded with, instead of the last (or an ever longer) one.
      // While doing so the parameters are pinned to this call's arguments: a parameter no argument of this call fills
      // holds nothing, rather than another call site's value.
      const previous = fn.getParameters().flatMap((p) => boundIdentifiers(p.getNameNode())).flatMap((id) => {
        const sym = symbolOf(id);
        return sym ? [{ sym, value: this.env.get(sym), wasPinned: this.pinned.has(sym) }] : [];
      });
      for (const { sym } of previous) {
        this.env.delete(sym);
        this.pinned.add(sym);
      }
      trackedArgs.forEach((value, i) => {
        if (value) this.bindParam(fn, i, value, args[i].getText(), site);
      });
      const locals = new Map<SymbolKey, TrackedValue | undefined>();
      this.frames.push(locals);
      const result = this.evaluateFunctionResult(fn);
      this.frames.pop();
      for (const [sym, value] of locals) {
        if (value) this.env.set(sym, value);
        else this.env.delete(sym);
      }
      for (const { sym, value, wasPinned } of previous) {
        if (!wasPinned) this.pinned.delete(sym);
        if (value) this.env.set(sym, value);
      }
      if (result) return result;
    }
    // Unknown transformation: assume it keeps the shape of its argument.
    const { alternatives: _, ...derived } = firstTracked;
    return { ...derived, flow: "derived" };
  }

  /** Parameters this call passes a value Tacet cannot follow: each is another source of the parameter. */
  private logUntrackedArguments(fn: FunctionLike, call: CallExpression, args: Node[], trackedArgs: (TrackedValue | null)[]): void {
    const spreadAt = args.findIndex((a) => Node.isSpreadElement(a));
    fn.getParameters().forEach((param, i) => {
      if (param.isRestParameter() || (spreadAt >= 0 && i >= spreadAt) || trackedArgs[i]) return;
      // An omitted argument is `undefined`, which holds no data, unless a default value stands in for it.
      const arg = args[i] ?? param.getInitializer();
      if (arg && !(args[i] === undefined && this.evaluate(arg))) this.bindUntracked(param.getNameNode(), arg, call);
    });
  }

  private evaluateQueryHook(args: Node[], wrapper: "query" | "vueQuery"): TrackedValue | null {
    for (const arg of args) {
      let fn: Node | undefined = arg;
      if (Node.isObjectLiteralExpression(arg)) {
        const queryFn = arg.getProperty("queryFn");
        fn = Node.isPropertyAssignment(queryFn) ? queryFn.getInitializer() : undefined;
      }
      if (fn && isFunctionLike(fn)) {
        const result = this.evaluateFunctionResult(fn);
        if (result) return wrap(result, wrapper);
      }
    }
    return null;
  }

  private evaluateFunctionResult(fn: FunctionLike): TrackedValue | null {
    if (this.evaluatingFunctions.has(fn)) return null;
    this.evaluatingFunctions.add(fn);
    try {
      for (const decl of fn.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
        this.bindDeclaration(decl);
      }
      for (const expr of returnExpressions(fn)) {
        const value = this.evaluate(expr);
        if (value) return value;
      }
      return null;
    } finally {
      this.evaluatingFunctions.delete(fn);
    }
  }

  // -------------------------------------------------------------------------
  // API call classification
  // -------------------------------------------------------------------------

  private computeCallTarget(call: CallExpression): ApiCallTarget | null {
    const callee = unwrap(call.getExpression());
    const args = call.getArguments();
    const key = calleeKey(callee);

    const mapped = key ? this.config.apiClientMap?.[key] : undefined;
    if (mapped) {
      return {
        endpoint: { pattern: normalizePath(mapped.path), method: mapped.method },
        baseUrl: null,
        request: UNKNOWN_REQUEST,
        wrapper: null,
        resolution: "config",
        resultKind: "body",
        resultPath: [],
        flow: "direct",
      };
    }

    const helper = key ? this.config.requestHelpers?.[key] : undefined;
    if (helper) return this.requestHelperTarget(helper, args);

    if (Node.isPropertyAccessExpression(callee) && AXIOS_METHODS.has(callee.getName())) {
      if (isAxiosInstance(callee.getExpression())) {
        const baseUrl = axiosBaseUrl(callee.getExpression(), this.envVars);
        return {
          endpoint: {
            pattern: args[0] ? resolveEndpointExpression(args[0], baseUrl, this.envVars) : null,
            method: callee.getName().toUpperCase() as HttpMethod,
          },
          baseUrl,
          request: axiosRequest(callee.getName(), args),
          wrapper: null,
          resolution: "direct",
          resultKind: "envelope",
          resultPath: [],
          flow: "direct",
        };
      }
    }

    const http = angularHttpCall(call, this.envVars);
    if (http) {
      return {
        endpoint: {
          pattern: http.url ? resolveEndpointExpression(http.url, null, this.envVars) : null,
          method: http.method,
        },
        baseUrl: null,
        request: http.request,
        wrapper: null,
        resolution: "direct",
        resultKind: http.resultKind,
        resultPath: [],
        resultWrappers: ["observable"],
        flow: "direct",
        urlArgIndex: http.urlArgIndex,
      };
    }

    const apollo = apolloCall(call);
    if (apollo) {
      return {
        endpoint: { pattern: null, method: "POST" },
        baseUrl: null,
        request: UNKNOWN_REQUEST,
        wrapper: null,
        resolution: "direct",
        resultKind: apollo.resultKind,
        resultPath: [],
        resultWrappers: apollo.resultWrappers,
        flow: "direct",
        graphql: apollo.graphql,
      };
    }

    if (key === "fetch" || key === "window.fetch") {
      return {
        endpoint: {
          pattern: args[0] ? resolveEndpointExpression(args[0], null, this.envVars) : null,
          method: fetchMethod(args[1]),
        },
        baseUrl: null,
        request: fetchRequest(args),
        wrapper: null,
        resolution: "direct",
        resultKind: "fetchResponse",
        resultPath: [],
        flow: "direct",
      };
    }

    const fn = resolveFunctionNode(callee);
    const wrapper = fn ? this.wrapperInfo(fn) : null;
    if (wrapper) {
      return {
        endpoint: wrapper.endpointFor(call),
        baseUrl: wrapper.baseUrl,
        request: UNKNOWN_REQUEST,
        wrapper: fn,
        resolution: "wrapper",
        resultKind: wrapper.resultKind,
        resultPath: wrapper.resultPath,
        resultWrappers: wrapper.resultWrappers,
        flow: wrapper.flow,
        graphql: wrapper.graphql,
        resultKey: wrapper.resultKey,
      };
    }
    return null;
  }

  /** A call to a configured request helper: method, URL and (optionally) the instance come from its arguments. */
  private requestHelperTarget(helper: RequestHelperConfig, args: Node[]): ApiCallTarget {
    const instance = helper.instance !== undefined ? args[helper.instance] : undefined;
    const baseUrl = instance ? axiosBaseUrl(unwrap(instance), this.envVars) : null;
    const methodArg = typeof helper.method === "number" ? args[helper.method] : undefined;
    const methodText = typeof helper.method === "string" ? helper.method : methodArg ? resolveStaticString(methodArg, this.envVars) : null;
    const urlArg = args[helper.url];
    return {
      endpoint: {
        pattern: urlArg ? resolveEndpointExpression(urlArg, baseUrl, this.envVars) : null,
        method: methodText ? (methodText.toUpperCase() as HttpMethod) : null,
      },
      baseUrl,
      request: UNKNOWN_REQUEST,
      wrapper: null,
      resolution: "config",
      resultKind: "envelope",
      resultPath: [],
      flow: "direct",
    };
  }

  /** A function is an API wrapper when one of its return values is traceable to an API call. */
  private wrapperInfo(fn: FunctionLike): WrapperInfo | null {
    if (this.wrappers.has(fn)) return this.wrappers.get(fn)!;
    this.wrappers.set(fn, null);

    const result = this.evaluateFunctionResult(fn);
    const innerCall = result ? this.findInnerApiCall(fn, result.apiCallId) : undefined;
    const innerTarget = innerCall ? this.classifyCall(innerCall) : null;
    if (!result || !innerCall || !innerTarget) return null;

    const urlParamIndex = paramIndexOfUrlArg(fn, innerCall, innerTarget.urlArgIndex ?? 0);
    const innerId = this.callIdOf(innerCall);
    const info: WrapperInfo = {
      endpointFor: (call) => {
        if (innerTarget.endpoint.pattern !== null || urlParamIndex === null || innerTarget.graphql) {
          return innerTarget.endpoint;
        }
        const arg = call.getArguments()[urlParamIndex];
        return {
          pattern: arg ? resolveEndpointExpression(arg, innerTarget.baseUrl, this.envVars) : null,
          method: innerTarget.endpoint.method,
        };
      },
      baseUrl: innerTarget.baseUrl,
      resultKind: result.kind,
      resultPath: result.path,
      resultWrappers: result.wrappers,
      flow: result.flow,
      // The wrapper's own call site reports the operation's root fields; its selections belong to the inner call.
      ...(innerTarget.graphql ? { graphql: { operation: innerTarget.graphql.operation, template: null } } : {}),
      ...(result.apiCallId.startsWith(`${innerId}#`) ? { resultKey: result.apiCallId.slice(innerId.length + 1) } : {}),
    };
    this.wrappers.set(fn, info);
    return info;
  }

  private findInnerApiCall(fn: FunctionLike, apiCallId: string): CallExpression | undefined {
    return fn
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .find((c) => {
        const id = this.callIdOf(c);
        return id === apiCallId || apiCallId.startsWith(`${id}#`);
      });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function step(value: TrackedValue | null, segment: string): TrackedValue | null {
  return value && eachSource(value, (v) => stepSource(v, segment));
}

function stepSource(value: TrackedValue, segment: string): TrackedValue | null {
  const [outer, ...rest] = value.wrappers ?? [];
  if (outer) {
    const inner = { ...value, wrappers: rest };
    if (outer === "query" && segment === "data") return inner;
    if (outer === "vueQuery" && segment === "data") return { ...value, wrappers: ["ref", ...rest] };
    if (outer === "ref" && segment === "value") return inner;
    return null;
  }
  if (value.kind === "body") return { ...value, path: [...value.path, segment] };
  if (value.kind === "envelope" && segment === "data") return { ...value, kind: "body" };
  if (value.kind === "httpResponse" && segment === "body") return { ...value, kind: "body" };
  if (value.kind === "graphqlResult" && segment === "data") return { ...value, kind: "graphqlData" };
  if (value.kind === "graphqlQueryRef" && segment === "valueChanges") {
    return { ...value, kind: "graphqlResult", wrappers: ["observable"] };
  }
  if (value.kind === "graphqlData") {
    const { untypedIndexes: _, ...rest } = value;
    return { ...rest, kind: "body", apiCallId: `${value.apiCallId}#${segment}`, path: [] };
  }
  return null;
}

/** `expr` reads the class property `property` through `this`. */
function readsClassProperty(expr: Node, property: SymbolKey): boolean {
  return [expr, ...expr.getDescendants()].some(
    (n) => Node.isPropertyAccessExpression(n) && Node.isThisExpression(unwrap(n.getExpression())) && classPropertySymbol(n) === property,
  );
}

/** The names a binding name or pattern declares (`a`, `{ a, b: [c] }`). */
function boundIdentifiers(nameNode: Node): Node[] {
  if (Node.isIdentifier(nameNode)) return [nameNode];
  if (Node.isObjectBindingPattern(nameNode) || Node.isArrayBindingPattern(nameNode)) {
    return nameNode.getElements().flatMap((el) => (Node.isBindingElement(el) ? boundIdentifiers(el.getNameNode()) : []));
  }
  return [];
}

function wrap(value: TrackedValue, wrapper: ValueWrapper): TrackedValue {
  return eachSource(value, (v) => ({ ...v, wrappers: [wrapper, ...(v.wrappers ?? [])] }))!;
}

/** The value an Observable emits. */
function unwrapObservable(value: TrackedValue): TrackedValue {
  return eachSource(value, (v) => ({ ...v, wrappers: (v.wrappers ?? []).slice(1) }))!;
}

/** The `__ctx` parameter of generated template code: the component instance the template reads. */
function isTemplateContext(node: Node): boolean {
  return Node.isIdentifier(unwrap(node)) && unwrap(node).getText() === TEMPLATE_CTX;
}

function propertyKey(name: Node): string {
  return Node.isStringLiteral(name) ? name.getLiteralValue() : name.getText();
}

/** A callback argument: an inline function, or a reference to a project function / method. */
function callbackOf(node: Node | undefined): FunctionLike | null {
  if (!node) return null;
  return isFunctionLike(node) ? node : resolveFunctionNode(node);
}

/**
 * The right side of the `this.x = rhs` statement that last assigns `property` before `access` runs, in a block
 * enclosing the access within its function; null when a statement in between may assign it too (directly, inside a
 * nested branch or callback, or in a method of `this` it calls), or when there is no such statement.
 */
function precedingAssignment(access: Node, property: SymbolKey): Node | null {
  const fn = access.getFirstAncestor(isFunctionLike);
  let child: Node = access;
  for (let parent = access.getParent(); parent && parent !== fn; child = parent, parent = parent.getParent()) {
    if (!Node.isBlock(parent) && !Node.isCaseClause(parent) && !Node.isDefaultClause(parent)) continue;
    const statements: Node[] = parent.getStatements();
    for (let i = statements.indexOf(child) - 1; i >= 0; i--) {
      const statement = statements[i];
      const expr = Node.isExpressionStatement(statement) ? statement.getExpression() : undefined;
      if (expr && isAssignmentTo(expr, property)) return (expr as import("ts-morph").BinaryExpression).getRight();
      if (mayAssign(statement, property)) return null;
    }
  }
  return null;
}

function isAssignmentTo(node: Node, property: SymbolKey): boolean {
  if (!Node.isBinaryExpression(node) || node.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) return false;
  const left = unwrap(node.getLeft());
  return Node.isPropertyAccessExpression(left) && Node.isThisExpression(unwrap(left.getExpression())) && classPropertySymbol(left) === property;
}

function mayAssign(statement: Node, property: SymbolKey, depth = 0): boolean {
  return statement.getDescendants().some((node) => {
    if (isAssignmentTo(node, property)) return true;
    if (depth > 0 || !Node.isCallExpression(node)) return false;
    const callee = unwrap(node.getExpression());
    if (!Node.isPropertyAccessExpression(callee) || !Node.isThisExpression(unwrap(callee.getExpression()))) return false;
    const method = resolveFunctionNode(callee);
    return !!method && mayAssign(method, property, depth + 1);
  });
}

/** Symbol of the class property (declared field or constructor parameter property) a member access names. */
function classPropertySymbol(access: import("ts-morph").PropertyAccessExpression): SymbolKey | undefined {
  const decl = access.getNameNode().getSymbol()?.getDeclarations()[0];
  const isClassProperty = Node.isPropertyDeclaration(decl) || (Node.isParameterDeclaration(decl) && decl.isParameterProperty());
  // The declaration's own symbol: a member read through `this` or a typed `__ctx` can be a transient copy
  // (`total = 0` reached through `this` is not the symbol `__ctx.total` resolves to), so identity is by declaration.
  return isClassProperty ? decl.getSymbol()?.compilerSymbol : undefined;
}

function unwrapRef(value: TrackedValue): TrackedValue {
  return value.wrappers?.[0] === "ref" ? eachSource(value, (v) => ({ ...v, wrappers: (v.wrappers ?? []).slice(1) }))! : value;
}

/** Module an identifier is imported from (`import { useQuery } from "@tanstack/vue-query"`), if any. */
function importSource(node: Node): string | undefined {
  const decl = (Node.isIdentifier(node) ? node : undefined)?.getSymbol()?.getDeclarations()[0];
  return decl?.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue();
}

/** Exported name an imported identifier refers to (`ref` for `import { ref as r } from "vue"`). */
function importedName(node: Node): string | undefined {
  const decl = node.getSymbol()?.getDeclarations()[0];
  return Node.isImportSpecifier(decl) ? decl.getName() : undefined;
}

function isVueImport(node: Node): boolean {
  const source = importSource(node);
  return source === "vue" || source === "@vue/reactivity" || source === "@vue/runtime-core";
}

/** The variable a Vue component's `defineProps()` is assigned to (`const props = defineProps<...>()`). */
function vuePropsDeclaration(file: SourceFile): Node | undefined {
  for (const decl of file.getVariableDeclarations()) {
    let init: Node | undefined = decl.getInitializer();
    if (Node.isCallExpression(init) && init.getExpression().getText() === "withDefaults") init = init.getArguments()[0];
    if (Node.isCallExpression(init) && ["defineProps", VUE_DEFINE_PROPS].includes(init.getExpression().getText())) {
      return decl.getNameNode();
    }
  }
  return undefined;
}

function unwrap(node: Node): Node {
  let current = node;
  while (
    Node.isAwaitExpression(current) ||
    Node.isParenthesizedExpression(current) ||
    Node.isNonNullExpression(current) ||
    Node.isAsExpression(current) ||
    Node.isTypeAssertion(current) ||
    Node.isSatisfiesExpression(current)
  ) {
    current = current.getExpression();
  }
  return current;
}

function symbolOf(node: Node): SymbolKey | undefined {
  return node.getSymbol()?.compilerSymbol;
}

/** Symbol a callee refers to, following import aliases to the original declaration. */
function targetSymbol(node: Node): import("ts-morph").Symbol | undefined {
  const n = unwrap(node);
  const symbol = Node.isPropertyAccessExpression(n) ? n.getNameNode().getSymbol() : n.getSymbol();
  if (symbol?.isAlias()) return symbol.getAliasedSymbol() ?? symbol;
  return symbol;
}

function calleeKey(callee: Node): string | null {
  if (Node.isIdentifier(callee)) return callee.getText();
  if (Node.isPropertyAccessExpression(callee)) {
    return `${callee.getExpression().getText()}.${callee.getName()}`;
  }
  return null;
}

/**
 * True for the `axios` import itself or a variable initialized with an axios instance:
 * `axios.create(...)`, another instance, or a call to a project factory function that returns one
 * (`const api = createApiInstance({ baseURL })`).
 */
function isAxiosInstance(expr: Node, seen = new Set<Node>()): boolean {
  if (!Node.isIdentifier(expr)) return false;
  if (expr.getText() === "axios") return true;
  const decl = targetSymbol(expr)?.getDeclarations()[0];
  if (!Node.isVariableDeclaration(decl) || seen.has(decl)) return false;
  seen.add(decl);
  return createsAxiosInstance(decl.getInitializer(), seen);
}

function createsAxiosInstance(expr: Node | undefined, seen: Set<Node>): boolean {
  if (!expr) return false;
  const e = unwrap(expr);
  if (Node.isIdentifier(e)) return isAxiosInstance(e, seen);
  if (!Node.isCallExpression(e)) return false;
  if (e.getExpression().getText() === "axios.create") return true;
  const fn = calledFunction(e);
  if (!fn || seen.has(fn)) return false;
  seen.add(fn);
  return returnExpressions(fn).some((ret) => createsAxiosInstance(ret, seen));
}

/** The project function a call invokes: a named one, or an inline one called right away (IIFE). */
function calledFunction(call: CallExpression): FunctionLike | null {
  const callee = unwrap(call.getExpression());
  return isFunctionLike(callee) ? callee : resolveFunctionNode(callee);
}

/**
 * The `baseURL` an axios instance was created with: from the object literal passed to `axios.create(...)` or
 * to the factory that made it (`createApiInstance({ baseURL: API_PATH })`), or found inside the factory.
 */
function axiosBaseUrl(expr: Node, env: Record<string, string>, seen = new Set<Node>()): string | null {
  if (!Node.isIdentifier(expr) || expr.getText() === "axios") return null;
  const decl = targetSymbol(expr)?.getDeclarations()[0];
  if (!Node.isVariableDeclaration(decl) || seen.has(decl)) return null;
  seen.add(decl);
  return creationBaseUrl(decl.getInitializer(), env, seen);
}

function creationBaseUrl(expr: Node | undefined, env: Record<string, string>, seen: Set<Node>): string | null {
  if (!expr) return null;
  const e = unwrap(expr);
  if (Node.isIdentifier(e)) return axiosBaseUrl(e, env, seen);
  if (!Node.isCallExpression(e)) return null;
  for (const arg of e.getArguments()) {
    if (!Node.isObjectLiteralExpression(arg)) continue;
    const prop = arg.getProperty("baseURL");
    if (Node.isPropertyAssignment(prop)) {
      const init = prop.getInitializer();
      return init ? resolveStaticString(init, env) : null;
    }
    if (Node.isShorthandPropertyAssignment(prop)) return resolveStaticString(prop, env);
  }
  if (e.getExpression().getText() === "axios.create") return null;
  const fn = calledFunction(e);
  if (!fn || seen.has(fn)) return null;
  seen.add(fn);
  for (const ret of returnExpressions(fn)) {
    const baseUrl = creationBaseUrl(ret, env, seen);
    if (baseUrl !== null) return baseUrl;
  }
  return null;
}

/** axios.get(url, config) / axios.post(url, body, config): query keys from the URL and `config.params`. */
function axiosRequest(method: string, args: Node[]): RequestShape {
  const hasBody = AXIOS_BODY_METHODS.has(method);
  const config = args[hasBody ? 2 : 1];
  const urlKeys = args[0] ? resolveUrlQueryKeys(args[0]) : [];
  let paramKeys: string[] | null = [];
  if (config) {
    if (!Node.isObjectLiteralExpression(config)) {
      paramKeys = null;
    } else {
      const params = config.getProperty("params");
      paramKeys = params === undefined ? [] : Node.isPropertyAssignment(params) ? objectLiteralKeys(params.getInitializer()) : null;
    }
  }
  const body = args[1];
  return {
    queryKeys: urlKeys === null || paramKeys === null ? null : [...urlKeys, ...paramKeys],
    bodyKeys: !hasBody ? [] : body === undefined ? [] : objectLiteralKeys(body),
  };
}

/** fetch(url, { body: JSON.stringify({...}) }) */
function fetchRequest(args: Node[]): RequestShape {
  const queryKeys = args[0] ? resolveUrlQueryKeys(args[0]) : [];
  const options = args[1];
  if (!options) return { queryKeys, bodyKeys: [] };
  if (!Node.isObjectLiteralExpression(options)) return { queryKeys, bodyKeys: null };
  const body = options.getProperty("body");
  if (body === undefined) return { queryKeys, bodyKeys: [] };
  const init = Node.isPropertyAssignment(body) ? body.getInitializer() : undefined;
  if (Node.isCallExpression(init) && init.getExpression().getText() === "JSON.stringify") {
    return { queryKeys, bodyKeys: objectLiteralKeys(init.getArguments()[0]) };
  }
  return { queryKeys, bodyKeys: null };
}

function fetchMethod(options: Node | undefined): HttpMethod {
  if (Node.isObjectLiteralExpression(options)) {
    const prop = options.getProperty("method");
    const init = Node.isPropertyAssignment(prop) ? prop.getInitializer() : undefined;
    if (init && (Node.isStringLiteral(init) || Node.isNoSubstitutionTemplateLiteral(init))) {
      return init.getLiteralValue().toUpperCase() as HttpMethod;
    }
  }
  return "GET";
}

/** Resolves a callee / JSX tag to the function-like node it refers to, if it is defined in project source. */
export function resolveFunctionNode(callee: Node): FunctionLike | null {
  const symbol = targetSymbol(callee);
  if (!symbol) return null;

  for (const decl of symbol.getDeclarations()) {
    if (decl.getSourceFile().isDeclarationFile()) continue;
    if (Node.isFunctionDeclaration(decl) || Node.isMethodDeclaration(decl)) return decl;
    if (Node.isVariableDeclaration(decl) || Node.isPropertyAssignment(decl)) {
      const init = decl.getInitializer();
      if (!init) continue;
      if (isFunctionLike(init)) return init;
      // const UserCard = memo((props) => ...)
      if (Node.isCallExpression(init)) {
        const inner = init.getArguments()[0];
        if (inner && isFunctionLike(inner)) return inner;
      }
    }
  }
  return null;
}

function returnExpressions(fn: FunctionLike): Node[] {
  const body = fn.getBody();
  if (!body) return [];
  if (!Node.isBlock(body)) return [body];
  return fn
    .getDescendantsOfKind(SyntaxKind.ReturnStatement)
    .filter((ret) => ret.getFirstAncestor(isFunctionLike) === fn)
    .map((ret) => ret.getExpression())
    .filter((e): e is NonNullable<typeof e> => e !== undefined);
}

/** When a wrapper passes one of its own parameters as the URL (e.g. request(url)), returns that parameter index. */
function paramIndexOfUrlArg(fn: FunctionLike, innerCall: CallExpression, urlArgIndex: number): number | null {
  const urlArg = innerCall.getArguments()[urlArgIndex];
  if (!urlArg || !Node.isIdentifier(urlArg)) return null;
  const decl = urlArg.getSymbol()?.getDeclarations()[0];
  if (!decl || !Node.isParameterDeclaration(decl)) return null;
  const index = fn.getParameters().indexOf(decl);
  return index >= 0 ? index : null;
}
