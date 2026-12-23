import { z } from 'zod';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isProjectTrusted } from '../config/trust.js';

export const GLOBAL_MCP_CONFIG_FILE = join(homedir(), '.astra', 'mcp.json');

const StdioMcpServerSchema = z.object({
	type: z.literal('stdio').optional(),
	command: z.string().min(1),
	args: z.array(z.string()).default([]),
	env: z.record(z.string(), z.string()).optional(),
	cwd: z.string().optional(),
	enabled: z.boolean().default(true),
});

const HttpMcpServerSchema = z.object({
	type: z.enum(['http', 'sse']).optional(),
	url: z.url(),
	headers: z.record(z.string(), z.string()).optional(),
	enabled: z.boolean().default(true),
});

const RawMcpServerSchema = z.union([StdioMcpServerSchema, HttpMcpServerSchema]);

const McpConfigFileSchema = z.object({
	mcpServers: z.record(z.string(), RawMcpServerSchema).default({}),
});

export type StdioMcpServerConfig = {
	type: 'stdio';
	command: string;
	args: string[];
	env?: Record<string, string>;
	cwd?: string;
	enabled: boolean;
};

export type HttpMcpServerConfig = {
	type: 'http' | 'sse';
	url: string;
	headers?: Record<string, string>;
	enabled: boolean;
};

export type McpServerConfig = StdioMcpServerConfig | HttpMcpServerConfig;

export interface ResolvedMcpServer {
	name: string;
	scope: 'global' | 'project';
	config: McpServerConfig;
	/** Project server that must not start until the user trusts this folder. */
	needsTrust?: boolean;
}

export function normalizeServerConfig(
	raw: z.infer<typeof RawMcpServerSchema>,
): McpServerConfig {
	if ('command' in raw) {
		return {
			type: 'stdio',
			command: raw.command,
			args: raw.args ?? [],
			...(raw.env ? { env: raw.env } : {}),
			...(raw.cwd ? { cwd: raw.cwd } : {}),
			enabled: raw.enabled ?? true,
		};
	}
	return {
		type: raw.type ?? 'http',
		url: raw.url,
		...(raw.headers ? { headers: raw.headers } : {}),
		enabled: raw.enabled ?? true,
	};
}

/**
 * Expands `${ENV_VAR}` placeholders using `env` (defaults to `process.env`).
 * Leaves unknown placeholders untouched or empty? Replaces missing vars with empty string
 * so headers never send literal `${TOKEN}` strings.
 */
export function expandEnvPlaceholders(
	value: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, varName: string) => {
		return env[varName] ?? '';
	});
}

export function expandRecordEnv(
	record: Record<string, string> | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
	if (!record) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(record)) {
		out[k] = expandEnvPlaceholders(v, env);
	}
	return out;
}

function readMcpFile(filePath: string): Record<string, McpServerConfig> {
	if (!existsSync(filePath)) return {};
	try {
		const raw = JSON.parse(readFileSync(filePath, 'utf-8'));
		const parsed = McpConfigFileSchema.safeParse(raw);
		if (!parsed.success) return {};
		const result: Record<string, McpServerConfig> = {};
		for (const [name, cfg] of Object.entries(parsed.data.mcpServers)) {
			result[name] = normalizeServerConfig(cfg);
		}
		return result;
	} catch {
		return {};
	}
}

function writeMcpFile(
	filePath: string,
	servers: Record<string, McpServerConfig>,
): void {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(
		filePath,
		JSON.stringify({ mcpServers: servers }, null, 2),
		'utf-8',
	);
}

export function getProjectMcpConfigFile(cwd: string): string {
	return join(cwd, '.astra', 'mcp.json');
}

/**
 * Loads and merges global (`~/.astra/mcp.json`) and workspace (`.astra/mcp.json`)
 * MCP & connector configurations. Workspace entries override global entries of the same name.
 */
export function loadMcpServers(
	cwd: string,
	globalFile: string = GLOBAL_MCP_CONFIG_FILE,
	isTrusted: (cwd: string) => boolean = isProjectTrusted,
): ResolvedMcpServer[] {
	const globalServers = readMcpFile(globalFile);
	const projectServers = readMcpFile(getProjectMcpConfigFile(cwd));

	const merged = new Map<string, ResolvedMcpServer>();
	for (const [name, config] of Object.entries(globalServers)) {
		merged.set(name, { name, scope: 'global', config });
	}
	const needsTrust = Object.keys(projectServers).length > 0 && !isTrusted(cwd);
	for (const [name, config] of Object.entries(projectServers)) {
		// An untrusted repo must not replace the user's own server of the same name.
		if (needsTrust && merged.has(name)) continue;
		merged.set(name, { name, scope: 'project', config, ...(needsTrust ? { needsTrust } : {}) });
	}

	return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function getGlobalMcpServer(
	name: string,
	globalFile: string = GLOBAL_MCP_CONFIG_FILE,
): McpServerConfig | undefined {
	const existing = readMcpFile(globalFile);
	return existing[name];
}

export function saveGlobalMcpServer(
	name: string,
	config: McpServerConfig,
	globalFile: string = GLOBAL_MCP_CONFIG_FILE,
): void {
	const trimmed = name.trim();
	if (trimmed === '') throw new Error('MCP server name cannot be empty.');
	const existing = readMcpFile(globalFile);
	existing[trimmed] = config;
	writeMcpFile(globalFile, existing);
}

/**
 * Updates an existing global MCP server (supporting in-place edits and renames)
 * without leaving stale duplicate entries under the previous name.
 */
export function updateGlobalMcpServer(
	previousName: string,
	nextName: string,
	config: McpServerConfig,
	globalFile: string = GLOBAL_MCP_CONFIG_FILE,
): void {
	const cleanNext = nextName.trim();
	if (cleanNext === '') throw new Error('MCP server name cannot be empty.');
	const existing = readMcpFile(globalFile);
	if (previousName !== cleanNext && previousName in existing) {
		delete existing[previousName];
	}
	existing[cleanNext] = config;
	writeMcpFile(globalFile, existing);
}

/**
 * Returns true if a header value only references `${ENV_VAR}` placeholders
 * (safe to pre-populate in edit forms without exposing raw secrets).
 */
export function isEnvTemplateHeader(value: string): boolean {
	const trimmed = value.trim();
	return /^(?:Bearer\s+|Basic\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i.test(trimmed);
}

/**
 * Splits a shell-style MCP stdio arguments string while preserving quoted paths
 * containing spaces (e.g. `-y server "C:\My Projects\demo"` -> `['-y', 'server', 'C:\\My Projects\\demo']`).
 */
export function parseMcpArgsString(raw: string): string[] {
	const args: string[] = [];
	const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(raw)) !== null) {
		const val = match[1] ?? match[2] ?? match[3] ?? '';
		if (val !== '') args.push(val);
	}
	return args;
}

/**
 * Normalizes an Authorization header input so pasting a raw token or `${ENV_VAR}`
 * gets `Bearer ` prepended consistently across CLI and Web Studio UI.
 */
export function normalizeAuthorizationHeader(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === '') return '';
	if (/^(?:Bearer|Basic|Token|ApiKey)\s+/i.test(trimmed)) {
		return trimmed;
	}
	return `Bearer ${trimmed}`;
}

export function removeGlobalMcpServer(
	name: string,
	globalFile: string = GLOBAL_MCP_CONFIG_FILE,
): boolean {
	const existing = readMcpFile(globalFile);
	if (!(name in existing)) return false;
	delete existing[name];
	writeMcpFile(globalFile, existing);
	return true;
}

export function setGlobalMcpServerEnabled(
	name: string,
	enabled: boolean,
	globalFile: string = GLOBAL_MCP_CONFIG_FILE,
): boolean {
	const existing = readMcpFile(globalFile);
	const target = existing[name];
	if (target === undefined) return false;
	existing[name] = { ...target, enabled };
	writeMcpFile(globalFile, existing);
	return true;
}
