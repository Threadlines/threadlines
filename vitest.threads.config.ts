import { defineConfig, mergeConfig } from "vite-plus";

import { baseConfig } from "./vite.config.ts";

// Keep file isolation without starting a Node process for each test file.
// Packages opt in through their test scripts so a CLI pool override still works.
export default mergeConfig(baseConfig, defineConfig({ test: { pool: "threads" } }));
