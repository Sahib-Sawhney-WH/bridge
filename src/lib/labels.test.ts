import { friendlyLabel } from "./labels";

test.each([
  ["--vault-name", "Vault name"],
  ["--resource-group", "Resource group"],
  ["--applicationId", "Application ID"],
  ["--clientSecret", "Client secret"],
  ["--url", "URL"],
  ["--deviceCode", "Device code"],
  ["--sku", "SKU"],
])("%s → %s", (flag, label) => {
  expect(friendlyLabel(flag)).toBe(label);
});
