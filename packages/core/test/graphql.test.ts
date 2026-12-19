import { describe, expect, it } from "vitest";
import { analyzeChangeImpact } from "../src/analysis/change-impact.js";
import { checkContract } from "../src/analysis/contract.js";
import { ImpactAnalyzer } from "../src/analysis/impact.js";
import { EndpointLinker } from "../src/analysis/link.js";
import { ProjectModel } from "../src/analysis/model.js";
import { checkPath } from "../src/analysis/type-path.js";
import { access, backend, call, dto, endpoint, frontend, t } from "./builders.js";

const JOB = dto("graphql:Job", { id: t.scalar("ID"), name: t.scalar("String"), tags: t.array(t.dto("graphql:Tag")) });
const TAG = dto("graphql:Tag", { label: t.scalar("String") });
const lookup = { dtos: new Map([JOB, TAG].map((d) => [d.id, d])), enums: new Map() };

const gqlEndpoint = (opType: string, field: string, response = t.array(t.dto("graphql:Job"))) =>
  endpoint("POST", `/graphql/${opType}/${field}`, response, { protocol: "graphql" });
const gqlCall = (id: string, path: string | null, extra = {}) =>
  call(id, "POST", path, { protocol: "graphql", ...extra });

describe("EndpointLinker with GraphQL", () => {
  const linker = new EndpointLinker(
    [gqlEndpoint("query", "jobs"), gqlEndpoint("mutation", "saveJob"), endpoint("POST", "/api/jobs", null)],
    { frontendBasePath: "/api", backendBasePath: "/v1", pathRewrites: { "/graphql": "/other" } },
  );

  it("matches a graphql call by exact path and ignores base paths and rewrites", () => {
    const link = linker.link(gqlCall("c", "/graphql/query/jobs"));
    expect(link).toMatchObject({ status: "matched", endpointId: "POST /graphql/query/jobs" });
  });

  it("reports an unknown field as not-found with same-operation candidates", () => {
    const link = linker.link(gqlCall("c", "/graphql/query/jobz"));
    expect(link).toMatchObject({ status: "not-found", endpointId: null, candidates: ["POST /graphql/query/jobs"] });
  });

  it("does not match a graphql call to a rest endpoint with the same path", () => {
    const rest = new EndpointLinker([endpoint("POST", "/graphql/query/jobs", null)]);
    expect(rest.link(gqlCall("c", "/graphql/query/jobs")).status).toBe("not-found");
  });

  it("does not match a rest call to a graphql endpoint", () => {
    const only = new EndpointLinker([gqlEndpoint("query", "jobs")]);
    expect(only.link(call("c", "POST", "/graphql/query/jobs")).status).toBe("not-found");
  });

  it("marks a graphql call without a path as unresolved", () => {
    expect(linker.link(gqlCall("c", null)).status).toBe("unresolved");
  });
});

describe("checkPath for GraphQL selections", () => {
  const root = t.array(t.dto("graphql:Job"));

  it("descends arrays automatically for graphql-selection reads", () => {
    expect(checkPath(root, ["name"], lookup, "graphql-selection")).toMatchObject({ status: "ok" });
    expect(checkPath(root, ["tags", "label"], lookup, "graphql-selection")).toMatchObject({ status: "ok" });
  });

  it("still reports a missing field through the array", () => {
    expect(checkPath(root, ["tags", "nope"], lookup, "graphql-selection")).toMatchObject({
      status: "missing",
      reason: "no-such-field",
    });
  });

  it("keeps code reads strict", () => {
    expect(checkPath(root, ["name"], lookup)).toMatchObject({ status: "missing", reason: "not-an-object" });
    expect(checkPath(root, ["[]", "name"], lookup)).toMatchObject({ status: "ok" });
  });
});

describe("checkContract with GraphQL", () => {
  it("flags a selected field the schema lacks and accepts the rest", () => {
    const model = new ProjectModel(
      frontend(
        [gqlCall("c#jobs", "/graphql/query/jobs")],
        [
          access("a1", "c#jobs", ["name"], { source: "graphql-selection" }),
          access("a2", "c#jobs", ["tags", "label"], { source: "graphql-selection" }),
          access("a3", "c#jobs", ["gone"], { source: "graphql-selection" }),
        ],
      ),
      backend([gqlEndpoint("query", "jobs")], [JOB, TAG]),
    );
    const report = checkContract(model);
    expect(report.issues.map((i) => [i.code, i.accessId])).toEqual([["FIELD_NOT_FOUND", "a3"]]);
  });

  it("matches a write with array markers against reads on the same graphql endpoint", () => {
    const model = new ProjectModel(
      frontend(
        [gqlCall("c#jobs", "/graphql/query/jobs")],
        [
          access("code", "c#jobs", ["[]", "isChecked"]),
          access("selected", "c#jobs", ["isChecked"], { source: "graphql-selection" }),
          access("gone", "c#jobs", ["gone"], { source: "graphql-selection" }),
          access("w", "c#jobs", ["[]", "isChecked"], { mode: "write" }),
        ],
      ),
      backend([gqlEndpoint("query", "jobs")], [JOB, TAG]),
    );
    const report = checkContract(model);
    expect(report.issues.map((i) => [i.code, i.accessId])).toEqual([
      ["FIELD_NOT_FOUND", "gone"],
      ["CLIENT_FIELD", "code"],
      ["CLIENT_FIELD", "selected"],
    ]);
  });
});

describe("checkContract with GraphQL aliases", () => {
  const STATS = dto("graphql:Stats", { repairCount: t.scalar("Int"), items: t.array(t.dto("graphql:Item")) });
  const ITEM = dto("graphql:Item", { name: t.scalar("String") });
  const check = (reads: string[][], fieldAliases = [
    { path: [], alias: "repairedCount", field: "repairCount" },
    { path: ["items"], alias: "label", field: "name" },
  ]) => {
    const model = new ProjectModel(
      frontend(
        [gqlCall("c#stats", "/graphql/query/stats", { fieldAliases })],
        reads.map((path, i) => access(`r${i}`, "c#stats", path)),
      ),
      backend([gqlEndpoint("query", "stats", t.dto("graphql:Stats"))], [STATS, ITEM]),
    );
    return checkContract(model).issues.map((i) => [i.code, i.accessId]);
  };

  it("checks a code read under an alias as the field it aliases", () => {
    expect(check([["repairedCount"], ["items", "[]", "label"]])).toEqual([]);
  });

  it("still reports a read the alias map does not explain, and an alias whose target is missing", () => {
    expect(check([["repairCountt"], ["items", "[]", "nope"]])).toEqual([
      ["FIELD_NOT_FOUND", "r0"],
      ["FIELD_NOT_FOUND", "r1"],
    ]);
    expect(check([["repairedCount"]], [{ path: [], alias: "repairedCount", field: "gone" }])).toEqual([["FIELD_NOT_FOUND", "r0"]]);
  });

  it("applies an alias only under the parent it was selected in", () => {
    expect(check([["label"]])).toEqual([["FIELD_NOT_FOUND", "r0"]]);
  });
});

describe("impact analysis with GraphQL aliases", () => {
  const ITEM = dto("graphql:Item", { name: t.scalar("String") });
  const stats = (fields: Record<string, ReturnType<typeof t.scalar>>) =>
    backend([gqlEndpoint("query", "stats", t.dto("graphql:Stats"))], [dto("graphql:Stats", fields), ITEM]);
  const fe = frontend(
    [gqlCall("c#stats", "/graphql/query/stats", { fieldAliases: [{ path: [], alias: "repairedCount", field: "repairCount" }] })],
    [access("read", "c#stats", ["repairedCount"])],
  );

  it("impacts a code read under an alias when the field it aliases is removed", () => {
    const report = analyzeChangeImpact(fe, stats({ repairCount: t.scalar("Int"), total: t.scalar("Int") }), stats({ total: t.scalar("Int") }));
    expect(report.endpoints[0].sites.map((s) => [s.confidence, s.accessId])).toEqual([["DEFINITE", "read"]]);
  });

  it("does not impact it when another field is removed", () => {
    const report = analyzeChangeImpact(fe, stats({ repairCount: t.scalar("Int"), total: t.scalar("Int") }), stats({ repairCount: t.scalar("Int") }));
    expect(report.endpoints[0].sites).toEqual([]);
  });

  it("finds the read as a usage of the aliased schema field", () => {
    const model = new ProjectModel(fe, stats({ repairCount: t.scalar("Int") }));
    const [impact] = new ImpactAnalyzer(model).impactOfField("graphql:Stats.repairCount");
    expect(impact.usages.flatMap((u) => u.reads.map((r) => r.path))).toEqual(["repairedCount"]);
  });
});
