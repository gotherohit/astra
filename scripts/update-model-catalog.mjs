// Regenerates src/config/models.bundled.json (the offline fallback) from models.dev.
// Usage: npm run build && node scripts/update-model-catalog.mjs [path-to-api.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { compactCatalog } from '../dist/config/catalog.js';

const OPENROUTER_BUNDLE_LIMIT = 80;

const raw = process.argv[2]
	? JSON.parse(readFileSync(process.argv[2], 'utf-8'))
	: await (await fetch('https://models.dev/api.json')).json();
const catalog = compactCatalog(raw);

// OpenRouter lists hundreds of models; the daily refresh covers them, so bundle the newest.
if (catalog.openrouter) {
	const newest = Object.entries(catalog.openrouter).sort((a, b) =>
		(b[1].released ?? '').localeCompare(a[1].released ?? ''),
	);
	catalog.openrouter = Object.fromEntries(newest.slice(0, OPENROUTER_BUNDLE_LIMIT));
}

const lines = Object.entries(catalog).map(([pid, models]) => {
	const rows = Object.entries(models).map(
		([id, meta]) => '\t\t' + JSON.stringify(id) + ': ' + JSON.stringify(meta),
	);
	return '\t' + JSON.stringify(pid) + ': {\n' + rows.join(',\n') + '\n\t}';
});
const target = new URL('../src/config/models.bundled.json', import.meta.url);
writeFileSync(target, '{\n' + lines.join(',\n') + '\n}\n', 'utf-8');
for (const [pid, models] of Object.entries(catalog)) {
	console.log(pid, Object.keys(models).length);
}
