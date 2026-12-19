package dev.tacet.java;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * What a Struts2 result type means for the HTTP response body. `null` as an endpoint response must mean
 * "provably no body", so every type that may write one without a modelled shape is {@link #OPAQUE_BODY}.
 */
enum StrutsResultType {
    /** The json plugin: the body is the serialized `root` (or the action), which the extractor models. */
    JSON,
    /** Sends only a status line or headers (HTTP redirects, `httpheader`). */
    NO_BODY,
    /** A body is written by a JSP, template, stream, ... whose content the extractor cannot see. */
    OPAQUE_BODY;

    /** The type Struts uses when neither the result nor any package in the `extends` chain declares one. */
    static final String BUILT_IN_DEFAULT = "dispatcher";

    private static final Map<String, StrutsResultType> KNOWN = Map.of(
            "json", JSON,
            "redirect", NO_BODY,
            "redirectAction", NO_BODY,
            "httpheader", NO_BODY);

    /** Custom and unknown types are {@link #OPAQUE_BODY}: they exist to produce some body. */
    static StrutsResultType of(String type) {
        return KNOWN.getOrDefault(type, OPAQUE_BODY);
    }

    /** The result's own `type`, else the nearest `default="true"` result type up the `extends` chain. */
    static String effectiveType(
            StrutsConfig.Result result, StrutsConfig.Package pkg, Map<String, StrutsConfig.Package> packagesByName) {
        if (result.type() != null) return result.type();
        String inherited = inheritedDefault(pkg, packagesByName, new HashSet<>());
        return inherited != null ? inherited : BUILT_IN_DEFAULT;
    }

    private static String inheritedDefault(
            StrutsConfig.Package pkg, Map<String, StrutsConfig.Package> packagesByName, Set<String> visited) {
        if (!visited.add(pkg.name())) return null;
        if (pkg.defaultResultType() != null) return pkg.defaultResultType();
        for (String parentName : pkg.parents()) {
            StrutsConfig.Package parent = packagesByName.get(parentName);
            String found = parent == null ? null : inheritedDefault(parent, packagesByName, visited);
            if (found != null) return found;
        }
        return null;
    }

    /** The `success` result decides the body; without one, the first. Null when the action has no results. */
    static StrutsConfig.Result decisive(List<StrutsConfig.Result> results) {
        return results.stream().filter(r -> r.name().equals("success")).findFirst()
                .orElse(results.isEmpty() ? null : results.get(0));
    }
}
