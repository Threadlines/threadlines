import { definePlugin } from "vite-plus/lint/plugins";

import awaitTestPageReset from "./rules/await-test-page-reset.ts";
import noFadedMutedForeground from "./rules/no-faded-muted-foreground.ts";
import noInlineSchemaCompile from "./rules/no-inline-schema-compile.ts";
import noLargeSansTabularNums from "./rules/no-large-sans-tabular-nums.ts";
import noRawShellSpawn from "./rules/no-raw-shell-spawn.ts";
import noRawTailwindPalette from "./rules/no-raw-tailwind-palette.ts";
import noReposImport from "./rules/no-repos-import.ts";
import noRestrictedProviderImports from "./rules/no-restricted-provider-imports.ts";
import noStickyBgBackground from "./rules/no-sticky-bg-background.ts";
import noTransitionAllMarketing from "./rules/no-transition-all-marketing.ts";
import noTranslucentPrimarySolid from "./rules/no-translucent-primary-solid.ts";
import noUnsteppedInfiniteAnimation from "./rules/no-unstepped-infinite-animation.ts";
import preferTooltipProp from "./rules/prefer-tooltip-prop.ts";

export default definePlugin({
  meta: {
    name: "threadlines",
  },
  rules: {
    "await-test-page-reset": awaitTestPageReset,
    "no-faded-muted-foreground": noFadedMutedForeground,
    "no-inline-schema-compile": noInlineSchemaCompile,
    "no-large-sans-tabular-nums": noLargeSansTabularNums,
    "no-raw-shell-spawn": noRawShellSpawn,
    "no-raw-tailwind-palette": noRawTailwindPalette,
    "no-repos-import": noReposImport,
    "no-restricted-provider-imports": noRestrictedProviderImports,
    "no-sticky-bg-background": noStickyBgBackground,
    "no-transition-all-marketing": noTransitionAllMarketing,
    "no-translucent-primary-solid": noTranslucentPrimarySolid,
    "no-unstepped-infinite-animation": noUnsteppedInfiniteAnimation,
    "prefer-tooltip-prop": preferTooltipProp,
  },
});
