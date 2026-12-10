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
    it("keeps `[]` for a numeric index and ends tracking for a string key", () => {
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
      expect(reads.filter((r) => /@(6|7|8)$/.test(r))).toEqual([]);
    });
  });
});
