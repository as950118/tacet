import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkContract, ProjectModel, type BackendManifest, type DtoInfo } from "@tacet-api/core";
import { extractTypeScriptManifest } from "../src/index.js";

/**
 * Plain `fetch` code against a Spring-shaped backend: the precision work for Angular / GraphQL code must not weaken
 * what Tacet reports here. Each case is a typo or a removed field that is an error.
 */
describe("plain fetch code keeps its errors", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tacet-parity-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const loc = { file: "X.java", line: 1, column: 1 };
  const dto = (id: string, fields: DtoInfo["fields"]): DtoInfo => ({ id, name: id, typeParameters: [], location: loc, fields });
  const scalar = (name: string) => ({ name, type: { kind: "scalar" as const, name: "String" }, nullable: true });
  const endpoint = (path: string, dtoId: string) => ({
    id: `GET ${path}`, method: "GET" as const, path, handler: "C#m", requestParams: [], requestBody: null,
    response: { kind: "dto" as const, dtoId, typeArguments: [] }, location: loc,
  });
  const backend: BackendManifest = {
    language: "java", rootDir: "/b", generatedAt: "",
    endpoints: [endpoint("/api/jobs/{id}", "Job"), endpoint("/api/lists/{id}", "List")],
    dtos: [
      dto("Job", ["done", "finishedAt", "startedAt", "name"].map(scalar)),
      dto("Item", [scalar("name")]),
      dto("List", [{ name: "items", type: { kind: "array", element: { kind: "dto", dtoId: "Item", typeArguments: [] } }, nullable: true }]),
    ],
    enums: [], serviceCalls: [], gatewayRoutes: [], contextPaths: [], warnings: [],
  };

  /** "severity CODE file:line" of every issue, sorted. */
  function check(files: Record<string, string>): string[] {
    const root = mkdtempSync(join(dir, "case-"));
    const tsconfig = { compilerOptions: { target: "es2020", strict: true, allowJs: true, lib: ["es2020", "dom"] }, include: ["src"] };
    for (const [name, content] of Object.entries({ "tsconfig.json": JSON.stringify(tsconfig), ...files })) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    const model = new ProjectModel(extractTypeScriptManifest(root), backend);
    return checkContract(model).issues.map((i) => `${i.severity} ${i.code} ${i.file}:${i.line}`).sort();
  }

  describe("a helper called from several places", () => {
    it("returns, at each call site, the value that call passed (a third, untracked caller)", () => {
      const issues = check({
        "src/a.ts": `function ok(x: any) { return x; }
export async function a() {
  const res = await fetch("/api/jobs/1");
  const job = ok(await res.json());
  return job.nmae;
}
export async function b() {
  const res = await fetch("/api/lists/1");
  const list = ok(await res.json());
  return list.items;
}
export function c(s: string) {
  return ok(JSON.parse(s));
}`,
      });
      expect(issues).toEqual(["error FIELD_NOT_FOUND src/a.ts:5"]);
    });

    it("returns, at each call site, the value that call passed (more call sites than alternatives are kept)", () => {
      const callers = Array.from({ length: 20 }, (_, i) => `export async function f${i}() {
  const res = await fetch("/api/jobs/${i}");
  return ok(await res.json()).nmae;
}`);
      const issues = check({ "src/a.ts": [`function ok(x: any) { return x; }`, ...callers].join("\n") });
      expect(issues).toHaveLength(20);
      expect(issues.every((i) => i.startsWith("error FIELD_NOT_FOUND"))).toBe(true);
    });
  });
});
