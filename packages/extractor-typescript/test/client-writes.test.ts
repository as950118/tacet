import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FrontendManifest } from "@tacet-api/core";
import { extractTypeScriptManifest } from "../src/index.js";

describe("fields the frontend adds to response objects", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tacet-writes-"));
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

  const summarize = (m: FrontendManifest, mode: "read" | "write") =>
    m.propertyAccesses
      .filter((a) => (a.mode ?? "read") === mode)
      .map((a) => `${a.path.join(".")}@${a.location.line}`)
      .sort();

  const ANGULAR = `import { HttpClient } from '@angular/common/http';
import { Component } from '@angular/core';
@Component({ selector: 'x', template: '' })
export class JobList {
  jobs: any[] = [];
  constructor(private http: HttpClient) {}
  load() {
    this.http.get<any[]>('/api/jobs').subscribe((res) => { this.jobs = res; });
  }
  toggle(checked: boolean) {
    this.jobs.forEach((job) => job.isChecked = checked);
  }
  selected() {
    return this.jobs.filter((job) => job.isChecked);
  }
}`;

  it("records an assignment to a field of an element of the response as a write, not a read", () => {
    const m = extract({ "a.ts": ANGULAR });
    expect(summarize(m, "write")).toEqual(["[].isChecked@11"]);
    expect(summarize(m, "read")).toEqual(["[].isChecked@14"]);
  });

  it("records nested paths, element access, compound assignments, ++ and delete as writes", () => {
    const m = extract({
      "a.ts": `import axios from 'axios';
export async function f() {
  const { data } = await axios.get('/api/user');
  data.extra.flag = true;
  data['picked'] = 1;
  data.count += 2;
  data.visits++;
  delete data.tmp;
  return data.name;
}`,
    });
    expect(summarize(m, "write")).toEqual(["count@6", "extra.flag@4", "picked@5", "tmp@8", "visits@7"]);
    expect(summarize(m, "read")).toEqual(["name@9"]);
  });

  it("records object literals pushed, unshifted or spliced into a response array", () => {
    const m = extract({
      "a.ts": `import axios from 'axios';
export async function f(name: string) {
  const { data } = await axios.get('/api/items');
  data.items.push({ itemName: 'etc.', 'total-count': 0 });
  data.items.unshift({ name });
  data.items.splice(1, 0, { other: 1 });
  data.items.push(somethingElse);
  return data.items.map((i) => i.itemName);
}
declare const somethingElse: unknown;`,
    });
    expect(summarize(m, "write")).toEqual([
      "items.[].itemName@4",
      "items.[].name@5",
      "items.[].other@6",
      "items.[].total-count@4",
    ]);
    expect(summarize(m, "read")).toContain("items.[].itemName@8");
  });

  it("does not treat storing the response in a field as a write to the response", () => {
    const m = extract({ "a.ts": ANGULAR });
    expect(summarize(m, "write").filter((p) => !p.startsWith("[]."))).toEqual([]);
  });

  it("ignores writes to objects that are not API responses", () => {
    const m = extract({
      "a.ts": `import axios from 'axios';
export async function f() {
  const { data } = await axios.get('/api/user');
  const local = { a: 1 } as any;
  local.b = 2;
  local.list = [];
  local.list.push({ c: 1 });
  return data.name;
}`,
    });
    expect(summarize(m, "write")).toEqual([]);
  });
  it("records the keys a spread copy adds to a tracked response element, wherever the copy is stored", () => {
    const m = extract({
      "a.ts": `import { HttpClient } from '@angular/common/http';
import { Component } from '@angular/core';
@Component({ selector: 'x', template: '' })
export class ItemList {
  items: any[] = [];
  shown: any[] = [];
  constructor(private http: HttpClient) {}
  load() {
    this.http.get<any[]>('/api/items').subscribe((res) => {
      this.items = res;
      this.items = this.items.map((item) => {
        return { ...item, isDisplay: true };
      });
      this.shown.push({ ...res[0], 'row-no': 1, ...{ ignored: 1 } });
      const copy = { ...res[1], selected: false, [computed()]: 1 };
    });
  }
  visible() {
    return this.items.filter((item) => item.isDisplay);
  }
}
declare function computed(): string;`,
    });
    expect(summarize(m, "write")).toEqual(["[].isDisplay@12", "[].row-no@14", "[].selected@15"]);
    expect(summarize(m, "read")).toContain("[].isDisplay@19");
  });

  it("does not treat a spread request body or a spread of an untracked object as a write", () => {
    const m = extract({
      "a.ts": `import axios from 'axios';
export async function f(note: string, local: any) {
  const { data } = await axios.get('/api/items');
  await axios.post('/api/save', { ...data.items[0], note });
  const mine = { ...local, flag: true };
  return [mine, data.items[0].name];
}`,
    });
    expect(summarize(m, "write")).toEqual([]);
  });
});
