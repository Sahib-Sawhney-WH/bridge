import { extractJson, joinWrapped, stripAnsi, toObjects } from "./parse";

test("stripAnsi removes colours and normalises line ends", () => {
  expect(stripAnsi("\x1b[32mok\x1b[0m\r\nnext\r")).toBe("ok\nnext\n");
});

test("stripAnsi drops OSC titles, private modes and charset switches", () => {
  expect(stripAnsi("\x1b]0;C:\\az.cmd\x07\x1b[?25l\x1b(Bdone\x1b[?25h")).toBe("done");
});

test("stripAnsi drops two-character escapes, including ESC \\ (string terminator)", () => {
  expect(stripAnsi("a\x1b\\b")).toBe("ab");
  expect(stripAnsi("a\x1b^b\x1b_c")).toBe("abc");
});

test("stripAnsi turns ConPTY cursor-forward into spaces and cursor-position into a newline", () => {
  expect(stripAnsi("a\x1b[3Cb")).toBe("a   b");
  expect(stripAnsi("a\x1b[Cb")).toBe("a b");
  expect(stripAnsi("a\x1b[5;1Hb")).toBe("a\nb");
});

test("extractJson reads pretty JSON wrapped in ConPTY noise", () => {
  const raw =
    "\x1b[?25l\x1b[2J\x1b[m\x1b[H[\r\n  {\r\n    \"name\": \"rg-web\",\r\n    \"count\": 2\r\n  }\r\n]\r\n" +
    "\x1b]0;C:\\fake-cli.exe\x07\x1b[?25h";
  expect(extractJson(raw, 120)).toEqual([{ name: "rg-web", count: 2 }]);
});

test("extractJson joins a line ConPTY wrapped on the last row with a cursor move", () => {
  // Seen with az group list on a tall window: the line is cols-1 wide and the next character lands at column cols, after ESC[35;10H.
  const raw = '{\r\n  "id": "\r\n\x1b[35;10Habcdef",\r\n  "n": 1\r\n}\r\n';
  expect(extractJson(raw, 10)).toEqual({ id: "abcdef", n: 1 });
});

test("extractJson skips warnings before the JSON", () => {
  expect(extractJson("WARNING: This command is in preview.\r\n{\"a\": 1}\r\n", 120)).toEqual({ a: 1 });
});

test("extractJson skips a trailing warning that contains a brace", () => {
  expect(extractJson("[\n  {\"a\": 1}\n]\nWARNING: see {docs}\n", 120)).toEqual([{ a: 1 }]);
});

test("extractJson keeps runs of spaces inside strings", () => {
  expect(extractJson("{\"a\": \"x\x1b[3Cy\"}", 120)).toEqual({ a: "x   y" });
});

test("extractJson undoes hard wraps at the terminal width", () => {
  const json = '{"name":"abcdefghijklmnopqrstuvwxyz"}';
  const wrapped = (json.match(/.{1,10}/g) ?? []).join("\r\n");
  expect(extractJson(wrapped, 10)).toEqual({ name: "abcdefghijklmnopqrstuvwxyz" });
});

test("extractJson returns undefined for plain text and broken JSON", () => {
  expect(extractJson("fake-run group list\r\n", 120)).toBeUndefined();
  expect(extractJson("[{\"a\": 1}", 120)).toBeUndefined();
  expect(extractJson("", 120)).toBeUndefined();
});

test("joinWrapped joins only lines exactly as wide as the terminal", () => {
  expect(joinWrapped("abcd\nef\ngh", 4)).toBe("abcdef\ngh");
  expect(joinWrapped("abc\nde", 4)).toBe("abc\nde");
  // Lines already wider than `cols` (e.g. unwrapped from ConPTY) must never merge into the next row.
  expect(joinWrapped("abcdef\ngh", 4)).toBe("abcdef\ngh");
});

test("stripAnsi preserves ConPTY cursor-position column indents and same-row jumps", () => {
  expect(stripAnsi("\x1b[2;1HActive Display Name\x1b[3;8HContoso\x1b[3;20H123")).toBe("Active Display Name\n       Contoso     123");
  expect(stripAnsi("row1\r\n\x1b[35;8Hrow2")).toBe("row1\n       row2");
});

test("toObjects accepts an object or an array of objects only", () => {
  expect(toObjects({ a: 1 })).toEqual([{ a: 1 }]);
  expect(toObjects([{ a: 1 }, { b: 2 }])).toEqual([{ a: 1 }, { b: 2 }]);
  expect(toObjects([])).toEqual([]);
  expect(toObjects(["a", "b"])).toBeNull();
  expect(toObjects([{ a: 1 }, 2])).toBeNull();
  expect(toObjects([[1]])).toBeNull();
  expect(toObjects("x")).toBeNull();
  expect(toObjects(null)).toBeNull();
  expect(toObjects(undefined)).toBeNull();
});

test("toObjects unwraps Kubernetes *List envelopes into their items", () => {
  expect(
    toObjects({
      apiVersion: "v1",
      kind: "PodList",
      items: [{ metadata: { name: "web-1" } }, { metadata: { name: "web-2" } }],
    }),
  ).toEqual([{ metadata: { name: "web-1" } }, { metadata: { name: "web-2" } }]);
  expect(toObjects({ kind: "PodList", items: [] })).toEqual([]);
  // Non-List objects with an `items` array stay a single row.
  expect(toObjects({ kind: "Order", items: [{ id: 1 }] })).toEqual([{ kind: "Order", items: [{ id: 1 }] }]);
});
