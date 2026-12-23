import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'astra-home-'));
mkdirSync(join(home, '.astra'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ASTRA_DISABLE_CATALOG_FETCH = '1';
// Real keys in the developer's shell must not leak into tests.
for (const name of Object.keys(process.env)) {
	if (/_API_KEY$/.test(name)) delete process.env[name];
}

afterAll(() => {
	rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});
