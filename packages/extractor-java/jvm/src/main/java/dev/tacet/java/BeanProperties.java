package dev.tacet.java;

import com.github.javaparser.ast.Node;
import com.github.javaparser.ast.body.ClassOrInterfaceDeclaration;
import com.github.javaparser.ast.body.FieldDeclaration;
import com.github.javaparser.ast.body.MethodDeclaration;
import com.github.javaparser.ast.body.TypeDeclaration;
import com.github.javaparser.ast.body.VariableDeclarator;
import com.github.javaparser.ast.expr.AnnotationExpr;
import com.github.javaparser.ast.type.ClassOrInterfaceType;
import com.github.javaparser.ast.type.Type;
import com.github.javaparser.ast.type.VoidType;
import dev.tacet.java.model.TypeRef;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * JavaBeans properties of a source class and its source superclasses, including those Lombok would
 * generate (`@Getter`, `@Setter`, `@Data`, `@Value`). OGNL, which Struts uses for parameter binding and
 * for the json result, sees exactly these public accessors.
 */
final class BeanProperties {
    /** `source` is the field or accessor the type came from, for annotation checks. */
    record Property(String name, Type type, TypeModel.Scope scope, boolean readable, boolean writable, Node source) {}

    private static final Set<String> GETTER_ANNOTATIONS = Set.of("Getter", "Data");
    private static final Set<String> SETTER_ANNOTATIONS = Set.of("Setter", "Data");

    private final SourceIndex index;
    private final TypeModel types;

    BeanProperties(SourceIndex index, TypeModel types) {
        this.index = index;
        this.types = types;
    }

    /** Properties keyed by name; superclass properties first, so a subclass redeclaration wins. */
    Map<String, Property> of(TypeDeclaration<?> type) {
        Map<String, Property> out = new LinkedHashMap<>();
        collect(type, Map.of(), out, new HashSet<>());
        return out;
    }

    private void collect(
            TypeDeclaration<?> type, Map<String, TypeRef> bindings, Map<String, Property> out, Set<String> visited) {
        if (!visited.add(SourceIndex.fqn(type))) return;
        TypeModel.Scope scope = new TypeModel.Scope(type, bindings, new HashSet<>(TypeModel.typeParameterNames(type)));

        if (type instanceof ClassOrInterfaceDeclaration c && !c.getExtendedTypes().isEmpty()) {
            ClassOrInterfaceType supertype = c.getExtendedTypes().get(0);
            index.resolveType(supertype.getNameWithScope(), type).ifPresent(parent -> {
                List<String> params = TypeModel.typeParameterNames(parent);
                List<Type> args = supertype.getTypeArguments().map(l -> (List<Type>) l).orElse(List.of());
                Map<String, TypeRef> parentBindings = new HashMap<>();
                for (int i = 0; i < params.size() && i < args.size(); i++) {
                    parentBindings.put(params.get(i), types.map(args.get(i), scope));
                }
                collect(parent, parentBindings, out, visited);
            });
        }

        boolean classGetter = hasLombok(type, GETTER_ANNOTATIONS) || hasLombok(type, Set.of("Value"));
        boolean classSetter = hasLombok(type, SETTER_ANNOTATIONS);
        for (FieldDeclaration field : type.getFields()) {
            if (field.isStatic()) continue;
            boolean readable = fieldAccessor(field, "Getter").orElse(classGetter);
            boolean writable = fieldAccessor(field, "Setter").orElse(classSetter && !field.isFinal());
            if (!readable && !writable) continue;
            for (VariableDeclarator variable : field.getVariables()) {
                merge(out, new Property(variable.getNameAsString(), variable.getType(), scope, readable, writable, field));
            }
        }

        for (MethodDeclaration method : type.getMethods()) {
            if (method.isStatic() || !method.isPublic()) continue;
            Optional<String> getter = getterName(method);
            if (getter.isPresent()) {
                merge(out, new Property(getter.get(), method.getType(), scope, true, false, method));
                continue;
            }
            setterName(method).ifPresent(name -> merge(out, new Property(
                    name, method.getParameter(0).getType(), scope, false, true, method)));
        }
    }

    /** A getter in a subclass and a setter in its superclass describe one property; keep both abilities. */
    private static void merge(Map<String, Property> out, Property next) {
        Property previous = out.get(next.name());
        boolean readable = next.readable() || (previous != null && previous.readable());
        boolean writable = next.writable() || (previous != null && previous.writable());
        out.put(next.name(), new Property(next.name(), next.type(), next.scope(), readable, writable, next.source()));
    }

    private static boolean hasLombok(TypeDeclaration<?> type, Set<String> names) {
        return Annotations.find(type, names).map(BeanProperties::isPublicAccess).orElse(false);
    }

    /** Empty when the field has no Lombok annotation of that kind, so the class-level setting applies. */
    private static Optional<Boolean> fieldAccessor(FieldDeclaration field, String kind) {
        return Annotations.find(field, Set.of(kind, "Data")).map(BeanProperties::isPublicAccess);
    }

    /** `@Getter(AccessLevel.NONE|PROTECTED|PRIVATE|PACKAGE)` generates no public accessor. */
    private static boolean isPublicAccess(AnnotationExpr annotation) {
        return Annotations.attribute(annotation, "value").map(v -> v.toString().endsWith("PUBLIC")).orElse(true);
    }

    private static Optional<String> getterName(MethodDeclaration method) {
        if (!method.getParameters().isEmpty() || method.getType() instanceof VoidType) return Optional.empty();
        String name = method.getNameAsString();
        if (name.equals("getClass")) return Optional.empty();
        if (name.startsWith("get") && name.length() > 3) return Optional.of(decapitalize(name.substring(3)));
        String type = method.getType().asString();
        if (name.startsWith("is") && name.length() > 2 && (type.equals("boolean") || type.equals("Boolean"))) {
            return Optional.of(decapitalize(name.substring(2)));
        }
        return Optional.empty();
    }

    private static Optional<String> setterName(MethodDeclaration method) {
        String name = method.getNameAsString();
        if (method.getParameters().size() != 1 || !name.startsWith("set") || name.length() <= 3) {
            return Optional.empty();
        }
        return Optional.of(decapitalize(name.substring(3)));
    }

    /** `java.beans.Introspector` rule: "URL" stays "URL", "Name" becomes "name". */
    static String decapitalize(String name) {
        if (name.length() > 1 && Character.isUpperCase(name.charAt(0)) && Character.isUpperCase(name.charAt(1))) {
            return name;
        }
        return Character.toLowerCase(name.charAt(0)) + name.substring(1);
    }
}
