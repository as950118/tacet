package dev.tacet.java;

import com.github.javaparser.ast.Node;
import com.github.javaparser.ast.body.MethodDeclaration;
import com.github.javaparser.ast.body.Parameter;
import com.github.javaparser.ast.body.TypeDeclaration;
import com.github.javaparser.ast.body.VariableDeclarator;
import com.github.javaparser.ast.expr.CastExpr;
import com.github.javaparser.ast.expr.EnclosedExpr;
import com.github.javaparser.ast.expr.Expression;
import com.github.javaparser.ast.expr.FieldAccessExpr;
import com.github.javaparser.ast.expr.MethodCallExpr;
import com.github.javaparser.ast.expr.NameExpr;
import com.github.javaparser.ast.expr.ObjectCreationExpr;
import com.github.javaparser.ast.expr.ThisExpr;
import com.github.javaparser.ast.nodeTypes.NodeWithAnnotations;
import com.github.javaparser.ast.type.ClassOrInterfaceType;
import com.github.javaparser.ast.type.Type;
import dev.tacet.java.model.Manifest.DtoFieldInfo;
import dev.tacet.java.model.Manifest.DtoInfo;
import dev.tacet.java.model.Manifest.EndpointInfo;
import dev.tacet.java.model.Manifest.ParamInfo;
import dev.tacet.java.model.Manifest.SourceLocation;
import dev.tacet.java.model.TypeRef;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Properties;
import java.util.Set;
import java.util.stream.Stream;
import org.xml.sax.SAXException;

/**
 * Extracts endpoints of Struts2 actions mapped in `<struts>` XML files. Struts maps an action to
 * `namespace/name` plus a configurable extension and does not restrict the HTTP method, so each action
 * yields one endpoint per extension and method (like a Spring `@RequestMapping` without `method`).
 */
final class StrutsActionExtractor {
    private static final List<String> ALL_METHODS = List.of("GET", "POST", "PUT", "DELETE", "PATCH");
    private static final String EXTENSION_KEY = "struts.action.extension";
    private static final String DEFAULT_EXTENSIONS = "action,,";
    private static final String DEFAULT_METHOD = "execute";
    private static final int MAX_PARAM_DEPTH = 3;

    /** Properties Struts' Aware interfaces inject; they are not request parameters or response data. */
    private static final Set<String> FRAMEWORK_TYPES = Set.of(
            "HttpServletRequest", "HttpServletResponse", "ServletRequest", "ServletResponse", "ServletContext",
            "HttpSession", "SessionMap", "ActionContext", "ValueStack", "Locale", "TextProvider");
    private static final Set<String> FRAMEWORK_PROPERTIES = Set.of(
            "session", "application", "request", "response", "parameters", "servletRequest", "servletResponse",
            "servletContext", "container", "texts");
    private static final Set<String> INJECTION_ANNOTATIONS = Set.of("Autowired", "Inject", "Resource");

    private final SourceIndex index;
    private final TypeModel types;
    private final BeanProperties beans;
    private final List<String> warnings;

    StrutsActionExtractor(SourceIndex index, TypeModel types, List<String> warnings) {
        this.index = index;
        this.types = types;
        this.beans = new BeanProperties(index, types);
        this.warnings = warnings;
    }

    List<EndpointInfo> extract() throws IOException {
        List<StrutsConfig> configs = new ArrayList<>();
        Optional<String> propertiesExtensions = Optional.empty();
        for (Path file : projectFiles()) {
            String name = file.getFileName().toString();
            if (name.equals("struts.properties")) {
                propertiesExtensions = readExtensionProperty(file);
            } else if (name.endsWith(".xml")) {
                readConfig(file).ifPresent(configs::add);
            }
        }
        if (configs.isEmpty()) return List.of();

        List<String> extensions = parseExtensions(extensionSetting(configs, propertiesExtensions));
        Map<String, StrutsConfig.Package> packagesByName = new LinkedHashMap<>();
        for (StrutsConfig config : configs) {
            for (StrutsConfig.Package pkg : config.packages()) packagesByName.putIfAbsent(pkg.name(), pkg);
        }
        Map<String, EndpointInfo> endpoints = new LinkedHashMap<>();
        for (StrutsConfig config : configs) {
            for (StrutsConfig.Package pkg : config.packages()) {
                if (pkg.isAbstract()) continue;
                for (StrutsConfig.Action action : pkg.actions()) {
                    for (EndpointInfo endpoint : endpoints(config, pkg, action, extensions, packagesByName)) {
                        EndpointInfo previous = endpoints.putIfAbsent(endpoint.id(), endpoint);
                        if (previous != null) {
                            warnings.add("Duplicate Struts endpoint " + endpoint.id() + " in " + previous.handler()
                                    + " and " + endpoint.handler());
                        }
                    }
                }
            }
        }
        return endpoints.values().stream()
                .sorted(Comparator.comparing(EndpointInfo::path).thenComparing(EndpointInfo::method))
                .toList();
    }

    // ---------------------------------------------------------------------
    // Configuration files
    // ---------------------------------------------------------------------

    private List<Path> projectFiles() throws IOException {
        try (Stream<Path> paths = Files.walk(index.root())) {
            return paths.filter(Files::isRegularFile).filter(p -> !index.isExcluded(p)).sorted().toList();
        }
    }

    private Optional<StrutsConfig> readConfig(Path file) throws IOException {
        byte[] content = Files.readAllBytes(file);
        if (!StrutsConfig.looksLikeStruts(content)) return Optional.empty();
        try {
            return StrutsConfig.parse(index.relative(file), content);
        } catch (SAXException e) {
            warnings.add("Failed to parse Struts config " + index.relative(file) + ": " + e.getMessage());
            return Optional.empty();
        }
    }

    private Optional<String> readExtensionProperty(Path file) throws IOException {
        Properties properties = new Properties();
        try (InputStream in = Files.newInputStream(file)) {
            properties.load(in);
        }
        return Optional.ofNullable(properties.getProperty(EXTENSION_KEY));
    }

    /** A `<constant>` in a Struts file wins over struts.properties, which wins over the Struts default. */
    private static String extensionSetting(List<StrutsConfig> configs, Optional<String> fromProperties) {
        String setting = fromProperties.orElse(DEFAULT_EXTENSIONS);
        for (StrutsConfig config : configs) {
            for (StrutsConfig.Constant constant : config.constants()) {
                if (constant.name().equals(EXTENSION_KEY)) setting = constant.value();
            }
        }
        return setting;
    }

    /** `,do,action` means bare, `.do` and `.action`; an empty entry is the extensionless URL. */
    static List<String> parseExtensions(String setting) {
        return Arrays.stream(setting.split(",", -1))
                .map(String::trim)
                .map(e -> e.startsWith(".") ? e.substring(1) : e)
                .distinct()
                .toList();
    }

    // ---------------------------------------------------------------------
    // Endpoints
    // ---------------------------------------------------------------------

    private List<EndpointInfo> endpoints(
            StrutsConfig config,
            StrutsConfig.Package pkg,
            StrutsConfig.Action action,
            List<String> extensions,
            Map<String, StrutsConfig.Package> packagesByName) {
        if (action.className() == null) {
            warnings.add("Struts action `" + action.name() + "` in " + config.file() + " has no class; skipped");
            return List.of();
        }
        if (action.className().contains("{")) {
            warnings.add("Struts action `" + action.name() + "` in " + config.file()
                    + " uses a wildcard class; skipped");
            return List.of();
        }

        String methodName = action.method() != null ? action.method() : DEFAULT_METHOD;
        Optional<TypeDeclaration<?>> declaration = index.typeByFqn(action.className());
        if (declaration.isEmpty()) {
            warnings.add("Struts action class `" + action.className() + "` in " + config.file()
                    + " is not in the sources; response and parameters unknown");
        }
        Optional<MethodDeclaration> handlerMethod = declaration
                .filter(d -> !methodName.contains("{"))
                .flatMap(d -> findMethod(d, methodName, 0));
        String handler = declaration.map(SourceIndex::fqn).orElse(action.className()) + "#" + methodName;
        SourceLocation location = handlerMethod
                .map(m -> index.location(m.getName()))
                .or(() -> declaration.map(d -> index.location(d.getName())))
                .orElse(new SourceLocation(config.file(), 1, 1));

        StrutsConfig.Result decisive = StrutsResultType.decisive(action.results());
        StrutsResultType resultType = decisive == null
                ? StrutsResultType.OPAQUE_BODY
                : StrutsResultType.of(StrutsResultType.effectiveType(decisive, pkg, packagesByName));
        String rootName = resultType == StrutsResultType.JSON && decisive != null
                ? decisive.param("root").orElse(null) : null;
        List<ParamInfo> params = declaration.map(d -> requestParams(d, rootName)).orElse(List.of());
        TypeRef response = response(resultType, decisive, pkg, packagesByName, declaration, rootName, handlerMethod);

        String actionPath = wildcardsToParams(action.name());
        List<EndpointInfo> result = new ArrayList<>();
        for (String extension : extensions) {
            String path = SpringEndpointExtractor.joinPaths(pkg.namespace(), actionPath)
                    + (extension.isEmpty() ? "" : "." + extension);
            for (String httpMethod : ALL_METHODS) {
                result.add(new EndpointInfo(
                        httpMethod + " " + path, httpMethod, path, handler, params, null, response, location, "rest"));
            }
        }
        return result;
    }

    /** Struts wildcard `*` matches one path segment; the n-th star is `{param}`, `{param2}`, ... */
    private static String wildcardsToParams(String name) {
        StringBuilder out = new StringBuilder();
        int stars = 0;
        for (char c : name.toCharArray()) {
            if (c == '*') {
                stars++;
                out.append(stars == 1 ? "{param}" : "{param" + stars + "}");
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }

    // ---------------------------------------------------------------------
    // Request parameters
    // ---------------------------------------------------------------------

    /**
     * Struts' params interceptor calls every public setter, and OGNL walks `a.b` into nested beans, so
     * a settable DTO property `filter` accepts `filter`, `filter.name`, ... as well.
     */
    private List<ParamInfo> requestParams(TypeDeclaration<?> action, String rootName) {
        Map<String, ParamInfo> params = new LinkedHashMap<>();
        for (BeanProperties.Property property : beans.of(action).values()) {
            if (!property.writable() || property.name().equals(rootName) || isFrameworkProperty(property)) continue;
            addParam(params, property.name(), types.map(property.type(), property.scope()), 0, new HashSet<>());
        }
        return List.copyOf(params.values());
    }

    private void addParam(Map<String, ParamInfo> out, String name, TypeRef type, int depth, Set<String> open) {
        out.putIfAbsent(name, new ParamInfo(name, type, false, "query"));
        if (!(type instanceof TypeRef.Dto dto) || depth >= MAX_PARAM_DEPTH || !open.add(dto.dtoId())) return;
        types.dto(dto.dtoId()).ifPresent(info -> {
            for (DtoFieldInfo field : info.fields()) {
                TypeRef fieldType = field.type() instanceof TypeRef.TypeParameter p ? TypeRef.unknown(p.name()) : field.type();
                addParam(out, name + "." + field.name(), fieldType, depth + 1, open);
            }
        });
        open.remove(dto.dtoId());
    }

    private static boolean isFrameworkProperty(BeanProperties.Property property) {
        if (FRAMEWORK_PROPERTIES.contains(property.name())) return true;
        if (property.source() instanceof NodeWithAnnotations<?> annotated
                && Annotations.find(annotated, INJECTION_ANNOTATIONS).isPresent()) {
            return true;
        }
        return property.type() instanceof ClassOrInterfaceType c && FRAMEWORK_TYPES.contains(c.getNameAsString());
    }

    // ---------------------------------------------------------------------
    // Response
    // ---------------------------------------------------------------------

    /** Null only when no body is provably sent; a body of unseen shape is `unknown`, which stays unverifiable. */
    private TypeRef response(
            StrutsResultType resultType,
            StrutsConfig.Result decisive,
            StrutsConfig.Package pkg,
            Map<String, StrutsConfig.Package> packagesByName,
            Optional<TypeDeclaration<?>> declaration,
            String rootName,
            Optional<MethodDeclaration> handler) {
        return switch (resultType) {
            case NO_BODY -> null;
            case OPAQUE_BODY -> TypeRef.unknown(decisive == null
                    ? "Struts action without a declared result"
                    : "Struts " + StrutsResultType.effectiveType(decisive, pkg, packagesByName) + " result");
            case JSON -> declaration.map(d -> jsonResponse(d, rootName, handler))
                    .orElseGet(() -> TypeRef.unknown("Struts json result"));
        };
    }

    private TypeRef jsonResponse(TypeDeclaration<?> action, String rootName, Optional<MethodDeclaration> handler) {
        if (rootName == null) return actionAsResponse(action);
        if (rootName.contains(".")) {
            warnings.add("Struts json root `" + rootName + "` of " + SourceIndex.fqn(action)
                    + " is a nested expression; response unknown");
            return TypeRef.unknown(rootName);
        }
        BeanProperties.Property root = beans.of(action).get(rootName);
        if (root == null || !root.readable()) {
            warnings.add("Struts json root `" + rootName + "` is not a property of " + SourceIndex.fqn(action));
            return TypeRef.unknown(rootName);
        }
        TypeRef type = types.map(root.type(), root.scope());
        return handler.map(h -> inferGenericArgument(type, rootName, action, h)).orElse(type);
    }

    /** Without a json `root`, the plugin serializes the action itself: its readable properties. */
    private TypeRef actionAsResponse(TypeDeclaration<?> action) {
        List<DtoFieldInfo> fields = new ArrayList<>();
        for (BeanProperties.Property property : beans.of(action).values()) {
            if (!property.readable() || isFrameworkProperty(property)) continue;
            boolean nullable = !(property.source() instanceof NodeWithAnnotations<?> annotated)
                    || types.isNullable(property.type(), annotated);
            fields.add(new DtoFieldInfo(property.name(), types.map(property.type(), property.scope()), nullable));
        }
        String id = SourceIndex.fqn(action);
        types.addDto(new DtoInfo(id, action.getNameAsString(), List.of(), fields, index.location(action.getName())));
        return TypeRef.dto(id, List.of());
    }

    /**
     * `ResponseBodyDto<Object>` leaves `data` unknown, but the action method usually fills it with
     * `responseBodyDto.setData(dto)`. When that setter takes the class's type parameter and the type
     * argument is unknown, use the static type of the argument.
     */
    private TypeRef inferGenericArgument(TypeRef rootType, String rootName, TypeDeclaration<?> action, MethodDeclaration handler) {
        if (!(rootType instanceof TypeRef.Dto dto) || dto.typeArguments().isEmpty()) return rootType;
        Optional<TypeDeclaration<?>> rootDeclaration = index.typeByFqn(dto.dtoId());
        if (rootDeclaration.isEmpty()) return rootType;
        List<String> typeParameters = TypeModel.typeParameterNames(rootDeclaration.get());
        Map<String, BeanProperties.Property> rootProperties = beans.of(rootDeclaration.get());

        List<TypeRef> arguments = new ArrayList<>(dto.typeArguments());
        for (MethodCallExpr call : handler.findAll(MethodCallExpr.class)) {
            if (call.getArguments().size() != 1 || !isRootReference(call.getScope().orElse(null), rootName)) continue;
            String name = call.getNameAsString();
            if (!name.startsWith("set") || name.length() <= 3) continue;
            BeanProperties.Property property = rootProperties.get(BeanProperties.decapitalize(name.substring(3)));
            if (property == null || !(property.type() instanceof ClassOrInterfaceType declared)) continue;
            int position = typeParameters.indexOf(declared.getNameAsString());
            if (position < 0 || position >= arguments.size() || !(arguments.get(position) instanceof TypeRef.Unknown)) continue;
            staticType(call.getArgument(0), handler, action).ifPresent(inferred -> arguments.set(position, inferred));
        }
        return TypeRef.dto(dto.dtoId(), arguments);
    }

    private static boolean isRootReference(Expression scope, String rootName) {
        if (scope instanceof NameExpr name) return name.getNameAsString().equals(rootName);
        if (scope instanceof FieldAccessExpr access) {
            return access.getScope() instanceof ThisExpr && access.getNameAsString().equals(rootName);
        }
        if (scope instanceof MethodCallExpr call) {
            return call.getArguments().isEmpty()
                    && call.getNameAsString().equals("get" + capitalize(rootName));
        }
        return false;
    }

    private static String capitalize(String name) {
        return Character.toUpperCase(name.charAt(0)) + name.substring(1);
    }

    // ---------------------------------------------------------------------
    // Static type of an expression, from declarations in the sources
    // ---------------------------------------------------------------------

    /** Known only for local variables, parameters, fields, `new X()`, casts and source methods' return types. */
    private Optional<TypeRef> staticType(Expression expression, MethodDeclaration within, TypeDeclaration<?> action) {
        Optional<TypeRef> type = Optional.empty();
        if (expression instanceof EnclosedExpr enclosed) {
            type = staticType(enclosed.getInner(), within, action);
        } else if (expression instanceof CastExpr cast) {
            type = Optional.of(mapAt(cast.getType()));
        } else if (expression instanceof ObjectCreationExpr creation) {
            type = Optional.of(mapAt(creation.getType()));
        } else if (expression instanceof NameExpr name) {
            type = variableType(name.getNameAsString(), within, action);
        } else if (expression instanceof FieldAccessExpr access && access.getScope() instanceof ThisExpr) {
            type = variableType(access.getNameAsString(), within, action);
        } else if (expression instanceof MethodCallExpr call) {
            type = returnType(call, within, action);
        }
        return type.filter(t -> !(t instanceof TypeRef.Unknown) && !(t instanceof TypeRef.TypeParameter));
    }

    private Optional<TypeRef> variableType(String name, MethodDeclaration within, TypeDeclaration<?> action) {
        Optional<VariableDeclarator> local = within.findAll(VariableDeclarator.class).stream()
                .filter(v -> v.getNameAsString().equals(name))
                .findFirst();
        if (local.isPresent()) {
            VariableDeclarator variable = local.get();
            if (variable.getType().isVarType()) {
                return variable.getInitializer().flatMap(init -> staticType(init, within, action));
            }
            return Optional.of(mapAt(variable.getType()));
        }
        return declaredType(name, within, action).map(this::mapAt);
    }

    /** Declared type of a parameter of `within` or a field of the action (or its source superclasses). */
    private Optional<Type> declaredType(String name, MethodDeclaration within, TypeDeclaration<?> action) {
        for (Parameter parameter : within.getParameters()) {
            if (parameter.getNameAsString().equals(name)) return Optional.of(parameter.getType());
        }
        for (Optional<TypeDeclaration<?>> type = Optional.of(action); type.isPresent(); type = index.superclass(type.get())) {
            Optional<VariableDeclarator> field = type.get().getFieldByName(name)
                    .flatMap(f -> f.getVariables().stream().filter(v -> v.getNameAsString().equals(name)).findFirst());
            if (field.isPresent()) return Optional.of(field.get().getType());
        }
        return Optional.empty();
    }

    private Optional<TypeRef> returnType(MethodCallExpr call, MethodDeclaration within, TypeDeclaration<?> action) {
        Optional<TypeDeclaration<?>> receiver = receiverType(call.getScope().orElse(null), within, action);
        return receiver.flatMap(r -> findMethod(r, call.getNameAsString(), call.getArguments().size()))
                .map(method -> mapAt(method.getType()));
    }

    private Optional<TypeDeclaration<?>> receiverType(Expression scope, MethodDeclaration within, TypeDeclaration<?> action) {
        if (scope == null || scope instanceof ThisExpr) return Optional.of(action);
        Optional<Type> declared = Optional.empty();
        if (scope instanceof NameExpr name) {
            declared = localOrDeclaredType(name.getNameAsString(), within, action);
        } else if (scope instanceof FieldAccessExpr access && access.getScope() instanceof ThisExpr) {
            declared = declaredType(access.getNameAsString(), within, action);
        } else if (scope instanceof ObjectCreationExpr creation) {
            declared = Optional.of(creation.getType());
        }
        return declared
                .filter(ClassOrInterfaceType.class::isInstance)
                .map(ClassOrInterfaceType.class::cast)
                .flatMap(t -> index.resolveType(t.getNameWithScope(), t));
    }

    private Optional<Type> localOrDeclaredType(String name, MethodDeclaration within, TypeDeclaration<?> action) {
        Optional<Type> local = within.findAll(VariableDeclarator.class).stream()
                .filter(v -> v.getNameAsString().equals(name) && !v.getType().isVarType())
                .map(VariableDeclarator::getType)
                .findFirst();
        return local.or(() -> declaredType(name, within, action));
    }

    /** First method with that name and arity in the type, its source supertypes, or its interfaces. */
    private Optional<MethodDeclaration> findMethod(TypeDeclaration<?> type, String name, int arity) {
        return findMethod(type, name, arity, new HashSet<>());
    }

    private Optional<MethodDeclaration> findMethod(TypeDeclaration<?> type, String name, int arity, Set<String> visited) {
        if (!visited.add(SourceIndex.fqn(type))) return Optional.empty();
        Optional<MethodDeclaration> own = type.getMethodsByName(name).stream()
                .filter(m -> m.getParameters().size() == arity)
                .findFirst();
        if (own.isPresent()) return own;
        for (ClassOrInterfaceType supertype : SourceIndex.supertypes(type)) {
            Optional<MethodDeclaration> inherited = index.resolveType(supertype.getNameWithScope(), type)
                    .flatMap(t -> findMethod(t, name, arity, visited));
            if (inherited.isPresent()) return inherited;
        }
        return Optional.empty();
    }

    /** Maps a type written in the sources, with the type variables of its enclosing method and classes in scope. */
    private TypeRef mapAt(Type type) {
        Set<String> typeParameters = new HashSet<>();
        for (Node n = type; n != null; n = n.getParentNode().orElse(null)) {
            if (n instanceof MethodDeclaration m) m.getTypeParameters().forEach(p -> typeParameters.add(p.getNameAsString()));
            if (n instanceof TypeDeclaration<?> t) typeParameters.addAll(TypeModel.typeParameterNames(t));
        }
        return types.map(type, TypeModel.Scope.of(type, typeParameters));
    }
}
