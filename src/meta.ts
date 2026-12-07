import { readFileSync } from 'node:fs';

export interface PackageMeta {
	name: string;
	version: string;
}

function loadPackageMeta(): PackageMeta {
	try {
		const pkgUrl = new URL('../package.json', import.meta.url);
		const raw = JSON.parse(readFileSync(pkgUrl, 'utf-8')) as {
			name?: unknown;
			version?: unknown;
		};
		return {
			name: typeof raw.name === 'string' ? raw.name : '@gotherohit/astra',
			version: typeof raw.version === 'string' ? raw.version : '0.0.0',
		};
	} catch {
		return { name: '@gotherohit/astra', version: '0.0.0' };
	}
}

export const PACKAGE_META: PackageMeta = loadPackageMeta();
