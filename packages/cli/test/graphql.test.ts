import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_JAR_PATH } from "@tacet-api/extractor-java";
import { TacetWorkspace } from "../src/workspace.js";

const fixtures = join(fileURLToPath(new URL("../../../", import.meta.url)), "test/fixtures");

describe.skipIf(!existsSync(DEFAULT_JAR_PATH))("Apollo frontend against a GraphQL SDL backend", () => {
  let dir: string;
  let ws: TacetWorkspace;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tacet-gql-"));
    ws = new TacetWorkspace(join(dir, "gql.db"));
    await ws.indexFrontend(join(fixtures, "frontend-apollo"));
    await ws.extractBackend(join(fixtures, "backend-graphql"));
  });

  afterAll(async () => {
    await ws.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("links each root field to its graphql endpoint", async () => {
    const model = await ws.model();
    const linked = [...model.apiCalls.values()]
      .filter((c) => c.file === "src/job.service.ts")
      .map((c) => [c.id.split("#")[1], model.link(c.id)?.status, model.link(c.id)?.endpointId]);
    expect(linked).toEqual([
      ["jobs", "matched", "POST /graphql/query/jobs"],
      ["jobs", "matched", "POST /graphql/query/jobs"],
      ["saveJob", "matched", "POST /graphql/mutation/saveJob"],
      ["job", "matched", "POST /graphql/query/job"],
      ["jobz", "not-found", null],
    ]);
  });

  it("reports a selection the schema lacks, and nothing for fields, fragments and list selections that exist", async () => {
    const report = await ws.check();
    const issues = report.issues.map((i) => `${i.severity} ${i.code} ${i.file}:${i.line}`);

    // `title` is read in the document and in code; both are checked against Job through the list field.
    expect(issues).toContain("error FIELD_NOT_FOUND src/queries.ts:21");
    expect(issues).toContain("error FIELD_NOT_FOUND src/job-list.component.ts:18");
    expect(report.issues.find((i) => i.file === "src/queries.ts")?.message).toContain("Job has no field `title`");
    expect(issues).toContain("warning MISSING_QUERY_PARAM src/job.service.ts:26");
    expect(issues).toContain("error ENDPOINT_NOT_FOUND src/job.service.ts:31");

    // Everything else is clean: `id`, `name` (inherited from a fragment), `owner.name` and `tags` are selected
    // under the list field `jobs` without "[]", and the code reads `[].name` / `[].owner.name` match too.
    expect(report.issues.filter((i) => i.code === "FIELD_NOT_FOUND")).toHaveLength(2);
    expect(report.issues).toHaveLength(4);
    expect(report.apis.find((a) => a.apiKey === "POST /graphql/query/jobs")).toMatchObject({ status: "matched" });
  });

  it("finds the frontend code of a graphql endpoint through impact, usage and the ontology", async () => {
    const usage = await ws.usage();
    const jobs = usage.endpoints.find((e) => e.endpoint === "POST /graphql/query/jobs");
    expect(jobs).toMatchObject({ usage: "frontend", path: "/graphql/query/jobs" });
    expect(jobs?.frontends[0].files).toContain("src/job.service.ts");

    const impact = await ws.impact();
    const sites = impact.impactOfApi("/graphql/query/jobs").flatMap((i) => i.callSites.map((c) => c.file));
    expect(sites).toContain("src/job.service.ts");
    // Renaming `Job.name` reaches the document that selects it (through the fragment) and the code reading it.
    const field = impact.impactOfField("Job.name");
    expect(field.flatMap((f) => f.files)).toEqual(expect.arrayContaining(["src/queries.ts", "src/job-list.component.ts"]));

    expect(JSON.stringify(await ws.ontology({ includeFiles: false }))).toContain("/graphql/query/jobs");
  });
});
