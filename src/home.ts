// The home provider: the provider whose models are shown and typed without a prefix ("main" means
// "<home>/main"), while every other provider keeps "provider/model". Default: litellm. Change it
// with TA_HOME_PROVIDER or "homeProvider" in ~/.config/ta/settings.json (env wins); a name that is
// not in models.json falls back to litellm.

export const DEFAULT_HOME_PROVIDER = "litellm";
let home: string = DEFAULT_HOME_PROVIDER;

export function homeProvider(): string {
	return home;
}

export function setHomeProvider(id?: string): void {
	home = id?.trim() || DEFAULT_HOME_PROVIDER;
}
