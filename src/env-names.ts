// Imported first by the CLI entry: TA_* variables become visible under the TIM_AGENT_* names the
// code reads, before any other module looks at the environment. See naming.ts.
import { mapEnv, migrateConfigDir } from "./naming.ts";

mapEnv();
// Only the default location is migrated; an explicit TA_CONFIG_DIR / TIM_AGENT_CONFIG_DIR is used as is.
if (!process.env.TIM_AGENT_CONFIG_DIR) migrateConfigDir();
