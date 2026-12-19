/**
 * Tacet Intermediate Representation (IR).
 *
 * Every language extractor (TypeScript, Java, and future languages) produces
 * a Manifest built from these types. The core engine (index-store, diff,
 * impact analysis, AI verification) only ever depends on this file, never on
 * a specific extractor implementation. Adding support for a new language
 * means writing a new extractor that emits these shapes - nothing here
 * should need to change.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

// ---------------------------------------------------------------------------
// Frontend IR (Phase 1 scope)
// ---------------------------------------------------------------------------

export interface ImportInfo {
  source: string;
  /** Project file the import resolves to (tsconfig paths applied), or null for packages / unresolved. */
  resolvedFile: string | null;
  specifiers: string[];
  location: SourceLocation;
}

export interface FileInfo {
  path: string;
  imports: ImportInfo[];
  exports: string[];
}

export interface FunctionParamInfo {
  name: string;
  type: string | null;
}

export interface FunctionInfo {
  id: string;
  name: string;
  file: string;
  params: FunctionParamInfo[];
  returnType: string | null;
  calls: string[];
  location: SourceLocation;
  containingComponent: string | null;
  /** Innermost enclosing function, or null for module-level functions. */
  parentId?: string | null;
  /** Project functions this function calls (resolved through imports). */
  invokes?: string[];
  /** Project components this function renders as JSX elements. */
  renders?: string[];
}

/**
 * Where a page route was found:
 * - react-router: `<Route path element>` JSX or `{ path, element | Component }` route objects
 * - vue-router:   `{ path, component }` route objects whose component is a .vue file
 * - angular-router: `RouterModule.forRoot/forChild(routes)` arrays, with `children` and lazy `loadChildren` modules
 * - file-system:  Next.js `pages/` / `app/**\/page.tsx`, Remix / React Router `app/routes/`
 * - config:       tacet.config.json `routes`
 * - convention:   no router found; exported components in pages/, views/, screens/ directories
 */
export type RouteSource = "react-router" | "vue-router" | "angular-router" | "file-system" | "config" | "convention";

/** A page of the frontend: a route path (when known) and the component it shows. */
export interface RouteInfo {
  id: string;
  /** e.g. "/users/:id"; null when the page was recognized by convention only. */
  path: string | null;
  /** The page component's function id, when it is defined in the project. */
  componentId: string | null;
  /** Component name as written at the route, e.g. "UserPage". */
  component: string;
  source: RouteSource;
  /** Where the route is declared (the router file, or the page file for file-system routes). */
  file: string;
  location: SourceLocation;
}

/**
 * How an API call's endpoint was determined:
 * - direct:  the call itself is axios.* / fetch with a statically resolvable URL
 * - wrapper: a call to a function whose return value comes from an API call (e.g. getUser(id))
 * - config:  mapped explicitly via tacet.config.json `apiClientMap`
 */
export type ApiCallResolution = "direct" | "wrapper" | "config";

/** Statically known request keys. `null` means Tacet could not determine them (e.g. a variable was passed). */
export interface RequestShape {
  queryKeys: string[] | null;
  bodyKeys: string[] | null;
}

/**
 * - rest:    an HTTP method + path
 * - graphql: one root field of a GraphQL operation type, modelled as `POST /graphql/<query|mutation|subscription>/<field>`
 *            (the server's real URL is irrelevant, so a graphql call only ever links to a graphql endpoint)
 */
export type ApiProtocol = "rest" | "graphql";

export interface ApiCallInfo {
  id: string;
  /** Absent means "rest". */
  protocol?: ApiProtocol;
  /** Normalized path pattern, e.g. "/users/{param}". Null when not statically resolvable. */
  endpointPattern: string | null;
  method: HttpMethod | null;
  /** Raw callee expression, e.g. "axios.get" or "userApi.getUser". Preserved even when endpoint is unresolved. */
  calleeExpression: string;
  resolution: ApiCallResolution;
  /** For `wrapper` calls: the API client function being called, e.g. the id of `getUser`. */
  wrapperFunctionId: string | null;
  callerFunctionId: string | null;
  file: string;
  location: SourceLocation;
  arguments: string[];
  request: RequestShape;
  /**
   * GraphQL only: nested fields the operation selects under an alias. Code reads the response under the alias, the
   * schema knows the field name, so a code read is translated through these before it is checked against the schema.
   */
  fieldAliases?: FieldAlias[];
  returnVarType: string | null;
  code: string;
}

export interface FieldAlias {
  /** Schema field names from the response body down to the aliased field's parent ("[]" never appears). */
  path: string[];
  alias: string;
  field: string;
}

/**
 * - direct:    the accessed value is provably the API response body (or a sub-part of it)
 * - derived:   the value passed through a function Tacet could not follow (e.g. transform(user)),
 *              so the path is relative to that function's result, not the response body
 * - ambiguous: the read is attributed to this API, but another source provably reaches the same value: a parameter
 *              some call site passes something else, a class property also assigned from elsewhere, one branch of
 *              `c ? a : b`, or a response property the frontend overwrote (`group.padList = other.rows`)
 */
export type DataFlowKind = "direct" | "derived" | "ambiguous";

/**
 * - code:              a property read written in source code (strict: arrays are only crossed with "[]")
 * - graphql-selection: a field of a GraphQL selection set, which does not say where lists are
 */
export type PropertyAccessSource = "code" | "graphql-selection";

export type PropertyAccessMode = "read" | "write";

export interface PropertyAccessInfo {
  id: string;
  apiCallId: string;
  /** Absent means "code". */
  source?: PropertyAccessSource;
  /** Source text of the accessed root expression, e.g. "user". */
  object: string;
  /** Path relative to the response body, e.g. ["profile", "email"]. "[]" denotes an array element. */
  path: string[];
  flow: DataFlowKind;
  /**
   * Absent means "read". "write" is the frontend adding or changing a field of a response object itself
   * (`job.isChecked = true`, `list.push({ itemName: "etc." })`). Such a field is client-side state,
   * not part of the response: a write never reads a backend field and never produces an issue, it only explains
   * a read of the same path that the response does not have.
   */
  mode?: PropertyAccessMode;
  file: string;
  location: SourceLocation;
  containingFunctionId: string | null;
  containingComponent: string | null;
  code: string;
  /**
   * Id of the `??` / `||` chain this read is one operand of (`a.metaData ?? a.meta_data`). Such reads are
   * defensive alternatives: when another operand of the chain matches the response, this one is not an error.
   */
  fallbackGroup?: string;
  /**
   * With flow `ambiguous`: the other sources of the value read, as responses of other api calls (or other paths of
   * this one). Absent when one of them is a value Tacet cannot follow. A read none of the sources has is an error.
   */
  alternatives?: AccessSource[];
  /**
   * Positions in `path` of "[]" segments read through an index whose type says nothing (`row[i]` with `i: any`, or in
   * JavaScript). On an array it is an element; on an object or a map it is a key lookup Tacet cannot follow.
   */
  untypedIndexes?: number[];
}

export interface AccessSource {
  apiCallId: string;
  path: string[];
}

export interface FrontendManifest {
  language: "typescript";
  rootDir: string;
  generatedAt: string;
  files: FileInfo[];
  functions: FunctionInfo[];
  apiCalls: ApiCallInfo[];
  propertyAccesses: PropertyAccessInfo[];
  /** Pages (absent in manifests written before routes were extracted). */
  routes?: RouteInfo[];
}

// ---------------------------------------------------------------------------
// Backend IR (Phase 2)
// ---------------------------------------------------------------------------

/**
 * Structural description of a serialized (JSON) type. Recursive so the diff
 * engine can compare request/response shapes field by field, regardless of
 * which backend language produced them.
 */
export type TypeRef =
  /** string, number, boolean, date-like values. `name` is the source-language type, e.g. "Long". */
  | { kind: "scalar"; name: string }
  | { kind: "dto"; dtoId: string; typeArguments: TypeRef[] }
  | { kind: "enum"; enumId: string }
  | { kind: "array"; element: TypeRef }
  | { kind: "map"; value: TypeRef }
  /** A generic parameter of the enclosing DTO, e.g. `T` in `ApiResponse<T>`. */
  | { kind: "typeParameter"; name: string }
  /** A type Tacet could not resolve (e.g. from an external library). */
  | { kind: "unknown"; name: string };

export interface ParamInfo {
  name: string;
  type: TypeRef;
  required: boolean;
  source: "path" | "query" | "header";
}

export interface DtoFieldInfo {
  /** Serialized (JSON) name, after @JsonProperty etc. */
  name: string;
  type: TypeRef;
  nullable: boolean;
}

export interface DtoInfo {
  /** Fully qualified name, e.g. "com.example.user.UserResponse". */
  id: string;
  name: string;
  typeParameters: string[];
  fields: DtoFieldInfo[];
  location: SourceLocation;
}

export interface EnumInfo {
  id: string;
  name: string;
  values: string[];
  location: SourceLocation;
}

export interface EndpointInfo {
  /** `${method} ${path}`, e.g. "GET /users/{id}". */
  id: string;
  /** Absent means "rest". */
  protocol?: ApiProtocol;
  method: HttpMethod;
  /** Path as declared in the backend, e.g. "/users/{id}". */
  path: string;
  /** Source-level handler, e.g. "com.example.user.UserController#getUser". */
  handler: string;
  requestParams: ParamInfo[];
  requestBody: { type: TypeRef; required: boolean } | null;
  /** Null when the handler returns no body (void, ResponseEntity<Void>). */
  response: TypeRef | null;
  location: SourceLocation;
}

/** A request the backend sends to another service through a declarative client (@FeignClient, @HttpExchange). */
export interface ServiceCallInfo {
  /** `${handler} ${method} ${path}`. */
  id: string;
  /** The client interface, e.g. "com.example.client.UserServiceClient". */
  client: string;
  /** The client's url, or its service name when it has none, e.g. "${services.user.url}". */
  target: string | null;
  method: HttpMethod;
  /** Path as declared on the client, including the target's context path, e.g. "/api/users/{id}". */
  path: string;
  /** e.g. "com.example.client.UserServiceClient#getUser". */
  handler: string;
  /** False when no code calls a method of this name: the client method is declared but never used. */
  referenced: boolean;
  location: SourceLocation;
}

/** A Spring Cloud Gateway route declared in configuration. */
export interface GatewayRouteInfo {
  id: string | null;
  uri: string | null;
  /** Path predicate patterns, e.g. "/api/console/admin/**". */
  paths: string[];
  /** RewritePath filters (Java regex and replacement), applied in order. */
  rewrites: { regex: string; replacement: string }[];
  /** StripPrefix filter: leading segments removed. */
  stripPrefix: number;
  /** PrefixPath filter. */
  prefixPath: string | null;
  location: SourceLocation;
}

export type BackendLanguage = "java";

export interface BackendManifest {
  language: BackendLanguage;
  rootDir: string;
  generatedAt: string;
  endpoints: EndpointInfo[];
  /** DTOs reachable from endpoint requests/responses. */
  dtos: DtoInfo[];
  enums: EnumInfo[];
  /** Requests to other services (absent in manifests from older extractors). */
  serviceCalls?: ServiceCallInfo[];
  /** Gateway routes found in the backend's configuration. */
  gatewayRoutes?: GatewayRouteInfo[];
  /** Servlet context paths (server.servlet.context-path), e.g. ["/api"]. */
  contextPaths?: string[];
  /** Things the extractor could not analyze precisely (parse errors, unresolved constants, ...). */
  warnings: string[];
}
