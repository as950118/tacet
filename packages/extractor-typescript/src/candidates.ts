import { Node, SyntaxKind, type ts } from "ts-morph";
import type { TrackedValue } from "./analyzer.js";

/** A source bound somewhere: a tracked value, or a value Tacet cannot follow. */
export type Candidate = TrackedValue | typeof UNTRACKED;
export const UNTRACKED = "untracked" as const;

/** What the log compares: where the value comes from and its shape, not how sure Tacet is of it. */
function sourceKey(candidate: Candidate): string {
  return candidate === UNTRACKED
    ? UNTRACKED
    : JSON.stringify([candidate.apiCallId, candidate.kind, candidate.path, candidate.wrappers ?? []]);
}

/** Beyond this many sources a value is treated as coming from anywhere: its alternatives are dropped. */
const MAX_ALTERNATIVES = 16;

/**
 * The value several candidates make: the first tracked one, `ambiguous` when another source (a different api call or
 * path, or an untracked value) can reach the same place. When every source is tracked, the others are kept as its
 * `alternatives`, so a read that none of them has is still provably wrong. Null when none is tracked.
 */
export function merge(candidates: Candidate[]): TrackedValue | null {
  const first = candidates.find((c): c is TrackedValue => c !== UNTRACKED);
  if (!first || first.flow === "derived") return first ?? null;
  // A candidate that is itself ambiguous brings its own sources; one whose sources are unknown makes all unknown.
  const sources = candidates.flatMap((c): Candidate[] =>
    c === UNTRACKED ? [c] : c.flow === "ambiguous" && !c.alternatives ? [UNTRACKED] : [withoutAlternatives(c), ...(c.alternatives ?? [])],
  );
  const distinct = new Map(sources.map((c) => [sourceKey(c), c]));
  if (distinct.size === 1) return first;
  const main = withoutAlternatives(first);
  distinct.delete(sourceKey(main));
  const others = [...distinct.values()];
  const known = !others.includes(UNTRACKED) && others.length <= MAX_ALTERNATIVES;
  return { ...main, flow: "ambiguous", ...(known ? { alternatives: others as TrackedValue[] } : {}) };
}

function withoutAlternatives(value: TrackedValue): TrackedValue {
  if (!value.alternatives) return value;
  const { alternatives: _, ...rest } = value;
  return rest;
}

/**
 * Applies a transition (a step into a field, a wrapper change) to a value and to each of its alternatives alike. When
 * an alternative cannot make the transition, which source the value has is no longer known: the alternatives go.
 */
export function eachSource(value: TrackedValue, f: (v: TrackedValue) => TrackedValue | null): TrackedValue | null {
  if (!value.alternatives) return f(value);
  const next = f(withoutAlternatives(value));
  if (!next) return null;
  const alternatives = value.alternatives.map(f);
  return alternatives.every((a): a is TrackedValue => a !== null) ? { ...next, alternatives } : withoutAlternatives(next);
}

/**
 * A value that holds no response data, bound before or instead of a real one: `null`, `undefined`, `[]`, `{}`, a
 * primitive literal, or an empty model built by the frontend (`new SummaryModel()`). `this.rows = []` then
 * `this.rows = res.items` has one source.
 */
export function isPlaceholder(expr: Node): boolean {
  let e = expr;
  while (Node.isParenthesizedExpression(e) || Node.isAsExpression(e) || Node.isNonNullExpression(e)) e = e.getExpression();
  if (Node.isArrayLiteralExpression(e)) return e.getElements().length === 0;
  if (Node.isObjectLiteralExpression(e)) return e.getProperties().length === 0;
  if (Node.isNewExpression(e)) return (e.getArguments() ?? []).length === 0;
  if (Node.isIdentifier(e)) return e.getText() === "undefined";
  if (Node.isPrefixUnaryExpression(e)) return Node.isNumericLiteral(e.getOperand());
  return (
    Node.isNullLiteral(e) ||
    Node.isStringLiteral(e) ||
    Node.isNoSubstitutionTemplateLiteral(e) ||
    Node.isNumericLiteral(e) ||
    Node.isTrueLiteral(e) ||
    Node.isFalseLiteral(e) ||
    e.getKind() === SyntaxKind.VoidExpression
  );
}

interface Overwrite {
  apiCallId: string;
  path: string[];
  /** The value written, when Tacet can follow it. */
  value: TrackedValue | null;
}

/**
 * Every source each symbol is bound to across the program (each call site of a parameter, each assignment of a class
 * property, ...) and the response properties the frontend overwrites with a value from elsewhere (`group.padList =
 * other.rows`). The env keeps one value per symbol; `resolve()`, run once propagation reaches its fixpoint, turns the
 * log into the bindings and response paths that more than one source reaches. Reads through them are `ambiguous`.
 *
 * Entries are keyed by the site that binds them, so a site re-evaluated by a later pass replaces its entry instead of
 * adding one: a value untracked in the first pass and tracked in the second is one source, not two.
 */
export class CandidateLog {
  private readonly bindings = new Map<ts.Symbol, Map<Node, Candidate>>();
  private readonly overwrites = new Map<Node, Overwrite | null>();
  /** Per ambiguous symbol, every source bound to it. */
  private ambiguousSymbols = new Map<ts.Symbol, Candidate[]>();
  private overwritten = new Map<string, Overwrite[]>();

  bind(symbol: ts.Symbol, site: Node, candidate: Candidate): void {
    (this.bindings.get(symbol) ?? this.bindings.set(symbol, new Map()).get(symbol)!).set(site, candidate);
  }

  /**
   * `site` writes `target` (a path of a tracked response) with a value that is `rhs`, from `rhsExpr`. A value computed
   * from `target` itself (`fromItself`) or of the same response is not another source.
   */
  write(site: Node, target: TrackedValue, rhs: TrackedValue | null, rhsExpr: Node, fromItself: boolean): void {
    const foreign = rhs ? rhs.apiCallId !== target.apiCallId : !fromItself && !isPlaceholder(rhsExpr);
    this.overwrites.set(site, foreign ? { apiCallId: target.apiCallId, path: target.path, value: rhs } : null);
  }

  /** Freezes what the log knows into the ambiguous sets. Returns whether anything is ambiguous. */
  resolve(): boolean {
    this.ambiguousSymbols = new Map();
    for (const [symbol, sites] of this.bindings) {
      const candidates = [...sites.values()];
      if (merge(candidates)?.flow === "ambiguous") this.ambiguousSymbols.set(symbol, candidates);
    }
    this.overwritten = new Map();
    for (const o of this.overwrites.values()) {
      if (o) (this.overwritten.get(o.apiCallId) ?? this.overwritten.set(o.apiCallId, []).get(o.apiCallId)!).push(o);
    }
    return this.ambiguousSymbols.size > 0 || this.overwritten.size > 0;
  }

  isAmbiguous(symbol: ts.Symbol): boolean {
    return this.ambiguousSymbols.has(symbol);
  }

  /** The value a symbol's binding holds, as resolved. */
  symbolValue(symbol: ts.Symbol, value: TrackedValue | undefined): TrackedValue | null {
    if (!value) return null;
    const candidates = this.ambiguousSymbols.get(symbol);
    return candidates ? merge([value, ...candidates]) : value;
  }

  /**
   * A value whose path is at or under a response property the frontend overwrote from elsewhere is ambiguous; the
   * written value, followed down the rest of the path, is its other source.
   */
  pathValue(value: TrackedValue | null): TrackedValue | null {
    if (value?.kind !== "body" || value.flow === "derived") return value;
    const hits = this.overwritten
      .get(value.apiCallId)
      ?.filter((o) => o.path.length <= value.path.length && o.path.every((s, i) => value.path[i] === s));
    if (!hits?.length) return value;
    const written = hits.map((o): Candidate => {
      const rest = value.path.slice(o.path.length);
      const moved = o.value && eachSource(o.value, (v) => (v.kind === "body" && !v.wrappers?.length ? { ...v, path: [...v.path, ...rest] } : null));
      return moved ?? UNTRACKED;
    });
    return merge([value, ...written]);
  }
}
