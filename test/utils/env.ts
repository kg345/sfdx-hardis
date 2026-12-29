type EnvValues = Record<string, string | undefined>;

/** The current values of these variables, undefined for one that is not set */
export function pickEnv(names: string[]): EnvValues {
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

/** Key by key: replacing process.env would leave Node with the old object, so that os.tmpdir() and child processes miss later changes */
export function restoreEnv(values: EnvValues): void {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}
