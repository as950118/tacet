import { Kind, parse, type DocumentNode, type FieldNode, type FragmentDefinitionNode, type SelectionSetNode } from "graphql";

/**
 * GraphQL document reading for Apollo calls. Pure: a document string in, the operation's root fields and the
 * fields selected under each out. Anything that cannot be read exactly yields null, never a guess.
 */

export type GraphqlOpType = "query" | "mutation" | "subscription";

/** A field selected under a root field, as a path of schema field names relative to the root field's body. */
export interface GraphqlSelection {
  path: string[];
  /** 1-based position in the document. For fields inherited from a fragment, the position of the `...Spread`. */
  line: number;
  column: number;
}

/** A nested field selected under an alias (`repairedCount: repairCount`): code reads it as `alias`, the schema calls it `field`. */
export interface GraphqlAlias {
  /** Schema field names from the root field's body down to the aliased field's parent. */
  path: string[];
  alias: string;
  field: string;
}

export interface GraphqlRootField {
  /** The key the field has in `data`: its alias, or its name. */
  responseKey: string;
  /** The field's name in the schema, which names the backend endpoint. */
  fieldName: string;
  /** Names of the arguments given to the field (`$var` or literal). */
  args: string[];
  /** Object and leaf fields at every depth, in document order. `__typename` is left out. */
  selections: GraphqlSelection[];
  /** Aliases of the nested fields in `selections`; the root field's own alias is `responseKey`. */
  aliases: GraphqlAlias[];
  line: number;
}

export interface GraphqlOperation {
  opType: GraphqlOpType;
  rootFields: GraphqlRootField[];
}

/**
 * Reads the single operation of `source`. `fragmentSources` hold the fragment definitions the operation
 * spreads (`...Name`) when they are written in other documents. Null when a document does not parse, holds no
 * or several operations, spreads an unknown fragment, or gives one response key to two different fields.
 */
export function parseGraphqlOperation(source: string, fragmentSources: string[] = []): GraphqlOperation | null {
  try {
    const main = parse(source, { noLocation: false });
    const operations = main.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
    if (operations.length !== 1) return null;
    const operation = operations[0];

    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const doc of [main, ...fragmentSources.map((s) => parse(s, { noLocation: false }))]) {
      collectFragments(doc, fragments);
    }

    const reader = new SelectionReader(fragments);
    const byKey = new Map<string, GraphqlRootField>();
    for (const entry of reader.fields(operation.selectionSet, null, [])) {
      const name = entry.field.name.value;
      if (name.startsWith("__")) continue;
      const responseKey = entry.field.alias?.value ?? name;
      const existing = byKey.get(responseKey);
      if (existing && existing.fieldName !== name) return null;
      const root = existing ?? {
        responseKey,
        fieldName: name,
        args: [],
        selections: [],
        aliases: [],
        line: entry.anchor?.line ?? entry.field.loc!.startToken.line,
      };
      byKey.set(responseKey, root);
      for (const arg of entry.field.arguments ?? []) {
        if (!root.args.includes(arg.name.value)) root.args.push(arg.name.value);
      }
      if (entry.field.selectionSet) reader.collect(entry.field.selectionSet, [], entry.anchor, entry.stack, root.selections, root.aliases);
    }
    return { opType: operation.operation, rootFields: [...byKey.values()] };
  } catch {
    return null;
  }
}

function collectFragments(doc: DocumentNode, into: Map<string, FragmentDefinitionNode>): void {
  for (const def of doc.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION && !into.has(def.name.value)) into.set(def.name.value, def);
  }
}

interface Anchor {
  line: number;
  column: number;
}

class SelectionReader {
  constructor(private readonly fragments: Map<string, FragmentDefinitionNode>) {}

  /** The fields of a selection set with spreads and inline fragments expanded, each with the anchor it is reported at. */
  fields(set: SelectionSetNode, anchor: Anchor | null, stack: string[]) {
    const out: { field: FieldNode; anchor: Anchor | null; stack: string[] }[] = [];
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        out.push({ field: sel, anchor, stack });
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        out.push(...this.fields(sel.selectionSet, anchor, stack));
      } else {
        const name = sel.name.value;
        const fragment = this.fragments.get(name);
        if (!fragment) throw new Error(`Unknown fragment ${name}`);
        if (stack.includes(name)) throw new Error(`Fragment cycle at ${name}`);
        const spreadAt = anchor ?? { line: sel.loc!.startToken.line, column: sel.loc!.startToken.column };
        out.push(...this.fields(fragment.selectionSet, spreadAt, [...stack, name]));
      }
    }
    return out;
  }

  collect(
    set: SelectionSetNode,
    prefix: string[],
    anchor: Anchor | null,
    stack: string[],
    into: GraphqlSelection[],
    aliases: GraphqlAlias[],
  ): void {
    for (const entry of this.fields(set, anchor, stack)) {
      const name = entry.field.name.value;
      if (name === "__typename") continue;
      const path = [...prefix, name];
      const alias = entry.field.alias?.value;
      if (alias && alias !== name && !aliases.some((a) => a.alias === alias && sameSegments(a.path, prefix))) {
        aliases.push({ path: prefix, alias, field: name });
      }
      if (!into.some((s) => sameSegments(s.path, path))) {
        const start = entry.field.loc!.startToken;
        into.push({ path, line: entry.anchor?.line ?? start.line, column: entry.anchor?.column ?? start.column });
      }
      if (entry.field.selectionSet) this.collect(entry.field.selectionSet, path, entry.anchor, entry.stack, into, aliases);
    }
  }
}

function sameSegments(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}
