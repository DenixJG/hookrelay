import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;

export async function setup(): Promise<void> {
  const image = process.env.STEADYQ_POSTGRES_IMAGE ?? 'postgres:17-alpine';
  container = await new PostgreSqlContainer(image).start();
  process.env.STEADYQ_TEST_DSN = container.getConnectionUri();
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
