import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { jsonSchema, tool, type ToolSet } from 'ai';
import { PACKAGE_META } from '../meta.js';
import {
	expandRecordEnv,
	GLOBAL_MCP_CONFIG_FILE,
	isEnvTemplateHeader,
	loadMcpServers,
	type HttpMcpServerConfig,
	type McpServerConfig,
	type ResolvedMcpServer,
	type StdioMcpServerConfig,
} from './config.js';

const CONNECT_TIMEOUT_MS = 12_000;
const MAX_LOG_LINES_PER_SERVER = 60;
const MAX_LOG_LINE_CHARS = 400;

/**
 * Redacts credentials, Bearer/Basic tokens, JWTs, API keys, and sensitive query
 * parameters before storing or returning MCP diagnostic logs.
 */
export function redactSensitiveLogText(input: string): string {
	return input
		.replace(/(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s'",;]+/gi, '$1[REDACTED]')
		.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
		.replace(/([?&](?:api[_-]?key|token|access[_-]?token|secret|password|key|auth)=)[^&\s'"]+/gi, '$1[REDACTED]')
		.replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[REDACTED]');
}

function formatErrorDetail(err: unknown): string {
	if (!(err instanceof Error)) return redactSensitiveLogText(String(err));
	const parts = [err.message];
	const cause = (err as { cause?: unknown }).cause;
	if (cause instanceof Error && cause.message && !err.message.includes(cause.message)) {
		parts.push(`cause: ${cause.message}`);
	} else if (typeof cause === 'string' && cause.trim() !== '') {
		parts.push(`cause: ${cause}`);
	}
	return redactSensitiveLogText(parts.join(' | '));
}

export interface McpEditableConfigSummary {
	transport: 'stdio' | 'http' | 'sse';
	url?: string;
	hasAuthHeader?: boolean;
	/** Only populated when stored header is a safe `${ENV_VAR}` placeholder (never a raw token). */
	authHeaderTemplate?: string;
	command?: string;
	args?: string[];
	cwd?: string;
}

function buildSafeConfigSummary(cfg: McpServerConfig): McpEditableConfigSummary {
	if (cfg.type === 'stdio') {
		return {
			transport: 'stdio',
			command: cfg.command,
			args: [...cfg.args],
			...(cfg.cwd ? { cwd: cfg.cwd } : {}),
		};
	}
	const authHeader = cfg.headers?.['Authorization'] ?? cfg.headers?.['authorization'];
	const hasAuthHeader = Boolean(authHeader && authHeader.trim() !== '');
	return {
		transport: cfg.type,
		url: cfg.url,
		hasAuthHeader,
		...(authHeader && isEnvTemplateHeader(authHeader) ? { authHeaderTemplate: authHeader.trim() } : {}),
	};
}

export interface McpToolBinding {
	/** Namespaced tool ID exposed to the LLM (`mcp__<server>__<tool>`). */
	qualifiedName: string;
	serverName: string;
	remoteName: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface McpServerStatus {
	name: string;
	scope: 'global' | 'project';
	transport: 'stdio' | 'http' | 'sse';
	target: string;
	enabled: boolean;
	state: 'connected' | 'disabled' | 'error';
	toolCount: number;
	toolNames: string[];
	error?: string;
	/** Safe editable config fields (raw secret headers are never exposed). */
	config: McpEditableConfigSummary;
	/** Secret-redacted connection & stderr diagnostic log lines for this server. */
	logs: string[];
}

interface ActiveConnection {
	server: ResolvedMcpServer;
	client: Client;
	tools: McpToolBinding[];
}

/**
 * Produces a provider-safe tool name (`mcp__<server>__<tool>`) matching
 * OpenAI/Anthropic/Google tool identifier constraints (`[a-zA-Z0-9_-]`, <= 64 chars).
 */
export function buildQualifiedMcpToolName(serverName: string, toolName: string): string {
	const sanitize = (s: string) =>
		s.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'tool';
	const full = `mcp__${sanitize(serverName)}__${sanitize(toolName)}`;
	return full.length > 64 ? full.slice(0, 64) : full;
}

function describeTarget(config: McpServerConfig): string {
	if (config.type === 'stdio') {
		return redactSensitiveLogText([config.command, ...config.args].join(' '));
	}
	return redactSensitiveLogText(config.url);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error(`Timed out after ${ms}ms (${label})`));
		}, ms);
		promise.then(
			(val) => {
				clearTimeout(timer);
				resolve(val);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

function formatMcpCallResult(result: unknown): { text: string; isError: boolean } {
	if (typeof result !== 'object' || result === null) {
		return { text: String(result), isError: false };
	}
	const res = result as {
		isError?: boolean;
		content?: Array<{
			type?: string;
			text?: string;
			mimeType?: string;
			resource?: { uri?: string; text?: string };
		}>;
	};
	const parts: string[] = [];
	if (Array.isArray(res.content)) {
		for (const item of res.content) {
			if (item.type === 'text' && typeof item.text === 'string') {
				parts.push(item.text);
			} else if (item.type === 'resource' && item.resource) {
				parts.push(
					item.resource.text
						? `[Resource ${item.resource.uri ?? ''}]\n${item.resource.text}`
						: `[Resource ${item.resource.uri ?? ''}]`,
				);
			} else if (item.type === 'image') {
				parts.push(`[Image content (${item.mimeType ?? 'image'})]`);
			} else {
				parts.push(JSON.stringify(item));
			}
		}
	}
	const text = parts.length > 0 ? parts.join('\n') : JSON.stringify(result);
	const isError = Boolean(res.isError);
	return {
		text: isError && !text.startsWith('Error:') ? `Error: ${text}` : text,
		isError,
	};
}

export class McpManager {
	private readonly connections = new Map<string, ActiveConnection>();
	private readonly toolIndex = new Map<string, { conn: ActiveConnection; binding: McpToolBinding }>();
	private readonly serverLogs = new Map<string, string[]>();
	private statuses: McpServerStatus[] = [];

	private appendLog(serverName: string, message: string): void {
		const ts = new Date().toISOString().slice(11, 19);
		const safe = redactSensitiveLogText(message).replace(/\r/g, '');
		const lines = safe
			.split('\n')
			.map((l) => l.trimEnd())
			.filter((l) => l.trim() !== '');
		if (lines.length === 0) return;

		const buf = this.serverLogs.get(serverName) ?? [];
		for (const line of lines) {
			const clipped =
				line.length > MAX_LOG_LINE_CHARS ? `${line.slice(0, MAX_LOG_LINE_CHARS)}…` : line;
			buf.push(`[${ts}] ${clipped}`);
		}
		if (buf.length > MAX_LOG_LINES_PER_SERVER) {
			buf.splice(0, buf.length - MAX_LOG_LINES_PER_SERVER);
		}
		this.serverLogs.set(serverName, buf);

		// Keep live status snapshot logs synchronized
		const st = this.statuses.find((s) => s.name === serverName);
		if (st) {
			st.logs = [...buf];
		}
	}

	getServerLogs(serverName: string): string[] {
		return [...(this.serverLogs.get(serverName) ?? [])];
	}

	getStatuses(): McpServerStatus[] {
		return this.statuses.map((s) => ({
			...s,
			logs: this.getServerLogs(s.name),
		}));
	}

	getConnectedCount(): number {
		return this.connections.size;
	}

	getToolCount(): number {
		return this.toolIndex.size;
	}

	hasTool(qualifiedName: string): boolean {
		return this.toolIndex.has(qualifiedName);
	}

	getToolBinding(qualifiedName: string): McpToolBinding | undefined {
		return this.toolIndex.get(qualifiedName)?.binding;
	}

	/**
	 * Converts all currently connected MCP tools into Vercel AI SDK ToolSet entries
	 * so they work identically across every LLM provider Astra supports.
	 */
	getModelTools(): ToolSet {
		const tools: ToolSet = {};
		for (const [qualifiedName, { binding }] of this.toolIndex.entries()) {
			const schemaObj =
				binding.inputSchema && typeof binding.inputSchema === 'object'
					? binding.inputSchema
					: { type: 'object', properties: {} };
			tools[qualifiedName] = tool({
				description: `[MCP: ${binding.serverName}] ${binding.description || binding.remoteName}`,
				inputSchema: jsonSchema(schemaObj as Parameters<typeof jsonSchema>[0]),
			});
		}
		return tools;
	}

	async callTool(
		qualifiedName: string,
		input: unknown,
		signal?: AbortSignal,
	): Promise<string> {
		const entry = this.toolIndex.get(qualifiedName);
		if (!entry) {
			return `Error: MCP tool "${qualifiedName}" is not connected.`;
		}
		if (signal?.aborted) {
			return 'Error: MCP tool call cancelled.';
		}

		const args =
			typeof input === 'object' && input !== null && !Array.isArray(input)
				? (input as Record<string, unknown>)
				: {};

		try {
			const res = await entry.conn.client.callTool(
				{ name: entry.binding.remoteName, arguments: args },
				undefined,
				signal ? { signal } : undefined,
			);
			return formatMcpCallResult(res).text;
		} catch (err) {
			const message = formatErrorDetail(err);
			this.appendLog(
				entry.binding.serverName,
				`Tool call "${entry.binding.remoteName}" failed: ${message}`,
			);
			return `Error calling MCP tool "${entry.binding.remoteName}" on "${entry.binding.serverName}": ${message}`;
		}
	}

	/**
	 * Loads configured global + workspace MCP servers and connects to all enabled ones.
	 * Safe to call repeatedly (closes any previous connections first).
	 */
	async connectAll(
		cwd: string,
		globalFile: string = GLOBAL_MCP_CONFIG_FILE,
	): Promise<McpServerStatus[]> {
		await this.closeAll();

		const servers = loadMcpServers(cwd, globalFile);
		const results = await Promise.all(
			servers.map((server) => this.connectOne(server, cwd)),
		);
		this.statuses = results;
		return this.getStatuses();
	}

	async closeAll(): Promise<void> {
		const closers: Promise<void>[] = [];
		for (const conn of this.connections.values()) {
			closers.push(
				conn.client.close().catch(() => {
					// Ignore close errors on shutdown
				}),
			);
		}
		await Promise.all(closers);
		this.connections.clear();
		this.toolIndex.clear();
		this.serverLogs.clear();
		this.statuses = [];
	}

	private async connectOne(
		server: ResolvedMcpServer,
		workspaceCwd: string,
	): Promise<McpServerStatus> {
		const startedAt = Date.now();
		this.serverLogs.set(server.name, []);
		const baseStatus: Omit<McpServerStatus, 'state' | 'toolCount' | 'toolNames' | 'error' | 'logs'> = {
			name: server.name,
			scope: server.scope,
			transport: server.config.type,
			target: describeTarget(server.config),
			enabled: server.config.enabled,
			config: buildSafeConfigSummary(server.config),
		};

		if (!server.config.enabled) {
			this.appendLog(server.name, 'Server is disabled in configuration.');
			return {
				...baseStatus,
				state: 'disabled',
				toolCount: 0,
				toolNames: [],
				logs: this.getServerLogs(server.name),
			};
		}

		if (server.needsTrust) {
			const error = 'Not started: this folder is not trusted yet. Run /trust to review and allow it.';
			this.appendLog(server.name, error);
			return { ...baseStatus, state: 'error', toolCount: 0, toolNames: [], error, logs: this.getServerLogs(server.name) };
		}

		try {
			this.appendLog(
				server.name,
				`Connecting (${server.config.type}, ${server.scope}) → ${baseStatus.target}`,
			);
			const client = await withTimeout(
				server.config.type === 'stdio'
					? this.connectStdio(server.name, server.config, workspaceCwd)
					: this.connectHttpOrSse(server.name, server.config),
				CONNECT_TIMEOUT_MS,
				`connect ${server.name}`,
			);

			const listed = await withTimeout(
				client.listTools(),
				CONNECT_TIMEOUT_MS,
				`listTools ${server.name}`,
			);

			const bindings: McpToolBinding[] = (listed.tools ?? []).map((t) => ({
				qualifiedName: buildQualifiedMcpToolName(server.name, t.name),
				serverName: server.name,
				remoteName: t.name,
				description: t.description ?? '',
				inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
					type: 'object',
					properties: {},
				},
			}));

			const conn: ActiveConnection = { server, client, tools: bindings };
			this.connections.set(server.name, conn);
			for (const binding of bindings) {
				this.toolIndex.set(binding.qualifiedName, { conn, binding });
			}

			this.appendLog(
				server.name,
				`Connected in ${Date.now() - startedAt}ms · discovered ${bindings.length} tool(s)${bindings.length > 0 ? `: ${bindings.slice(0, 8).map((b) => b.remoteName).join(', ')}${bindings.length > 8 ? '…' : ''}` : ''}`,
			);

			return {
				...baseStatus,
				state: 'connected',
				toolCount: bindings.length,
				toolNames: bindings.map((b) => b.remoteName),
				logs: this.getServerLogs(server.name),
			};
		} catch (err) {
			const msg = formatErrorDetail(err);
			this.appendLog(server.name, `Connection failed after ${Date.now() - startedAt}ms: ${msg}`);
			return {
				...baseStatus,
				state: 'error',
				toolCount: 0,
				toolNames: [],
				error: msg,
				logs: this.getServerLogs(server.name),
			};
		}
	}

	private async connectStdio(
		serverName: string,
		cfg: StdioMcpServerConfig,
		workspaceCwd: string,
	): Promise<Client> {
		const client = new Client({
			name: PACKAGE_META.name,
			version: PACKAGE_META.version,
		});

		const expandedEnv = expandRecordEnv(cfg.env);
		const spawnCwd = cfg.cwd ?? workspaceCwd;
		this.appendLog(serverName, `Spawning stdio process in ${spawnCwd}`);

		const transport = new StdioClientTransport({
			command: cfg.command,
			args: cfg.args,
			cwd: spawnCwd,
			stderr: 'pipe',
			...(expandedEnv
				? {
						env: {
							...(process.env as Record<string, string>),
							...expandedEnv,
						},
					}
				: {}),
		});

		// Capture child process stderr into the redacted per-server diagnostic log buffer
		if (transport.stderr) {
			transport.stderr.on('data', (chunk: Buffer | string) => {
				const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
				for (const line of text.split(/\r?\n/)) {
					if (line.trim() !== '') {
						this.appendLog(serverName, `stderr: ${line}`);
					}
				}
			});
		}

		await client.connect(transport);
		return client;
	}

	private async connectHttpOrSse(
		serverName: string,
		cfg: HttpMcpServerConfig,
	): Promise<Client> {
		const parsedUrl = new URL(cfg.url);
		if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
			throw new Error(`Unsupported MCP URL protocol "${parsedUrl.protocol}". Use http:// or https://.`);
		}

		const headers = expandRecordEnv(cfg.headers);
		const headerKeys = headers ? Object.keys(headers) : [];
		if (headerKeys.length > 0) {
			this.appendLog(serverName, `Sending custom headers: ${headerKeys.join(', ')}`);
		}
		const requestInit: RequestInit | undefined = headers ? { headers } : undefined;

		if (cfg.type === 'sse') {
			this.appendLog(serverName, 'Using legacy SSE transport');
			const client = new Client({
				name: PACKAGE_META.name,
				version: PACKAGE_META.version,
			});
			const transport = new SSEClientTransport(parsedUrl, {
				...(requestInit ? { requestInit } : {}),
			});
			await client.connect(transport);
			return client;
		}

		// Default 'http': try modern Streamable HTTP first, fall back to SSE for legacy servers
		this.appendLog(serverName, 'Trying Streamable HTTP transport…');
		const primaryClient = new Client({
			name: PACKAGE_META.name,
			version: PACKAGE_META.version,
		});
		try {
			const streamable = new StreamableHTTPClientTransport(parsedUrl, {
				...(requestInit ? { requestInit } : {}),
			});
			await primaryClient.connect(streamable);
			this.appendLog(serverName, 'Streamable HTTP handshake succeeded');
			return primaryClient;
		} catch (streamableErr) {
			this.appendLog(
				serverName,
				`Streamable HTTP failed (${formatErrorDetail(streamableErr)}) — falling back to SSE…`,
			);
			await primaryClient.close().catch(() => {});
			const fallbackClient = new Client({
				name: PACKAGE_META.name,
				version: PACKAGE_META.version,
			});
			try {
				const sse = new SSEClientTransport(parsedUrl, {
					...(requestInit ? { requestInit } : {}),
				});
				await fallbackClient.connect(sse);
				this.appendLog(serverName, 'SSE fallback handshake succeeded');
				return fallbackClient;
			} catch (sseErr) {
				this.appendLog(serverName, `SSE fallback also failed (${formatErrorDetail(sseErr)})`);
				await fallbackClient.close().catch(() => {});
				throw streamableErr;
			}
		}
	}
}
