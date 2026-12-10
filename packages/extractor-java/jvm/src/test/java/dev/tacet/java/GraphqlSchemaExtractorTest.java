package dev.tacet.java;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.tacet.java.model.Manifest.BackendManifest;
import dev.tacet.java.model.Manifest.DtoInfo;
import dev.tacet.java.model.Manifest.EndpointInfo;
import dev.tacet.java.model.Manifest.ParamInfo;
import dev.tacet.java.model.TypeRef;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class GraphqlSchemaExtractorTest {
    private static BackendManifest manifest;

    @BeforeAll
    static void extractFixture() throws IOException {
        Path fixtures = Path.of(System.getProperty("tacet.fixtures"));
        manifest = new BackendExtractor().extract(fixtures.resolve("backend-graphql"));
    }

    private static EndpointInfo endpoint(BackendManifest m, String id) {
        return m.endpoints().stream().filter(e -> e.id().equals(id)).findFirst()
                .orElseThrow(() -> new AssertionError("missing endpoint " + id));
    }

    private static DtoInfo dto(String id) {
        return manifest.dtos().stream().filter(d -> d.id().equals(id)).findFirst()
                .orElseThrow(() -> new AssertionError("missing dto " + id));
    }

    @Test
    void modelsEveryRootFieldAcrossFilesAndExtensionsAsAGraphqlEndpoint() {
        assertEquals(
                List.of(
                        "POST /graphql/mutation/saveJob",
                        "POST /graphql/query/job",
                        "POST /graphql/query/jobCount",
                        "POST /graphql/query/jobs",
                        "POST /graphql/query/node",
                        "POST /graphql/query/search",
                        "POST /graphql/subscription/jobChanged",
                        "POST /graphql/subscription/ticker"),
                manifest.endpoints().stream().map(EndpointInfo::id).sorted().toList());
        assertTrue(manifest.endpoints().stream().allMatch(e -> e.protocol().equals("graphql") && e.method().equals("POST")));
    }

    @Test
    void ignoresSchemaFilesUnderBuildDirectories() {
        assertFalse(manifest.endpoints().stream().anyMatch(e -> e.path().contains("staleField")));
    }

    @Test
    void turnsArgumentsIntoQueryParamsWithRequirednessFromNullabilityAndDefaults() {
        List<ParamInfo> params = endpoint(manifest, "POST /graphql/query/jobs").requestParams();
        assertEquals(List.of("filter", "limit"), params.stream().map(ParamInfo::name).toList());
        assertEquals(List.of(false, false), params.stream().map(ParamInfo::required).toList());
        assertEquals("query", params.get(0).source());
        assertEquals(TypeRef.dto("graphql:JobFilter", List.of()), params.get(0).type());
        assertEquals(TypeRef.scalar("Int"), params.get(1).type());
        assertTrue(endpoint(manifest, "POST /graphql/query/job").requestParams().get(0).required());
    }

    @Test
    void typesResponsesAsArraysDtosAndScalars() {
        TypeRef job = TypeRef.dto("graphql:Job", List.of());
        assertEquals(TypeRef.array(job), endpoint(manifest, "POST /graphql/query/jobs").response());
        assertEquals(job, endpoint(manifest, "POST /graphql/query/job").response());
        assertEquals(TypeRef.scalar("Int"), endpoint(manifest, "POST /graphql/query/jobCount").response());
    }

    @Test
    void mergesExtendedTypesAndKeepsNullability() {
        DtoInfo job = dto("graphql:Job");
        assertEquals(
                List.of("id", "name", "status", "createdAt", "owner", "tags", "duration"),
                job.fields().stream().map(f -> f.name()).toList());
        assertFalse(job.fields().get(1).nullable());
        assertTrue(job.fields().get(3).nullable());
        assertEquals(TypeRef.scalar("DateTime"), job.fields().get(3).type());
        assertEquals(TypeRef.array(TypeRef.scalar("String")), job.fields().get(5).type());
    }

    @Test
    void modelsEnumsWithExtendedValuesAndInputsAsDtos() {
        assertEquals(
                List.of("PENDING", "RUNNING", "DONE", "FAILED"),
                manifest.enums().stream().filter(e -> e.id().equals("graphql:JobStatus")).findFirst().orElseThrow().values());
        assertEquals(
                List.of("status", "name"), dto("graphql:JobFilter").fields().stream().map(f -> f.name()).toList());
    }

    @Test
    void modelsInterfacesAsDtosAndUnionsAsUnknownWithAWarning() {
        assertEquals(List.of("id"), dto("graphql:Node").fields().stream().map(f -> f.name()).toList());
        assertEquals(
                TypeRef.array(TypeRef.unknown("SearchResult")), endpoint(manifest, "POST /graphql/query/search").response());
        assertTrue(manifest.warnings().stream().anyMatch(w -> w.contains("union SearchResult")));
    }

    @Test
    void locatesEndpointsAtTheirFieldDefinition() {
        EndpointInfo job = endpoint(manifest, "POST /graphql/query/jobCount");
        assertTrue(job.location().file().endsWith("job-module/src/main/resources/graphql/job-ext.graphqls"));
        assertEquals(2, job.location().line());
    }

    @Test
    void serializesProtocolInJson() {
        String json = Main.toJson(manifest);
        assertTrue(json.contains("\"protocol\":\"graphql\""), json);
    }

    @Test
    void marksSpringEndpointsAsRest(@TempDir Path dir) throws IOException {
        Files.writeString(dir.resolve("A.java"), """
                @RestController
                public class A { @GetMapping("/a") public String a() { return null; } }
                """);
        assertEquals("rest", new BackendExtractor().extract(dir).endpoints().get(0).protocol());
    }

    /** Marks `dir` as a GraphQL server: a build file that depends on Spring for GraphQL. */
    private static void graphqlServer(Path dir) throws IOException {
        Files.writeString(dir.resolve("build.gradle"),
                "dependencies { implementation 'org.springframework.boot:spring-boot-starter-graphql' }\n");
    }

    private static List<String> endpointsOf(Path dir, String schema) throws IOException {
        Path file = dir.resolve("src/main/resources/schema.graphqls");
        Files.createDirectories(file.getParent());
        Files.writeString(file, schema);
        return new BackendExtractor().extract(dir).endpoints().stream().map(EndpointInfo::id).toList();
    }

    @Test
    void ignoresASchemaWithoutAGraphqlServer(@TempDir Path dir) throws IOException {
        Files.writeString(dir.resolve("pom.xml"), "<project><artifactId>spring-boot-starter-web</artifactId></project>");
        assertEquals(List.of(), endpointsOf(dir, "type Query { ping: String }"));
        assertTrue(new BackendExtractor().extract(dir).warnings().stream()
                .anyMatch(w -> w.startsWith("Ignored 1 GraphQL schema file(s)")));
    }

    @Test
    void acceptsAGraphqlServerDependencyOrAResolverClass(@TempDir Path dir) throws IOException {
        Path kickstart = Files.createDirectories(dir.resolve("kickstart"));
        Files.writeString(kickstart.resolve("build.gradle"),
                "dependencies { implementation \"com.graphql-java-kickstart:graphql-spring-boot-starter:${v}\" }\n");
        assertEquals(List.of("POST /graphql/query/ping"), endpointsOf(kickstart, "type Query { ping: String }"));

        Path dgs = Files.createDirectories(dir.resolve("dgs"));
        Files.writeString(dgs.resolve("pom.xml"), "<project><groupId>com.netflix.graphql.dgs</groupId></project>");
        assertEquals(List.of("POST /graphql/query/ping"), endpointsOf(dgs, "type Query { ping: String }"));

        Path resolver = Files.createDirectories(dir.resolve("resolver/src/main/java"));
        Files.writeString(resolver.resolve("PingController.java"), """
                @Controller
                public class PingController { @QueryMapping public String ping() { return "pong"; } }
                """);
        assertEquals(List.of("POST /graphql/query/ping"), endpointsOf(dir.resolve("resolver"), "type Query { ping: String }"));
    }

    @Test
    void honoursASchemaBlockThatRenamesTheRootTypes(@TempDir Path dir) throws IOException {
        graphqlServer(dir);
        Path file = dir.resolve("src/main/resources/api.graphqls");
        Files.createDirectories(file.getParent());
        Files.writeString(file, """
                schema { query: RootQuery }
                type RootQuery { ping: String }
                type Query { shadow: String }
                """);
        BackendManifest result = new BackendExtractor().extract(dir);
        assertEquals(List.of("POST /graphql/query/ping"), result.endpoints().stream().map(EndpointInfo::id).toList());
        assertEquals("RootQuery#ping", result.endpoints().get(0).handler());
    }

    @Test
    void reportsUnparsableSchemasAndKeepsGoing(@TempDir Path dir) throws IOException {
        graphqlServer(dir);
        Map<String, String> files = Map.of(
                "src/main/resources/bad.graphqls", "type Query {",
                "src/main/resources/ok.graphqls", "type Query { ok: Boolean }");
        for (Map.Entry<String, String> f : files.entrySet()) {
            Path path = dir.resolve(f.getKey());
            Files.createDirectories(path.getParent());
            Files.writeString(path, f.getValue());
        }
        BackendManifest result = new BackendExtractor().extract(dir);
        assertEquals(List.of("POST /graphql/query/ok"), result.endpoints().stream().map(EndpointInfo::id).toList());
        assertTrue(result.warnings().stream().anyMatch(w -> w.startsWith("Failed to parse src/main/resources/bad.graphqls")));
    }
}
