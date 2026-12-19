import { describe, expect, it } from "vitest";
import { parseGraphqlOperation } from "../src/graphql.js";

const paths = (op: ReturnType<typeof parseGraphqlOperation>, i = 0) => op!.rootFields[i].selections.map((s) => s.path.join("."));

describe("parseGraphqlOperation", () => {
  it("reads root fields, their arguments and every selected path", () => {
    const op = parseGraphqlOperation(`query($jobId: [Long]) {
  searchAoiJobByIds(jobId: $jobId) {
    id
    name
    items { code qty }
  }
}`);
    expect(op?.opType).toBe("query");
    expect(op?.rootFields).toHaveLength(1);
    expect(op?.rootFields[0]).toMatchObject({ responseKey: "searchAoiJobByIds", fieldName: "searchAoiJobByIds", args: ["jobId"], line: 2 });
    expect(paths(op)).toEqual(["id", "name", "items", "items.code", "items.qty"]);
    expect(op?.rootFields[0].selections.map((s) => s.line)).toEqual([3, 4, 5, 5, 5]);
  });

  it("treats a shorthand document as a query and a mutation as a mutation", () => {
    expect(parseGraphqlOperation(`{ a { x } }`)?.opType).toBe("query");
    expect(parseGraphqlOperation(`mutation M { save(input: {}) { id } }`)?.opType).toBe("mutation");
  });

  it("separates the response key from the field name for aliases", () => {
    const op = parseGraphqlOperation(`{ mine: jobs(owner: "me") { id } all: jobs { name } count }`);
    expect(op?.rootFields.map((f) => [f.responseKey, f.fieldName, f.args])).toEqual([
      ["mine", "jobs", ["owner"]],
      ["all", "jobs", []],
      ["count", "count", []],
    ]);
  });

  it("ignores __typename and keeps the schema name of aliased nested fields", () => {
    const op = parseGraphqlOperation(`{ job { __typename id label: name } }`);
    expect(paths(op)).toEqual(["id", "name"]);
  });

  it("keeps the alias-to-field map of nested aliased fields, per schema path", () => {
    const op = parseGraphqlOperation(`{ stats { repairedCount: repairCount same: same items { label: name } other { label: title } } }`);
    expect(op?.rootFields[0].aliases).toEqual([
      { path: [], alias: "repairedCount", field: "repairCount" },
      { path: ["items"], alias: "label", field: "name" },
      { path: ["other"], alias: "label", field: "title" },
    ]);
  });

  it("inlines fragment spreads and inline fragments, reporting inherited fields at the spread", () => {
    const op = parseGraphqlOperation(
      `query {
  job {
    id
    ...JobParts
    ... on Job { status }
  }
}`,
      [`fragment JobParts on Job { name owner { ...OwnerParts } }`, `fragment OwnerParts on Owner { email }`],
    );
    expect(paths(op)).toEqual(["id", "name", "owner", "owner.email", "status"]);
    const lines = op!.rootFields[0].selections.map((s) => s.line);
    expect(lines).toEqual([3, 4, 4, 4, 5]);
  });

  it("returns null instead of guessing", () => {
    expect(parseGraphqlOperation(`query { job { id `)).toBeNull();
    expect(parseGraphqlOperation(`query { job { ...Missing } }`)).toBeNull();
    expect(parseGraphqlOperation(`fragment F on Job { id }`)).toBeNull();
    expect(parseGraphqlOperation(`query A { a } query B { b }`)).toBeNull();
    expect(parseGraphqlOperation(`{ x: a y }  `)?.rootFields).toHaveLength(2);
    expect(parseGraphqlOperation(`{ x: a x: b }`)).toBeNull();
    expect(parseGraphqlOperation(`{ job { ...A } } fragment A on Job { ...A }`)).toBeNull();
  });
});
