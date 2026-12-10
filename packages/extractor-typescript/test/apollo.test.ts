import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FrontendManifest } from "@tacet-api/core";
import { extractTypeScriptManifest } from "../src/index.js";

// Synthetic Apollo sources. Nothing is installed, so imports stay unresolved: recognition is syntactic.
describe("Apollo GraphQL (synthetic project)", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tacet-apollo-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function extract(files: Record<string, string>): FrontendManifest {
    const root = mkdtempSync(join(dir, "case-"));
    const all = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
      ...files,
    };
    for (const [name, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    return extractTypeScriptManifest(root);
  }

  const endpoints = (m: FrontendManifest) => m.apiCalls.map((c) => `${c.protocol} ${c.method} ${c.endpointPattern}`);
  const selectionPaths = (m: FrontendManifest) =>
    m.propertyAccesses.filter((a) => a.source === "graphql-selection").map((a) => a.path.join("."));
  const codeReads = (m: FrontendManifest) =>
    m.propertyAccesses.filter((a) => a.source !== "graphql-selection").map((a) => `${a.apiCallId.split("#")[1]}:${a.path.join(".")}`);

  const SERVICE_HEADER = `import { Injectable } from '@angular/core';
import { Apollo, gql } from 'apollo-angular';
import { map } from 'rxjs/operators';
`;

  describe("apollo-angular", () => {
    it("links a local gql const used by apollo.query and follows subscribe into the result", () => {
      const m = extract({
        "a.ts": `${SERVICE_HEADER}
@Injectable()
export class JobService {
  constructor(private apollo: Apollo) {}
  load(ids: number[]) {
    const graphQuery = gql\`query($jobId: [Long]) {
  searchAoiJobByIds(jobId: $jobId) {
    id
    name
  }
}\`;
    this.apollo.query({ query: graphQuery, variables: { jobId: ids } }).subscribe((res: any) => {
      res.data.searchAoiJobByIds.forEach((j: any) => console.log(j.name));
      console.log(res.data.searchAoiJobByIds[0].id);
    });
  }
}`,
      });
      expect(endpoints(m)).toEqual(["graphql POST /graphql/query/searchAoiJobByIds"]);
      expect(m.apiCalls[0].id).toMatch(/^call:a\.ts:\d+:\d+#searchAoiJobByIds$/);
      expect(m.apiCalls[0].request).toEqual({ queryKeys: ["jobId"], bodyKeys: [] });
      expect(selectionPaths(m)).toEqual(["id", "name"]);
      expect(codeReads(m).sort()).toEqual(["searchAoiJobByIds:[].id", "searchAoiJobByIds:[].name"]);
    });

    it("locates a selection at its own line of the template", () => {
      const m = extract({
        "a.ts": `import { gql } from 'apollo-angular';
export const Q = gql\`
  query {
    jobs {
      id
      name
    }
  }
\`;`,
        "b.ts": `import { Apollo } from 'apollo-angular';
import { Q } from './a';
export class B {
  constructor(private apollo: Apollo) {}
  go() { return this.apollo.query({ query: Q }); }
}`,
      });
      const at = (path: string) => m.propertyAccesses.find((a) => a.path.join(".") === path)!;
      expect(at("id")).toMatchObject({ file: "a.ts", location: { line: 5 }, source: "graphql-selection", flow: "direct" });
      expect(at("name").location.line).toBe(6);
      expect(at("id").containingFunctionId).toMatch(/^fn:b\.ts:/);
    });

    it("resolves a gql const imported from another file, a static property and an object-literal property", () => {
      const m = extract({
        "queries.ts": `import gql from 'graphql-tag';
export const LIST = gql\`{ jobs { id } }\`;
export class Q { static ONE = gql\`query { job { name } }\`; }
export const all = { save: gql\`mutation { saveJob { id } }\` };`,
        "a.ts": `import { Apollo } from 'apollo-angular';
import { LIST, Q, all } from './queries';
export class A {
  constructor(private apollo: Apollo) {}
  run() {
    this.apollo.query({ query: LIST });
    this.apollo.query({ query: Q.ONE });
    this.apollo.mutate({ mutation: all.save });
  }
}`,
      });
      expect(endpoints(m)).toEqual([
        "graphql POST /graphql/query/jobs",
        "graphql POST /graphql/query/job",
        "graphql POST /graphql/mutation/saveJob",
      ]);
    });

    it("supports watchQuery().valueChanges, pipe(map) and class fields carrying the data to other reads", () => {
      const m = extract({
        "a.ts": `${SERVICE_HEADER}
export class A {
  jobs: any[] = [];
  constructor(private apollo: Apollo) {}
  init() {
    this.apollo.watchQuery({ query: gql\`{ jobs { id name } }\` }).valueChanges.pipe(map((r: any) => r.data.jobs)).subscribe((jobs: any[]) => {
      this.jobs = jobs;
      jobs.forEach((j) => j.id);
    });
  }
  show() { return this.jobs.map((j) => j.name); }
}`,
      });
      expect(endpoints(m)).toEqual(["graphql POST /graphql/query/jobs"]);
      expect(codeReads(m).sort()).toEqual(["jobs:[].id", "jobs:[].name"]);
    });

    it("tracks mutate results through destructuring", () => {
      const m = extract({
        "a.ts": `${SERVICE_HEADER}
export class A {
  constructor(private apollo: Apollo) {}
  save() {
    this.apollo.mutate({ mutation: gql\`mutation($i: JobInput!) { saveJob(input: $i) { id } }\` }).subscribe(({ data }: any) => {
      console.log(data.saveJob.id);
    });
  }
}`,
      });
      expect(endpoints(m)).toEqual(["graphql POST /graphql/mutation/saveJob"]);
      expect(codeReads(m)).toEqual(["saveJob:id"]);
    });

    it("emits one call per root field, keyed by alias, with the field name as the endpoint", () => {
      const m = extract({
        "a.ts": `${SERVICE_HEADER}
export class A {
  constructor(private apollo: Apollo) {}
  go() {
    this.apollo.query({ query: gql\`{ mine: jobs(limit: 1) { id } all: jobs { name } jobCount }\` }).subscribe((r: any) => {
      r.data.mine[0].id;
      r.data.all[0].name;
      r.data.jobCount;
      r.data.nothing.x;
    });
  }
}`,
      });
      expect(m.apiCalls.map((c) => [c.id.split("#")[1], c.endpointPattern])).toEqual([
        ["mine", "/graphql/query/jobs"],
        ["all", "/graphql/query/jobs"],
        ["jobCount", "/graphql/query/jobCount"],
      ]);
      expect(m.apiCalls[0].request.queryKeys).toEqual(["limit"]);
      expect(codeReads(m).sort()).toEqual(["all:[].name", "mine:[].id"]);
    });

    it("records the nested aliases of each root field on its api call", () => {
      const m = extract({
        "a.ts": `${SERVICE_HEADER}
export class A {
  constructor(private apollo: Apollo) {}
  go() {
    this.apollo.query({ query: gql\`{ stats { repairedCount: repairCount } plain { id } }\` }).subscribe((r: any) => {
      r.data.stats.repairedCount;
    });
  }
}`,
      });
      expect(m.apiCalls.map((c) => [c.id.split("#")[1], c.fieldAliases ?? null])).toEqual([
        ["stats", [{ path: [], alias: "repairedCount", field: "repairCount" }]],
        ["plain", null],
      ]);
      expect(selectionPaths(m)).toContain("repairCount");
      expect(codeReads(m)).toEqual(["stats:repairedCount"]);
    });

    it("inlines fragments interpolated from other gql consts", () => {
      const m = extract({
        "fragments.ts": `import { gql } from 'apollo-angular';
export const JOB_PARTS = gql\`fragment JobParts on Job { id name }\`;`,
        "a.ts": `import { Apollo, gql } from 'apollo-angular';
import { JOB_PARTS } from './fragments';
const Q = gql\`
  query { job { ...JobParts status } }
  \${JOB_PARTS}
\`;
export class A {
  constructor(private apollo: Apollo) {}
  go() { this.apollo.query({ query: Q }); }
}`,
      });
      expect(endpoints(m)).toEqual(["graphql POST /graphql/query/job"]);
      expect(selectionPaths(m)).toEqual(["id", "name", "status"]);
    });

    it("carries a wrapper service's result to its callers through dependency injection", () => {
      const m = extract({
        "service.ts": `${SERVICE_HEADER}
@Injectable()
export class JobService {
  constructor(private apollo: Apollo) {}
  jobs(ids: number[]) {
    return this.apollo.query({ query: gql\`query($i: [Long]) { searchAoiJobByIds(jobId: $i) { id name } }\`, variables: { i: ids } });
  }
  names(ids: number[]) {
    return this.jobs(ids).pipe(map((r: any) => r.data.searchAoiJobByIds));
  }
}`,
        "comp.ts": `import { JobService } from './service';
export class Comp {
  constructor(private service: JobService) {}
  a() { this.service.jobs([1]).subscribe((res: any) => res.data.searchAoiJobByIds.forEach((j: any) => j.name)); }
  b() { this.service.names([1]).subscribe((rows: any[]) => rows.forEach((j) => j.id)); }
}`,
      });
      const comp = m.apiCalls.filter((c) => c.file === "comp.ts");
      expect(comp.map((c) => [c.resolution, c.endpointPattern, c.id.split("#")[1]])).toEqual([
        ["wrapper", "/graphql/query/searchAoiJobByIds", "searchAoiJobByIds"],
        ["wrapper", "/graphql/query/searchAoiJobByIds", "searchAoiJobByIds"],
      ]);
      const reads = m.propertyAccesses.filter((a) => a.file === "comp.ts" && a.source !== "graphql-selection");
      expect(reads.map((a) => a.path.join(".")).sort()).toEqual(["[].id", "[].name"]);
      expect(reads.every((a) => comp.some((c) => c.id === a.apiCallId))).toBe(true);
      // The selection set is reported once, for the call that holds the document.
      expect(m.propertyAccesses.filter((a) => a.source === "graphql-selection")).toHaveLength(2);
    });

    it("reports a document that cannot be read as one call without an endpoint", () => {
      const m = extract({
        "a.ts": `${SERVICE_HEADER}
declare function build(): any;
export class A {
  constructor(private apollo: Apollo) {}
  go() {
    this.apollo.query({ query: build() });
    this.apollo.query({ query: gql\`query { broken { \` });
    this.apollo.query({ query: gql\`query { job { ...Missing } }\` });
    this.apollo.query({ query: gql\`query { job { id } } \${build()}\` });
  }
}`,
      });
      expect(m.apiCalls.map((c) => [c.protocol, c.method, c.endpointPattern, c.id.includes("#")])).toEqual([
        ["graphql", "POST", null, false],
        ["graphql", "POST", null, false],
        ["graphql", "POST", null, false],
        ["graphql", "POST", null, false],
      ]);
      expect(m.propertyAccesses).toEqual([]);
    });

    it("ignores query / mutate on receivers that are not Apollo", () => {
      const m = extract({
        "a.ts": `import { Other } from './other';
declare const gql: any;
export class A {
  constructor(private other: Other, private anything: any) {}
  go() { this.other.query({ query: gql\`{ a { b } }\` }); this.anything.mutate({ mutation: gql\`mutation { x }\` }); }
}`,
      });
      expect(m.apiCalls).toEqual([]);
    });
  });

  describe("ApolloClient", () => {
    it("treats query / mutate as Promises, through await and then", () => {
      const m = extract({
        "a.ts": `import { ApolloClient, gql } from '@apollo/client/core';
export class A {
  constructor(private client: ApolloClient<any>) {}
  async one() {
    const out = (await this.client.query({ query: gql\`{ jobs { id } }\` })).data.jobs;
    return out.map((j: any) => j.id);
  }
  two() {
    return this.client.mutate({ mutation: gql\`mutation { saveJob { name } }\` }).then((r) => r.data.saveJob.name);
  }
}`,
      });
      expect(endpoints(m)).toEqual(["graphql POST /graphql/query/jobs", "graphql POST /graphql/mutation/saveJob"]);
      expect(codeReads(m).sort()).toEqual(["jobs:[].id", "saveJob:name"]);
    });

    it("recognizes a client created in place", () => {
      const m = extract({
        "a.ts": `import { ApolloClient, InMemoryCache, gql } from '@apollo/client';
const client = new ApolloClient({ uri: '/graphql', cache: new InMemoryCache() });
export const load = () => client.query({ query: gql\`{ jobs { id } }\` });`,
      });
      expect(endpoints(m)).toEqual(["graphql POST /graphql/query/jobs"]);
    });
  });
});
