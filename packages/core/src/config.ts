const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  databaseUrl: string;
  port: number;
  logLevel: LogLevel;
  /**
   * Allows plain http and private or loopback destinations. Local development
   * only, and named to be uncomfortable to type into a production environment.
   * One switch rather than two, because two invite turning on one and believing
   * the other still protects anything.
   */
  unsafeAllowLocalTargets: boolean;
  deliveryTimeoutMs: number;
  maxEventBytes: number;
  metricsPort: number;
  /**
   * Retention windows, in days for the two partitioned tables and hours for the idempotency
   * records. The idempotency one is not free to choose: the design publishes 24 hours because
   * the IETF draft asks implementations to state a window, so moving it means moving the
   * documentation with it.
   */
  historyRetentionDays: number;
  attemptRetentionDays: number;
  idempotencyRetentionHours: number;
  /**
   * How often the retention process comes round. Zero means run once and exit, which is what
   * a cron or a Kubernetes CronJob wants.
   */
  retentionIntervalMs: number;
}

function requireString(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is required`);
  }
  return value;
}

function optionalInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `${name} must be an integer between ${String(min)} and ${String(max)}, got ${raw}`,
    );
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const logLevel = env.LOG_LEVEL ?? 'info';
  if (!(LOG_LEVELS as readonly string[]).includes(logLevel)) {
    throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got ${logLevel}`);
  }

  return {
    databaseUrl: requireString(env, 'DATABASE_URL'),
    port: optionalInteger(env, 'PORT', 3000, 1, 65_535),
    logLevel: logLevel as LogLevel,
    // Only the literal string. A variable that opens a security hole should not
    // answer to a "1" or a "yes" typed from memory.
    unsafeAllowLocalTargets: env.UNSAFE_ALLOW_LOCAL_TARGETS === 'true',
    deliveryTimeoutMs: optionalInteger(env, 'DELIVERY_TIMEOUT_MS', 10_000, 1, 600_000),
    maxEventBytes: optionalInteger(env, 'MAX_EVENT_BYTES', 262_144, 1, 10_485_760),
    metricsPort: optionalInteger(env, 'METRICS_PORT', 9464, 1, 65_535),
    historyRetentionDays: optionalInteger(env, 'HISTORY_RETENTION_DAYS', 30, 1, 3650),
    attemptRetentionDays: optionalInteger(env, 'ATTEMPT_RETENTION_DAYS', 30, 1, 3650),
    idempotencyRetentionHours: optionalInteger(env, 'IDEMPOTENCY_RETENTION_HOURS', 24, 1, 8760),
    retentionIntervalMs: optionalInteger(env, 'RETENTION_INTERVAL_MS', 3_600_000, 0, 86_400_000),
  };
}
