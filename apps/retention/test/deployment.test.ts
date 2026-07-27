import { readFileSync } from 'node:fs';
import { globSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The Dockerfile's per-package COPY list has to match the workspace, and it has drifted before.
 *
 * It went three packages stale once and the image still built, because a later `COPY . .` fills in
 * whatever the manifest step missed. The only visible symptom was that `pnpm install` could not use
 * its layer cache, which nobody notices until a build from a cold cache fails for a different
 * reason and this one is sitting underneath it.
 *
 * Adding a package and forgetting this list is easy, so the list is checked rather than trusted.
 */
const root = resolve(dirname(new URL(import.meta.url).pathname), '../../..');

function workspacePackages(): string[] {
  return globSync('{apps,packages}/*/package.json', { cwd: root })
    .map((p) => dirname(p))
    .sort();
}

function dockerfileCopies(): string[] {
  const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
  return [...dockerfile.matchAll(/COPY ((?:apps|packages)\/[^/]+)\/package\.json/g)]
    .map((m) => m[1]!)
    .sort();
}

describe('the Dockerfile manifest list', () => {
  it('names every workspace package', () => {
    expect(dockerfileCopies()).toEqual(workspacePackages());
  });
});

describe('the compose file', () => {
  const compose = readFileSync(resolve(root, 'docker-compose.yml'), 'utf8');

  it('runs the retention process', () => {
    // A retention process nobody starts is the state this whole issue was about.
    expect(compose).toMatch(/@hookrelay\/retention/);
  });

  it('gives every long running service a restart policy', () => {
    // depends_on only orders the first start. Without this a process that exits stays exited,
    // which is how a database blip used to end deliveries permanently.
    const services = [...compose.matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1]!);
    expect(services.length).toBeGreaterThan(1);
    const restarts = compose.match(/^ {4}restart:/gm) ?? [];
    expect(restarts.length).toBe(services.length);
  });
});
