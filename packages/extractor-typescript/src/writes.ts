import { Node, SyntaxKind, type ElementAccessExpression, type PropertyAccessExpression } from "ts-morph";
import { isBody, type TrackedValue } from "./analyzer.js";

/**
 * Fields the frontend adds to objects it received from the API: `job.isChecked = true`, `rows.push({ name: "etc." })`.
 * They are client-side state, not part of the response, so the contract check must not call them missing.
 */

export interface ClientWrite {
  /** Node the write is located at (its id and line come from here). */
  node: Node;
  value: TrackedValue;
  object: string;
  code: string;
}

type Evaluate = (expr: Node) => TrackedValue | null;
type MemberAccess = PropertyAccessExpression | ElementAccessExpression;

/**
 * What `x.a = v` does when `x` is a tracked response object: it adds a client field (the write), or, when `v` is
 * computed from `x.a` itself (`job.at = format(job.at)`), it rewrites a field the response must have, which is a read.
 * Null when the receiver is not a response: `this.rows = res.items` stores the response, it adds no field to it.
 * Compound assignments and `++` / `--` read the field before writing it, so the extractor records them as reads.
 */
export function assignmentTo(target: MemberAccess, evaluate: Evaluate): ClientWrite | "read" | null {
  const receiver = evaluate(target.getExpression());
  const value = isBody(receiver) ? evaluate(target) : null;
  if (!isBody(value) || value.path.length === 0) return null;
  const assignment = target.getParentOrThrow();
  if (Node.isBinaryExpression(assignment) && readsValue(assignment.getRight(), value, evaluate)) return "read";
  return { node: target, value, object: memberRootText(target), code: assignment.getText() };
}

/** `expr` reads `value` (the same field of the same response) somewhere in it: `g(job.f)`, `rows.map(...)`. */
export function readsValue(expr: Node, value: TrackedValue, evaluate: Evaluate): boolean {
  const key = sourceKey(value);
  return [expr, ...expr.getDescendants()].some((n) => {
    if (!Node.isIdentifier(n) && !Node.isPropertyAccessExpression(n) && !Node.isElementAccessExpression(n)) return false;
    const read = evaluate(n);
    return isBody(read) && sourceKey(read) === key;
  });
}

function sourceKey(value: TrackedValue): string {
  return JSON.stringify([value.apiCallId, value.path]);
}

/**
 * `rows.push({ itemName: "etc." })`, `unshift`, `splice(i, 0, { ... })` on a tracked array: one write per literal key at
 * `[...rows, "[]", key]`.
 */
export function arrayInsertions(call: Node, evaluate: Evaluate): ClientWrite[] {
  if (!Node.isCallExpression(call)) return [];
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee)) return [];
  const method = callee.getName();
  if (method !== "push" && method !== "unshift" && method !== "splice") return [];
  const array = evaluate(callee.getExpression());
  if (!isBody(array)) return [];
  const inserted = method === "splice" ? call.getArguments().slice(2) : call.getArguments();
  const writes: ClientWrite[] = [];
  for (const arg of inserted) {
    const literal = unwrapLiteral(arg);
    if (!literal) continue;
    for (const property of literal.getProperties()) {
      const key = literalKey(property);
      if (key === null) continue;
      writes.push({
        node: property,
        value: { ...array, path: [...array.path, "[]", key] },
        object: callee.getExpression().getText(),
        code: call.getText(),
      });
    }
  }
  return writes;
}

/**
 * `{ ...item, isDisplay: true }` stored back where the tracked response object `item` was: the copy replaces it and
 * adds the literal's own keys, one write per key at `[...item, key]`. Two shapes store it back:
 * - `job = { ...job, extra }`: assigned over the value it spreads;
 * - `this.items = this.items.map((item) => ({ ...item, extra }))`: returned by a `map` callback whose result is
 *   assigned over the array it maps.
 * Any other copy (`const next = { ...job, name }`, a request body) is a new object: the response keeps its fields.
 */
export function spreadWrites(literal: Node, evaluate: Evaluate): ClientWrite[] {
  if (!Node.isObjectLiteralExpression(literal)) return [];
  const stored = storedOver(literal);
  if (!stored) return [];
  const writes: ClientWrite[] = [];
  for (const spread of literal.getProperties().filter(Node.isSpreadAssignment)) {
    const source = evaluate(spread.getExpression());
    if (!isBody(source) || !sameValue(stored.target, stored.replaced ?? spread.getExpression(), evaluate)) continue;
    for (const property of literal.getProperties()) {
      const key = literalKey(property);
      if (key === null) continue;
      writes.push({
        node: property,
        value: { ...source, path: [...source.path, key] },
        object: memberRootText(spread.getExpression()),
        code: literal.getText(),
      });
    }
  }
  return writes;
}

/**
 * Where a literal is stored: the left side of the assignment it is the right side of, or of the assignment a
 * `.map(callback)` returning it is the right side of (then `replaced` is the mapped array).
 */
function storedOver(literal: Node): { target: Node; replaced?: Node } | null {
  const value = outermost(literal);
  const target = assignedTo(value);
  if (target) return { target };
  const parent = value.getParent();
  const callback = Node.isArrowFunction(parent) && parent.getBody() === value
    ? parent
    : Node.isReturnStatement(parent)
      ? parent.getFirstAncestor((n) => Node.isFunctionExpression(n) || Node.isArrowFunction(n))
      : undefined;
  const call = callback?.getParent();
  if (!callback || !Node.isCallExpression(call) || call.getArguments()[0] !== callback) return null;
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "map") return null;
  const mapTarget = assignedTo(outermost(call));
  return mapTarget ? { target: mapTarget, replaced: callee.getExpression() } : null;
}

function outermost(node: Node): Node {
  let current = node;
  while (
    Node.isParenthesizedExpression(current.getParent()) ||
    Node.isAsExpression(current.getParent()) ||
    Node.isSatisfiesExpression(current.getParent())
  ) {
    current = current.getParentOrThrow();
  }
  return current;
}

function assignedTo(value: Node): Node | null {
  const parent = value.getParent();
  return Node.isBinaryExpression(parent) &&
    parent.getRight() === value &&
    parent.getOperatorToken().getKind() === SyntaxKind.EqualsToken
    ? parent.getLeft()
    : null;
}

/** The same place: the same expression, or two that hold the same part of the same response. */
function sameValue(a: Node, b: Node, evaluate: Evaluate): boolean {
  if (a.getText() === b.getText()) return true;
  const left = evaluate(a);
  const right = evaluate(b);
  return isBody(left) && isBody(right) && sourceKey(left) === sourceKey(right);
}

function unwrapLiteral(node: Node): import("ts-morph").ObjectLiteralExpression | null {
  let current = node;
  while (Node.isParenthesizedExpression(current) || Node.isAsExpression(current) || Node.isSatisfiesExpression(current)) {
    current = current.getExpression();
  }
  return Node.isObjectLiteralExpression(current) ? current : null;
}

function literalKey(property: Node): string | null {
  if (Node.isShorthandPropertyAssignment(property)) return property.getName();
  if (!Node.isPropertyAssignment(property)) return null;
  const name = property.getNameNode();
  if (Node.isIdentifier(name) || Node.isStringLiteral(name) || Node.isNumericLiteral(name)) {
    return Node.isIdentifier(name) ? name.getText() : name.getLiteralText();
  }
  return null;
}

function memberRootText(node: Node): string {
  let current = node;
  while (Node.isPropertyAccessExpression(current) || Node.isElementAccessExpression(current)) {
    current = current.getExpression();
  }
  return current.getText();
}
