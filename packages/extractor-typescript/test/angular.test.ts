import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FrontendManifest } from "@tacet-api/core";
import { extractTypeScriptManifest } from "../src/index.js";

// Synthetic Angular sources. Nothing is installed, so Angular imports stay unresolved: recognition is syntactic.
describe("Angular HttpClient (synthetic project)", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tacet-angular-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function extract(files: Record<string, string>): FrontendManifest {
    const root = mkdtempSync(join(dir, "case-"));
    const all = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@env/*": ["src/environments/*"] }, experimentalDecorators: true },
      }),
      ...files,
    };
    for (const [name, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    return extractTypeScriptManifest(root);
  }

  const calls = (m: FrontendManifest) => m.apiCalls.map((c) => `${c.method} ${c.endpointPattern}`);
  const pathsAt = (m: FrontendManifest, file: string, line: number) =>
    m.propertyAccesses.filter((a) => a.file === file && a.location.line === line).map((a) => a.path.join("."));

  describe("URL constants", () => {
    const environment = `export const environment = { production: false, apiUrlLegacy: 'http://localhost:8081/api/' };`;

    it("resolves a static property initialized from an object literal imported through a path alias", () => {
      const m = extract({
        "src/environments/environment.ts": environment,
        "src/app/system-config.ts": `import { environment } from '@env/environment';
export class SystemConfig {
  public static API_SERVER_ROOT_URI: string = environment.apiUrlLegacy;
}`,
        "src/app/a.ts": `import axios from 'axios';
import { SystemConfig } from './system-config';
export function load() {
  return axios.get(SystemConfig.API_SERVER_ROOT_URI + 'analysis/aoi-job/jobSummary');
}`,
      });
      expect(calls(m)).toEqual(["GET /api/analysis/aoi-job/jobSummary"]);
    });

    it("resolves instance properties, a static property assigned after its declaration, and enum members", () => {
      const m = extract({
        "a.ts": `import axios from 'axios';
enum Api { Jobs = '/api/jobs' }
class Config {
  static ROOT: string;
  readonly base = '/api/v2/';
}
Config.ROOT = '/api/v1/';
export class Client {
  private config = new Config();
  run() {
    axios.get(Config.ROOT + 'users');
    axios.get(this.config.base + 'users');
    axios.get(Api.Jobs);
  }
}`,
      });
      expect(calls(m)).toEqual(["GET /api/v1/users", "GET /api/v2/users", "GET /api/jobs"]);
    });
  });
});
