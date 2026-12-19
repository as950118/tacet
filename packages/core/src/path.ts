import type { FieldAlias } from "./ir/types.js";

export const PARAM_PLACEHOLDER = "{param}";

/**
 * Normalizes a path so frontend and backend patterns can be compared:
 * "{id}", "{id:\\d+}", ":id" and template substitutions all become "{param}",
 * query strings are dropped, and duplicate/trailing slashes are removed.
 */
export function normalizePath(path: string): string {
  const withoutQuery = path.split("?")[0];
  const normalized = withoutQuery
    .replace(/\{[^}/]*\}/g, PARAM_PLACEHOLDER)
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, PARAM_PLACEHOLDER)
    .replace(/\/{2,}/g, "/");
  const withSlash = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return withSlash.length > 1 ? withSlash.replace(/\/$/, "") : withSlash;
}

export function joinPath(base: string | undefined, path: string): string {
  if (!base) return path;
  return normalizePath(`${base}/${path}`);
}

/** Display form of a body-relative access path: ["content", "[]", "name"] -> "content[].name". */
export function formatAccessPath(path: string[]): string {
  return path.reduce((out, segment) => (segment === "[]" ? `${out}[]` : out ? `${out}.${segment}` : segment), "");
}

/**
 * `path` (a backend response path, "[]" = array element) in the form comparable to a frontend read: a GraphQL
 * selection never writes "[]", so the markers are dropped for it. Code reads compare as they are.
 */
export function pathFor(access: { source?: "code" | "graphql-selection" }, path: string[]): string[] {
  return access.source === "graphql-selection" ? path.filter((segment) => segment !== "[]") : path;
}

/**
 * A code read's path with GraphQL response keys replaced by the schema field names they alias
 * (`["[]", "repairedCount"]` with `repairedCount: repairCount` -> `["[]", "repairCount"]`), so it can be checked
 * against the schema. Aliases are looked up by the schema path above the segment, so one alias name can mean
 * different fields under different parents. A path without aliases comes back unchanged.
 */
/**
 * The path of a read in the schema's field names: a code read under a GraphQL alias is compared as the field it
 * aliases. A selection already names schema fields.
 */
export function schemaPathOf(
  access: { path: string[]; source?: "code" | "graphql-selection" },
  call: { fieldAliases?: readonly FieldAlias[] } | undefined,
): string[] {
  return access.source === "graphql-selection" ? access.path : translateAliases(access.path, call?.fieldAliases);
}

export function translateAliases(path: string[], aliases: readonly FieldAlias[] | undefined): string[] {
  if (!aliases?.length) return path;
  const schema: string[] = [];
  return path.map((segment) => {
    if (segment === "[]") return segment;
    const hit = aliases.find(
      (a) => a.alias === segment && a.path.length === schema.length && a.path.every((p, i) => p === schema[i]),
    );
    const name = hit ? hit.field : segment;
    schema.push(name);
    return name;
  });
}
