// Import before backend modules, which resolve their storage paths at module load.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'um-telemetry-'));
const paths = {
  ANTIGRAVITY_GEMINI_DIR: join(root, '.gemini'),
  USAGE_MONITOR_APP_DATA_DIR: join(root, '.gemini', 'antigravity'),
  USAGE_MONITOR_DATA_DIR: join(root, 'data'),
};
const previous = new Map(Object.keys(paths).map((key) => [key, process.env[key]]));
Object.assign(process.env, paths);

after(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
