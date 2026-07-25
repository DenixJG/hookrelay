const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Schema names are interpolated into SQL because Postgres does not accept
 * parameters in identifier position. Everything that reaches that path goes
 * through here first.
 */
export function assertSchemaName(name: string): void {
  if (!SCHEMA_NAME.test(name)) {
    throw new Error(
      `Invalid schema name ${JSON.stringify(name)}. Expected a lowercase identifier matching ${String(SCHEMA_NAME)}.`,
    );
  }
}
