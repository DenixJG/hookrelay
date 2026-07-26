import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;

export async function setup(): Promise<void> {
  const image = process.env.HOOKRELAY_POSTGRES_IMAGE ?? 'postgres:17-alpine';
  container = await new PostgreSqlContainer(image).start();
  process.env.HOOKRELAY_TEST_DSN = container.getConnectionUri();
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
