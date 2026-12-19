import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildOntology, ProjectModel, type FrontendManifest } from "@tacet-api/core";
import { extractTypeScriptManifest, TypeScriptProject } from "../src/index.js";

// Synthetic Angular app. Nothing is installed, so Angular imports stay unresolved: recognition is syntactic.
describe("Angular components, templates and router (synthetic app)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tacet-angular-tpl-"));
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

  const lineOf = (source: string, text: string) => source.split("\n").findIndex((l) => l.includes(text)) + 1;
  const reads = (m: FrontendManifest, file: string) =>
    m.propertyAccesses.filter((a) => a.file === file && a.mode !== "write").map((a) => `${a.location.line}: ${a.path.join(".")}`);

  const service = `import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

export interface JobRow { id: number; name: string; code: string }

@Injectable({ providedIn: 'root' })
export class JobService {
  constructor(private http: HttpClient) {}
  getJobs(): Observable<{ data: { items: JobRow[]; total: number } }> {
    return this.http.get<any>('/api/jobs');
  }
}`;

  const listTs = `import { Component, OnInit } from '@angular/core';
import { Observable } from 'rxjs';
import { JobService, JobRow } from './job.service';

@Component({ selector: 'app-job-list', templateUrl: './job-list.component.html' })
export class JobListComponent implements OnInit {
  rows: JobRow[] = [];
  total = 0;
  page$: Observable<any>;
  selected: JobRow;
  constructor(private jobService: JobService) {}
  ngOnInit() {
    this.jobService.getJobs().subscribe(res => {
      this.rows = res.data.items;
      this.total = res.data.total;
    });
    this.page$ = this.jobService.getJobs();
  }
  onPick(row: JobRow, evt: any) {
    this.selected = row;
    return row.id;
  }
}`;

  const listHtml = `<h1>Jobs ({{ total }})</h1>
<ul>
  <li *ngFor="let row of rows; let i = index" [ngClass]="{ done: row?.detail?.code }">
    <span>{{ i }}: {{ row.name | date:'yyyy' }}</span>
    <app-job-card [job]="row" (picked)="onPick(row, $event)"></app-job-card>
  </li>
</ul>
<div *ngIf="page$ | async as p; else loading">{{ p.data.total }}</div>
<ng-template #loading><i>loading</i></ng-template>
`;

  const cardTs = `import { Component, EventEmitter, Input, Output } from '@angular/core';
import { JobRow } from './job.service';

@Component({
  selector: 'app-job-card',
  template: \`
    <div>{{ job.code }}</div>
    <small *ngIf="job.name">{{ job.name }}</small>
  \`,
})
export class JobCardComponent {
  @Input() job: JobRow;
  @Output() picked = new EventEmitter<JobRow>();
  describe() {
    return this.job.id;
  }
}`;

  const app = {
    "src/app/jobs/job.service.ts": service,
    "src/app/jobs/job-list.component.ts": listTs,
    "src/app/jobs/job-list.component.html": listHtml,
    "src/app/jobs/job-card.component.ts": cardTs,
    "src/app/app-routing.module.ts": `import { NgModule } from '@angular/core';
import { RouterModule, Routes } from '@angular/router';
import { JobListComponent } from './jobs/job-list.component';

const routes: Routes = [
  { path: '', redirectTo: 'jobs', pathMatch: 'full' },
  { path: 'jobs', component: JobListComponent },
  { path: 'analysis', loadChildren: './analysis/analysis.module#AnalysisModule' },
  { path: 'admin', loadChildren: () => import('./admin/admin.module').then(m => m.AdminModule) },
];

@NgModule({ imports: [RouterModule.forRoot(routes)], exports: [RouterModule] })
export class AppRoutingModule {}`,
    "src/app/analysis/analysis.module.ts": `import { NgModule } from '@angular/core';
import { AnalysisRoutingModule } from './analysis-routing.module';

@NgModule({ imports: [AnalysisRoutingModule] })
export class AnalysisModule {}`,
    "src/app/analysis/analysis-routing.module.ts": `import { NgModule } from '@angular/core';
import { RouterModule, Routes } from '@angular/router';
import { SummaryComponent } from './summary.component';
import { DetailComponent } from './detail.component';

export const routes: Routes = [
  { path: 'summary', component: SummaryComponent, children: [{ path: 'detail/:id', component: DetailComponent }] },
];

@NgModule({ imports: [RouterModule.forChild(routes)], exports: [RouterModule] })
export class AnalysisRoutingModule {}`,
    "src/app/analysis/summary.component.ts": `import { Component } from '@angular/core';
@Component({ selector: 'app-summary', template: '<router-outlet></router-outlet>' })
export class SummaryComponent {}`,
    "src/app/analysis/detail.component.ts": `import { Component } from '@angular/core';
@Component({ selector: 'app-detail', template: '<p>detail</p>' })
export class DetailComponent {}`,
    "src/app/admin/admin.module.ts": `import { NgModule } from '@angular/core';
import { RouterModule } from '@angular/router';
import { UserAdminComponent } from './user-admin.component';

@NgModule({ imports: [RouterModule.forChild([{ path: 'users', component: UserAdminComponent }])] })
export class AdminModule {}`,
    "src/app/admin/user-admin.component.ts": `import { Component } from '@angular/core';
@Component({ selector: 'app-user-admin', template: '' })
export class UserAdminComponent {}`,
  };

  const listHtmlPath = "src/app/jobs/job-list.component.html";
  const cardPath = "src/app/jobs/job-card.component.ts";

  const routes = (m: FrontendManifest) =>
    (m.routes ?? []).map((r) => `${r.path} -> ${r.component} (${r.source}) in ${r.file}`);

  describe("the synthetic app", () => {
    let m: FrontendManifest;
    beforeAll(() => {
      m = extract(app);
    });

    it("maps template reads to the .html file and line, through ngFor, async and ngIf aliases", () => {
      expect(reads(m, listHtmlPath)).toEqual([
        `${lineOf(listHtml, "{{ total }}")}: data.total`,
        `${lineOf(listHtml, "*ngFor")}: data.items`,
        `${lineOf(listHtml, "*ngFor")}: data.items.[].detail.code`,
        `${lineOf(listHtml, "row.name")}: data.items.[].name`,
        `${lineOf(listHtml, "p.data.total")}: data.total`,
      ]);
      expect(m.files.map((f) => f.path)).toContain(listHtmlPath);
    });

    it("binds a child's @Input from the parent template, for its class and its inline template", () => {
      expect(reads(m, cardPath)).toEqual([
        `${lineOf(cardTs, "{{ job.code }}")}: data.items.[].code`,
        `${lineOf(cardTs, "*ngIf")}: data.items.[].name`,
        `${lineOf(cardTs, "{{ job.name }}")}: data.items.[].name`,
        `${lineOf(cardTs, "this.job.id")}: data.items.[].id`,
      ]);
    });

    it("carries an event handler's template arguments into the component method", () => {
      expect(reads(m, "src/app/jobs/job-list.component.ts")).toContain(`${lineOf(listTs, "return row.id")}: data.items.[].id`);
    });

    it("models a component as a function owning its methods, template code and rendered children", () => {
      const byId = new Map(m.functions.map((f) => [f.id, f]));
      const list = byId.get("fn:src/app/jobs/job-list.component.ts:JobListComponent")!;
      const card = byId.get("fn:src/app/jobs/job-card.component.ts:JobCardComponent")!;
      expect(list).toMatchObject({ name: "JobListComponent", parentId: null, containingComponent: "JobListComponent" });
      expect(list.renders).toEqual([card.id]);
      const methods = m.functions.filter((f) => f.parentId === list.id).map((f) => f.name);
      expect(methods).toEqual(expect.arrayContaining(["ngOnInit", "onPick"]));
      expect(m.functions.map((f) => f.name)).not.toContain("__tacetRender");
      const access = m.propertyAccesses.find((a) => a.file === listHtmlPath && a.path.join(".") === "data.items.[].name")!;
      expect(access).toMatchObject({ containingFunctionId: list.id, containingComponent: "JobListComponent", code: "row.name" });
    });

    it("reads Angular Router routes, prefixing lazy modules loaded by string or import()", () => {
      expect(routes(m)).toEqual([
        "/admin/users -> UserAdminComponent (angular-router) in src/app/admin/admin.module.ts",
        "/analysis/summary -> SummaryComponent (angular-router) in src/app/analysis/analysis-routing.module.ts",
        "/analysis/summary/detail/:id -> DetailComponent (angular-router) in src/app/analysis/analysis-routing.module.ts",
        "/jobs -> JobListComponent (angular-router) in src/app/app-routing.module.ts",
      ]);
    });

    it("links a page to the API its component, template and child components use", () => {
      const ontology = buildOntology(new ProjectModel(m, null));
      const page = ontology.pages.find((p) => p.route === "/jobs")!;
      expect(page.component).toBe("JobListComponent");
      expect(page.apis.map((a) => a.apiKey)).toEqual(["GET /api/jobs"]);
      expect(page.apis[0].fields).toEqual(
        ["data.items", "data.items[].code", "data.items[].detail.code", "data.items[].id", "data.items[].name", "data.total"],
      );
    });
  });

  describe("syntax", () => {
    const svc = `import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
@Injectable()
export class Svc {
  constructor(private http: HttpClient) {}
  list() { return this.http.get<any[]>('/api/list'); }
}`;
    const parentTs = `import { Component, OnInit } from '@angular/core';
import { Svc } from './svc';

@Component({
  selector: 'app-parent',
  template: \`
<app-child [item]="first" [renamed]="first" [setterIn]="first" [viaMeta]="first"></app-child>
<ng-container *ngFor="let r of rows | slice:0:5; trackBy: byId">{{ r.name }}</ng-container>
<ng-template #tpl let-item><b>{{ item.zzz }}</b></ng-template>
<div *ngIf="first; else tpl"><input [(ngModel)]="first.title" #f="ngModel"> {{ f.valid }}</div>
@for (r of rows; track r.id) { <p>{{ r.label }}</p> }
@if (first) { <p>{{ first.note }}</p> }
<a [title]="first?.hint" (click)="first.clicked = \$event; mark(first)">{{ a.x }} {{ first.m1 }} {{ first.m2 }}</a>
\`,
})
export class ParentComponent implements OnInit {
  rows: any[] = [];
  first: any;
  a = { x: 1 };
  constructor(private svc: Svc) {}
  ngOnInit() {
    this.svc.list().subscribe(res => {
      this.rows = res;
      this.first = res[0];
    });
  }
  byId(i: number, r: any) { return r.tid; }
  mark(row: any) { return row.marked; }
}`;
    const childTs = `import { Component, Input } from '@angular/core';

@Component({ selector: 'app-child', template: '<i>{{ item.a }} {{ aliased.b }} {{ meta.d }}</i>', inputs: ['meta: viaMeta'] })
export class ChildComponent {
  @Input() item: any;
  @Input('renamed') aliased: any;
  meta: any;
  private held: any;
  @Input() set setterIn(value: any) { this.held = value; }
  describe() { return this.held.e; }
}`;
    const m = (() => {
      let result: FrontendManifest | undefined;
      beforeAll(() => {
        result = extract({ "src/svc.ts": svc, "src/parent.ts": parentTs, "src/child.ts": childTs });
      });
      return () => result!;
    })();
    const at = (file: string, source: string, text: string) => reads(m(), file).filter((r) => r.startsWith(`${lineOf(source, text)}:`)).map((r) => r.split(": ")[1]);

    it("covers pipes, aliases, references, ng-template variables, two-way binding and control-flow blocks", () => {
      const file = "src/parent.ts";
      const parent = (text: string) => at(file, parentTs, text);
      expect(parent("<app-child")).toEqual(["[]", "[]", "[]", "[]"]);
      expect(parent("of rows | slice")).toEqual(["[].name"]);
      expect(parent("[(ngModel)]")).toEqual(["[]", "[].title"]);
      expect(parent("@for")).toEqual(["[].id", "[].label"]);
      expect(parent("@if")).toEqual(["[]", "[].note"]);
      expect(parent("first?.hint")).toEqual(["[].hint", "[]", "[].m1", "[].m2"]);
      // `(click)="first.clicked = $event"` writes a client-side field on the response element.
      expect(m().propertyAccesses.filter((a) => a.file === file && a.mode === "write").map((a) => a.path.join("."))).toEqual(["[].clicked"]);
      // `item` of <ng-template let-item>, `f` of #f and `a` (a member holding no API data) carry nothing.
      expect(parent("let-item")).toEqual([]);
      // `mark(first)` binds the method's parameter to the template argument.
      expect(reads(m(), file)).toContain(`${lineOf(parentTs, "row.marked")}: [].marked`);
    });

    it("binds @Input('alias'), inputs: ['x: alias'] and @Input() setters in the child", () => {
      const child = (text: string) => at("src/child.ts", childTs, text);
      expect(child("{{ item.a }}")).toEqual(["[].a", "[].b", "[].d"]);
      expect(child("this.held.e")).toEqual(["[].e"]);
    });
  });

  describe("router", () => {
    const component = (name: string, selector = name.toLowerCase()) => `import { Component } from '@angular/core';
@Component({ selector: 'app-${selector}', template: '' })
export class ${name} {}`;
    const comps = {
      "src/a.component.ts": component("AComponent"),
      "src/b.component.ts": component("BComponent"),
      "src/c.component.ts": component("CComponent"),
      "src/d.component.ts": component("DComponent"),
    };

    it("reads routes kept in another file, componentless parents, eager forChild modules and wildcard routes", () => {
      const m = extract({
        ...comps,
        "src/routes.ts": `import { Routes } from '@angular/router';
import { AComponent } from './a.component';
import { BComponent } from './b.component';
export const APP_ROUTES: Routes = [
  { path: '', component: AComponent },
  { path: 'group', children: [{ path: 'b/:id', component: BComponent }, { path: '', redirectTo: 'b/1' }] },
  { path: '**', component: AComponent },
];`,
        "src/app.module.ts": `import { NgModule } from '@angular/core';
import { RouterModule } from '@angular/router';
import { APP_ROUTES } from './routes';
import { EagerModule } from './eager.module';
@NgModule({ imports: [RouterModule.forRoot(APP_ROUTES), EagerModule] })
export class AppModule {}`,
        "src/eager.module.ts": `import { NgModule } from '@angular/core';
import { RouterModule } from '@angular/router';
import { CComponent } from './c.component';
@NgModule({ imports: [RouterModule.forChild([{ path: 'eager', component: CComponent }])] })
export class EagerModule {}`,
      });
      expect(routes(m)).toEqual([
        "/ -> AComponent (angular-router) in src/routes.ts",
        "/** -> AComponent (angular-router) in src/routes.ts",
        "/eager -> CComponent (angular-router) in src/eager.module.ts",
        "/group/b/:id -> BComponent (angular-router) in src/routes.ts",
      ]);
    });

    it("mounts a lazy module under every route that loads it, with nested lazy modules", () => {
      const m = extract({
        ...comps,
        "src/app-routing.ts": `import { NgModule } from '@angular/core';
import { RouterModule } from '@angular/router';
@NgModule({
  imports: [RouterModule.forRoot([
    { path: 'one', loadChildren: './shared/shared.module#SharedModule' },
    { path: 'two', loadChildren: () => import('./shared/shared.module').then(m => m.SharedModule) },
  ])],
})
export class AppRoutingModule {}`,
        "src/shared/shared.module.ts": `import { NgModule } from '@angular/core';
import { RouterModule } from '@angular/router';
import { AComponent } from '../a.component';
@NgModule({
  imports: [RouterModule.forChild([
    { path: 'a', component: AComponent },
    { path: 'deep', loadChildren: () => import('./deep.module').then(m => m.DeepModule) },
  ])],
})
export class SharedModule {}`,
        "src/shared/deep.module.ts": `import { NgModule } from '@angular/core';
import { RouterModule } from '@angular/router';
import { DComponent } from '../d.component';
@NgModule({ imports: [RouterModule.forChild([{ path: 'd', component: DComponent }])] })
export class DeepModule {}`,
      });
      expect(routes(m)).toEqual([
        "/one/a -> AComponent (angular-router) in src/shared/shared.module.ts",
        "/one/deep/d -> DComponent (angular-router) in src/shared/deep.module.ts",
        "/two/a -> AComponent (angular-router) in src/shared/shared.module.ts",
        "/two/deep/d -> DComponent (angular-router) in src/shared/deep.module.ts",
      ]);
      expect(new Set((m.routes ?? []).map((r) => r.id)).size).toBe(4);
    });
  });

  describe("project refresh", () => {
    it("picks up an edited template and a deleted template file", () => {
      const root = mkdtempSync(join(dir, "refresh-"));
      const write = (name: string, content: string) => {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), content);
      };
      write("tsconfig.json", "{}");
      write("svc.ts", service);
      write("a.component.ts", `import { Component } from '@angular/core';
import { JobService } from './svc';
@Component({ selector: 'app-a', templateUrl: './a.component.html' })
export class AComponent {
  rows: any;
  constructor(private s: JobService) { s.getJobs().subscribe(r => { this.rows = r; }); }
}`);
      write("a.component.html", `<p>{{ rows.data.total }}</p>`);
      const project = TypeScriptProject.load(root);
      const fields = () => project.extract().propertyAccesses.filter((a) => a.file === "a.component.html").map((a) => a.path.join("."));
      expect(fields()).toEqual(["data.total"]);

      write("a.component.html", `<p>{{ rows.data.total }}</p>\n<p>{{ rows.data.items }}</p>`);
      project.refresh(["a.component.html"]);
      expect(fields()).toEqual(["data.total", "data.items"]);

      rmSync(join(root, "a.component.html"));
      project.refresh(["a.component.html"]);
      expect(fields()).toEqual([]);
    });
  });
  describe("templateUrl", () => {
    it("does not read a template outside the project root", () => {
      const outside = mkdtempSync(join(dir, "outside-"));
      writeFileSync(join(outside, "x.html"), "<p>{{ jobs.data.items }}</p>");
      const m = extract({
        "src/a.component.ts": `import { Component } from '@angular/core';
import { HttpClient } from '@angular/common/http';
@Component({ selector: 'app-a', templateUrl: '${"../".repeat(2)}${outside.split(/[\\/]/).pop()}/x.html' })
export class AComponent {
  jobs: any;
  constructor(private http: HttpClient) { this.http.get('/api/jobs').subscribe((r) => (this.jobs = r)); }
}`,
      });
      expect(m.files.map((f) => f.path).filter((p) => p.startsWith(".."))).toEqual([]);
      expect(m.propertyAccesses.filter((a) => a.file.startsWith(".."))).toEqual([]);
    });
  });
});
