import {
  buildTable, cellText, columnKind, deriveColumns, filterRows, flattenRow, nextSort, rowsLabel, sortRows, toCsv,
  type TableRow,
} from "./table";

const rowsOf = (values: unknown[], column = "v"): TableRow[] =>
  values.map((v, index) => ({ index, cells: { [column]: v as string | number | null } }));
const col = (rows: TableRow[], column = "v") => rows.map((r) => r.cells[column]);

test("flattenRow flattens one level and keeps deeper values as compact JSON", () => {
  expect({ ...flattenRow({ a: { b: 1, c: { d: 2 } }, e: [1, "x"], f: "s", g: null, h: {} }) }).toEqual({
    "a.b": 1, "a.c": '{"d":2}', e: '[1,"x"]', f: "s", g: null, h: "{}",
  });
});

test("flattenRow keeps a __proto__ key as a plain column", () => {
  const row = flattenRow(JSON.parse('{"__proto__": "x", "a": 1}') as Record<string, unknown>);
  expect(Object.keys(row)).toEqual(["__proto__", "a"]);
  expect(row["__proto__"]).toBe("x");
});

test("deriveColumns is the union of keys in first-seen order", () => {
  expect(deriveColumns([{ a: 1, b: 2 }, { c: 3, a: 4 }])).toEqual(["a", "b", "c"]);
});

test("deriveColumns only samples the first 200 rows", () => {
  const rows = Array.from({ length: 200 }, () => ({ a: 1 }) as Record<string, number>);
  expect(deriveColumns([...rows, { a: 1, late: 2 }])).toEqual(["a"]);
});

test("a key that is null where other rows have dotted columns keeps only the dotted ones", () => {
  const { columns } = buildTable([{ tags: { env: "prod" }, managedBy: null }, { tags: null, managedBy: null }]);
  expect(columns).toEqual(["tags.env", "managedBy"]);
});

test("buildTable keeps the original order as the row index", () => {
  const t = buildTable([{ n: "b" }, { n: "a" }]);
  expect(t.rows.map((r) => [r.index, r.cells.n])).toEqual([[0, "b"], [1, "a"]]);
});

test("cellText shows null and missing as empty", () => {
  expect([cellText(null), cellText(undefined), cellText(true), cellText(0), cellText("x")]).toEqual(["", "", "true", "0", "x"]);
});

test("columnKind detects numbers, numeric strings, ISO dates and strings", () => {
  expect(columnKind(rowsOf([10, 2, null, ""]), "v")).toBe("number");
  expect(columnKind(rowsOf(["10", "-2.5"]), "v")).toBe("number");
  expect(columnKind(rowsOf(["2024-03-01T10:00:00.123456+00:00", "2023-12-31", "2024-01-02 08:00:00Z"]), "v")).toBe("date");
  expect(columnKind(rowsOf(["10", "x"]), "v")).toBe("string");
  expect(columnKind(rowsOf([null]), "v")).toBe("string");
});

test("sortRows sorts numbers numerically, with empties last both ways", () => {
  const rows = rowsOf([10, null, 2, 33]);
  expect(col(sortRows(rows, { column: "v", direction: "asc" }, "number"))).toEqual([2, 10, 33, null]);
  expect(col(sortRows(rows, { column: "v", direction: "desc" }, "number"))).toEqual([33, 10, 2, null]);
});

test("sortRows sorts ISO dates by time, not text", () => {
  const rows = rowsOf(["2024-03-01T10:00:00+01:00", "2024-03-01T09:30:00Z", "2023-12-31"]);
  // 10:00+01:00 is 09:00Z, which is before 09:30Z.
  expect(col(sortRows(rows, { column: "v", direction: "asc" }, "date"))).toEqual([
    "2023-12-31", "2024-03-01T10:00:00+01:00", "2024-03-01T09:30:00Z",
  ]);
});

test("sortRows sorts strings case-insensitively with numeric parts, and is stable", () => {
  const rows = rowsOf(["vm10", "VM2", "vm2", "alpha"]);
  expect(col(sortRows(rows, { column: "v", direction: "asc" }, "string"))).toEqual(["alpha", "VM2", "vm2", "vm10"]);
});

test("nextSort cycles ascending, descending, off; a new column starts ascending", () => {
  expect(nextSort(null, "a")).toEqual({ column: "a", direction: "asc" });
  expect(nextSort({ column: "a", direction: "asc" }, "a")).toEqual({ column: "a", direction: "desc" });
  expect(nextSort({ column: "a", direction: "desc" }, "a")).toBeNull();
  expect(nextSort({ column: "a", direction: "desc" }, "b")).toEqual({ column: "b", direction: "asc" });
});

test("filterRows matches any displayed cell, case-insensitively", () => {
  const t = buildTable([{ name: "rg-web", location: "westeurope" }, { name: "rg-data", location: "NorthEurope" }]);
  expect(filterRows(t.rows, t.columns, "north").map((r) => r.cells.name)).toEqual(["rg-data"]);
  expect(filterRows(t.rows, t.columns, "  ")).toBe(t.rows);
  expect(filterRows(t.rows, ["name"], "europe")).toEqual([]);
});

test("toCsv quotes per RFC 4180 and guards against formulas", () => {
  const t = buildTable([
    { a: 'say "hi"', b: "x,y", c: 3 },
    { a: "=SUM(A1)", b: "line\nbreak", c: -1 },
    { a: " pad", b: null, c: "-5" },
  ]);
  expect(toCsv(t.columns, t.rows)).toBe(
    'a,b,c\r\n"say ""hi""","x,y",3\r\n\'=SUM(A1),"line\nbreak",-1\r\n" pad",,\'-5',
  );
});

test("rowsLabel uses en-US grouping and singular", () => {
  expect([rowsLabel(1), rowsLabel(0), rowsLabel(5001)]).toEqual(["1 row", "0 rows", "5,001 rows"]);
});
