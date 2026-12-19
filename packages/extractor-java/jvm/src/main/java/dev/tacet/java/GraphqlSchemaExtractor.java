package dev.tacet.java;

import dev.tacet.java.model.Manifest.DtoFieldInfo;
import dev.tacet.java.model.Manifest.DtoInfo;
import dev.tacet.java.model.Manifest.EndpointInfo;
import dev.tacet.java.model.Manifest.EnumInfo;
import dev.tacet.java.model.Manifest.ParamInfo;
import dev.tacet.java.model.Manifest.SourceLocation;
import dev.tacet.java.model.TypeRef;
import graphql.language.EnumTypeDefinition;
import graphql.language.EnumValueDefinition;
import graphql.language.FieldDefinition;
import graphql.language.InputObjectTypeDefinition;
import graphql.language.InputValueDefinition;
import graphql.language.InterfaceTypeDefinition;
import graphql.language.ListType;
import graphql.language.Node;
import graphql.language.NonNullType;
import graphql.language.ObjectTypeDefinition;
import graphql.language.OperationTypeDefinition;
import graphql.language.SchemaDefinition;
import graphql.language.Type;
import graphql.language.TypeDefinition;
import graphql.language.TypeName;
import graphql.language.UnionTypeDefinition;
import graphql.schema.idl.SchemaParser;
import graphql.schema.idl.TypeDefinitionRegistry;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.stream.Stream;

/**
 * Reads GraphQL SDL schema files (`*.graphqls`, `*.graphql` under `src/main/resources`) and models every root
 * operation field as an endpoint `POST /graphql/<query|mutation|subscription>/<field>`. Types reachable from
 * those fields become DTOs / enums with a `graphql:` id prefix, so they never collide with Java types.
 */
final class GraphqlSchemaExtractor {
    static final String ID_PREFIX = "graphql:";
    private static final Set<String> BUILTIN_SCALARS = Set.of("Int", "Float", "String", "Boolean", "ID");
    private static final List<String> OPERATIONS = List.of("query", "mutation", "subscription");

    /** A named definition plus the file it came from, and the fields contributed by `extend` blocks. */
    private record Source<T extends TypeDefinition<?>>(T definition, String file) {}

    private record Field(FieldDefinition definition, String file) {}

    private final SourceIndex index;
    private final List<String> warnings;
    private final Map<String, Source<?>> definitions = new HashMap<>();
    private final Map<String, List<Field>> extensionFields = new HashMap<>();
    private final Map<String, List<EnumValueDefinition>> extensionValues = new HashMap<>();
    private final Map<String, List<InputValueDefinition>> extensionInputs = new HashMap<>();
    private final Set<String> customScalars = new HashSet<>();
    private final Map<String, String> declaredRoots = new LinkedHashMap<>();
    private final Map<String, DtoInfo> dtos = new TreeMap<>();
    private final Map<String, EnumInfo> enums = new TreeMap<>();
    private final Set<String> seen = new HashSet<>();

    GraphqlSchemaExtractor(SourceIndex index, List<String> warnings) {
        this.index = index;
        this.warnings = warnings;
    }

    List<EndpointInfo> extract() throws IOException {
        for (Path file : schemaFiles()) load(file);
        List<EndpointInfo> endpoints = new ArrayList<>();
        for (String operation : OPERATIONS) {
            String typeName = rootTypeName(operation);
            if (typeName == null) continue;
            for (Field field : fieldsOf(typeName)) endpoints.add(endpoint(operation, field));
        }
        return endpoints;
    }

    List<DtoInfo> dtos() {
        return List.copyOf(dtos.values());
    }

    List<EnumInfo> enums() {
        return List.copyOf(enums.values());
    }

    private List<Path> schemaFiles() throws IOException {
        try (Stream<Path> paths = Files.walk(index.root())) {
            return paths.filter(Files::isRegularFile)
                    .filter(p -> p.toString().endsWith(".graphqls") || p.toString().endsWith(".graphql"))
                    .filter(p -> index.relative(p).contains("src/main/resources/"))
                    .filter(p -> !index.isExcluded(p))
                    .sorted()
                    .toList();
        }
    }

    /** Each file is parsed alone so every definition keeps its own file for locations. */
    private void load(Path path) throws IOException {
        String file = index.relative(path);
        TypeDefinitionRegistry registry;
        try {
            registry = new SchemaParser().parse(Files.readString(path, StandardCharsets.UTF_8));
        } catch (RuntimeException e) {
            warnings.add("Failed to parse " + file + ": " + firstLine(e.getMessage()));
            return;
        }
        for (TypeDefinition<?> type : registry.types().values()) {
            if (definitions.putIfAbsent(type.getName(), new Source<>(type, file)) != null) {
                warnings.add("GraphQL type " + type.getName() + " is defined twice; " + file + " is ignored for it");
            }
        }
        customScalars.addAll(registry.scalars().keySet());
        registry.objectTypeExtensions().forEach((name, list) -> list.forEach(
                e -> e.getFieldDefinitions().forEach(f -> addField(name, f, file))));
        registry.interfaceTypeExtensions().forEach((name, list) -> list.forEach(
                e -> e.getFieldDefinitions().forEach(f -> addField(name, f, file))));
        registry.inputObjectTypeExtensions().forEach((name, list) -> list.forEach(
                e -> extensionInputs.computeIfAbsent(name, k -> new ArrayList<>()).addAll(e.getInputValueDefinitions())));
        registry.enumTypeExtensions().forEach((name, list) -> list.forEach(
                e -> extensionValues.computeIfAbsent(name, k -> new ArrayList<>()).addAll(e.getEnumValueDefinitions())));
        registry.schemaDefinition().ifPresent(this::declareRoots);
    }

    private void addField(String type, FieldDefinition field, String file) {
        extensionFields.computeIfAbsent(type, k -> new ArrayList<>()).add(new Field(field, file));
    }

    private void declareRoots(SchemaDefinition schema) {
        for (OperationTypeDefinition op : schema.getOperationTypeDefinitions()) {
            declaredRoots.put(op.getName(), op.getTypeName().getName());
        }
    }

    /** A `schema { ... }` block names the root types; without one they are Query / Mutation / Subscription. */
    private String rootTypeName(String operation) {
        if (!declaredRoots.isEmpty()) return declaredRoots.get(operation);
        String conventional = Character.toUpperCase(operation.charAt(0)) + operation.substring(1);
        boolean exists = definitions.containsKey(conventional) || extensionFields.containsKey(conventional);
        return exists ? conventional : null;
    }

    private List<Field> fieldsOf(String typeName) {
        List<Field> fields = new ArrayList<>();
        Source<?> source = definitions.get(typeName);
        if (source != null) {
            List<FieldDefinition> own = source.definition() instanceof ObjectTypeDefinition o
                    ? o.getFieldDefinitions()
                    : source.definition() instanceof InterfaceTypeDefinition i ? i.getFieldDefinitions() : List.of();
            own.forEach(f -> fields.add(new Field(f, source.file())));
        }
        fields.addAll(extensionFields.getOrDefault(typeName, List.of()));
        return fields;
    }

    private EndpointInfo endpoint(String operation, Field field) {
        String name = field.definition().getName();
        String path = "/graphql/" + operation + "/" + name;
        String rootType = rootTypeName(operation);
        List<ParamInfo> params = new ArrayList<>();
        for (InputValueDefinition arg : field.definition().getInputValueDefinitions()) {
            boolean required = arg.getType() instanceof NonNullType && arg.getDefaultValue() == null;
            params.add(new ParamInfo(arg.getName(), typeRef(arg.getType()), required, "query"));
        }
        return new EndpointInfo(
                "POST " + path, "POST", path, rootType + "#" + name, params, null, typeRef(field.definition().getType()),
                location(field.definition(), field.file()), "graphql");
    }

    private TypeRef typeRef(Type<?> type) {
        if (type instanceof NonNullType nonNull) return typeRef(nonNull.getType());
        if (type instanceof ListType list) return TypeRef.array(typeRef(list.getType()));
        return named(((TypeName) type).getName());
    }

    private TypeRef named(String name) {
        if (BUILTIN_SCALARS.contains(name) || customScalars.contains(name)) return TypeRef.scalar(name);
        Source<?> source = definitions.get(name);
        if (source == null) {
            warnings.add("GraphQL type " + name + " is not defined in any schema file");
            return TypeRef.unknown(name);
        }
        TypeDefinition<?> definition = source.definition();
        if (definition instanceof EnumTypeDefinition e) return enumRef(e, source.file());
        if (definition instanceof UnionTypeDefinition) {
            warnings.add("GraphQL union " + name + " is not modelled; reads through it cannot be verified");
            return TypeRef.unknown(name);
        }
        return dtoRef(definition, source.file());
    }

    private TypeRef enumRef(EnumTypeDefinition definition, String file) {
        String id = ID_PREFIX + definition.getName();
        if (seen.add(id)) {
            List<String> values = new ArrayList<>(definition.getEnumValueDefinitions().stream()
                    .map(EnumValueDefinition::getName).toList());
            extensionValues.getOrDefault(definition.getName(), List.of()).forEach(v -> values.add(v.getName()));
            enums.put(id, new EnumInfo(id, definition.getName(), values, location(definition, file)));
        }
        return TypeRef.enumRef(id);
    }

    /** Objects, interfaces (their own fields) and input objects become DTOs. */
    private TypeRef dtoRef(TypeDefinition<?> definition, String file) {
        String name = definition.getName();
        String id = ID_PREFIX + name;
        if (seen.add(id)) {
            List<DtoFieldInfo> fields = new ArrayList<>();
            // Registered before the fields are walked, so recursive types terminate.
            dtos.put(id, new DtoInfo(id, name, List.of(), fields, location(definition, file)));
            if (definition instanceof InputObjectTypeDefinition input) {
                List<InputValueDefinition> all = new ArrayList<>(input.getInputValueDefinitions());
                all.addAll(extensionInputs.getOrDefault(name, List.of()));
                for (InputValueDefinition f : all) {
                    fields.add(new DtoFieldInfo(f.getName(), typeRef(f.getType()), !(f.getType() instanceof NonNullType)));
                }
            } else {
                for (Field f : fieldsOf(name)) {
                    fields.add(new DtoFieldInfo(
                            f.definition().getName(), typeRef(f.definition().getType()),
                            !(f.definition().getType() instanceof NonNullType)));
                }
            }
        }
        return TypeRef.dto(id, List.of());
    }

    private SourceLocation location(Node<?> node, String file) {
        graphql.language.SourceLocation at = node.getSourceLocation();
        return at == null ? new SourceLocation(file, 0, 0) : new SourceLocation(file, at.getLine(), at.getColumn());
    }

    private static String firstLine(String message) {
        return message == null ? "unknown error" : message.split("\n")[0];
    }
}
