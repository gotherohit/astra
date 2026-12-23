import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * Resolves a tool-provided path against the agent's working directory.
 * Absolute paths are normalized; relative paths are resolved from `cwd`.
 */
export function resolveToolPath(inputPath: string, cwd: string): string {
	return isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
}

/**
 * Follows symlinks for the part of the path that exists, so a link inside the
 * workspace that points elsewhere is recognised as outside.
 */
export function realPath(path: string): string {
	const missing: string[] = [];
	let current = path;
	for (;;) {
		try {
			return join(realpathSync.native(current), ...missing);
		} catch {
			const parent = dirname(current);
			if (parent === current) return path;
			missing.unshift(basename(current));
			current = parent;
		}
	}
}

/**
 * Returns true if `targetPath` is equal to or nested inside `workspaceRoot`.
 * Handles symlinks and Windows drive/case differences.
 */
export function isPathInsideWorkspace(targetPath: string, workspaceRoot: string): boolean {
	const target = realPath(resolve(targetPath));
	const root = realPath(resolve(workspaceRoot));

	const normTarget = process.platform === 'win32' ? target.toLowerCase() : target;
	const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;

	const rel = relative(normRoot, normTarget);
	if (rel === '') return true;
	return rel !== '..' && !/^\.\.[\\/]/.test(rel) && !isAbsolute(rel);
}
