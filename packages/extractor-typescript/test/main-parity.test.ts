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

  describe("fields the frontend writes", () => {
    it("still reads a field it rewrites from itself, or updates in place", () => {
      const issues = check({
        "src/a.ts": `export async function normalize() {
  const res = await fetch("/api/jobs/1");
  const job = await res.json();
  job.finishedAtt = new Date(job.finishedAtt).toISOString();
  return job.finishedAtt;
}
export async function counter() {
  const res = await fetch("/api/jobs/2");
  const job = await res.json();
  job.retryCount++;
  job.attempts += 1;
  return [job.retryCount, job.attempts];
}`,
      });
      expect(issues.filter((i) => / src\/a\.ts:1\d$/.test(i))).toEqual([
        "error FIELD_NOT_FOUND src/a.ts:10",
        "error FIELD_NOT_FOUND src/a.ts:11",
        "error FIELD_NOT_FOUND src/a.ts:12",
        "error FIELD_NOT_FOUND src/a.ts:12",
      ]);
      expect(issues.filter((i) => / src\/a\.ts:[45]$/.test(i))).toEqual([
        "error FIELD_NOT_FOUND src/a.ts:4",
        "error FIELD_NOT_FOUND src/a.ts:4",
        "error FIELD_NOT_FOUND src/a.ts:5",
      ]);
    });

    it("does not count a key of a new object spread from the response as a field of the response", () => {
      const issues = check({
        "src/a.ts": `export async function edit(value: string) {
  const res = await fetch("/api/jobs/3");
  const job = await res.json();
  const next = { ...job, nmae: value };
  return [job.nmae, next];
}`,
      });
      expect(issues).toEqual(["error FIELD_NOT_FOUND src/a.ts:5"]);
    });

    it("still excuses a field the frontend assigns, pushes, or stores back through a spread copy", () => {
      const issues = check({
        "src/a.ts": `export async function f() {
  const res = await fetch("/api/jobs/1");
  const job = await res.json();
  job.isChecked = true;
  const lres = await fetch("/api/lists/1");
  const list = await lres.json();
  list.items.push({ itemName: "etc." });
  list.items = list.items.map((item: any) => ({ ...item, isDisplay: true }));
  return [job.isChecked, list.items[0].itemName, list.items[0].isDisplay];
}`,
      });
      expect(issues.filter((i) => !i.startsWith("info CLIENT_FIELD"))).toEqual([]);
      expect(issues).toHaveLength(3);
    });
  });
  describe("a response property replaced by a value computed from itself", () => {
    it("keeps one source for `data.items = data.items.map(...)`", () => {
      const issues = check({
        "src/a.ts": `export async function f() {
  const res = await fetch("/api/lists/1");
  const data = await res.json();
  data.items = data.items.map((x: any) => ({ ...x }));
  return data.items[0].nmae;
}`,
      });
      expect(issues).toEqual(["error FIELD_NOT_FOUND src/a.ts:5"]);
    });

    it("keeps one source for a class property mapped over itself", () => {
      const issues = check({
        "src/a.ts": `export class C {
  items: any = [];
  async load() {
    const res = await fetch("/api/lists/1");
    const list = await res.json();
    this.items = list.items;
    this.items = this.items.map((x: any) => ({ ...x }));
  }
  first() { return this.items[0].nmae; }
}`,
      });
      expect(issues).toEqual(["error FIELD_NOT_FOUND src/a.ts:9"]);
    });
  });
  describe("an index Tacet cannot type", () => {
    it("reads an element through an untyped JavaScript index or an `any` index", () => {
      const issues = check({
        "src/b.js": `export async function pick(index) {
  const res = await fetch("/api/lists/2");
  const data = await res.json();
  return data.items[index].nmae;
}`,
        "src/a.ts": `export async function pick(index: any, at: unknown) {
  const res = await fetch("/api/lists/2");
  const data = await res.json();
  return [data.items[index].nmae, data.items[at as any].nmae];
}`,
      });
      expect(issues).toEqual([
        "error FIELD_NOT_FOUND src/a.ts:4",
        "error FIELD_NOT_FOUND src/a.ts:4",
        "error FIELD_NOT_FOUND src/b.js:4",
      ]);
    });

    it("lets the response decide an untyped index: a key of an object is a lookup, a number index is still an element", () => {
      const issues = check({
        "src/a.ts": `export async function f(key: any, i: number) {
  const res = await fetch("/api/jobs/1");
  const job = await res.json();
  const byKey = [job[key], job[key].x];
  const byNumber = job[i];
  return [byKey, byNumber];
}`,
      });
      expect(issues).toEqual(["error NOT_AN_ARRAY src/a.ts:5"]);
    });
  });
  describe("conditionals", () => {
    it("checks a branch on its own unless the condition tests the field of the other branch", () => {
      const issues = check({
        "src/a.ts": `export async function f() {
  const res = await fetch("/api/jobs/1");
  const job = await res.json();
  const typo = job.done ? job.finishedAt : job.startedAtt;
  const removed = job.isActive ? job.name : "-";
  const fallback = job.startedAt ? job.startedAt : job.startAt;
  return [typo, removed, fallback];
}`,
      });
      expect(issues).toEqual([
        "error FIELD_NOT_FOUND src/a.ts:4",
        "error FIELD_NOT_FOUND src/a.ts:5",
        "info FALLBACK_FIELD_NOT_FOUND src/a.ts:6",
      ]);
    });
  });
});
