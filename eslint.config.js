import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // ui/ is its own package with its own lint (cd ui && npm run lint).
  { ignores: ["dist", "node_modules", "ui"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
