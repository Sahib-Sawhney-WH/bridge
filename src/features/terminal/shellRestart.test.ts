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

test("a context switch's restart doesn't count toward the cap and prints no exit notice", () => {
  const { r, start, write } = setup();
  r.onExit();
  r.onExit();
  expect(start).toHaveBeenCalledTimes(2);
  write.mockClear();
  // The backend stops PowerShell on a switch: that exit is expected.
  r.expectExit();
  r.onExit();
  expect(start).toHaveBeenCalledTimes(3);
  expect(write).not.toHaveBeenCalled();
  // Still one automatic restart left before the cap.
  r.onExit();
  expect(start).toHaveBeenCalledTimes(4);
  r.onExit();
  expect(start).toHaveBeenCalledTimes(4);
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining(RESTART_NOTICE));
});

test("only the next exit is expected", () => {
  const { r, start, write } = setup();
  r.expectExit();
  r.onExit();
  write.mockClear();
  r.onExit();
  expect(start).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledWith(expect.stringContaining("PowerShell exited"));
});

test("a switch while PowerShell is stopped starts it for the new context", () => {
  const { r, start } = setup();
  for (let i = 0; i < 4; i++) r.onExit();
  expect(start).toHaveBeenCalledTimes(3);
  // No shell is running, so no exit will come: start at once.
  r.expectExit();
  expect(start).toHaveBeenCalledTimes(4);
  expect(r.onInput("x")).toBe(false);
});
