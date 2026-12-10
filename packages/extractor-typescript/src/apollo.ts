import { Node, type CallExpression, type TaggedTemplateExpression } from "ts-morph";
import type { ValueKind, ValueWrapper } from "./analyzer.js";
import { isImported, strip, valueSymbol } from "./angular.js";
import { parseGraphqlOperation, type GraphqlOperation } from "./graphql.js";

/**
 * Apollo call recognition. Like the Angular HttpClient, it is syntactic: the receiver's declared type (or its
 * initializer) must be `Apollo` from `apollo-angular` or `ApolloClient` from an Apollo client package, so it
 * works without node_modules installed.
 */

const APOLLO_ANGULAR_MODULES = ["apollo-angular"];
const APOLLO_CLIENT_MODULES = ["@apollo/client", "@apollo/client/core", "apollo-client", "apollo-boost"];

/** What an Apollo call needs from the extractor to emit one ApiCallInfo per root field. */
export interface GraphqlTarget {
  /** The operation the call runs; null when its document cannot be read exactly. */
  operation: GraphqlOperation | null;
  /** The `gql` template the document is written in. Null where selections are not reported (a wrapper's call site). */
  template: Node | null;
}

export interface ApolloCall {
  graphql: GraphqlTarget;
  /** `graphqlResult` for an executed operation; `graphqlQueryRef` for `apollo.watchQuery` (its `.valueChanges` is the result). */
  resultKind: ValueKind;
  resultWrappers: ValueWrapper[];
}

type Flavor = "apollo" | "client";

/** `apollo.query({ query })`, `apollo.mutate({ mutation })`, `apollo.watchQuery({ query })`; null for any other call. */
export function apolloCall(call: CallExpression): ApolloCall | null {
  const callee = strip(call.getExpression());
  if (!Node.isPropertyAccessExpression(callee)) return null;
  const method = callee.getName();
  const option = method === "mutate" ? "mutation" : method === "query" || method === "watchQuery" ? "query" : null;
  const flavor = option ? receiverFlavor(callee.getExpression()) : null;
  if (!option || !flavor) return null;

  const expr = optionExpression(call.getArguments()[0], option);
  const tagged = expr ? gqlTemplateOf(expr) : null;
  const document = tagged ? documentOf(tagged, []) : null;
  const operation = document ? parseGraphqlOperation(document.text, [...new Set(document.fragments)]) : null;

  const queryRef = method === "watchQuery" && flavor === "apollo";
  return {
    graphql: { operation, template: operation && tagged ? tagged.getTemplate() : null },
    resultKind: queryRef ? "graphqlQueryRef" : "graphqlResult",
    // apollo-angular and ObservableQuery emit results; ApolloClient#query / #mutate return a Promise.
    resultWrappers: queryRef || (flavor === "client" && method !== "watchQuery") ? [] : ["observable"],
  };
}

/** The receiver is a property, parameter property or local typed `Apollo` / `ApolloClient` (or created by `inject` / `new`). */
function receiverFlavor(receiver: Node): Flavor | null {
  const e = strip(receiver);
  const name = Node.isPropertyAccessExpression(e) ? e.getNameNode() : Node.isIdentifier(e) ? e : undefined;
  const decl = name?.getSymbol()?.getDeclarations()[0];
  if (!Node.isPropertyDeclaration(decl) && !Node.isParameterDeclaration(decl) && !Node.isVariableDeclaration(decl)) {
    return null;
  }
  const typeNode = decl.getTypeNode();
  if (typeNode) return Node.isTypeReference(typeNode) ? flavorOfClass(typeNode.getTypeName()) : null;
  const init = decl.getInitializer();
  const created = init ? strip(init) : undefined;
  if (Node.isNewExpression(created)) return flavorOfClass(created.getExpression());
  if (Node.isCallExpression(created) && isImported(created.getExpression(), "inject", "@angular/core")) {
    return flavorOfClass(created.getArguments()[0]);
  }
  return null;
}

function flavorOfClass(node: Node | undefined): Flavor | null {
  if (APOLLO_ANGULAR_MODULES.some((source) => isImported(node, "Apollo", source))) return "apollo";
  if (APOLLO_CLIENT_MODULES.some((source) => isImported(node, "ApolloClient", source))) return "client";
  return null;
}

/** Value of `name` in an options argument: an object literal, or a variable / property holding one. */
function optionExpression(options: Node | undefined, name: string, depth = 0): Node | null {
  if (!options || depth > 5) return null;
  const e = strip(options);
  if (Node.isObjectLiteralExpression(e)) {
    const prop = e.getProperty(name);
    if (Node.isPropertyAssignment(prop)) return prop.getInitializer() ?? null;
    return Node.isShorthandPropertyAssignment(prop) ? prop.getNameNode() : null;
  }
  const init = initializerOf(e);
  return init ? optionExpression(init, name, depth + 1) : null;
}

/** Initializer of the variable, class property or object-literal property an identifier / member access names. */
function initializerOf(node: Node): Node | undefined {
  const symbol = Node.isIdentifier(node)
    ? valueSymbol(node)
    : Node.isPropertyAccessExpression(node)
      ? aliased(node.getNameNode().getSymbol())
      : undefined;
  const decl = symbol?.getDeclarations()[0];
  return Node.isVariableDeclaration(decl) || Node.isPropertyDeclaration(decl) || Node.isPropertyAssignment(decl)
    ? decl.getInitializer()
    : undefined;
}

function aliased(symbol: import("ts-morph").Symbol | undefined): import("ts-morph").Symbol | undefined {
  return symbol?.isAlias() ? symbol.getAliasedSymbol() ?? symbol : symbol;
}

/** The `gql` tagged template an expression is: written inline, or held by a const / property, also imported. */
function gqlTemplateOf(expr: Node, depth = 0): TaggedTemplateExpression | null {
  const e = strip(expr);
  if (Node.isTaggedTemplateExpression(e)) {
    const tag = e.getTag();
    return Node.isIdentifier(tag) && tag.getText() === "gql" ? e : null;
  }
  const init = depth < 6 ? initializerOf(e) : undefined;
  return init ? gqlTemplateOf(init, depth + 1) : null;
}

interface GqlText {
  /** Template text with each `${...}` blanked to spaces, so lines and columns stay those of the source. */
  text: string;
  /** Text of every `gql` template interpolated into it, directly or through others. */
  fragments: string[];
}

function documentOf(tagged: TaggedTemplateExpression, stack: Node[]): GqlText | null {
  if (stack.includes(tagged)) return null;
  const template = tagged.getTemplate();
  const body = template.getText().slice(1, -1);
  if (!Node.isTemplateExpression(template)) return { text: body, fragments: [] };

  const base = template.getStart() + 1;
  let text = body;
  const fragments: string[] = [];
  for (const span of template.getTemplateSpans()) {
    const inner = gqlTemplateOf(span.getExpression());
    const document = inner ? documentOf(inner, [...stack, tagged]) : null;
    if (!document) return null;
    fragments.push(document.text, ...document.fragments);
    const from = text.lastIndexOf("${", span.getExpression().getStart() - base);
    const to = text.indexOf("}", span.getExpression().getEnd() - base) + 1;
    text = text.slice(0, from) + text.slice(from, to).replace(/[^\n]/g, " ") + text.slice(to);
  }
  return { text, fragments };
}
