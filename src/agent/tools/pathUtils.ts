import { isAbsolute, relative, resolve } from 'node:path';

/**
 * Resolves a tool-provided path against the agent's working directory.
 * Absolute paths are normalized; relative paths are resolved from `cwd`.
 */
export function resolveToolPath(inputPath: string, cwd: string): string {
	return isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
}

/**
 * Returns true if `targetPath` is equal to or nested inside `workspaceRoot`.
 * Handles Windows drive/case differences safely via `path.relative`.
 */
export function isPathInsideWorkspace(targetPath: string, workspaceRoot: string): boolean {
	const resolvedTarget = resolve(targetPath);
	const resolvedRoot = resolve(workspaceRoot);

	const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
	const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;

	const rel = relative(normRoot, normTarget);
	if (rel === '') return true;
	return !rel.startsWith('..') && !isAbsolute(rel);
}
