import { formatCount, formatDuration } from "./format";

test("formatDuration", () => {
  expect(formatDuration(340)).toBe("340 ms");
  expect(formatDuration(1830)).toBe("1.8 s");
  expect(formatDuration(125_000)).toBe("2 min 5 s");
});

test("formatCount", () => {
  expect(formatCount(6003)).toBe("6,003");
});
