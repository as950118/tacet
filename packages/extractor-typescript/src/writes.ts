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

const COMPOUND_ASSIGNMENTS = new Set<SyntaxKind>([
  SyntaxKind.PlusEqualsToken,
  SyntaxKind.MinusEqualsToken,
  SyntaxKind.AsteriskEqualsToken,
  SyntaxKind.SlashEqualsToken,
  SyntaxKind.PercentEqualsToken,
  SyntaxKind.AsteriskAsteriskEqualsToken,
  SyntaxKind.LessThanLessThanEqualsToken,
  SyntaxKind.GreaterThanGreaterThanEqualsToken,
  SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  SyntaxKind.AmpersandEqualsToken,
  SyntaxKind.BarEqualsToken,
  SyntaxKind.CaretEqualsToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
]);

/** `x.a = v`, `x.a += v`, `x.a++`, `delete x.a`. Plain `=` is the only one that is not also a read of `x.a`. */
export function isWriteTarget(node: Node): boolean {
  const parent = node.getParent();
  if (Node.isBinaryExpression(parent) && parent.getLeft() === node) {
    const op = parent.getOperatorToken().getKind();
    return op === SyntaxKind.EqualsToken || COMPOUND_ASSIGNMENTS.has(op);
  }
  if (Node.isPrefixUnaryExpression(parent) || Node.isPostfixUnaryExpression(parent)) {
    const op = parent.getOperatorToken();
    return op === SyntaxKind.PlusPlusToken || op === SyntaxKind.MinusMinusToken;
  }
  return Node.isDeleteExpression(parent);
}

/**
 * The write `target` (the left side of an assignment, or the operand of `delete` / `++`) makes to a tracked response
 * object, or null when its receiver is not one. `this.rows = res.items` has the untracked `this` as receiver: it
 * stores the response, it does not add a field to it.
 */
export function writeThrough(target: MemberAccess, evaluate: Evaluate): ClientWrite | null {
  const receiver = evaluate(target.getExpression());
  const value = isBody(receiver) ? evaluate(target) : null;
  if (!isBody(value) || value.path.length === 0) return null;
  return { node: target, value, object: memberRootText(target), code: target.getParentOrThrow().getText() };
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
