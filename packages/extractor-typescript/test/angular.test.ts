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

  /** Source line of the first line of `text` in `source`, 1-based. */
  const lineOf = (source: string, text: string) => source.split("\n").findIndex((l) => l.includes(text)) + 1;

  const jobModel = `export interface JobRow { id: number; name: string }
export interface JobPage { data: { items: JobRow[]; total: number } }
export interface JobFilter { page: number; size: number }`;

  const jobService = `import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { SystemConfig } from './system-config';
import { JobFilter, JobPage } from './job.model';

@Injectable({ providedIn: 'root' })
export class JobService {
  private static readonly URL = SystemConfig.API_SERVER_ROOT_URI + 'analysis/aoi-job/jobSummary';

  constructor(private http: HttpClient) {}

  getJobs(filter: JobFilter): Observable<JobPage> {
    const httpParams = new HttpParams().set('page', String(filter.page)).append('size', String(filter.size));
    return this.http.get<JobPage>(JobService.URL, { params: httpParams });
  }

  getJobsWithStatus(): Observable<HttpResponse<JobPage>> {
    return this.http.get<JobPage>(JobService.URL, { observe: 'response' });
  }

  save(name: string, line: string) {
    return this.http.post(SystemConfig.API_SERVER_ROOT_URI + 'analysis/aoi-job/save', { name, line: line });
  }
}`;

  const baseFiles = {
    "src/environments/environment.ts": `export const environment = { apiUrlLegacy: 'http://localhost:8081/api/' };`,
    "src/app/system-config.ts": `import { environment } from '@env/environment';
export class SystemConfig {
  public static API_SERVER_ROOT_URI: string = environment.apiUrlLegacy;
}`,
    "src/app/job.model.ts": jobModel,
    "src/app/job.service.ts": jobService,
  };

  describe("HttpClient calls", () => {
    it("recognizes constructor-injected HttpClient with a URL built from static properties", () => {
      const m = extract(baseFiles);
      expect(m.apiCalls.map((c) => [c.method, c.endpointPattern, c.request, c.resolution])).toEqual([
        ["GET", "/api/analysis/aoi-job/jobSummary", { queryKeys: ["page", "size"], bodyKeys: [] }, "direct"],
        ["GET", "/api/analysis/aoi-job/jobSummary", { queryKeys: [], bodyKeys: [] }, "direct"],
        ["POST", "/api/analysis/aoi-job/save", { queryKeys: [], bodyKeys: ["name", "line"] }, "direct"],
      ]);
    });

    it("reads keys from params object literals, fromObject, reassigned HttpParams and form bodies", () => {
      const m = extract({
        "a.service.ts": `import { HttpClient, HttpParams } from '@angular/common/http';
export class A {
  constructor(private http: HttpClient) {}
  literal() { return this.http.get('/api/a', { params: { q: 'x', page: 1 } }); }
  fromObject() { return this.http.get('/api/b', { params: new HttpParams({ fromObject: { a: '1', b: '2' } }) }); }
  reassigned(x: boolean) {
    let params = new HttpParams();
    params = params.set('a', '1');
    if (x) { params = params.append('b', '2'); }
    return this.http.get('/api/c', { params });
  }
  unknownParams(p: HttpParams) { return this.http.get('/api/d', { params: p }); }
  form(file: Blob) {
    const fd = new FormData();
    fd.append('file', file);
    fd.set('kind', 'x');
    return this.http.post('/api/e', fd);
  }
  formEscapes() {
    const fd = new FormData();
    fill(fd);
    return this.http.post('/api/f', fd);
  }
  urlEncoded() { return this.http.put('/api/g', new HttpParams().set('id', '1'), { params: { v: 2 } }); }
  inQuery() { return this.http.delete('/api/h?force=true'); }
}
declare function fill(fd: FormData): void;`,
      });
      expect(m.apiCalls.map((c) => [c.endpointPattern, c.request.queryKeys, c.request.bodyKeys])).toEqual([
        ["/api/a", ["q", "page"], []],
        ["/api/b", ["a", "b"], []],
        ["/api/c", ["a", "b"], []],
        ["/api/d", null, []],
        ["/api/e", ["file", "kind"], []],
        ["/api/f", null, []],
        ["/api/g", ["v", "id"], []],
        ["/api/h", ["force"], []],
      ]);
    });

    it("records form bodies as query keys and JSON bodies as body keys", () => {
      const m = extract({
        "a.service.ts": `import { HttpClient, HttpParams } from '@angular/common/http';
export class A {
  private form = new HttpParams().set('x', '1');
  constructor(private http: HttpClient) {}
  inline() { return this.http.post('/api/a', new HttpParams().set('name', 'n').append('line', 'l')); }
  held() {
    const body = new HttpParams({ fromObject: { id: '1' } });
    return this.http.post('/api/b?v=1', body);
  }
  property() { return this.http.post('/api/c', this.form); }
  typedOnly(body: HttpParams) { return this.http.post('/api/d', body); }
  json() { return this.http.post('/api/e', { name: 'n' }); }
  jsonConst() {
    const body = { name: 'n', line: 'l' };
    return this.http.post('/api/f', body);
  }
  jsonMutated() {
    const body: any = { name: 'n' };
    body.extra = 1;
    return this.http.post('/api/g', body);
  }
  unknown(body: object) { return this.http.post('/api/h', body); }
}`,
      });
      expect(m.apiCalls.map((c) => [c.endpointPattern, c.request])).toEqual([
        ["/api/a", { queryKeys: ["name", "line"], bodyKeys: [] }],
        ["/api/b", { queryKeys: ["v", "id"], bodyKeys: [] }],
        ["/api/c", { queryKeys: null, bodyKeys: [] }], // a class field may be reassigned anywhere
        ["/api/d", { queryKeys: null, bodyKeys: [] }],
        ["/api/e", { queryKeys: [], bodyKeys: ["name"] }],
        ["/api/f", { queryKeys: [], bodyKeys: ["name", "line"] }],
        ["/api/g", { queryKeys: [], bodyKeys: null }],
        ["/api/h", { queryKeys: [], bodyKeys: null }],
      ]);
    });

    it("recognizes class property and inject(HttpClient) receivers, and request(method, url)", () => {
      const m = extract({
        "a.ts": `import { inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
export class A {
  private client: HttpClient = inject(HttpClient);
  private injected = inject(HttpClient);
  run() {
    this.client.get('/api/a');
    this.injected.patch('/api/b', { x: 1 });
    this.injected.request('delete', '/api/c');
    this.injected.head('/api/d');
  }
}
export function standalone() {
  const http = inject(HttpClient);
  http.post('/api/e', {});
}`,
      });
      expect(calls(m)).toEqual([
        "GET /api/a",
        "PATCH /api/b",
        "DELETE /api/c",
        "null /api/d",
        "POST /api/e",
      ]);
    });

    it("ignores look-alike receivers", () => {
      const m = extract({
        "a.ts": `import { HttpClient } from './my-http';
import { inject } from '@angular/core';
class Fake { get(url: string) {} }
export class A {
  constructor(private http: HttpClient, private fake: Fake, private other: Other) {}
  run() { this.http.get('/api/a'); this.fake.get('/api/b'); this.other.get('/api/c'); }
}
interface Other { get(url: string): void }`,
      });
      expect(m.apiCalls).toEqual([]);
    });
  });

  describe("Observables and class state", () => {
    const component = (body: string, imports = "") => `import { Component, OnDestroy } from '@angular/core';
import { Subject } from 'rxjs';
import { map, switchMap, takeUntil, tap, filter } from 'rxjs/operators';
import { JobService } from './job.service';
import { JobRow } from './job.model';
${imports}
@Component({ selector: 'app-jobs', template: '' })
export class JobsComponent implements OnDestroy {
  rows: JobRow[] = [];
  total = 0;
  private d$ = new Subject<void>();
  constructor(private jobService: JobService) {}
${body}
  ngOnDestroy() { this.d$.next(); }
}`;

    it("follows pipe, subscribe and a class field across methods, through the injected service", () => {
      const src = component(`  load() {
    this.jobService.getJobs({ page: 1, size: 10 }).pipe(takeUntil(this.d$), map(r => r.data)).subscribe(res => {
      this.rows = res.items;
    });
  }
  names() {
    return this.rows.forEach(r => r.name);
  }`);
      const m = extract({ ...baseFiles, "src/app/jobs.component.ts": src });
      const file = "src/app/jobs.component.ts";

      const wrapper = m.apiCalls.find((c) => c.file === file);
      expect(wrapper).toMatchObject({ resolution: "wrapper", method: "GET", endpointPattern: "/api/analysis/aoi-job/jobSummary" });

      expect(pathsAt(m, file, lineOf(src, "map(r => r.data)"))).toEqual(["data"]);
      expect(pathsAt(m, file, lineOf(src, "this.rows = res.items"))).toEqual(["data.items"]);
      expect(pathsAt(m, file, lineOf(src, "this.rows.forEach"))).toEqual(["data.items", "data.items.[].name"]);
      expect(m.propertyAccesses.every((a) => m.apiCalls.some((c) => c.id === a.apiCallId))).toBe(true);
    });

    it("follows observe: 'response' through .body and ignores the rest of the HttpResponse", () => {
      const src = component(`  load() {
    this.jobService.getJobsWithStatus().subscribe(res => {
      this.total = res.body.data.total;
      console.log(res.status, res.headers);
    });
  }`);
      const m = extract({ ...baseFiles, "src/app/jobs.component.ts": src });
      const file = "src/app/jobs.component.ts";
      expect(pathsAt(m, file, lineOf(src, "res.body.data.total"))).toEqual(["data.total"]);
      expect(pathsAt(m, file, lineOf(src, "res.status"))).toEqual([]);
    });

    it("drops tracking at an operator it does not know, but keeps tracking through known ones", () => {
      const src = component(
        `  known() {
    this.jobService.getJobs({ page: 1, size: 10 }).pipe(filter(Boolean), tap(r => r.data.total)).subscribe(res => res.data.items);
  }
  unknown() {
    this.jobService.getJobs({ page: 1, size: 10 }).pipe(scan((a, r) => r), map(r => r.data)).subscribe(res => res.data.items);
  }
  custom() {
    this.jobService.getJobs({ page: 1, size: 10 }).pipe(myOperator()).subscribe(res => res.data.total);
  }
  notImported() {
    this.jobService.getJobs({ page: 1, size: 10 }).pipe(first(), map(r => r.data)).subscribe(res => res.items);
  }`,
        `import { scan } from 'rxjs/operators';
declare function myOperator(): any; declare function first(): any;`,
      );
      const m = extract({ ...baseFiles, "src/app/jobs.component.ts": src });
      const file = "src/app/jobs.component.ts";
      const at = (text: string) => pathsAt(m, file, lineOf(src, text));
      expect(pathsAt(m, file, lineOf(src, "filter(Boolean)"))).toEqual(["data.total", "data.items"]);
      expect(at("scan((a, r)")).toEqual([]);
      expect(at("myOperator()")).toEqual([]);
      expect(at("first(), map")).toEqual([]);
    });

    it("handles switchMap, subscribe({ next }), toPromise, firstValueFrom and lastValueFrom", () => {
      const src = component(
        `  flat() {
    this.jobService.getJobs({ page: 1, size: 10 })
      .pipe(switchMap(first => this.jobService.getJobs({ page: first.data.total, size: 10 })))
      .subscribe({ next: res => res.data.total, error: e => e.message });
  }
  async promised() {
    const a = await this.jobService.getJobs({ page: 1, size: 10 }).toPromise();
    a.data.items;
    const b = await firstValueFrom(this.jobService.getJobs({ page: 1, size: 10 }));
    b.data.total;
    const c = await lastValueFrom(this.jobService.getJobs({ page: 1, size: 10 }).pipe(map(r => r.data)));
    c.items;
  }
  named() {
    this.jobService.getJobs({ page: 1, size: 10 }).subscribe(this.onPage);
  }
  onPage(page: any) { page.data.items; }`,
        `import { firstValueFrom, lastValueFrom } from 'rxjs';`,
      );
      const m = extract({ ...baseFiles, "src/app/jobs.component.ts": src });
      const file = "src/app/jobs.component.ts";
      const at = (text: string) => pathsAt(m, file, lineOf(src, text));
      expect(at("{ next: res")).toEqual(["data.total"]);
      expect(at("page: first.data.total")).toEqual(["data.total"]);
      expect(at("a.data.items")).toEqual(["data.items"]);
      expect(at("b.data.total")).toEqual(["data.total"]);
      expect(at("c.items")).toEqual(["data.items"]);
      expect(at("page.data.items")).toEqual(["data.items"]);
    });

    it("binds a class property initialized from an observable", () => {
      const src = component(`  jobs$ = this.jobService.getJobs({ page: 1, size: 10 });
  load() {
    this.jobs$.pipe(map(r => r.data)).subscribe(d => {
      this.total = d.total;
    });
  }`);
      const m = extract({ ...baseFiles, "src/app/jobs.component.ts": src });
      expect(pathsAt(m, "src/app/jobs.component.ts", lineOf(src, "this.total = d.total"))).toEqual(["data.total"]);
    });

    it("does not bind a shared model class property through a non-this receiver", () => {
      const model = `export class ParamsModel { grpType = ''; }`;
      const service = `import { HttpClient } from '@angular/common/http';
import { ParamsModel } from './params.model';
export class ParamsService {
  constructor(private http: HttpClient) {}
  save(formData: FormData) {
    this.http.post('/api/params', formData).subscribe((res: any) => {
      const p: ParamsModel = new ParamsModel();
      p.grpType = res['grpType'];
    });
  }
}`;
      const other = `import { Subject } from 'rxjs';
import { ParamsModel } from './params.model';
export class Other {
  s$ = new Subject<ParamsModel>();
  run() { this.s$.subscribe((value: ParamsModel) => { if (value.grpType === 'U') { return 1; } }); }
}`;
      const m = extract({ "params.model.ts": model, "params.service.ts": service, "z-other.ts": other });
      expect(m.propertyAccesses.filter((a) => a.file === "z-other.ts")).toEqual([]);
    });

    it("does not report observable reads of a response body", () => {
      const src = component(`  load() {
    const stream = this.jobService.getJobs({ page: 1, size: 10 });
    stream.data;
  }`);
      const m = extract({ ...baseFiles, "src/app/jobs.component.ts": src });
      expect(m.propertyAccesses.filter((a) => a.file === "src/app/jobs.component.ts")).toEqual([]);
    });

    it("keeps non-JSON response types as API calls without body reads", () => {
      const m = extract({
        "a.service.ts": `import { HttpClient } from '@angular/common/http';
export class A {
  constructor(private http: HttpClient) {}
  file() { return this.http.get('/api/file', { responseType: 'blob' as 'json' }); }
  use() { this.file().subscribe(blob => blob.size); }
}`,
      });
      expect(calls(m)).toEqual(["GET /api/file", "GET /api/file"]);
      expect(m.propertyAccesses).toEqual([]);
    });
  });
});
