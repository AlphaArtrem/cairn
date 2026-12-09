import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

export function fromRepoRoot(...segments) {
  return join(repoRoot, ...segments);
}
