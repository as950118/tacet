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
    it("keeps `[]` for a numeric or `any` index, and for a string key reads up to the key and no further", () => {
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
      expect(reads.filter((r) => /^rows\.\[\]\.\[\]/.test(r))).toEqual([]);
      expect(reads.filter((r) => /@(6|7|8)$/.test(r))).toEqual(["lookup.[]@7", "lookup@6", "lookup@8"]);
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
  const t13 = job.z1 ? job.z1 : job.z2 ? job.z2 : job.z3;
  const t14 = job.n1 != null ? job.n1 : job.n2;
  const t15 = flag ? (job.m1 ? job.m1 : job.m2) : job.m3;
  return [t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, t11, t12, t13, t14, t15];
}`;
    const groups = () => {
      const m = extract({ "a.ts": FILE });
      return new Map(m.propertyAccesses.map((a) => [a.path.join("."), a.fallbackGroup]));
    };

    it("groups the branches of a conditional whose condition tests one of them, nested ones and `x + ''` included", () => {
      const g = groups();
      const same = (...paths: string[]) => {
        expect(g.get(paths[0])).toBeDefined();
        for (const path of paths) expect(g.get(path)).toBe(g.get(paths[0]));
      };
      same("a", "b");
      same("r", "s");
      same("z1", "z2", "z3");
      same("n1", "n2");
      same("m1", "m2");
      const ids = ["a", "r", "z1", "n1", "m1"].map((p) => g.get(p));
      expect(new Set(ids).size).toBe(ids.length);
    });

    it("leaves a conditional that picks between different fields, comparisons, templates and `&&` operands ungrouped", () => {
      const g = groups();
      const ungrouped = ["c", "d", "e", "y", "f", "g", "h", "i", "j", "k", "l.m", "l.n", "l.o", "p", "q", "t", "u", "v", "w", "x", "m3"];
      for (const path of ungrouped) expect(g.get(path), path).toBeUndefined();
    });
  });

  describe("ambiguous bindings", () => {
    /** "path@line" -> flow of the read there. */
    const flows = (files: Record<string, string>) =>
      new Map(extract(files).propertyAccesses.filter((a) => (a.mode ?? "read") === "read").map((a) => [`${a.path.join(".")}@${a.location.line}`, a.flow]));

    it("marks a parameter ambiguous when call sites pass different sources, untracked ones included (B)", () => {
      const f = flows({
        "a.ts": `import axios from 'axios';
function both(item: any) { return item.name; }
function mixed(item: any) { return item.size; }
function one(item: any) { return item.code; }
function held(item?: any) { return item.mark; }
function walk(node: any): void { node.label; node.children.forEach((c: any) => walk(c)); }
function make(): any { return { size: 1 }; }
export async function f() {
  const { data: a } = await axios.get('/api/a');
  const { data: b } = await axios.get('/api/b');
  both(a.x); both(b.y);
  mixed(a.x); mixed(make());
  one(a.x); one(a.x);
  held(a.x); held(null); held();
  walk(a.tree);
}`,
      });
      expect(f.get("x.name@2")).toBe("ambiguous");
      expect(f.get("x.size@3")).toBe("ambiguous");
      expect(f.get("x.code@4")).toBe("direct");
      expect(f.get("x.mark@5")).toBe("direct");
      expect(f.get("tree.label@6")).toBe("direct");
    });

    it("marks a class property ambiguous when it is assigned from several sources (D)", () => {
      const f = flows({
        "a.ts": `import axios from 'axios';
export class C {
  rows: any = [];
  cols: any = null;
  async load() {
    const { data } = await axios.get('/api/c');
    this.rows = data.list;
    this.cols = data.cols;
  }
  reset() { this.rows = this.build(); this.cols = []; }
  build(): any { return [{ id: 1 }]; }
  read() { return [this.rows[0].name, this.cols[0].name]; }
}`,
      });
      expect(f.get("list.[].name@12")).toBe("ambiguous");
      expect(f.get("cols.[].name@12")).toBe("direct");
    });

    it("reads an ambiguous class property as the assignment just before it in the same block", () => {
      const f = flows({
        "a.ts": `import axios from 'axios';
export class C {
  summary: any;
  async a() {
    const { data } = await axios.get('/api/a');
    this.summary = data.first;
    if (data.ok) { this.summary.left.forEach((x: any) => x.name); }
  }
  async b(flag: boolean) {
    const { data } = await axios.get('/api/b');
    this.summary = data.second;
    if (flag) this.summary = data.third;
    return this.summary.right;
  }
  async c() {
    const { data } = await axios.get('/api/c');
    this.summary = data.fourth;
    this.reset();
    return this.summary.down;
  }
  reset() { this.summary = null; }
}`,
      });
      expect(f.get("first.left@7")).toBe("direct");
      expect(f.get("first.left.[].name@7")).toBe("direct");
      expect([...f].filter(([k]) => k.endsWith("right@13")).map(([, flow]) => flow)).toEqual(["ambiguous"]);
      expect([...f].filter(([k]) => k.endsWith("down@19")).map(([, flow]) => flow)).toEqual(["ambiguous"]);
    });

    it("follows both branches of a conditional (G)", () => {
      const f = flows({
        "a.ts": `import axios from 'axios';
export async function f(flag: boolean, other: () => any) {
  const { data: a } = await axios.get('/api/a');
  const { data: b } = await axios.get('/api/b');
  const pick = flag ? a.spi : b.aoi;
  const half = flag ? a.p : other();
  const same = flag ? a.list : [];
  return [pick.vendor, half.q, same[0].v];
}`,
      });
      expect(f.get("spi.vendor@8")).toBe("ambiguous");
      expect(f.get("p.q@8")).toBe("ambiguous");
      expect(f.get("list.[].v@8")).toBe("direct");
    });

    it("marks reads under a response property overwritten from another call or an untracked value (H)", () => {
      const f = flows({
        "a.ts": `import axios from 'axios';
export async function f(compute: () => any) {
  const { data: a } = await axios.get('/api/a');
  const { data: b } = await axios.get('/api/b');
  a.groups.forEach((g: any) => { g.padList = b.pads; g.flag = true; g.items = a.items.filter(Boolean); g.extra = compute(); });
  return [a.groups[0].padList[0].groupId, a.groups[0].count, a.groups[0].flag, a.groups[0].items[0].id, a.groups[0].extra.v];
}`,
      });
      expect(f.get("groups.[].padList.[].groupId@6")).toBe("ambiguous");
      expect(f.get("groups.[].extra.v@6")).toBe("ambiguous");
      expect(f.get("groups.[].count@6")).toBe("direct");
      expect(f.get("groups.[].flag@6")).toBe("direct");
      expect(f.get("groups.[].items.[].id@6")).toBe("direct");
    });

    it("carries ambiguity to values derived from an ambiguous binding", () => {
      const f = flows({
        "a.ts": `import axios from 'axios';
function show(item: any) {
  const inner = item.child;
  return inner.name;
}
export async function f() {
  const { data: a } = await axios.get('/api/a');
  const { data: b } = await axios.get('/api/b');
  show(a.x); show(b.y);
}`,
      });
      expect([...f].filter(([k]) => k.endsWith("child.name@4")).map(([, flow]) => flow)).toEqual(["ambiguous"]);
    });

    it("keeps the other sources when every one is tracked, and none when one is untracked", () => {
      const m = extract({
        "a.ts": `import axios from 'axios';
function known(item: any) { return item.name; }
function unknown(item: any) { return item.size; }
export async function f(other: () => any) {
  const { data: a } = await axios.get('/api/a');
  const { data: b } = await axios.get('/api/b');
  known(a.x); known(b.y);
  unknown(a.x); unknown(other());
}`,
      });
      const at = (line: number) => m.propertyAccesses.find((p) => p.location.line === line)!;
      const paths = (line: number) => [at(line), ...(at(line).alternatives ?? [])].map((s) => s.path.join(".")).sort();
      expect(at(2).flow).toBe("ambiguous");
      expect(paths(2)).toEqual(["x.name", "y.name"]);
      expect(new Set([at(2), ...at(2).alternatives!].map((s) => s.apiCallId)).size).toBe(2);
      expect(at(3).flow).toBe("ambiguous");
      expect(at(3).alternatives).toBeUndefined();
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
