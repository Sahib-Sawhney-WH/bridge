import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CopyButton, INSTALL_COMMAND } from "./install";

test("Copy writes the install command to the clipboard", async () => {
  const user = userEvent.setup();
  render(<CopyButton text={INSTALL_COMMAND.az} />);
  await user.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  expect(await navigator.clipboard.readText()).toBe("winget install Microsoft.AzureCLI");
});
