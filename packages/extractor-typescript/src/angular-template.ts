import { readFileSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import {
  parseTemplate,
  ASTWithSource,
  Binary,
  BindingPipe,
  BindingType,
  Call,
  Chain,
  Conditional,
  EmptyExpr,
  ImplicitReceiver,
  Interpolation,
  KeyedRead,
  LiteralArray,
  LiteralMap,
  LiteralPrimitive,
  NonNullAssert,
  ParenthesizedExpression,
  ParsedEventType,
  PrefixNot,
  PropertyRead,
  SafeCall,
  SafeKeyedRead,
  SafePropertyRead,
  TemplateLiteral,
  ThisReceiver,
  TmplAstBoundAttribute,
  TmplAstBoundText,
  TmplAstComponent,
  TmplAstContent,
  TmplAstDeferredBlock,
  TmplAstElement,
  TmplAstForLoopBlock,
  TmplAstIfBlock,
  TmplAstLetDeclaration,
  TmplAstReference,
  TmplAstSwitchBlock,
  TmplAstTemplate,
  TypeofExpression,
  Unary,
  VoidExpression,
  type AST,
  type TmplAstNode,
  type TmplAstVariable,
} from "@angular/compiler";
import { Node, type ClassDeclaration, type Project, type SourceFile } from "ts-morph";
import { ANGULAR_ASYNC, ANGULAR_PIPE as PIPE, decoratorMetadata, isAngularComponent, strip, TEMPLATE_CTX as CTX } from "./angular.js";
import { VUE_RENDER } from "./vue.js";

/**
 * Angular templates as analyzable TypeScript, the way `vue.ts` does it for `.vue` files. Each component's
 * template (`templateUrl` file or inline `template`) becomes an in-memory `X.__tacet.ts` file:
 * - every bound expression sits on the line it has in the template, so reads map back by line;
 * - `rows` (an implicit read of the component) becomes `__ctx.rows`, with `__ctx` typed as the component class,
 *   so the analyzer meets the class's property symbol;
 * - `*ngFor="let row of rows"` becomes `for (const row of __ctx.rows) {`, `*ngIf="x as y"` a block declaring
 *   `const y = __ctx.x;`, `(click)="f(row, $event)"` an arrow function;
 * - `<app-job-card [job]="row">` becomes `__tacetRender(JobCardComponent, { "job": row })`, which the analyzer
 *   binds to the child's `@Input()`;
 * - pipes are dropped except `async`, which unwraps an Observable.
 */

const TEMPLATE_SUFFIX = ".__tacet.ts";

/** An Angular template turned into a TypeScript file; the report shows `displayPath`, not the generated file. */
export interface AngularTemplateSource {
  /** The file readers know the template by: the `.html` file, or the component's own `.ts` file for an inline template. */
  displayPath: string;
  componentFile: string;
  className: string;
  /** The template is its own file (`templateUrl`); false when it is inline in the component's `.ts` file. */
  separateFile: boolean;
}

interface ComponentRef {
  className: string;
  /** Absolute path of the file declaring the class. */
  file: string;
}

/**
 * Adds one generated file per component template to the project. Returns the files it created. A `templateUrl` that
 * leads outside `root` is not read.
 */
export function addAngularTemplates(
  project: Project,
  root: string,
  register: (file: SourceFile, template: AngularTemplateSource) => void,
): SourceFile[] {
  const components = angularComponents(project);
  const selectors = new Map<string, ComponentRef>();
  for (const c of components) for (const tag of c.tags) if (!selectors.has(tag)) selectors.set(tag, c.ref);

  // Generate every template before adding any file: generation resolves symbols, and each added file invalidates
  // the program, so interleaving the two rebuilt the whole program once per component.
  const generated: { virtualPath: string; text: string; template: AngularTemplateSource }[] = [];
  for (const c of components) {
    const template = loadTemplate(c, root);
    if (!template) continue;
    const virtualPath = template.separateFile ? template.path + TEMPLATE_SUFFIX : c.ref.file + TEMPLATE_SUFFIX;
    let text: string;
    try {
      text = angularTemplateToTypeScript({ ...template, host: c.ref, children: selectors, virtualPath });
    } catch {
      continue;
    }
    generated.push({
      virtualPath,
      text,
      template: {
        displayPath: template.separateFile ? template.path : c.ref.file,
        componentFile: c.ref.file,
        className: c.ref.className,
        separateFile: template.separateFile,
      },
    });
  }
  return generated.map(({ virtualPath, text, template }) => {
    const file = project.createSourceFile(virtualPath, text, { overwrite: true });
    register(file, template);
    return file;
  });
}

interface FoundComponent {
  ref: ComponentRef;
  /** Element names that select this component: `selector: 'app-a, app-b'`. */
  tags: string[];
  cls: ClassDeclaration;
}

function angularComponents(project: Project): FoundComponent[] {
  const found: FoundComponent[] = [];
  for (const file of project.getSourceFiles()) {
    if (file.isDeclarationFile() || file.getFilePath().includes("/node_modules/") || !file.getFullText().includes("@Component")) continue;
    for (const cls of file.getClasses()) {
      const name = cls.getName();
      if (!name || !isAngularComponent(cls)) continue;
      const selector = stringProperty(decoratorMetadata(cls, "Component"), "selector");
      const tags = (selector ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[A-Za-z][\w-]*$/.test(s));
      found.push({ ref: { className: name, file: file.getFilePath() }, tags, cls });
    }
  }
  return found;
}

interface LoadedTemplate {
  source: string;
  path: string;
  separateFile: boolean;
  lineCount: number;
  position(offset: number): { line: number; column: number };
}

function loadTemplate(component: FoundComponent, root: string): LoadedTemplate | null {
  const metadata = decoratorMetadata(component.cls, "Component");
  const url = stringProperty(metadata, "templateUrl") ?? requiredPath(metadata);
  if (url) {
    const path = resolve(dirname(component.ref.file), url).replace(/\\/g, "/");
    const inRoot = relative(root, path);
    if (inRoot.startsWith("..") || isAbsolute(inRoot)) return null;
    let source: string;
    try {
      source = readFileSync(path, "utf8");
    } catch {
      return null;
    }
    const lineStarts = lineStartOffsets(source);
    return {
      source,
      path,
      separateFile: true,
      lineCount: lineStarts.length,
      position: (offset) => positionIn(lineStarts, offset),
    };
  }

  const init = Node.isPropertyAssignment(metadata?.getProperty("template")) ? (metadata!.getProperty("template") as import("ts-morph").PropertyAssignment).getInitializer() : undefined;
  if (!init || !(Node.isStringLiteral(init) || Node.isNoSubstitutionTemplateLiteral(init))) return null;
  const file = init.getSourceFile();
  const start = init.getStart() + 1;
  return {
    // The raw text, so offsets in the template are offsets in the file.
    source: init.getText().slice(1, -1),
    path: component.ref.file,
    separateFile: false,
    lineCount: file.getEndLineNumber(),
    position: (offset) => {
      const { line, column } = file.getLineAndColumnAtPos(start + offset);
      return { line, column };
    },
  };
}

function stringProperty(object: import("ts-morph").ObjectLiteralExpression | undefined, name: string): string | undefined {
  const prop = object?.getProperty(name);
  const init = Node.isPropertyAssignment(prop) ? prop.getInitializer() : undefined;
  return init && (Node.isStringLiteral(init) || Node.isNoSubstitutionTemplateLiteral(init)) ? init.getLiteralValue() : undefined;
}

/** `template: require('./x.component.html')` (webpack-era projects). */
function requiredPath(metadata: import("ts-morph").ObjectLiteralExpression | undefined): string | undefined {
  const prop = metadata?.getProperty("template");
  const init = Node.isPropertyAssignment(prop) ? prop.getInitializer() : undefined;
  const call = init ? strip(init) : undefined;
  if (!Node.isCallExpression(call) || call.getExpression().getText() !== "require") return undefined;
  const [arg] = call.getArguments();
  return arg && (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg)) ? arg.getLiteralValue() : undefined;
}

function lineStartOffsets(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function positionIn(lineStarts: number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - lineStarts[low] + 1 };
}

// ---------------------------------------------------------------------------
// Template → TypeScript
// ---------------------------------------------------------------------------

interface TemplateInput extends LoadedTemplate {
  host: ComponentRef;
  children: ReadonlyMap<string, ComponentRef>;
  virtualPath: string;
}

function angularTemplateToTypeScript(input: TemplateInput): string {
  const parsed = parseTemplate(input.source, "template.html", { preserveWhitespaces: true });
  const writer = new TemplateWriter(input);
  writer.children(parsed.nodes, new Set(collectReferences(parsed.nodes)));
  return writer.text();
}

/** `#tpl` and `#f="ngForm"` anywhere in the template; they are template locals, never members of the component. */
function collectReferences(nodes: TmplAstNode[]): string[] {
  const names: string[] = [];
  const visit = (node: unknown): void => {
    if (node instanceof TmplAstReference) names.push(node.name);
    if (typeof node !== "object" || node === null) return;
    for (const key of ["references", "children", "branches", "groups", "empty", "placeholder", "loading", "error"] as const) {
      const value = (node as Record<string, unknown>)[key];
      for (const child of Array.isArray(value) ? value : value ? [value] : []) visit(child);
    }
  };
  nodes.forEach(visit);
  return names;
}

type Scope = Set<string>;

class TemplateWriter {
  private readonly lines: string[];
  private readonly imports = new Map<string, string>();
  /** Statements may not start above this line: inside a block opened on it, they would not be in scope. */
  private floor = 0;

  constructor(private readonly input: TemplateInput) {
    this.lines = Array.from({ length: input.lineCount }, () => "");
  }

  text(): string {
    const host = this.importName(this.input.host);
    const trailer = [
      ...[...this.imports].map(([key, local]) => {
        const [file, name] = key.split("\u0000");
        return `import { ${name}${local === name ? "" : ` as ${local}`} } from ${JSON.stringify(this.specifier(file))};`;
      }),
      `declare const ${CTX}: ${host};`,
      // Values, not functions: a declared function would show up as a function of the project.
      `declare const ${VUE_RENDER}: (component: any, props: any) => void;`,
      `declare const ${ANGULAR_ASYNC}: (value: any) => any;`,
      `declare const ${PIPE}: (value: any, ...args: any[]) => any;`,
    ];
    return `${this.lines.join("\n")}\n${trailer.join("\n")}\n`;
  }

  /** The name a class is imported under in the generated file. Collisions between classes of one name are renamed. */
  private importName(ref: ComponentRef): string {
    const key = `${ref.file}\u0000${ref.className}`;
    const known = this.imports.get(key);
    if (known) return known;
    const taken = new Set(this.imports.values());
    let local = ref.className;
    for (let n = 1; taken.has(local); n++) local = `${ref.className}$${n}`;
    this.imports.set(key, local);
    return local;
  }

  private specifier(file: string): string {
    const relative = posix.relative(posix.dirname(this.input.virtualPath), file).replace(/\.ts$/, "");
    return relative.startsWith(".") ? relative : `./${relative}`;
  }

  // ---- output

  private emit(offset: number, code: string): void {
    const at = this.input.position(offset);
    const line = Math.max(at.line, this.floor);
    const column = line === at.line ? at.column : 1;
    const index = Math.min(line, this.lines.length) - 1;
    const text = code.replace(/\s*\r?\n\s*/g, " ");
    const current = this.lines[index];
    if (current.length <= column - 1) this.lines[index] = current + " ".repeat(column - 1 - current.length) + text;
    else this.lines[index] = `${current} ${text}`;
  }

  // ---- nodes

  children(nodes: TmplAstNode[], scope: Scope): void {
    const local = new Set(scope);
    for (const node of nodes) this.node(node, local);
  }

  private node(node: TmplAstNode, scope: Scope): void {
    if (node instanceof TmplAstElement) this.element(node, scope);
    else if (node instanceof TmplAstTemplate) this.template(node, scope);
    else if (node instanceof TmplAstBoundText) this.statements(node.value, scope);
    else if (node instanceof TmplAstContent || node instanceof TmplAstComponent) this.children(node.children, scope);
    else if (node instanceof TmplAstIfBlock) this.ifBlock(node, scope);
    else if (node instanceof TmplAstForLoopBlock) this.forBlock(node, scope);
    else if (node instanceof TmplAstSwitchBlock) this.switchBlock(node, scope);
    else if (node instanceof TmplAstDeferredBlock) {
      this.children(node.children, scope);
      for (const part of [node.placeholder, node.loading, node.error]) if (part) this.children(part.children, scope);
    } else if (node instanceof TmplAstLetDeclaration) {
      this.emit(node.value.sourceSpan.start, `var ${node.name} = ${this.expression(node.value, scope)};`);
      scope.add(node.name);
    }
  }

  private element(el: TmplAstElement, scope: Scope): void {
    const child = this.input.children.get(el.name);
    const props: TmplAstBoundAttribute[] = [];
    for (const input of el.inputs) {
      const isInput = input.type === BindingType.Property || input.type === BindingType.TwoWay;
      if (child && isInput && !isInterpolation(input.value)) props.push(input);
      else this.statements(input.value, scope);
    }
    for (const output of el.outputs) if (output.type !== ParsedEventType.TwoWay) this.handler(output.handler, scope);

    if (child) {
      const component = this.importName(child);
      this.emit(el.startSourceSpan.start.offset, `${VUE_RENDER}(${component}, {`);
      for (const prop of props) {
        this.emit(prop.value.sourceSpan.start, `${JSON.stringify(prop.name)}: ${this.expression(prop.value, scope)},`);
      }
      this.emit(el.startSourceSpan.end.offset, "});");
    }
    this.children(el.children, scope);
  }

  /**
   * A structural directive (`*ngFor`, `*ngIf`) or an explicit `<ng-template>`. `ngForOf` opens a loop over the
   * collection with the `let` variable as the loop variable; a variable aliasing a directive input
   * (`*ngIf="x as y"`) is a constant holding that input; any other `let-` variable is an unknown value.
   */
  private template(t: TmplAstTemplate, scope: Scope): void {
    const explicit = t.tagName === "ng-template";
    const attrs = explicit ? t.inputs : t.templateAttrs.filter((a): a is TmplAstBoundAttribute => a instanceof TmplAstBoundAttribute);
    if (explicit) for (const output of t.outputs) if (output.type !== ParsedEventType.TwoWay) this.handler(output.handler, scope);

    const inner = new Set(scope);
    for (const v of t.variables) inner.add(v.name);
    const forOf = attrs.find((a) => a.name === "ngForOf");
    const aliased = new Map<TmplAstVariable, TmplAstBoundAttribute>();
    for (const v of t.variables) {
      const source = v.value && v.value !== "$implicit" ? attrs.find((a) => a.name === v.value && a !== forOf) : undefined;
      if (source) aliased.set(v, source);
    }
    const consumed = new Set([...aliased.values(), ...(forOf ? [forOf] : [])]);
    for (const attr of attrs) if (!consumed.has(attr)) this.statements(attr.value, scope);

    const outerFloor = this.floor;
    let opened = false;
    if (forOf) {
      const item = t.variables.find((v) => !v.value || v.value === "$implicit");
      const rest = t.variables.filter((v) => v !== item).map((v) => `const ${v.name}: any = undefined;`);
      this.emit(forOf.value.sourceSpan.start, `for (const ${item?.name ?? "__tacetItem"} of ${this.expression(forOf.value, scope)}) { ${rest.join(" ")}`);
      opened = true;
    } else if (t.variables.length > 0) {
      const first = [...aliased.values()][0];
      this.emit(first ? first.value.sourceSpan.start : t.sourceSpan.start.offset, "{");
      for (const v of t.variables) {
        const source = aliased.get(v);
        const at = source ? source.value.sourceSpan.start : t.sourceSpan.start.offset;
        this.emit(at, source ? `const ${v.name} = ${this.expression(source.value, scope)};` : `const ${v.name}: any = undefined;`);
      }
      opened = true;
    }
    if (opened) this.floor = Math.max(this.floor, this.input.position(forOf ? forOf.value.sourceSpan.start : t.sourceSpan.start.offset).line);
    this.children(t.children, inner);
    this.floor = outerFloor;
    if (opened) this.emit(t.sourceSpan.end.offset, "}");
  }

  private ifBlock(block: TmplAstIfBlock, scope: Scope): void {
    for (const branch of block.branches) {
      const alias = branch.expressionAlias;
      const inner = new Set(scope);
      if (alias) inner.add(alias.name);
      if (branch.expression && alias) {
        this.emit(branch.expression.sourceSpan.start, `{ const ${alias.name} = ${this.expression(branch.expression, scope)};`);
      } else if (branch.expression) {
        this.statements(branch.expression, scope);
      }
      this.inBlock(branch.expression && alias ? branch.expression.sourceSpan.start : null, branch.sourceSpan.end.offset, () =>
        this.children(branch.children, inner),
      );
    }
  }

  private forBlock(block: TmplAstForLoopBlock, scope: Scope): void {
    const inner = new Set(scope);
    inner.add(block.item.name);
    for (const v of block.contextVariables) inner.add(v.name);
    const extra = block.contextVariables.map((v) => `const ${v.name}: any = undefined;`).join(" ");
    const at = block.expression.sourceSpan.start;
    this.emit(at, `for (const ${block.item.name} of ${this.expression(block.expression, scope)}) { ${extra}`);
    this.inBlock(at, block.mainBlockSpan.end.offset, () => {
      this.statements(block.trackBy, inner);
      this.children(block.children, inner);
    });
    if (block.empty) this.children(block.empty.children, scope);
  }

  private switchBlock(block: TmplAstSwitchBlock, scope: Scope): void {
    this.statements(block.expression, scope);
    for (const group of block.groups) {
      for (const c of group.cases) if (c.expression) this.statements(c.expression, scope);
      this.children(group.children, scope);
    }
  }

  /** Runs `body` with statements held below `openedAt`'s line, and closes the block (opened by the caller) after it. */
  private inBlock(openedAt: number | null, closeAt: number, body: () => void): void {
    const outerFloor = this.floor;
    if (openedAt !== null) this.floor = Math.max(this.floor, this.input.position(openedAt).line);
    body();
    this.floor = outerFloor;
    if (openedAt !== null) this.emit(closeAt, "}");
  }

  // ---- expressions

  /** A bound expression as a statement; an interpolation `a {{ x }} b {{ y }}` is one statement per expression. */
  private statements(value: AST, scope: Scope): void {
    const ast = value instanceof ASTWithSource ? value.ast : value;
    if (ast instanceof Interpolation) {
      for (const expression of ast.expressions) this.emit(expression.sourceSpan.start, `${this.expression(expression, scope)};`);
    } else {
      this.emit(value.sourceSpan.start, `${this.expression(value, scope)};`);
    }
  }

  /** `(click)="a = 1; save(row, $event)"` as an arrow function whose parameter is `$event`. */
  private handler(value: AST, scope: Scope): void {
    const inner = new Set(scope).add("$event");
    const ast = value instanceof ASTWithSource ? value.ast : value;
    const list = ast instanceof Chain ? ast.expressions : [ast];
    this.emit(value.sourceSpan.start, `($event: any) => { ${list.map((e) => `${this.expression(e, inner)};`).join(" ")} };`);
  }

  private expression(ast: AST, scope: Scope): string {
    return print(ast, scope);
  }
}

function isInterpolation(value: AST): boolean {
  return (value instanceof ASTWithSource ? value.ast : value) instanceof Interpolation;
}

/** TypeScript text for an Angular expression. Anything not understood becomes `undefined`, never a guess. */
function print(ast: AST, scope: Scope): string {
  const p = (e: AST): string => print(e, scope);
  const operand = (e: AST): string =>
    e instanceof Binary || e instanceof Conditional || e instanceof BindingPipe || e instanceof PrefixNot || e instanceof TypeofExpression || e instanceof VoidExpression
      ? `(${p(e)})`
      : p(e);
  const args = (list: AST[]): string => list.map(p).join(", ");

  if (ast instanceof ASTWithSource) return p(ast.ast);
  if (ast instanceof EmptyExpr) return "undefined";
  if (ast instanceof ImplicitReceiver) return CTX;
  if (ast instanceof PropertyRead) {
    if (ast.receiver instanceof ImplicitReceiver) return !(ast.receiver instanceof ThisReceiver) && scope.has(ast.name) ? ast.name : `${CTX}.${ast.name}`;
    return `${operand(ast.receiver)}.${ast.name}`;
  }
  if (ast instanceof SafePropertyRead) return `${operand(ast.receiver)}?.${ast.name}`;
  if (ast instanceof KeyedRead) return `${operand(ast.receiver)}[${p(ast.key)}]`;
  if (ast instanceof SafeKeyedRead) return `${operand(ast.receiver)}?.[${p(ast.key)}]`;
  if (ast instanceof Call) {
    const callee = ast.receiver;
    if (callee instanceof PropertyRead && callee.receiver instanceof ImplicitReceiver && callee.name === "$any") return `(${args(ast.args)})`;
    return `${operand(callee)}(${args(ast.args)})`;
  }
  if (ast instanceof SafeCall) return `${operand(ast.receiver)}?.(${args(ast.args)})`;
  if (ast instanceof BindingPipe) {
    return ast.name === "async" ? `${ANGULAR_ASYNC}(${p(ast.exp)})` : `${PIPE}(${[p(ast.exp), ...ast.args.map(p)].join(", ")})`;
  }
  if (ast instanceof LiteralPrimitive) return ast.value === undefined ? "undefined" : JSON.stringify(ast.value);
  if (ast instanceof LiteralArray) return `[${args(ast.expressions)}]`;
  if (ast instanceof LiteralMap) {
    const entries = ast.keys.map((key, i) => (key.kind === "spread" ? `...${p(ast.values[i])}` : `${JSON.stringify(key.key)}: ${p(ast.values[i])}`));
    return `{ ${entries.join(", ")} }`;
  }
  if (ast instanceof Unary) return `${ast.operator}${operand(ast.expr)}`;
  if (ast instanceof Binary) return `${operand(ast.left)} ${ast.operation} ${operand(ast.right)}`;
  if (ast instanceof PrefixNot) return `!${operand(ast.expression)}`;
  if (ast instanceof TypeofExpression) return `typeof ${operand(ast.expression)}`;
  if (ast instanceof VoidExpression) return `void ${operand(ast.expression)}`;
  if (ast instanceof NonNullAssert) return `${operand(ast.expression)}!`;
  if (ast instanceof ParenthesizedExpression) return `(${p(ast.expression)})`;
  if (ast instanceof Conditional) return `${operand(ast.condition)} ? ${operand(ast.trueExp)} : ${operand(ast.falseExp)}`;
  if (ast instanceof Chain) return ast.expressions.map(p).join(", ");
  if (ast instanceof Interpolation) return `[${args(ast.expressions)}]`;
  if (ast instanceof TemplateLiteral) return `[${args(ast.expressions)}]`;
  return "undefined";
}
