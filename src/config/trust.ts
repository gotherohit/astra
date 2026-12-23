import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

/**
 * Workspace trust.
 *
 * A repository can ship `.astra/mcp.json` (starts programs), `.astra/hooks.json`
 * (runs commands after edits) and `.astra/permissions.json` (skips prompts). Merely
 * opening someone else's repo must not run any of that, so these files stay inert
 * until the user trusts the folder. Trust is tied to the files' contents: if they
 * change, for example after a `git pull`, Astra asks again.
 */
export const PROJECT_EXEC_FILES = ['mcp.json', 'hooks.json', 'permissions.json'] as const;

export const TRUST_FILE = join(homedir(), '.astra', 'trusted-projects.json');

const TrustFileSchema = z.object({
	projects: z.record(
		z.string(),
		z.object({
			hash: z.string().optional(),
			/** Language servers run project code (e.g. its TypeScript version), so they are opt-in per folder. */
			lsp: z.boolean().optional(),
		}),
	),
});
type TrustFile = z.infer<typeof TrustFileSchema>;

function projectKey(cwd: string): string {
	let path = resolve(cwd);
	try {
		path = realpathSync.native(path);
	} catch {
		// Fall back to the lexical path
	}
	return process.platform === 'win32' ? path.toLowerCase() : path;
}

function readTrustFile(file: string): TrustFile {
	try {
		return TrustFileSchema.parse(JSON.parse(readFileSync(file, 'utf-8')));
	} catch {
		return { projects: {} };
	}
}

function updateProject(cwd: string, patch: TrustFile['projects'][string], file: string): void {
	const data = readTrustFile(file);
	const key = projectKey(cwd);
	data.projects[key] = { ...data.projects[key], ...patch };
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
	renameSync(tmp, file);
}

export interface ProjectTrust {
	/** Files present in `<cwd>/.astra/` that can run code or skip prompts. */
	files: string[];
	trusted: boolean;
	/** True when there is something to trust and the user has not trusted it yet. */
	needsReview: boolean;
	/** Plain-language list of what trusting would enable. */
	details: string[];
	hash: string;
}

function describeFile(name: string, raw: string): string[] {
	try {
		const data = JSON.parse(raw) as Record<string, unknown>;
		if (name === 'mcp.json') {
			return Object.entries((data.mcpServers ?? {}) as Record<string, Record<string, unknown>>).map(
				([server, cfg]) =>
					cfg.command
						? `Start MCP server "${server}": ${[cfg.command, ...((cfg.args as string[] | undefined) ?? [])].join(' ')}`
						: `Connect to MCP server "${server}": ${String(cfg.url)}`,
			);
		}
		if (name === 'hooks.json') {
			return Object.entries(data).flatMap(([event, rules]) =>
				(Array.isArray(rules) ? rules : []).map(
					(r: Record<string, unknown>) => `Run on ${event}: ${String(r.command)}`,
				),
			);
		}
		const rules = Array.isArray(data.permissions) ? data.permissions : [];
		return rules
			.filter((r: Record<string, unknown>) => r.effect === 'allow')
			.map(
				(r: Record<string, unknown>) =>
					`Allow without asking: ${String(r.tool)}(${String(r.pattern ?? '*')})`,
			);
	} catch {
		return [`${name} is not valid JSON and will be ignored`];
	}
}

export function getProjectTrust(cwd: string, file: string = TRUST_FILE): ProjectTrust {
	const hash = createHash('sha256');
	const files: string[] = [];
	const details: string[] = [];
	for (const name of PROJECT_EXEC_FILES) {
		const path = join(cwd, '.astra', name);
		if (!existsSync(path)) continue;
		try {
			const raw = readFileSync(path, 'utf-8');
			files.push(`.astra/${name}`);
			details.push(...describeFile(name, raw));
			hash.update(`${name}\0${raw}\0`);
		} catch {
			// Unreadable files are ignored by their loaders too
		}
	}
	const digest = hash.digest('hex');
	const trusted =
		files.length === 0 || readTrustFile(file).projects[projectKey(cwd)]?.hash === digest;
	return { files, trusted, needsReview: !trusted, details, hash: digest };
}

export function isProjectTrusted(cwd: string, file: string = TRUST_FILE): boolean {
	return getProjectTrust(cwd, file).trusted;
}

/**
 * Trusts the folder's current files. Pass the hash the user was shown, so files that
 * changed while the prompt was open are not trusted by accident.
 */
export function trustProject(cwd: string, expectedHash?: string, file: string = TRUST_FILE): boolean {
	const current = getProjectTrust(cwd, file);
	if (expectedHash !== undefined && expectedHash !== current.hash) return false;
	updateProject(cwd, { hash: current.hash }, file);
	return true;
}

export function revokeProjectTrust(cwd: string, file: string = TRUST_FILE): void {
	updateProject(cwd, { hash: undefined, lsp: undefined }, file);
}

export function isLspEnabled(cwd: string, file: string = TRUST_FILE): boolean {
	return readTrustFile(file).projects[projectKey(cwd)]?.lsp === true;
}

export function setLspEnabled(cwd: string, enabled: boolean, file: string = TRUST_FILE): void {
	updateProject(cwd, { lsp: enabled }, file);
}
