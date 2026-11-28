import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  { ignores: ["dist", "src-tauri/target", "node_modules", "test-results"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
    plugins: { "react-hooks": reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-restricted-imports": ["error", {
        patterns: [{ group: ["@tauri-apps/api", "@tauri-apps/api/*", "@tauri-apps/plugin-*"], message: "Use src/lib/ipc.ts instead." }],
      }],
    },
  },
  { files: ["scripts/**/*.ts", "e2e/**/*.ts", "*.config.ts"], languageOptions: { globals: globals.node } },
  { files: ["src/lib/ipc.ts"], rules: { "no-restricted-imports": "off" } },
);
