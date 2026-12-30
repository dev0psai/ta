// Imported first by the CLI entry: old TIM_AGENT_* / PI_* variables become TA_*, before any other
// module looks at the environment. See naming.ts.
import { mapEnv, migrateConfigDir } from "./naming.ts";
import { setHomeProvider } from "./home.ts";

mapEnv();
// Before models.json is read: --provider/--model parsing already needs the home provider name.
if (process.env.TA_HOME_PROVIDER) setHomeProvider(process.env.TA_HOME_PROVIDER);
// Only the default location is migrated; an explicit TA_CONFIG_DIR is used as is.
if (!process.env.TA_CONFIG_DIR) migrateConfigDir();
