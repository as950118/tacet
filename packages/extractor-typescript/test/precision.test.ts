import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FrontendManifest } from "@tacet-api/core";
import { extractTypeScriptManifest } from "../src/index.js";

describe("extractor precision", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tacet-precision-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function extract(files: Record<string, string>): FrontendManifest {
    const root = mkdtempSync(join(dir, "case-"));
    const all = { "tsconfig.json": JSON.stringify({ compilerOptions: { experimentalDecorators: true } }), ...files };
    for (const [name, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    return extractTypeScriptManifest(root);
  }

  const summarize = (m: FrontendManifest, mode: "read" | "write" = "read") =>
    m.propertyAccesses
      .filter((a) => (a.mode ?? "read") === mode)
      .map((a) => `${a.path.join(".")}@${a.location.line}`)
      .sort();

  describe("element access", () => {
    it("keeps `[]` for a numeric index, and for a string key reads up to the key and no further", () => {
      const m = extract({
        "a.ts": `import axios from 'axios';
export async function f(key: string, i: number, any: any) {
  const { data } = await axios.get('/api/items');
  const first = data.items[0].name;
  const nth = data.items[i].price;
  const byKey = data.lookup[key];
  const byAny = data.lookup[any];
  const asUnion = data.lookup[Math.random() > 0.5 ? 'a' : 'b'];
  data.rows.map((row: any) => row[key]);
  data.rows.forEach((row: any, idx: number) => data.rows[idx].label);
  return [first, nth, byKey, byAny, asUnion];
}`,
      });
      const reads = summarize(m);
      expect(reads).toContain("items.[].name@4");
      expect(reads).toContain("items.[].price@5");
      expect(reads).toContain("rows.[].label@10");
      expect(reads.filter((r) => /lookup\.\[\]/.test(r))).toEqual([]);
      expect(reads.filter((r) => /^rows\.\[\]\.\[\]/.test(r))).toEqual([]);
      expect(reads.filter((r) => /@(6|7|8)$/.test(r))).toEqual(["lookup@6", "lookup@7", "lookup@8"]);
      expect(reads).toContain("rows.[]@9");
    });

    it("stops a chain at a string key: nothing past it is read", () => {
      const m = extract({
        "a.ts": `import axios from 'axios';
export async function f(key: string) {
  const { data } = await axios.get('/api/items');
  return data.groups.byId[key].members[0].name;
}`,
      });
      expect(summarize(m)).toEqual(["groups.byId@4"]);
    });
  });
  describe("alternative reads", () => {
    const FILE = `import axios from 'axios';
export async function f(flag: boolean) {
  const { data: job } = await axios.get('/api/job');
  const { data: other } = await axios.get('/api/other');
  const t1 = job.a ? job.a : job.b;
  const t2 = job.c ? 'x' : job.d;
  const t3 = flag ? other.y : job.e;
  const t4 = job.f === job.g;
  const t5 = \`\${job.h}_\${job.i}\`;
  const t6 = job.j && job.k ? 1 : 2;
  const t7 = job.l.m ? job.l.n : job.l.o;
  const t8 = job.p ? 1 : 2;
  const t9 = job.q ? 1 : 2;
  const t10 = job.r ? job.r + '' : job.s + '';
  const t11 = flag ? job.t : flag ? job.u : job.v;
  const t12 = job.w === job.x ? 'MAIL' : 'WEB';
  return [t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, t11, t12];
}`;
    const groups = () => {
      const m = extract({ "a.ts": FILE });
      return new Map(m.propertyAccesses.map((a) => [a.path.join("."), a.fallbackGroup]));
    };

    it("groups sibling fields of one receiver inside a conditional, nested ones and `x + ''` included", () => {
      const g = groups();
      const same = (...paths: string[]) => {
        expect(g.get(paths[0])).toBeDefined();
        for (const path of paths) expect(g.get(path)).toBe(g.get(paths[0]));
      };
      same("a", "b");
      same("c", "d");
      same("l.m", "l.n", "l.o");
      same("r", "s");
      same("t", "u", "v");
      const ids = ["a", "c", "l.m", "r", "t"].map((p) => g.get(p));
      expect(new Set(ids).size).toBe(ids.length);
    });

    it("leaves reads of another receiver, comparisons, templates, `&&` operands and unrelated conditionals ungrouped", () => {
      const g = groups();
      expect(g.get("e")).not.toBe(g.get("y"));
      for (const path of ["f", "g", "h", "i", "j", "k", "w", "x"]) expect(g.get(path), path).toBeUndefined();
      expect(g.get("p")).not.toBe(g.get("q"));
    });
  });

  describe("static assets", () => {
    it("does not report the bundle's own files as API calls, but keeps real endpoints under assets", () => {
      const m = extract({
        "a.ts": `import axios from 'axios';
import { HttpClient } from '@angular/common/http';
const api = axios.create({ baseURL: '/api' });
export class S {
  constructor(private http: HttpClient) {}
  load(id: string) {
    this.http.get('./assets/language/en.json');
    this.http.get('/assets/version.ini');
    this.http.get('assets/logo.svg');
    this.http.get('/assets/' + id);
    this.http.get('/assets/list');
    this.http.get('/api/assets/version.json');
    return Promise.all([axios.get('/assets/version.txt'), axios.get('/assets/tree'), api.get('/assets/x.json'), fetch('/assets/a.png')]);
  }
}`,
      });
      expect(m.apiCalls.map((c) => c.endpointPattern).sort()).toEqual(
        ["/api/assets/version.json", "/api/assets/x.json", "/assets/list", "/assets/tree", "/assets/{param}"].sort(),
      );
    });
  });
});
