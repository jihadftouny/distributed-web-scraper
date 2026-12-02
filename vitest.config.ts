import { configDefaults, defineConfig } from "vitest/config";

// ui/ is its own package with its own tests (cd ui && npm test): `npm test`
// here runs the crawler's and the API's.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "ui/**"] },
});
