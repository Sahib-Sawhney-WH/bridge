import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CopyButton, installCommand, INSTALL_COMMAND } from "./install";

test("Copy writes the install command to the clipboard", async () => {
  const user = userEvent.setup();
  render(<CopyButton text={INSTALL_COMMAND.az} />);
  await user.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  expect(await navigator.clipboard.readText()).toBe("winget install Microsoft.AzureCLI");
});

test("install commands match each platform for all five CLIs", () => {
  expect(installCommand("az", "windows")).toBe("winget install Microsoft.AzureCLI");
  expect(installCommand("pac", "windows")).toBe("winget install Microsoft.PowerAppsCLI");
  expect(installCommand("azd", "windows")).toBe("winget install Microsoft.Azd");
  expect(installCommand("func", "windows")).toBe("winget install Microsoft.Azure.FunctionsCoreTools");
  expect(installCommand("kubectl", "windows")).toBe("winget install Kubernetes.kubectl");

  expect(installCommand("az", "macos")).toBe("brew install azure-cli");
  expect(installCommand("pac", "macos")).toBe("dotnet tool install --global Microsoft.PowerApps.CLI.Tool");
  expect(installCommand("azd", "macos")).toBe("brew install azd");
  expect(installCommand("func", "macos")).toBe("brew install azure-functions-core-tools@4");
  expect(installCommand("kubectl", "macos")).toBe("brew install kubectl");

  expect(installCommand("az", "linux")).toBe("pipx install azure-cli");
  expect(installCommand("pac", "linux")).toBe("dotnet tool install --global Microsoft.PowerApps.CLI.Tool");
  expect(installCommand("azd", "linux")).toBe("brew install azd");
  expect(installCommand("func", "linux")).toBe("npm install -g azure-functions-core-tools@4");
  expect(installCommand("kubectl", "linux")).toBe("sudo snap install kubectl --classic");
});
