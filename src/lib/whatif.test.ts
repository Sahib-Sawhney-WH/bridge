import { whatIfArgv, whatIfFor } from "./whatif";

test("maps the four deployment creates and nothing else", () => {
  expect(whatIfFor("az deployment group create")).toBe("az deployment group what-if");
  expect(whatIfFor("az deployment sub create")).toBe("az deployment sub what-if");
  expect(whatIfFor("az deployment mg create")).toBe("az deployment mg what-if");
  expect(whatIfFor("az deployment tenant create")).toBe("az deployment tenant what-if");
  expect(whatIfFor("az group create")).toBeNull();
});

test("swaps only the create path token", () => {
  expect(whatIfArgv(["az", "deployment", "group", "create", "-g", "rg", "--name", "create"])).toEqual(
    ["az", "deployment", "group", "what-if", "-g", "rg", "--name", "create"],
  );
});
