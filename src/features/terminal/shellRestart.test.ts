import { createShellRestarter, RESTART_NOTICE } from "./shellRestart";

function setup() {
  let t = 0;
  const start = vi.fn();
  const write = vi.fn();
  const r = createShellRestarter({ start, write, now: () => t });
  return { r, start, write, advance: (ms: number) => (t += ms) };
}

test("restarts PowerShell at most 3 times in 10 seconds, then shows a notice", () => {
  const { r, start, write, advance } = setup();
  for (let i = 0; i < 3; i++) {
    r.onExit();
    advance(100);
  }
  expect(start).toHaveBeenCalledTimes(3);
  r.onExit();
  expect(start).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining(RESTART_NOTICE));
  expect(RESTART_NOTICE).toBe("PowerShell keeps closing. Press Enter to try again.");
});

test("after the cap, only Enter restarts, and only once", () => {
  const { r, start } = setup();
  for (let i = 0; i < 4; i++) r.onExit();
  expect(start).toHaveBeenCalledTimes(3);
  expect(r.onInput("a")).toBe(true); // swallowed: there is no shell to type into
  expect(start).toHaveBeenCalledTimes(3);
  expect(r.onInput("\r")).toBe(true);
  expect(start).toHaveBeenCalledTimes(4);
  // It closes again straight away: no automatic restart this time.
  r.onExit();
  expect(start).toHaveBeenCalledTimes(4);
});

test("input passes through while PowerShell is running", () => {
  const { r } = setup();
  expect(r.onInput("\r")).toBe(false);
  r.onExit();
  expect(r.onInput("x")).toBe(false);
});

test("exits spread over more than 10 seconds keep restarting", () => {
  const { r, start, advance } = setup();
  for (let i = 0; i < 6; i++) {
    r.onExit();
    advance(4_000);
  }
  expect(start).toHaveBeenCalledTimes(6);
});
