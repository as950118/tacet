package dev.tacet.java;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.tacet.java.model.Manifest.BackendManifest;
import dev.tacet.java.model.Manifest.DtoInfo;
import dev.tacet.java.model.Manifest.EndpointInfo;
import dev.tacet.java.model.TypeRef;
import java.io.IOException;
import java.nio.file.Path;
import java.util.List;
import java.util.stream.Collectors;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

class StrutsActionExtractorTest {
    private static final String NS = "/api/analysis/aoi-job";
    private static final String ACTION = "com.example.api.JobAnalysisAction";
    private static final String BODY = "com.example.api.ResponseBodyDto";
    private static BackendManifest manifest;

    @BeforeAll
    static void extractFixture() throws IOException {
        Path fixtures = Path.of(System.getProperty("tacet.fixtures"));
        manifest = new BackendExtractor().extract(fixtures.resolve("backend-struts"));
    }

    private static EndpointInfo endpoint(String id) {
        return manifest.endpoints().stream().filter(e -> e.id().equals(id)).findFirst()
                .orElseThrow(() -> new AssertionError("missing endpoint " + id));
    }

    private static List<String> names(EndpointInfo endpoint) {
        return endpoint.requestParams().stream().map(p -> p.name()).toList();
    }

    @Test
    void mapsEveryConfiguredExtensionAndAllMethods() {
        List<String> paths = manifest.endpoints().stream()
                .map(EndpointInfo::path).distinct().filter(p -> p.contains("jobSummary")).toList();
        assertEquals(List.of(NS + "/jobSummary", NS + "/jobSummary.action", NS + "/jobSummary.do"), paths);
        for (String method : List.of("GET", "POST", "PUT", "DELETE", "PATCH")) {
            assertEquals(method, endpoint(method + " " + NS + "/jobSummary.do").method());
        }
    }

    @Test
    void skipsAbstractPackagesBuildOutputAndOtherXml() {
        String all = manifest.endpoints().stream().map(EndpointInfo::path).collect(Collectors.joining(" "));
        assertFalse(all.contains("neverMapped"));
        assertFalse(all.contains("/stale"));
    }

    @Test
    void usesTheActionMethodAsHandlerAndFindsSourcesInNonStandardRoots() {
        EndpointInfo summary = endpoint("POST " + NS + "/jobSummary.do");
        assertEquals(ACTION + "#jobSummaryData", summary.handler());
        assertEquals(
                "src/main/java-legacy/com/example/api/JobAnalysisAction.java", summary.location().file());
        assertEquals(ACTION + "#create", endpoint("GET " + NS + "/jobCreate").handler());
    }

    @Test
    void infersDataTypeFromSetDataOfALocalVariable() {
        TypeRef expected = TypeRef.dto(BODY, List.of(TypeRef.dto("com.example.api.JobSummaryDto", List.of())));
        assertEquals(expected, endpoint("GET " + NS + "/jobSummary").response());
        DtoInfo body = manifest.dtos().stream().filter(d -> d.id().equals(BODY)).findFirst().orElseThrow();
        assertEquals(List.of("code", "message", "data"), body.fields().stream().map(f -> f.name()).toList());
        assertEquals(TypeRef.typeParameter("T"), body.fields().get(2).type());
    }

    @Test
    void infersDataTypeFromASourceMethodReturnAndFromNew() {
        TypeRef list = TypeRef.dto(BODY, List.of(TypeRef.array(TypeRef.dto("com.example.api.JobRowDto", List.of()))));
        assertEquals(list, endpoint("GET " + NS + "/jobList.do").response());
        TypeRef created = TypeRef.dto(BODY, List.of(TypeRef.dto("com.example.api.JobRowDto", List.of())));
        assertEquals(created, endpoint("GET " + NS + "/jobCreate.do").response());
    }

    @Test
    void emitsSettersAsOptionalQueryParamsIncludingNestedBeanPaths() {
        EndpointInfo summary = endpoint("GET " + NS + "/jobSummary");
        assertEquals(List.of("jobId", "pageNo", "filter", "filter.lotName", "filter.minCount"), names(summary));
        assertTrue(summary.requestParams().stream().noneMatch(p -> p.required() || !p.source().equals("query")));
        assertEquals(TypeRef.scalar("Integer"), summary.requestParams().get(1).type());
        assertNull(summary.requestBody());
    }

    @Test
    void dispatcherResultIsAnUnknownBodyNotNoBody() {
        TypeRef unknown = TypeRef.unknown("Struts dispatcher result");
        assertEquals(unknown, endpoint("GET /plain/list.do").response());
        assertEquals(TypeRef.unknown("Struts stream result"), endpoint("GET " + NS + "/jobExport.do").response());
    }

    @Test
    void redirectResultsHaveNoBody() {
        assertNull(endpoint("GET /legacy/back.do").response());
    }

    @Test
    void defaultResultTypeIsInheritedThroughPackageExtends() {
        assertEquals(TypeRef.unknown("Struts tiles result"), endpoint("GET /legacy/page.do").response());
    }

    @Test
    void successResultDecidesTheBodyOverAnEarlierResult() {
        assertEquals(TypeRef.dto("com.example.api.StatusAction", List.of()), endpoint("GET /legacy/mixed.do").response());
    }

    @Test
    void picksTheDecisiveResultAndEffectiveType() {
        StrutsConfig.Result noName = new StrutsConfig.Result("input", null, List.of());
        StrutsConfig.Result success = new StrutsConfig.Result("success", "json", List.of());
        assertEquals(success, StrutsResultType.decisive(List.of(noName, success)));
        assertEquals(noName, StrutsResultType.decisive(List.of(noName)));
        assertNull(StrutsResultType.decisive(List.of()));
        assertEquals(StrutsResultType.NO_BODY, StrutsResultType.of("redirectAction"));
        assertEquals(StrutsResultType.OPAQUE_BODY, StrutsResultType.of("my-custom"));
    }

    @Test
    void jsonResultWithoutRootSerializesTheActionsGetters() {
        EndpointInfo status = endpoint("GET /status.do");
        assertEquals(TypeRef.dto("com.example.api.StatusAction", List.of()), status.response());
        DtoInfo dto = manifest.dtos().stream().filter(d -> d.id().equals("com.example.api.StatusAction"))
                .findFirst().orElseThrow();
        assertEquals(List.of("status", "ready"), dto.fields().stream().map(f -> f.name()).toList());
        assertEquals(List.of("verbose"), names(status));
        assertEquals(
                List.of("/status", "/status.action", "/status.do"),
                manifest.endpoints().stream()
                        .filter(e -> e.method().equals("GET") && e.path().startsWith("/status"))
                        .map(EndpointInfo::path).toList());
    }

    @Test
    void turnsWildcardNamesIntoPathParamsAndKeepsUnresolvedMethods() {
        EndpointInfo wildcard = endpoint("GET " + NS + "/user_{param}.do");
        assertEquals("com.example.api.StatusAction#{1}", wildcard.handler());
    }

    @Test
    void reportsActionClassesThatAreNotInTheSources() {
        EndpointInfo bean = endpoint("GET /beanBacked.do");
        assertEquals("statusActionBean#execute", bean.handler());
        assertEquals(TypeRef.unknown("Struts action without a declared result"), bean.response());
        assertEquals(List.of(), bean.requestParams());
        assertEquals(1, manifest.warnings().size());
        assertTrue(manifest.warnings().get(0).contains("statusActionBean"));
    }

    @Test
    void parsesExtensionSettings() {
        assertEquals(List.of("", "do", "action"), StrutsActionExtractor.parseExtensions(",do,action"));
        assertEquals(List.of("action", ""), StrutsActionExtractor.parseExtensions("action,,"));
        assertEquals(List.of("do"), StrutsActionExtractor.parseExtensions(" .do "));
    }
}
