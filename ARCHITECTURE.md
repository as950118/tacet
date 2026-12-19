# Tacet Architecture

Tacet는 Backend API 변경이 기존 Frontend 코드를 깨뜨릴 가능성을 배포 전에 탐지한다.
분석은 세 단계로 명확히 분리된다.

```text
1. API 변경을 정확하게 탐지            (Backend extractor + Diff engine)
2. 변경 API ↔ Frontend 코드를 정적 추적  (Frontend index + Impact engine)
3. 정적으로 확정하기 어려운 부분만 AI 검증 (AI verification layer)
```

AI는 핵심 분석 엔진이 아니라 Verification Layer이며, AI 없이도 1~2단계 결과는 항상 나온다.

---

## 1. Architecture

```text
                      ┌──────────────────────────┐
                      │    tacet CLI (Node/TS)  │
                      └────────────┬─────────────┘
                                   │
                      ┌────────────▼─────────────┐
                      │  @tacet-api/core            │
                      │  (language-agnostic)      │
                      │  - IR schema              │
                      │  - Index store (SQLite/PG)│
                      │  - Extractor protocol     │
                      │  - Diff / Impact  (P4/P5) │
                      │  - AI provider    (P6)    │
                      └───┬──────────────────┬────┘
                          │                  │
          ┌───────────────▼──────┐   ┌───────▼──────────────────┐
          │ extractor-typescript │   │ extractor-java  (Phase 2) │
          │ in-process, ts-morph │   │ subprocess, JavaParser JAR│
          └──────────────────────┘   └───────────────────────────┘
```

### 언어 확장 구조 (Extractor Protocol)

Core는 특정 언어를 모른다. 모든 extractor는 공통 IR(`packages/core/src/ir/types.ts`)로 된
**Manifest**를 산출하고, Core는 Manifest만 소비한다.

| 종류 | 실행 방식 | 예 |
|---|---|---|
| In-process | `LanguageExtractor` 인터페이스를 구현한 JS/TS 모듈 | TypeScript (ts-morph) |
| Out-of-process | `<command> <args...> <rootDir>` 실행 → stdout에 Manifest JSON 출력 | Java (JavaParser JAR), 추후 Python/Go/Kotlin 등 |

Out-of-process extractor는 `SubprocessExtractor`(`packages/core/src/extractor/subprocess-extractor.ts`)로
연결된다. 새 언어 지원 = 해당 언어로 extractor를 작성해 IR JSON을 출력하게 하는 것. Core 수정은 필요 없다.

## 2. Module structure

```text
packages/
├── core/                  언어 비종속 엔진
│   └── src/
│       ├── ir/            IR 타입 (Frontend + Backend manifest)
│       ├── index-store/   IndexStore 인터페이스, SQL 구현, SQLite/PostgreSQL driver
│       ├── extractor/     LanguageExtractor 인터페이스, SubprocessExtractor
│       ├── analysis/      Phase 3: 연결(link), contract check, impact 질의, graph
│       ├── report/        graph renderer (Mermaid, 인터랙티브 HTML)
│       ├── config.ts      tacet.config.json (apiClientMap, linking)
│       ├── path.ts        path 정규화 (frontend/backend 공용)
│       └── ai/            Phase 6: AiProvider 인터페이스, prompt, 검증 오케스트레이션
├── extractor-typescript/  Phase 1: ts-morph 기반 Frontend 분석
│   └── src/
│       ├── analyzer.ts    데이터 흐름 추적 (symbol 기반)
│       ├── extractor.ts   Manifest 생성
│       └── endpoint.ts    URL 표현식 → path pattern, query/body key 추출
├── extractor-java/        Phase 2: Spring backend 분석
│   ├── jvm/               JavaParser 기반 extractor (Gradle → tacet-java-extractor.jar)
│   └── src/               JavaExtractor (JAR를 subprocess로 실행)
├── ai-anthropic/          Phase 6: Claude provider (@anthropic-ai/sdk)
├── mcp/                   MCP: stdio 서버, fastmcp adapter, tool 정의 (python/ 은 Python 바인딩)
└── cli/                   tacet 바이너리
    └── src/
        ├── workspace.ts   TacetWorkspace — CLI/MCP/HTTP API가 공유하는 라이브러리 진입점
        ├── server.ts      HTTP API (tacet serve): route 표 하나로 처리와 OpenAPI 문서를 만든다
        ├── program.ts     커맨드 정의
        └── format.ts      텍스트 출력

web/                       Next.js 대시보드 (Vercel): 서버에서 HTTP API를 호출해 프로젝트·API 사용 현황·페이지↔API를 보여준다
Dockerfile                 HTTP API 이미지 (Render 등, 기본 read-only; render.yaml). 배포 구성은 DEPLOY.md
```

`packages/extractor-java/`는 두 부분으로 되어 있다: `jvm/`(Gradle, JavaParser → fat JAR)과 이를 실행하는
Node 래퍼 `src/`(`JavaExtractor`, `SubprocessExtractor` 사용).

## 3. Data model (IR)

Frontend (Phase 1 구현):

| 타입 | 주요 필드 |
|---|---|
| `FileInfo` | path, imports(**resolvedFile**: tsconfig paths까지 해석된 프로젝트 파일), exports |
| `FunctionInfo` | id, name, params, returnType, calls, containingComponent, **parentId**, **invokes**, **renders** |
| `RouteInfo` | path(없으면 null), componentId, component, **source**, file, location |
| `ApiCallInfo` | endpointPattern, method, calleeExpression, **resolution**, **wrapperFunctionId**, callerFunctionId, location, arguments, **request**(queryKeys, bodyKeys), returnVarType, code |
| `PropertyAccessInfo` | apiCallId, object, **path (response body 기준)**, **flow**, location, containingFunctionId, containingComponent, code, **mode**(`read`/`write`) |

- `resolution`: `direct`(axios/fetch 직접 호출) · `wrapper`(API 호출 결과를 반환하는 함수 호출, 예: `getUser(id)`) · `config`(apiClientMap)
- `wrapperFunctionId`: wrapper 호출이 거치는 API client 함수. graph에서 `API → getUser → UserPage` 사슬과 "이 파일의 client 함수를 누가 쓰나"에 사용.
- `invokes` / `renders`: import를 따라 해석된 프로젝트 함수 호출과 JSX로 렌더하는 컴포넌트의 function id. `parentId`는 감싸는 함수(콜백 → 컴포넌트). ontology의 `calls`/`renders` 관계가 된다.
- `RouteInfo.source`: `angular-router`(`RouterModule.forRoot/forChild(routes)`, `provideRouter(routes)`의 배열. `{ path, component, children }`, `loadChildren`(문자열 `'./a/a.module#AModule'`과 `() => import('./a.module').then(m => m.AModule)`)이면 그 모듈이 `forChild`로 선언한 route를 부모 경로 아래에 붙인다. 아무 route도 싣지 않는 `forChild` 배열은 root route다. component id는 클래스의 합성 id `fn:<file>:<ClassName>`) · `vue-router`(`{ path, component }` 객체의 component가 `.vue`: `() => import("./X.vue")` 또는 import한 컴포넌트. 변수에 담긴 route 배열이 `children: [...routes]`로 spread되면 다른 파일이어도 부모 경로 아래로 합친다) · `react-router`(`<Route path element>` JSX, `{ path, element | Component | lazy, children }` 객체, `React.lazy`) · `file-system`(Next.js `pages/`·`app/**/page.tsx`, Remix/React Router `app/routes/`, `package.json` 의존성으로 판단) · `config`(`tacet.config.json`의 `routes`) · `convention`(router가 하나도 없을 때 `pages/`·`views/`·`screens/` 디렉터리의 export된 컴포넌트, path = null). element 안에 감싼 컴포넌트가 있으면 가장 안쪽 프로젝트 컴포넌트를 페이지로 본다(`<RequireAuth><Dashboard/></RequireAuth>` → Dashboard).
- `request`: 정적으로 알 수 있는 query key(URL의 `?a=`, axios `params`)와 body key(object literal). 알 수 없으면 `null` — 추측하지 않는다.
- `path`: **응답 body 기준 경로**. `res.data.user.name`(axios)이나 `(await res.json()).user.name`(fetch) 모두 `["user","name"]`로 저장된다. 배열 원소는 `"[]"`(인덱스 타입이 number이거나 타입이 정보를 주지 않는 `any`·`unknown`인 `rows[i]`. JavaScript의 `rows[index]`도 여기에 든다. 타입 없는 인덱스의 위치는 `untypedIndexes`에 남고, 계약 검사는 응답에서 그 자리가 배열이면 원소로, 객체·map이면 알 수 없는 키 조회로 보아 `NOT_AN_ARRAY`를 내지 않는다. `item[key]`·map 조회처럼 인덱스 타입이 string이거나 문자열 리터럴 union이면 필드를 알 수 없으므로 키 앞까지만 읽기로 보고 추적을 끝낸다). 따라서 Phase 5에서 DTO 필드와 바로 비교할 수 있다.
- `flow`: `direct`(응답 body임이 증명됨) · `derived`(추적 불가한 함수를 거침, 예: `transform(user).name`) · `ambiguous`(이 API로 귀속했지만 다른 출처도 같은 값에 닿음이 증명됨) → Phase 5에서 DEFINITE/POSSIBLE 판정의 근거가 된다.

GraphQL: GraphQL 연산은 별도 protocol의 endpoint로 모델링한다. `EndpointInfo.protocol` / `ApiCallInfo.protocol`은 `"rest" | "graphql"`
(없으면 `rest`)이고, `PropertyAccessInfo.source`는 `"code" | "graphql-selection"`(없으면 `code`)이다. `selection`은 gql selection set에서 온
읽기로, 리스트 위치를 알려주지 않으므로 경로에 `"[]"`가 없다. 세 필드는 index store의 `json` 컬럼에 객체째 저장되어 마이그레이션이 필요 없다.

Client write: `PropertyAccessInfo.mode`는 `"read" | "write"`(없으면 `read`)이다. `write`는 frontend가 응답 객체에 직접 필드를 붙이는 코드로,
추적 중인 응답 값(`isBody`)이 receiver인 `x.a.b = v`, `x['a'] = v`와, 추적 중인 배열에 object literal을
넣는 `arr.push({k: v})`·`unshift`·`splice(i, n, {k: v})`(literal key마다 `[...arr, "[]", k]`), 응답 객체를 spread한 복사본을 그 자리에 다시
저장하는 `x = { ...x, k: v }`·`xs = xs.map((x) => ({ ...x, k: v }))`(literal key마다 `[...x, k]`)가 해당한다. 새 객체로 끝나는 spread
(`const next = { ...x, k: v }`, 요청 body)는 응답을 바꾸지 않으므로 write가 아니다. 복합 대입(`+=` 등), `x.a++`, `delete x.a`와 우변이 같은
필드를 읽는 `x.a = f(x.a)`는 그 필드를 읽는 것이므로 read로 기록한다. `this.rows = res.items`처럼 응답을
저장하는 대입은 receiver가 응답이 아니므로 write가 아니다. write는 `ProjectModel.writes`에만 모이고 `accessesOf`·`reads`(사용처, impact, ontology,
변경 영향 분석)에는 들어가지 않으므로 백엔드 필드를 읽는 것으로 세지 않는다.

Backend: `EndpointInfo`, `DtoInfo`, `DtoFieldInfo`, `EnumInfo`, `ParamInfo`, 재귀 `TypeRef`(scalar/dto/enum/array/map/typeParameter/unknown).

## 4. TypeScript AST 분석 방법 (구현됨)

ts-morph로 프로젝트를 로드한다(`tsconfig.json`이 있으면 그대로 사용, 없으면 `**/*.ts(x)`).
root `tsconfig.json`이 없는 monorepo(Nx, pnpm workspace)에서는 import마다 가장 가까운 `tsconfig.json`/`tsconfig.base.json`의
`paths`/`baseUrl`로 해석하고, 그래도 안 되면 workspace 패키지(`package.json`의 `name` → `types`/`main`/`src/index`)로 해석한다.
`node_modules`가 설치되지 않은 CI에서도 `@shared-api` 같은 workspace import가 소스로 연결된다.
분석은 두 패스로 이루어진다.

**Pass 1 — 데이터 흐름 전파 (`DataFlowAnalyzer.propagate`)**
API 응답 값이 어디로 흘러가는지 추적한다. 변수는 이름이 아니라 **TypeScript symbol**로 식별하므로
shadowing이나 다른 파일에서 import한 함수도 정확히 구분된다. 선언 순서에 영향받지 않도록 fixpoint까지 반복한다.

추적하는 값의 종류:

| kind | 의미 | 전이 |
|---|---|---|
| `envelope` | axios response, `useQuery`/`useSWR` 결과 | `.data` → body |
| `fetchResponse` | `fetch()` Response | `.json()` → body |
| `httpResponse` | Angular `HttpResponse` (`observe: 'response'`) | `.body` → body |
| `graphqlResult` | Apollo 결과 (`apollo.query/mutate`, `valueChanges`가 내보내는 값) | `.data` → `graphqlData` |
| `graphqlData` | Apollo `data` | `.<responseKey>` → API 호출 `<callId>#<responseKey>`의 body (path `[]`) |
| `graphqlQueryRef` | `apollo.watchQuery()`가 반환한 handle | `.valueChanges` → `observable(graphqlResult)` |
| `body` | 응답 body (또는 그 하위) | `.x` → path에 x 추가 |

kind를 감싸는 container(`wrappers`)는 `query`(`.data`), `vueQuery`, `ref`(`.value`), `observable`(RxJS stream, 아래 참조)이다.

지원하는 흐름:

- 변수 할당, `await`, 괄호/`!`/`as`, `??`/`||`/`&&`/삼항
- 구조분해 `const { name } = await getUser(id)` (구조분해 자체가 필드 접근으로 기록됨)
- **Wrapper 함수 자동 추론**: `getUser()`가 `axios.get(...)`의 `.data`를 반환하면, `getUser()` 호출도 같은 endpoint의 API 호출로 인식. `userApi = { getUser: ... }` 같은 client 객체, 클래스 메서드, 다른 파일에서 import한 함수 포함. `request(url)`처럼 URL을 인자로 받으면 호출부 인자로 endpoint를 결정.
- `.then(cb)`, `.then(setUser)`
- React: `useState` setter → state 변수, JSX props → 자식 컴포넌트 파라미터(구조분해/`props.x`), `useQuery({ queryFn })`
- 배열: `.map/.forEach/.filter/.find/...` 콜백 파라미터, `for...of`
- 프로젝트 내 함수에 인자로 넘기면 파라미터로 추적, 추적 불가한 함수를 거치면 `derived`
- Angular: `HttpClient` 결과는 `observable` wrapper. `.subscribe(cb | { next })`는 cb의 첫 파라미터에 값을 묶고,
  `.pipe(...)`는 연산자를 왼쪽부터 적용하며, `.toPromise()`/`firstValueFrom`/`lastValueFrom`은 값을 꺼낸다.
  연산자는 표(`RX_OPERATORS`: 이름 → 전이)로 정의한다: `map`(콜백 결과가 새 값), `switchMap/mergeMap/concatMap/exhaustMap`(콜백이 반환한
  Observable이 새 stream), `tap`(콜백에 값을 묶고 통과), `filter/take/first/takeUntil/catchError/finalize/shareReplay/share/
  distinctUntilChanged/debounceTime/delay/retry/startWith`(통과). `rxjs`에서 import하지 않았거나 표에 없는 연산자를 만나면
  추적을 끊는다(추측하지 않음).
- Class 상태: `this.rows = res.items`는 class property의 symbol에 값을 묶고(쓰기·읽기 모두 `this.x`만; `p.x = v`처럼 다른 receiver는 공용 모델 클래스를 앱 전체로 엮으므로 묶지 않는다), 다른 메서드의
  `this.rows.forEach(r => r.name)`이 그 값을 읽는다. property 초기화(`jobs$ = this.service.getJobs()`)도 같다. 인스턴스를 구분하지
  않는다. 대입의 왼쪽(`this.rows = ...`)은 읽기로 기록하지 않는다.

**Pass 2 — 기록**
각 파일에서 File/Function/API Call/Property Access를 수집한다. Property access는 멤버 체인의 가장 바깥
노드에서 한 번만 기록하고(`user.profile.email` → `["profile","email"]`), `user.name.toUpperCase()`처럼
메서드 호출인 마지막 segment는 제외한다.

**API Call 인식 (MVP)**
- `axios.get/post/put/delete/patch`, `axios.create()`로 만든 인스턴스(다른 모듈에서 import해도 인식). 인스턴스를 만드는
  factory 함수(`createApiInstance({ baseURL })`가 `axios.create`를 반환)도 따라간다.
- 인스턴스의 `baseURL`을 정적으로 계산해 경로 앞에 붙인다: 리터럴, `const`, 템플릿, `import.meta.env.X`/`process.env.X`
  (`tacet.config.json`의 `envFiles`/`env`). 계산할 수 없으면 붙이지 않는다.
- `fetch(url, { method })` (기본 GET)
- Angular `HttpClient` (7+): 수신자의 선언 타입이 `@angular/common/http`에서 import한 `HttpClient`이면 인식한다(생성자 parameter
  property `constructor(private http: HttpClient)`, class property, `inject(HttpClient)`; node_modules 없이도 동작).
  `get/delete/head(url, opts)`, `post/put/patch(url, body, opts)`, `request(method, url, opts)`. `opts.observe: 'response'`이면 결과는
  `httpResponse`, `events`나 JSON이 아닌 `responseType`(blob/text/arraybuffer)이면 API 호출로만 남고 body 읽기는 추적하지 않는다.
  query key는 URL, `opts.params` object literal, `new HttpParams().set/append(...)` chain(`let`으로 재대입해도 따라감)과
  `{ fromObject }`에서 얻는다. body가 object literal이면 `bodyKeys`, `HttpParams`/`FormData`(form-urlencoded, Struts setter·`@RequestParam`이
  query와 똑같이 읽는다)이면 리터럴 key를 `queryKeys`에 합치고 `bodyKeys`는 `[]`이다. 일부라도 모르면 `null`.
  `HEAD`는 `HttpMethod`에 없어 method `null`로 기록한다.
- Apollo GraphQL (`apollo.ts`, `graphql.ts`): 수신자의 선언 타입이 `apollo-angular`의 `Apollo`(`constructor(private apollo: Apollo)`,
  `inject(Apollo)`)이거나 `@apollo/client`·`apollo-client`의 `ApolloClient`(타입 또는 `new ApolloClient(...)`)이면 `query({ query })`,
  `mutate({ mutation })`, `watchQuery({ query }).valueChanges`를 인식한다(node_modules 없이도 동작). 문서는 `gql` tagged template이고,
  인라인이거나 const·class property·object literal property(다른 파일에서 import해도)에 담겨 있어도 따라간다. `${FRAGMENT}`로 끼운 다른
  gql const는 fragment 정의로 모으고, `graphql` 패키지로 파싱한다. 문서는 root field마다 ApiCall 하나로 바뀐다:
  `id: "<callId>#<responseKey>"`(응답 key는 alias, 없으면 field 이름), `protocol: "graphql"`, `POST /graphql/<query|mutation|subscription>/<fieldName>`,
  `request.queryKeys`는 field에 준 argument 이름. 결과는 `observable(graphqlResult)`(ApolloClient는 Promise라 `await`/`.then`)이고
  `res.data.<responseKey>.x`가 그 root field 호출의 body 읽기가 된다. selection set은 선택된 object·leaf field마다
  `source: "graphql-selection"`인 Property Access 하나(root field body 기준 경로, `[]` 없음)가 되며 템플릿 리터럴의 그 field 줄에 위치한다.
  `...Fragment`와 `... on Type`은 풀어서 담고(fragment의 field는 spread 줄에 위치), `__typename`은 제외한다. Wrapper service가 반환하는
  `this.apollo.query(...)`는 호출부마다 `<호출부 callId>#<responseKey>` API 호출이 되고 selection은 문서를 가진 호출에만 한 번 기록한다.
  문서를 읽을 수 없으면(파싱 실패, 정적으로 못 읽는 `${...}`, 없는 fragment, operation이 둘 이상) `endpointPattern: null`인 ApiCall 하나만 남긴다(추측하지 않음).
  중첩 field의 alias(`repairedCount: repairCount`)는 selection을 스키마 이름으로 기록하고, 코드는 alias로 읽으므로 GraphQL ApiCall에 `fieldAliases`(부모의 스키마 경로 + alias → field)를 싣는다. contract 검사는 코드 읽기 경로를 이 맵으로 스키마 이름으로 번역한 뒤 대조한다.
  한계: `apollo.subscribe`와 React `useQuery`는 아직 인식하지 않는다.
- Wrapper 함수 (위 참조). `this.someService.getJobs()`처럼 DI된 service의 메서드가 `this.http.get(...)`을 반환해도 wrapper로 추론한다.
- `tacet.config.json`의 `apiClientMap` (추론이 불가능한 client용 명시적 매핑, 추론보다 우선)

URL은 정적으로 해석 가능한 경우만 패턴화한다: 문자열, 템플릿 리터럴(`` `/users/${id}` ``), 문자열 연결(`"/users/" + id`)은
`/users/{param}`이 되고, 완전히 동적인 URL은 `null`로 둔다(추측하지 않음). 문자열 `const`(`` `${BASE}/items` ``)는 값으로 치환한다.
class property 초기화(static/instance, 선언 후 한 번 대입되는 static 포함), object literal property(`environment.apiUrl`), enum 멤버도
import와 tsconfig `paths`를 거쳐 따라간다: `SystemConfig.API_SERVER_ROOT_URI + "analysis/x"` → `/api/analysis/x`.

**Vue SFC** (`vue.ts`): 각 `.vue`는 함수 대신 `fn:<file>:component` id의 컴포넌트 하나로 표현되어 script setup·template의 호출과 읽기가 모두 여기에 속하고, template에서 쓰는 컴포넌트는 `renders`로 연결된다.  `.vue` 파일은 메모리 안의 `X.vue.ts`로 분석한다(`import "./X.vue"`가 그대로 해석된다). script 블록은
원래 줄·열을 유지하고, 나머지 줄은 비운다. template은 `@vue/compiler-dom`으로 파싱해 각 표현식을 원래 줄에 TypeScript로 쓴다:
`v-for` → `for (const u of ...) {`, `v-slot` → 블록 상수, `@click` → arrow 함수. script binding 참조는 `__tacetUnref(x)`
(template의 ref 자동 unwrap), prop 참조는 `__tacetProps.x`, 자식 컴포넌트에 넘기는 값은 `__tacetRender(Comp, { prop: ... })`로
바뀌고, analyzer가 이를 자식의 `defineProps()` 결과에 연결한다. 리포트의 경로와 코드는 `.vue` 기준으로 보인다.

**Angular 컴포넌트·template** (`angular-template.ts`): `@Component` 클래스는 함수 대신 `fn:<file>:<ClassName>` id의 FunctionInfo 하나로 표현된다. 그 메서드는 `parentId`·`containingComponent`로 이 클래스에 속하고, template의 읽기·호출도 여기에 속하며, template에서 쓰는 자식 컴포넌트는 `renders`로 연결된다. template(`templateUrl` 파일 또는 inline `template`)은 `@angular/compiler`의 `parseTemplate`로 파싱해 메모리 안의 `X.component.html.__tacet.ts`(inline이면 `X.component.ts.__tacet.ts`)로 바꿔 분석한다. 각 표현식은 template에 있던 줄에 쓰이므로 리포트에는 `.html` 파일과 그 줄이 보인다(inline은 `.ts` 파일의 해당 줄). 컴포넌트 멤버 읽기 `rows`는 `__ctx.rows`가 된다(`__ctx`는 컴포넌트 클래스 타입). `*ngFor="let row of rows"` → `for (const row of __ctx.rows) {`, `*ngIf="x as y"` → `const y = __ctx.x;`(`*ngIf="x; else tpl"`·`#ref`는 template 지역 이름), `(click)="f(row, $event)"` → arrow 함수, `[(ngModel)]`·`[prop]`·`{{ }}`·`[ngClass]`는 읽기 문장, `x | async`는 Observable을 푸는 `__tacetAsync(x)`, 그 밖의 pipe는 값을 그대로 통과시킨다(`__tacetPipe`). `@if`/`@for`/`@switch`/`@let` 블록도 같은 방식으로 바뀐다. `<app-job-card [job]="row">`는 selector가 프로젝트 컴포넌트와 일치할 때 `__tacetRender(JobCardComponent, { "job": row })`가 되고, analyzer가 값을 자식의 `@Input() job`(`@Input('alias')`, `inputs: ['job: alias']`, setter input, 상속된 input 포함) 프로퍼티 symbol에 직접 묶는다. 그래서 자식의 `this.job.code`와 그 template의 `{{ job.code }}`가 부모의 API 응답 읽기가 된다. 컴포넌트 멤버는 클래스 선언 기준으로 식별한다(`this.x`로 읽은 symbol과 `__ctx.x`가 가리키는 symbol이 다를 수 있다). 한 번에 여러 hop(service → 필드 → ngFor 변수 → 자식 input → 자식 template)을 건너려면 template 파일이 있는 프로젝트는 전파를 5회 돌린다. 정적으로 알 수 없는 것은 추적하지 않는다: 선택자가 attribute·class인 컴포넌트, `ngTemplateOutlet`의 context, `@ViewChild`, signal `input()`, 인스턴스별 구분(같은 컴포넌트의 모든 인스턴스는 하나로 본다).

**함수 호출**: 프로젝트 함수의 반환값은 호출마다 인자를 parameter에 묶어 계산하고 원래 binding을 되돌린다(같은 helper를 여러 값으로
부르거나 재귀 호출해도 섞이지 않는다). 따라갈 수 없는 함수를 거친 값은 인자의 경로를 유지한 `derived`가 된다.

**출처가 여럿인 값** (`candidates.ts`): env는 symbol마다 값 하나만 들고 있으므로, 한 symbol에 닿는 모든 출처를 따로
기록한다(candidate log). 키는 symbol과 그 값을 묶은 위치다: 파라미터는 프로젝트 함수의 호출부마다(추적 불가한 인자 포함,
재귀 호출은 새 출처가 아니므로 제외), 클래스 프로퍼티는 `this.x = rhs`·선언 초기값·부모 template의 `@Input` 바인딩마다,
그 밖의 변수는 추적된 값을 묶는 위치마다. 응답 객체의 프로퍼티를 다른 API 호출의 값이나 추적 불가한 값으로 덮어쓰는
`group.padList = other.rows`도 기록한다. `null`·`undefined`·`[]`·`{}`·원시 리터럴·인자 없는 `new Model()`은 데이터가 없으므로 출처로 세지 않는다
(`this.rows = []` 뒤의 `this.rows = res.items`는 출처 하나). 위치를 키로 쓰므로 다음 전파 회차가 같은 위치를 다시 평가하면
항목이 바뀔 뿐 늘지 않는다. 전파가 고정점에 이르면 log를 한 번 해석한다: 서로 다른 (api 호출, 경로, 형태)가 둘 이상이거나
추적된 값과 추적 불가한 값이 함께 닿는 symbol, 그리고 덮어쓴 프로퍼티 아래의 경로는 `ambiguous`가 되고, 고정점까지 한 번 더
전파해 거기서 파생된 값에도 퍼뜨린다. 출처가 하나뿐이면 두 번째 전파는 돌지 않아 결과가 그대로다. `c ? a : b`는 두 가지를
모두 평가해 같은 규칙(`merge`)으로 합친다. 값은 첫 번째 출처로 귀속되고, 나머지 출처가 모두 추적된 값이면 `alternatives`
(api 호출과 경로)로 함께 기록된다(필드 진입·wrapper 변화는 출처마다 똑같이 적용하고, 한 출처라도 따라갈 수 없으면 버린다).
계약 검사는 `ambiguous` 읽기를 모든 출처에 대해 검사한다: 모든 출처가 그 필드를 갖지 않는 알려진 응답이면 error(같은 wrapper를
두 곳에서 부르는 경우 등), 한 출처라도 갖거나 검증할 수 없거나 추적 불가한 출처가 있으면 `derived`처럼 warning이다.
출처가 여럿인 클래스 프로퍼티도 `this.x = rhs` 직후에는 값이 하나다: 같은 함수 안에서 읽기를 감싸는 블록의 앞선 문장이
`this.x`에 대입하고 그 사이 문장(분기·콜백·호출하는 `this` 메서드 포함)이 다시 대입할 수 없으면, 그 읽기는 그 대입의 값을 본다.

**값 wrapper**: React Query/SWR 결과(`.data`), Vue Query 결과(`.data`가 ref), Vue `ref`/`computed`/`toRef`(`.value`),
`x.value = res.data` 대입을 추적한다. `a ?? b`/`a || b`는 왼쪽을, `a && b`는 오른쪽을 값으로 본다.
`a.metaData ?? a.meta_data`처럼 `??`/`||` 체인의 피연산자인 읽기는 `fallbackGroup`으로 묶여, 체인 중 하나라도 응답에 있으면
나머지는 `FALLBACK_FIELD_NOT_FOUND`(info)로 보고된다. 조건이 한쪽 가지의 필드를 검사하는 삼항식(`job.a ? job.a + '' : job.b + ''`, `job.a != null ? job.a : job.b`, 중첩 포함)의 같은 수신자 읽기도 한 그룹이다(수신자가 다르면 따로 검사하고, 그룹의 모든 읽기가 응답에 없으면 오류로 남는다). 조건이 다른 필드인 `job.done ? job.finishedAt : job.startedAt`이나 `job.isActive ? job.name : '-'`은 서로 다른 값 중 하나를 고르는 식이므로 묶지 않는다. 비교식·템플릿 리터럴은 묶지 않는다: `item.type === item.mailMessage`나 `` `${job.machines}_${job.jobId}` ``의 오타를 같은 식의 멀쩡한 필드가 가려 버리기 때문이다.
정적 파일 URL: `assets` 아래에서 `.json`/`.ini`/`.svg` 같은 정적 파일 확장자로 끝나는 URL(`./assets/language/en.json`, axios `baseURL` 없음)은 번들 안의 파일이라 extractor가 API 호출로 기록하지 않는다(확장자 없는 `/assets/{id}`는 API 호출이다).

## 5. Java API 분석 방법 (Phase 2, 구현됨)

`packages/extractor-java/jvm` — JavaParser 기반 독립 JAR. `java -jar tacet-java-extractor.jar <backendDir>` →
stdout에 `BackendManifest` JSON. Node 쪽 `@tacet-api/extractor-java`가 `SubprocessExtractor`로 실행한다.
JDK 17+에서 동작하며 CLI는 `tacet extract-backend <dir>`.

**이름 해석은 소스만으로 한다.** JavaSymbolSolver는 정확한 해석을 위해 Spring·Lombok 등 의존성 JAR 전체를 classpath로
요구하는데, 이는 CI에서 backend를 빌드해야 한다는 뜻이다. 대신 `SourceIndex`가 import / 같은 package /
nested type / wildcard import / static import 규칙으로 프로젝트 타입과 상수를 결정적으로 해석한다.
프로젝트 밖의 타입은 알려진 목록(String, List, Map, ResponseEntity, Page 등)으로 처리하고 나머지는 `unknown`으로 남긴다.

**Endpoint**
- `@RestController`, `@Controller`(+`@ResponseBody` 또는 `ResponseEntity` 반환), mapping이 있는 interface. `@FeignClient`/`@HttpExchange`(client)와 `src/test`는 제외.
- `@Get/Post/Put/Delete/PatchMapping`, `@RequestMapping(method=...)`(method 생략 시 5개 전부). 클래스 레벨 prefix × 메서드 path 조합.
- path의 상수 참조(`ApiPaths.USERS`, static import, `A + "/x"`)를 해석. 해석 불가 시 `<expr>` 그대로 두고 warning.
- `@PathVariable/@RequestParam/@RequestHeader`(name, required, defaultValue, Optional), `@RequestBody`(required).
  어노테이션 없는 단순 타입은 선택 query param, 객체는 필드별 query param(`@ModelAttribute` 동작). `Pageable`, `HttpServletRequest` 등 framework 파라미터는 제외.
- 반환 타입에서 `ResponseEntity/Optional/CompletableFuture/Mono/DeferredResult/...` 를 벗기고 `Flux<T>`는 배열, `void`/`Void`는 body 없음.

**DTO (Jackson 기준 JSON 형태)**
- endpoint에서 도달 가능한 타입만 수집. 상위 클래스 필드 flatten(제네릭 상위 타입은 타입 인자 치환), record component, public getter(`getX`/`isX`), interface projection.
- `@JsonProperty` 이름, `@JsonIgnore`, `@JsonIgnoreProperties`, `@JsonNaming`(snake/kebab/...), `static`/`transient` 제외.
- nullable: primitive → false, `@NotNull/@NonNull/@NotBlank/@NotEmpty` → false, `@Nullable`/`Optional` → true, 나머지 참조 타입 → true.
- Enum 값(`@JsonProperty` 반영), Spring Data `Page<T>`/`Slice<T>`는 실제 JSON 모양(`content`, `totalElements`...)의 DTO로 모델링.
- `@JsonValue` getter/field가 있는 클래스는 그 값의 타입으로 직렬화된다(`ResourceData<T> { @JsonValue List<T> getData() }` → 배열).
- 알려진 한계: 전역 Jackson 설정(`spring.jackson.property-naming-strategy`), `@JsonUnwrapped`, `@JsonValue` enum(warning), Kotlin 소스.

**Struts2 액션 (`StrutsActionExtractor`)**
- backend 아래(build/target/node_modules/`src/test` 제외) 루트가 `<struts>`인 모든 `*.xml`을 읽는다(`<include>`를 따라가지 않고 전부 스캔).
  JDK DOM으로 파싱하되 DTD/외부 엔티티는 로드하지 않는다(네트워크 접근 없음, XXE 안전). `abstract="true"` package는 건너뛴다.
- path = `<package namespace>` + `<action name>`(`*` → `{param}`, `{param2}`...). 확장자는 `<constant>` 또는 `struts.properties`의
  `struts.action.extension`(기본 `action,,`)에서 읽고, 빈 항목은 확장자 없는 path다(`,do,action` → `/x`, `/x.do`, `/x.action`).
  Struts는 HTTP method를 제한하지 않으므로 확장자마다 GET/POST/PUT/DELETE/PATCH 5개를 낸다. handler는 `fqcn#method`(기본 `execute`).
- 응답: 첫 `type="json"` result의 `root` param이 가리키는 property 타입. property는 `getX()`와 Lombok(`@Getter`/`@Data`/`@Value`, field 또는 class)에서
  만들고 source 상위 클래스까지 따라간다. `root`가 없으면 action 자신의 getter property를 DTO로 쓴다. 
  응답이 `null`이면 "body가 없음이 증명됨"이라는 뜻이라, result type은 `StrutsResultType` 표로 분류한다. 유효 type은 result의 `type`, 없으면 `<package>` `extends` 체인에서
  가장 가까운 `<result-type default="true">`, 그것도 없으면 `dispatcher`다. `json`은 위처럼 모델링, `redirect`/`redirectAction`/`httpheader`는 `null`(body 없음),
  그 외(`dispatcher`(JSP), `freemarker`, `velocity`, `stream`, `plainText`, `chain`, 커스텀/모르는 type)는 body는 있으나 모양을 모르므로 `unknown`(`Struts <type> result`)이고
  검증 불가(UNVERIFIABLE)로 남는다(에러 아님). result가 여러 개면 `success`(이름 생략 시 기본값), 없으면 첫 result가 결정한다. result가 하나도 없는 action도 `unknown`이다.
- 제네릭 root(`ResponseBodyDto<Object>`)는 action 메서드의 `<root>.setData(arg)` 호출에서 타입 인자를 추론한다. `arg`는 지역 변수/파라미터/필드의
  선언 타입, `new X()`, 캐스트, source에 있는 메서드의 반환 타입(`service.load(..)`)이어야 한다. 그 외에는 `unknown`으로 둔다.
- 요청 파라미터: setter property(상위 클래스 포함, Lombok `@Setter`/`@Data` 포함)를 `source: "query"`, `required: false`로 낸다. 객체 property는
  OGNL처럼 `filter.lotName`도 함께 낸다(깊이 3). json root property, `@Autowired` 주입 필드, `HttpServletRequest`/`session` 같은 Aware 속성은 제외.
- 알려진 한계: `<default-class-ref>`/`<global-results>`, `class`/`method`의 `{1}` 치환
  (handler가 `fqcn#{1}`로 남고 응답은 `unknown`/null), Spring bean id로 지정된 class(소스에서 못 찾으면 warning, 응답 없음), 점이 있는 `root`(`a.b`),
  action 안의 다른 메서드를 거쳐 `setData`를 부르는 경우, JSON body 입력(`requestBody`는 항상 없음), endpoint 위치는 XML이 아니라 handler 메서드.

**서비스 간 호출 · 설정**
- `@FeignClient` interface(Spring MVC mapping 어노테이션, `url`/`name`, `path`)와 `@HttpExchange` interface(`@Get/Post/...Exchange`)의
  메서드를 `serviceCalls`로 추출한다. 다른 파일에서 그 이름의 메서드 호출(또는 메서드 참조)이 없으면 `referenced: false`
  (이름 기준이라 "확실히 안 쓰인다"만 말할 수 있다).
- `src/main/resources` 아래 `*.yml|*.yaml|*.properties`를 줄 단위로 읽어 `server.servlet.context-path`(`${X:/api}`는 기본값)와
  Spring Cloud Gateway 라우트(`id`, `uri`, `Path=`, `RewritePath=`, `StripPrefix=`, `PrefixPath=`, 펼친 `name`/`args` 형식,
  `.properties`의 `routes[i]`)를 `contextPaths`, `gatewayRoutes`로 넣는다. Java DSL(`RouteLocatorBuilder`) 라우트는 읽지 않는다.

**GraphQL SDL (`GraphqlSchemaExtractor`, graphql-java 22.3)**
- `src/main/resources` 아래(build/target 등 제외) `*.graphqls` / `*.graphql`을 파일별로 파싱해 type·extension을 모은다(여러 모듈·디렉터리에 나뉜 스키마와
  `extend type Query`를 지원, 파일을 따로 파싱하므로 location이 정의된 파일을 가리킨다). 파싱 실패 파일은 warning 후 건너뛴다.
- 백엔드가 GraphQL을 서빙한다는 근거가 있을 때만 스키마를 읽는다: build 파일(`build.gradle(.kts)`, `pom.xml`)에 GraphQL 서버 라이브러리
  (`graphql-java`·kickstart, `spring-graphql`/`spring-boot-starter-graphql`, `com.netflix.graphql.dgs`)가 있거나, resolver 클래스
  (`@QueryMapping` 등 Spring for GraphQL·DGS annotation, `GraphQLQueryResolver` 구현, 해당 패키지 import)가 있어야 한다. 근거가 없으면
  스키마 파일 수를 warning으로 남기고 endpoint를 만들지 않는다(클라이언트용 스키마 사본을 서버 API로 오인하지 않도록).
- 루트 타입은 `schema { query: X }` 블록이 있으면 그것, 없으면 `Query`/`Mutation`/`Subscription`. 루트 필드마다 endpoint 하나:
  `id = "POST /graphql/<query|mutation|subscription>/<field>"`, `protocol: "graphql"`, `handler = "<RootType>#<field>"`, `response` = 필드 반환 타입,
  `requestParams` = 인자(`source: "query"`, `required` = `!` 이고 기본값 없음). 인자의 input type은 DTO로 등록된다.
- endpoint에서 도달 가능한 type만 DTO(`graphql:<Name>`)로 수집한다. object / interface(자기 필드) / input → DTO, enum(extend 값 포함) → `EnumInfo`,
  scalar(내장·custom) → `scalar`, `[T]` → `array`, `T!` → `nullable: false`. union은 `unknown` + warning.

## 6. API ↔ TypeScript 연결 방법 (Phase 3, 구현됨)

`core/src/analysis/link.ts` — `EndpointLinker`

- 양쪽 path를 같은 `normalizePath`로 정규화(`{id}`, `{id:\\d+}`, `:id`, 템플릿 변수 → `{param}`)하고 segment 단위로 비교.
- backend `{param}`은 frontend의 어떤 segment(`/users/42` 포함)와도 맞는다. frontend 동적 segment vs backend literal은 약한 일치로, `/users/${x}`는 `/users/search`보다 `/users/{id}`를 우선한다.
- 결과: `matched` · `method-mismatch`(path는 있으나 method가 다름, 가능한 method 목록 제공) · `not-found`(유사 endpoint 제안) · `unresolved`(URL을 정적으로 알 수 없음).
- `linking.frontendBasePath`(axios baseURL 등) / `linking.backendBasePath`(context-path) 설정으로 prefix 차이를 맞춘다.
- GraphQL: `protocol: "graphql"` 호출은 graphql endpoint와만, 정규화된 path(`/graphql/<op>/<field>`)가 정확히 같을 때 `matched`(`method-mismatch` 없음, 같은 operation의 유사 field를 제안).
  `frontendBasePath` / `backendBasePath` / `pathRewrites` / gateway는 적용하지 않고, REST 호출은 graphql endpoint와 절대 맞지 않는다. gateway 라우트 판정(`usage`)은 graphql endpoint에 `null`.
- contract 경로 검사(`type-path.ts`): `source: "graphql-selection"` 읽기는 배열 타입을 만나면 `[]` 없이도 원소로 내려간다. 코드 읽기는 기존대로 엄격하다.
  변경 영향(`impact.ts`, `change-impact.ts`)의 경로 비교도 selection 읽기에는 `"[]"`를 무시한다(`pathFor`).
- 링크는 저장하지 않고 조회 시 `ProjectModel`이 계산한다. frontend/backend 어느 쪽만 다시 추출해도 즉시 반영된다.

## 7. Index schema (SQLite / PostgreSQL)

저장 계층은 세 층이다.

- `IndexStore` (interface): 한 프로젝트의 사실·관계 읽기/쓰기. workspace, CLI, MCP, HTTP API는 이것만 쓴다.
- `IndexDatabase`: 여러 프로젝트를 담는 DB(`openIndexDatabase(location)`, `project(name)`, `listProjects()`).
- `SqlDriver`: `?` placeholder SQL을 실행하는 최소 인터페이스(`all`, `run`, `exec`, `transaction(work, lock)`).
  - SQLite: `node:sqlite`(Node 22.13+ 내장, native 빌드 없음). 동기 API라 같은 프로세스의 쓰기는 파일별 mutex로 직렬화한다.
  - PostgreSQL: `pg`(처음 쓸 때 로드). 테이블은 URL의 `?schema=`(기본 `tacet`)에 만들고, 쓰기 transaction은
    `pg_advisory_xact_lock(project)`으로 프로세스·머신 간에도 직렬화한다. 텍스트 컬럼은 `COLLATE "C"`라 정렬 결과가 SQLite와 같다.

SQL 구현(`SqlIndexStore`)은 하나이고 두 DB에서 공통으로 되는 문법만 쓴다(`ON CONFLICT … DO UPDATE`, 다중 row `INSERT`,
`CAST(COUNT(*) AS INTEGER)`). JSON 함수 대신 조회에 필요한 값(`entities.route_path`, `component`)은 컬럼으로 둔다.
다른 저장소(예: 원격 서비스)는 `IndexStore`를 직접 구현하면 된다.

**계정 테이블 (`packages/core/src/platform/`)**: 같은 DB(Postgres는 같은 `?schema=`)에 회원·워크스페이스 테이블을 둔다
(`users`, `sessions`, `workspaces`, `workspace_members`, `workspace_invites`, `workspace_projects`, `workspace_slug_aliases`). index와 수명주기가 다르다.
index는 캐시라서 `SCHEMA_VERSION`이 바뀌면 다시 만든다. 계정 데이터는 유일한 원본이라서 번호 붙은 마이그레이션(`PLATFORM_MIGRATIONS`,
`platform_migrations` 테이블)으로만 바꾼다. index 재생성은 자기 테이블만 이름으로 지우므로 계정 테이블은 남는다. 마이그레이션은
`platform-migrations` lock 아래 한 번만 실행되고, 이 버전이 모르는 더 새 마이그레이션이 적용된 DB는 거부한다. 외래 키를 쓰므로 SQLite
연결은 `PRAGMA foreign_keys = ON`으로 연다. 워크스페이스의 프로젝트는 `workspace_projects.index_key`로 index의 프로젝트 이름을
가리킨다. 그래서 프로젝트 이름을 바꿔도 index는 그대로다. 설계 근거는 `.company-os/projects/apilens-platform/adr/ADR-0002-auth-and-tenancy.md`.

index는 extractor manifest의 **캐시**다. 각 row는 IR 객체 JSON 전체 + 조회용 컬럼만 가진다(외래키 없음, schema
version이 다르면 재생성). 모든 테이블의 기본키 앞에 `project`가 붙는다(아래에서는 생략).

```sql
index_meta(project, key, value)   -- schemaVersion(project ''), language, rootDir, generatedAt, config, backend.*
files(id, file, json)
functions(id, file, name, json)
api_calls(id, file, method, endpoint_pattern, json)
property_accesses(id, file, api_call_id, json)
routes(id, file, json)
endpoints(id, file, method, path, json)
dtos(id, file, name, json)
enums(id, file, name, json)
service_calls(id, file, method, path, json)  -- Feign / @HttpExchange 요청 (gatewayRoutes, contextPaths는 index_meta backend.*)

-- 관계 (위 사실에서 파생, frontend/backend가 index될 때마다 한 transaction으로 다시 씀)
entities(id, class, label, file, line, status, json)              -- Page, Component, Hook, ApiClient, Function, Endpoint, Controller, Dto, DtoField, Enum, File
relations(subject, predicate, object, inferred, json)             -- PK(subject, predicate, object), json = evidence(file:line, code), via
page_apis(page, endpoint, api_key, status, via, fields, common)   -- usesApi: 페이지 → API, 호출 경로와 읽는 필드
related_pages(page, related, shared, apis)                        -- 공통 API를 뺀 API를 함께 쓰는 페이지 (페이지당 상위 8개)
```

**공통 API**: 전체 페이지의 25% 이상(최소 8개, `tacet.config.json`의 `commonApis`로 변경)이 쓰는 API(레이아웃의 권한 조회, 아이콘 fetch 등)는 Endpoint의
`attributes.common`과 `page_apis.common`으로 표시된다. 이런 API는 모든 페이지를 서로 잇기 때문에(CMP400: API를 공유하는
페이지 쌍 131,903 → 공통 API 제외 시 1,633) 관련 페이지 계산과 HTML의 기본 보기에서 빠진다.
페이지 ↔ API는 양방향으로 번갈아 펼치면 끝이 없으므로, 그래프는 한 방향(페이지면 아래, API면 위)만 펼치고 "관련 페이지"는
선이 아닌 순위 목록으로 보여준다. 서로 렌더/호출하는 컴포넌트·함수(강연결요소)는 그래프에서 노드 하나로 합쳐 그린다.
기준은 index될 때마다 저장된 사실로 다시 계산되고(`index_meta.relations.commonApis`), 다른 config로 조회하면 관계 테이블을
다시 만든다. HTML 탐색기는 같은 계산을 브라우저에서 다시 할 수 있어서, 보는 사람별 설정(localStorage)을 적용해도 index DB는
바뀌지 않는다: 프로젝트 기준은 팀·CI가 공유하는 config에, 개인화는 각자의 브라우저에 둔다.

**미사용 API** (`analyzeUsage`, `tacet unused`): 여러 frontend index(같은 backend)의 연결된 호출과, `serviceCalls`를
`EndpointLinker.linkServiceCall`(선언된 path, 그리고 context path를 뗀 path로 시도; frontend의 base path·rewrite는 적용하지
않음)로 연결한 결과를 endpoint별로 합친다. gateway 노출 여부는 라우트의 `Path` 패턴에 StripPrefix → RewritePath(Java 정규식을
JS로, `${name}`/`$\{name}` 치환) → PrefixPath를 적용하고 context path를 뗀 패턴과 endpoint path(경로변수 정규식 제약 포함)를
비교해 정한다. Endpoint entity에는 `attributes.serviceCallers`가 붙는다.

관계 테이블은 ontology(`buildOntology`, 모든 frontend 함수 포함)를 그대로 저장한 것이다. `tacet relations`, MCP `relations`,
Python `relations()`가 이 테이블을 읽고, SQL로 직접 조회할 수도 있다.

**Incremental 갱신**: `writeManifest`는 전체를 지우고 다시 쓰지 않는다. row JSON을 비교해 바뀐 row만
upsert/delete하고, 영향받은 **파일 목록**을 돌려준다. ID는 위치 기반(`call:<file>:<line>:<col>`)이라 바뀌지 않은
코드는 같은 row로 유지된다. 분석 자체는 cross-file 흐름(wrapper, JSX props) 때문에 프로젝트 전체를 대상으로 하되,
`TypeScriptProject.refresh(files)`로 바뀐 파일만 다시 읽는다(MCP 같은 상주 프로세스에서 AST 재사용).

## 8. API change detection (Phase 4, 구현됨)

`core/src/analysis/diff.ts` — `diffBackends(before, after)`

두 `BackendManifest`를 endpoint id(`METHOD path`)로 맞추고 타입을 재귀적으로 비교한다. 제네릭은 양쪽에서 각각
치환하고 순환 DTO는 방문 집합으로 멈춘다. 모든 변경은 frontend index와 같은 **body 기준 path**(`data.[].name`,
`"[]"` 배열 원소, `"*"` map 값)로 표현된다.

| 대상 | 변경 | breaking (frontend 관점) |
|---|---|---|
| endpoint | removed / moved(같은 handler의 path 변경) / added | removed, moved |
| parameter | added / removed / type / optional→required | 필수 추가, 필수화, JSON 타입 변경 |
| request body | added / removed, 필드 added(필수) / removed / nullable→non-null | 필수 필드 추가·필수화 (삭제는 Jackson 기본 설정상 무해) |
| response | 필드 removed / type / nullable / 배열↔객체 / enum 값 | 삭제, JSON 타입 변경, nullable화, shape 변경, enum 값 삭제 |

타입 비교는 JSON 수준 범주(number / string / boolean / object / array)로 breaking 여부를 판단한다.
`Integer → Long`은 변경으로 기록하되 breaking이 아니다.

## 9. Static impact analysis (Phase 5, 구현됨)

`core/src/analysis/change-impact.ts` — `analyzeChangeImpact(frontend, before, after)`

frontend 호출은 **before** 계약에 연결한다(코드가 작성된 기준). breaking 변경마다 해당 endpoint의 호출/필드 읽기를
path로 매칭해 등급을 매긴다.

| 변경 | DEFINITE | LIKELY | POSSIBLE |
|---|---|---|---|
| endpoint 삭제 | 모든 호출 | | |
| endpoint 이동 | URL을 직접 쓰는 호출 | | client 함수를 거치는 호출 |
| 필드 삭제 | 그 path(이하)를 읽음 | | 추적 불가 함수를 거쳐 읽음(`derived`), 출처가 여럿(`ambiguous`) |
| 타입 변경 | | 그 path를 읽음 | derived, ambiguous |
| 배열↔객체 | 그 아래를 읽음 (`tags[0]`, `tags.length`) | 값 자체를 사용 | derived, ambiguous |
| nullable화 | | 그 아래를 읽음 (`profile.email`) | 값 자체를 사용 |
| enum 값 삭제 | | | 그 필드를 읽음 |
| 필수 param/body 필드 추가 | 보내지 않음이 확인됨 | | request key를 정적으로 알 수 없음 |

같은 위치에 여러 변경이 걸리면 한 항목으로 합치고(가장 높은 등급 + 모든 이유), endpoint와 전체 결과는
DEFINITE가 있으면 `FAIL`, LIKELY/POSSIBLE만 있으면 `WARNING`, 없으면 `PASS`. Text / JSON / Markdown(PR 코멘트용,
`core/src/report/markdown.ts`)으로 출력한다.

## 10. AI verification (Phase 6, 구현됨)

AI는 분석 엔진이 아니라 **검증 레이어**다. 정적 분석이 확정하지 못한 위치만 다시 보고, 근거 없는 판단은 받지 않는다.

```text
ChangeReport ──▶ verifyChangeReport (core, vendor 중립)
                  ├─ 대상: LIKELY / POSSIBLE site만 (DEFINITE는 전송·변경 안 함), endpoint당 최대 25개
                  ├─ 입력: 변경 목록 + 변경 전/후 응답 스키마(TS 형태) + 후보 위치 + 코드 snippet
                  │        (후보 ±6줄, 데이터를 가져온 API 호출 ±3줄, 파일별로 병합) — repository 전체 X
                  ├─ buildVerificationPrompt → AiProvider.verify → 구조화된 verdicts
                  └─ 검증: evidence(file, line, code)가 보낸 snippet의 해당 줄(±1)에 실제로 있어야 함
                           없으면 UNKNOWN으로 강등, 누락된 id도 UNKNOWN
```

`core/src/ai/`

| 파일 | 역할 |
|---|---|
| `types.ts` | `AiProvider { name, model, verify(request) }`, request/verdict 타입 |
| `prompt.ts` | 모든 provider가 그대로 보내는 system/user prompt |
| `schema-render.ts` | DTO를 frontend가 받는 JSON 모양(`{ age: number; profile: {...} \| null }`)으로 렌더링 |
| `verify.ts` | 후보 선택, snippet 수집, 동시 실행(기본 3), evidence 검증, 결과 병합 |

결과 판정 (endpoint 단위): DEFINITE 존재 → FAIL · AI FAIL → FAIL · 모든 후보 PASS → PASS · 그 외(WARNING, UNKNOWN,
호출 실패) → WARNING. `staticResult`를 함께 보존하므로 AI가 무엇을 바꿨는지 추적할 수 있다.

**Provider** — `packages/ai-anthropic` (`AnthropicProvider`)
- 공식 `@anthropic-ai/sdk`의 `client.beta.messages.parse` + `betaZodOutputFormat`(구조화된 출력)로 스키마에 맞는 verdict만 받는다.
- 기본 모델 `claude-opus-5`(`--model` / `TACET_AI_MODEL`), adaptive thinking, `--effort` 선택.
- 서버 측 refusal fallback(`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`) 사용. `refusal` / `max_tokens` stop reason은 오류로 처리.
- 인증은 SDK 기본 해석 순서(`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ant auth login` profile).
- 다른 provider(OpenAI, 로컬 LLM)는 `AiProvider`를 구현한 패키지를 추가하고 `createAiProvider`(`packages/cli/src/ai.ts`)에 등록한다. prompt와 검증 로직은 공유된다.

## 11. Frontend 변경 검사 · 영향 범위 탐색 (Phase 3, 구현됨)

**Contract check** (`core/src/analysis/contract.ts`, `tacet check`)

frontend의 API 사용을 실제 backend 계약과 대조한다. 범위를 파일로 제한하면 해당 파일의 호출 + 해당 파일이 읽는
응답(다른 파일에서 호출해 props로 넘어온 것 포함)을 검사하고, 호출이 그 파일에 있으면 다른 파일의 필드 읽기까지 검사한다.

| code | severity | 의미 |
|---|---|---|
| `ENDPOINT_NOT_FOUND` | error | backend에 해당 endpoint 없음 (유사 endpoint 제안) |
| `METHOD_MISMATCH` | error | path는 있지만 그 HTTP method는 없음 |
| `FIELD_NOT_FOUND` | error (derived·ambiguous면 warning) | 응답 타입에 없는 필드 읽기, 오타면 `Did you mean` |
| `NOT_AN_ARRAY` / `NOT_AN_OBJECT` | error (derived·ambiguous면 warning) | 객체를 배열처럼, enum/scalar를 객체처럼 사용 |
| `NO_RESPONSE_BODY` | error (derived·ambiguous면 warning) | body가 없는 endpoint의 응답을 읽음 |
| `UNKNOWN_BODY_FIELD` / `MISSING_BODY_FIELD` | warning | request DTO에 없는 key / 필수(non-null) 필드 누락 |
| `UNKNOWN_QUERY_PARAM` / `MISSING_QUERY_PARAM` | warning | 받지 않는 query param / 필수 param 누락 |
| `UNRESOLVED_ENDPOINT`, `UNVERIFIABLE_FIELD` | info | 정적으로 확정 불가 (추측하지 않음) |
| `FALLBACK_FIELD_NOT_FOUND` | info | `??`/`||` 체인의 대안 필드가 없지만 같은 체인의 다른 대안은 있음 |
| `CLIENT_FIELD` | info | 응답에 없는 필드지만 frontend가 그 응답 객체에 직접 쓴 필드(`job.isChecked = true`, `arr.push({ itemName })`) |

`CLIENT_FIELD`: 응답 타입에 없는 필드 읽기(`no-such-field`)는, 같은 endpoint(link된 endpoint id)에 같은 경로이거나 누락된 segment까지 닿는
경로의 write(`mode: "write"`)가 어디에든 있으면 `FIELD_NOT_FOUND` 대신 info로 내려간다. 비교 경로는 `pathFor`와 같은 규칙으로 읽기의 `source`에
맞춰(GraphQL selection은 `[]` 제거) 정규화한다. 기존 필드 자체를 덮어쓰는 write(`row.meta = x`)는 그 아래의 없는 필드(`row.meta.size`)를
설명하지 않는다. write 자체는 이슈를 만들지 않는다.

응답 path 검사는 제네릭을 치환하며(`ApiResponse<Page<User>>`의 `data.content[].name`), 배열 원소(`[]`), map 값,
문자열/배열의 `length`를 이해한다. 결과: `PASS` / `WARNING` / `FAIL`, `--fail-on`으로 CI exit code 결정.

**Frontend 변경 흐름**

```bash
tacet index ./frontend --changed-since origin/main --check   # 갱신 → 사용 API 목록 → 계약 검사
tacet index ./frontend --files src/pages/User.tsx --check
```

**Impact explorer** (`core/src/analysis/impact.ts`, `tacet impact`) — 실제 변경 없이 영향 범위를 본다.

| 질의 | 결과 |
|---|---|
| `--api "GET /users/{id}"` | 호출 위치(client 함수 경유 포함), 읽는 필드별 위치, 파일·컴포넌트 수 |
| `--file src/api/user.ts` | 이 파일이 쓰는 API, 여기 정의된 client 함수와 그 호출처, import하는 파일(전이), blast radius |
| `--field UserResponse.name` | 이 필드를 반환하는 모든 endpoint 경로(`[].name`, `content[].name`, `data.name`)와 읽는 위치 |
| `--search <text>` | API·파일·함수·컴포넌트·DTO·필드 통합 검색 (각각 영향 API/파일 수) |
| `--summary` | API를 영향 파일 수로 정렬, 파일을 사용 API 수로 정렬, 아무도 안 쓰는 backend endpoint |

**Graph** (`core/src/analysis/graph.ts`, `core/src/report/`)

```text
endpoint ──calls──▶ api client fn ──calls──▶ caller fn/component ──defined-in──▶ file
endpoint ──has-field──▶ field ──reads──▶ reading fn/component ──defined-in──▶ file
```

각 노드에 영향 수(endpoint/field: 하위 파일 수, 함수/파일: 상위 API 수)를 계산한다. 출력:
- `--format html`: 외부 요청 없는 단일 HTML. 계층 레이아웃, 검색, 종류 필터, 노드 클릭 시 상·하류 추적과 상세 패널, 검색 가능한 목록, 라이트/다크.
- `--format mermaid`: PR 코멘트·문서용. `--format json`: 다른 도구용.

**Ontology** (`core/src/analysis/ontology.ts`, `core/src/report/ontology.ts`) — `tacet ontology`

graph가 "API 변경의 영향"을 보는 뷰라면, ontology는 프로젝트 전체를 **타입이 있는 엔티티와 관계(subject–predicate–object)**로
표현한다. "어떤 페이지가 어떤 API와 연동되어 있나"가 주 질문이다.

| Class | 출처 |
|---|---|
| Page | `RouteInfo` |
| Component / Hook / ApiClient / Function | `FunctionInfo` (중첩 함수·콜백은 감싸는 module-level 함수로 합친다). HTTP 요청을 보내는 함수 = ApiClient |
| Endpoint / Controller | backend `EndpointInfo`(handler의 class = Controller). backend에 없는 호출은 frontend 기준 key로 |
| Dto / DtoField / Enum | backend DTO와 JSON 필드 |
| File | 정의 위치 |

```text
Page ─showsComponent▶ Component ─renders▶ Component ─calls▶ ApiClient ─requests▶ Endpoint ─handledBy▶ Controller
Component ─reads▶ DtoField ◀hasField─ Dto ◀returns/accepts─ Endpoint        DtoField ─typedAs▶ Dto | Enum
Page ┄usesApi┄▶ Endpoint   (추론: showsComponent/renders/calls/requests를 따라 도달 + 방문한 코드가 읽는 응답 필드의 API)
```

- 관계마다 evidence(file:line, 코드)를 최대 5개 남긴다. `usesApi`는 `inferred: true`이고 `via`에 페이지→API 경로를 담는다.
- 읽는 경로는 `checkPath`로 응답 타입을 따라가 **실제 DTO 필드**에 연결한다(`profile.email` → `Profile.email`). 해석되지 않으면 Endpoint에 연결.
- 기본으로 API에 닿지 않는 frontend 함수는 제외한다(`--all`로 포함). `focusOntology(query, depth)`는 엔티티 주변만 잘라낸다.
- 출력: `json`(entities, triples, pages, stats) · `html`(class 레인 그래프 + 술어 필터 + 클릭 추적, Page×API 매트릭스, triple 표, schema 다이어그램; 외부 요청 없음) · `mermaid` · `turtle`(OWL class/ObjectProperty의 domain·range + 개체; Jena·GraphDB 등에서 SPARQL) · `text`.

## 12. Library / MCP (구현됨)

```text
                 ┌───────────────────────── @tacet-api/mcp ─────────────────────────┐
 MCP client ───▶ │ tacet-mcp (stdio, 공식 SDK)   addTacetTools(fastmcp server) │
                 │            └──────── createTacetTools() ─────────┘           │
                 └──────────────────────────────┬─────────────────────────────────┘
 Python FastMCP ─▶ tacet (python) ─▶ CLI --format json ─┐
                                                          ▼
                                   TacetWorkspace (@tacet-api/cli) ─▶ @tacet-api/core + extractors
 HTTP client ───▶ tacet serve (REST, /openapi.json) ──────┘         │
                                                                     ▼
                                              IndexStore ─▶ SQLite 파일 | PostgreSQL (project별)
```

- **`createTacetTools(options)`**: 프레임워크 중립 tool 정의(zod schema + JSON 결과 handler, read-only annotation).
  나머지는 모두 이 정의를 등록만 한다.
- **`tacet-mcp`**: 공식 `@modelcontextprotocol/sdk` 기반 stdio 서버. `--index/--frontend/--backend/--config`
  (또는 `TACET_*` env)로 기본 경로를 주면 client는 경로를 몰라도 된다. 오류는 `isError` 결과로 반환.
- **`addTacetTools(fastmcpServer, { prefix })`**: TypeScript `fastmcp`의 `addTool`에 그대로 등록(실제 fastmcp
  타입으로 type-check, HTTP 통합 테스트).
- **Python `tacet`**: CLI의 JSON 출력을 감싸는 `Tacet` 클래스와 `tacet.fastmcp.register_tools(mcp)`.
  분석 로직은 Node 쪽 한 곳에만 있고 Python은 호출만 한다(동작이 갈라지지 않음).
- 상주 프로세스(MCP)에서는 workspace가 `TypeScriptProject`를 유지하므로 `index_frontend(files=...)`가 바뀐 파일만 다시 읽는다.
- impact 결과의 graph는 `graph: none | mermaid | json`으로 크기를 조절한다(LLM에는 mermaid가 간결).
- **HTTP API (`tacet serve`, `createTacetApiServer`)**: DB 하나를 열어 두고 프로젝트별 workspace를 공유한다(`/projects/{p}/…`).
  route 표(method, path, query/body 파라미터, handler)가 요청 검증과 `/openapi.json`을 함께 만든다. 보안: 기본 127.0.0.1,
  그 밖의 host는 bearer 토큰 필수(`timingSafeEqual` 비교), 인덱싱 경로는 `--allow-dir` 안으로 제한(symlink 해석 후),
  body 1MB 제한, 같은 프로젝트의 쓰기는 직렬화. workspace 오류 중 "No …"/"not found"는 404, 그 밖의 입력 오류는 400.
- **회원 (`--accounts`, `PlatformAccounts`)**: 요청마다 호출자(principal)를 정한다.
  - `machine`: 서버 토큰을 가진 호출자. 서버 토큰이 없으면 모든 호출자가 machine이다.
  - `user`: 유효한 세션 토큰을 가진 호출자.
  - `anonymous`: 그 밖의 호출자.

  route는 `access: public | user | machine`(기본 machine)으로 누가 부를 수 있는지 정하므로, 기존 라우트는 동작이 그대로다.
  - 비밀번호: `node:crypto` scrypt(N=2^15, r=8, p=3). 파라미터는 해시 문자열에 함께 저장한다.
  - 세션: 32바이트 랜덤 토큰. sha256 해시만 저장하고, 30일 동안 유효하며 쓸 때마다 연장한다. 만료된 세션은 시작할 때와 매시간 지운다.
  - 없는 이메일로 로그인해도 더미 해시로 같은 계산을 해서, 응답 시간으로 가입 여부를 알 수 없다.
  - 로그인 실패 제한(`FailureThrottle`)은 프로세스 메모리에 있으므로 인스턴스가 하나일 때를 전제로 한다.
- **워크스페이스 (`PlatformWorkspaces`, API-0001)**: `/workspaces/{ws}/…`의 멤버·역할·초대와 `POST /invites/accept`.
  - 가입 시 `PlatformAccounts`의 `onSignUp` 훅이 같은 트랜잭션에서 개인 워크스페이스를 만든다. 계정 코드는 워크스페이스를 모른다.
  - 비멤버에게는 404(존재 비노출), 역할이 부족하면 403이다. owner가 아니면 자기보다 낮은 역할만 다룰 수 있다. 멤버십 변경은 워크스페이스별 잠금 트랜잭션에서 실행하므로 마지막 owner가 사라지지 않는다.
  - 초대 토큰은 sha256 해시만 저장한다. 7일 동안 유효하고 한 번만 쓸 수 있다. 수락은 이메일이 아니라 토큰으로 증명하며, 기존 역할을 낮추지 않는다.
  - 초대는 초대한 사람의 권한보다 오래 살지 않는다. 멤버를 제거·강등하거나 멤버가 탈퇴하면 그 사람이 새 역할로 부여할 수 없는 대기 초대를 같은 잠금 트랜잭션에서 지운다. 수락은 토큰으로 워크스페이스를 찾은 뒤 그 워크스페이스 잠금 안에서 초대를 다시 읽고, 초대한 사람의 현재 역할로 다시 확인한다(아니면 404). 만료된 초대는 세션과 함께 매시간 지운다.
  - slug를 바꾸면 예전 slug는 `workspace_slug_aliases`(마이그레이션 2)에 남는다. 별칭도 그 워크스페이스를 가리키고 다른 워크스페이스는 쓸 수 없다. HTTP에서는 멤버십을 먼저 확인한 뒤(비멤버는 404) 같은 경로·쿼리의 새 slug로 308을 준다. 워크스페이스를 지우면 별칭도 cascade로 지워진다.
  - 자동으로 고른 slug가 동시 요청과 겹치면(unique 위반) 새 접미사로 몇 번 다시 시도한다. 직접 준 slug가 겹치면 409다.
  - route path에는 `{name}` 파라미터를 쓸 수 있다(`PATH_PARAMS`가 형식 검증과 OpenAPI를 함께 만든다). 프로젝트 라우트는 `/projects/{project}` 아래에 마운트된 템플릿이다.

## 13. CI/CD (Phase 7, 구현됨)

```text
git push / PR → CI
  tacet index <frontend>
  tacet diff --base <base> --backend <backend>          backend at base vs head (git archive, 작업 트리 불변)
      └─ backend 변경 없음 → 즉시 PASS (추출 생략)
  tacet extract-backend <backend>
  tacet check --changed-since <base>                    바뀐 frontend 파일 vs 새 계약
  → report.md (job summary + PR 코멘트) → exit 1 (fail-on 기준)
```

- `scripts/tacet-ci.sh`: 위 흐름 전체. 환경 변수만으로 설정하므로 어떤 CI에서도 사용 가능.
- `action.yml`: Node/Java 설정 → Tacet 빌드 → 스크립트 실행 → PR 코멘트 갱신(`gh pr comment --edit-last --create-if-none`).
- `--fail-on`: 변경 영향은 `definite|likely|possible|never`, 계약 검사는 `error|warning|never`.
- `TACET_AI_PROVIDER`(action: `ai-provider`)를 주면 `diff` 대신 `verify --base`를 실행한다. 자격 증명이 없거나 실패하면 정적 결과로 판정한다.
