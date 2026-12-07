import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { jsonSchema, tool, type ToolSet } from 'ai';
import { PACKAGE_META } from '../meta.js';
import {
	expandRecordEnv,
	GLOBAL_MCP_CONFIG_FILE,
	loadMcpServers,
	type HttpMcpServerConfig,
	type McpServerConfig,
	type ResolvedMcpServer,
	type StdioMcpServerConfig,
} from './config.js';

const CONNECT_TIMEOUT_MS = 12_000;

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
		return [config.command, ...config.args].join(' ');
	}
	return config.url;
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
	private statuses: McpServerStatus[] = [];

	getStatuses(): McpServerStatus[] {
		return this.statuses;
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
			const message = err instanceof Error ? err.message : String(err);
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
		return results;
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
		this.statuses = [];
	}

	private async connectOne(
		server: ResolvedMcpServer,
		workspaceCwd: string,
	): Promise<McpServerStatus> {
		const baseStatus: Omit<McpServerStatus, 'state' | 'toolCount' | 'toolNames' | 'error'> = {
			name: server.name,
			scope: server.scope,
			transport: server.config.type,
			target: describeTarget(server.config),
			enabled: server.config.enabled,
		};

		if (!server.config.enabled) {
			return {
				...baseStatus,
				state: 'disabled',
				toolCount: 0,
				toolNames: [],
			};
		}

		try {
			const client = await withTimeout(
				server.config.type === 'stdio'
					? this.connectStdio(server.config, workspaceCwd)
					: this.connectHttpOrSse(server.config),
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

			return {
				...baseStatus,
				state: 'connected',
				toolCount: bindings.length,
				toolNames: bindings.map((b) => b.remoteName),
			};
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return {
				...baseStatus,
				state: 'error',
				toolCount: 0,
				toolNames: [],
				error: msg,
			};
		}
	}

	private async connectStdio(
		cfg: StdioMcpServerConfig,
		workspaceCwd: string,
	): Promise<Client> {
		const client = new Client({
			name: PACKAGE_META.name,
			version: PACKAGE_META.version,
		});

		const expandedEnv = expandRecordEnv(cfg.env);
		const transport = new StdioClientTransport({
			command: cfg.command,
			args: cfg.args,
			cwd: cfg.cwd ?? workspaceCwd,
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

		await client.connect(transport);
		return client;
	}

	private async connectHttpOrSse(cfg: HttpMcpServerConfig): Promise<Client> {
		const parsedUrl = new URL(cfg.url);
		if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
			throw new Error(`Unsupported MCP URL protocol "${parsedUrl.protocol}". Use http:// or https://.`);
		}

		const headers = expandRecordEnv(cfg.headers);
		const requestInit: RequestInit | undefined = headers ? { headers } : undefined;

		if (cfg.type === 'sse') {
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
		const primaryClient = new Client({
			name: PACKAGE_META.name,
			version: PACKAGE_META.version,
		});
		try {
			const streamable = new StreamableHTTPClientTransport(parsedUrl, {
				...(requestInit ? { requestInit } : {}),
			});
			await primaryClient.connect(streamable);
			return primaryClient;
		} catch (streamableErr) {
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
				return fallbackClient;
			} catch {
				await fallbackClient.close().catch(() => {});
				throw streamableErr;
			}
		}
	}
}
