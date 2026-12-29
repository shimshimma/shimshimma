import firebaseRulesPlugin from "@firebase/eslint-plugin-security-rules";
import tseslint from "typescript-eslint";

const isRulesLint = process.env.ESLINT_RULES === "1";

export default isRulesLint
  ? [firebaseRulesPlugin.configs["flat/recommended"]]
  : tseslint.config(
      {
        ignores: [
          ".next/**",
          ".next-dev/**",
          ".amplify/**",
          "dist/**",
          "node_modules/**",
          "scripts/**",
          "**/*.rules",
        ],
      },
      ...tseslint.configs.recommended,
      {
        files: ["src/**/*.{ts,tsx}"],
        languageOptions: {
          parserOptions: {
            projectService: true,
            tsconfigRootDir: import.meta.dirname,
          },
        },
        rules: {
          "@typescript-eslint/no-floating-promises": "error",
          "@typescript-eslint/await-thenable": "error",
          "@typescript-eslint/no-misused-promises": [
            "error",
            { checksVoidReturn: { attributes: false } },
          ],
          "@typescript-eslint/no-explicit-any": "error",
          "@typescript-eslint/no-unused-vars": [
            "error",
            { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
          ],
          "@typescript-eslint/consistent-type-imports": [
            "error",
            { prefer: "type-imports", fixStyle: "inline-type-imports" },
          ],
          eqeqeq: ["error", "always"],
          "no-eval": "error",
          "no-implied-eval": "error",
        },
      },
      {
        files: ["tests/**/*.ts"],
        rules: {
          "@typescript-eslint/no-explicit-any": "error",
          "@typescript-eslint/no-unused-vars": [
            "error",
            { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
          ],
          "@typescript-eslint/consistent-type-imports": [
            "error",
            { prefer: "type-imports", fixStyle: "inline-type-imports" },
          ],
          eqeqeq: ["error", "always"],
          "no-eval": "error",
          "no-implied-eval": "error",
        },
      },
    );
