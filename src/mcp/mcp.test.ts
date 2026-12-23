import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	expandEnvPlaceholders,
	getGlobalMcpServer,
	isEnvTemplateHeader,
	loadMcpServers,
	normalizeAuthorizationHeader,
	parseMcpArgsString,
	removeGlobalMcpServer,
	saveGlobalMcpServer,
	setGlobalMcpServerEnabled,
	updateGlobalMcpServer,
} from './config.js';
import { buildQualifiedMcpToolName, McpManager, redactSensitiveLogText } from './manager.js';

describe('MCP config & manager', () => {
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), 'astra-mcp-test-'));
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test('expands ${ENV_VAR} placeholders cleanly', () => {
		const env = { GITHUB_TOKEN: 'ghp_secret123' };
		expect(expandEnvPlaceholders('Bearer ${GITHUB_TOKEN}', env)).toBe('Bearer ghp_secret123');
		expect(expandEnvPlaceholders('Bearer ${MISSING_VAR}', env)).toBe('Bearer ');
	});

	test('merges global and workspace .astra/mcp.json with workspace precedence and supports CRUD', () => {
		const globalFile = join(tempRoot, 'global-mcp.json');
		const workspace = join(tempRoot, 'workspace');
		mkdirSync(join(workspace, '.astra'), { recursive: true });

		saveGlobalMcpServer(
			'docs',
			{ type: 'http', url: 'https://docs.example.com/mcp', enabled: true },
			globalFile,
		);
		saveGlobalMcpServer(
			'local-fs',
			{ type: 'stdio', command: 'npx', args: ['-y', 'server-fs'], enabled: true },
			globalFile,
		);

		// Project override for 'docs' + project-only 'db'
		writeFileSync(
			join(workspace, '.astra', 'mcp.json'),
			JSON.stringify({
				mcpServers: {
					docs: { url: 'https://project-docs.example.com/mcp' },
					db: { command: 'node', args: ['db-mcp.js'] },
				},
			}),
			'utf-8',
		);

		const untrusted = loadMcpServers(workspace, globalFile, () => false);
		expect(untrusted.find((s) => s.name === 'db')?.needsTrust).toBe(true);
		expect(untrusted.find((s) => s.name === 'docs')?.scope).toBe('global');

		const merged = loadMcpServers(workspace, globalFile, () => true);
		expect(merged.map((s) => s.name)).toEqual(['db', 'docs', 'local-fs']);
		const docs = merged.find((s) => s.name === 'docs');
		expect(docs?.scope).toBe('project');
		expect(docs?.config.type === 'http' && docs.config.url).toBe(
			'https://project-docs.example.com/mcp',
		);

		expect(setGlobalMcpServerEnabled('local-fs', false, globalFile)).toBe(true);
		const afterDisable = loadMcpServers(workspace, globalFile).find((s) => s.name === 'local-fs');
		expect(afterDisable?.config.enabled).toBe(false);

		expect(removeGlobalMcpServer('local-fs', globalFile)).toBe(true);
		expect(loadMcpServers(workspace, globalFile).some((s) => s.name === 'local-fs')).toBe(false);
	});

	test('buildQualifiedMcpToolName sanitizes special characters and caps at 64 chars', () => {
		expect(buildQualifiedMcpToolName('my-server.v1', 'search/docs')).toBe(
			'mcp__my-server_v1__search_docs',
		);
		const longName = buildQualifiedMcpToolName('a'.repeat(40), 'b'.repeat(40));
		expect(longName.length).toBeLessThanOrEqual(64);
		expect(/^[a-zA-Z0-9_-]+$/.test(longName)).toBe(true);
	});

	test('McpManager skips disabled servers and reports connection errors gracefully without throwing', async () => {
		const globalFile = join(tempRoot, 'global-mcp.json');
		const workspace = join(tempRoot, 'workspace');
		mkdirSync(workspace, { recursive: true });

		saveGlobalMcpServer(
			'disabled-srv',
			{ type: 'http', url: 'https://disabled.example.com/mcp', enabled: false },
			globalFile,
		);
		saveGlobalMcpServer(
			'offline-http',
			{ type: 'http', url: 'http://127.0.0.1:1/mcp', enabled: true },
			globalFile,
		);

		const manager = new McpManager();
		const statuses = await manager.connectAll(workspace, globalFile);
		await manager.closeAll();

		const disabled = statuses.find((s) => s.name === 'disabled-srv');
		const offline = statuses.find((s) => s.name === 'offline-http');
		expect(disabled?.state).toBe('disabled');
		expect(offline?.state).toBe('error');
		expect(offline?.error).toBeDefined();
		expect(offline?.logs.length).toBeGreaterThanOrEqual(2);
		expect(offline?.logs.some((l) => l.includes('Streamable HTTP'))).toBe(true);
	});

	test('supports editing/renaming global servers and redacts secrets in logs & config summaries', async () => {
		const globalFile = join(tempRoot, 'global-mcp.json');
		const workspace = join(tempRoot, 'workspace');
		mkdirSync(workspace, { recursive: true });

		saveGlobalMcpServer(
			'old-api',
			{
				type: 'http',
				url: 'http://127.0.0.1:1/mcp?api_key=supersecret999',
				headers: { Authorization: 'Bearer sk-live-secret-token-123456789' },
				enabled: true,
			},
			globalFile,
		);

		// Rename & update URL while keeping stored auth header
		updateGlobalMcpServer(
			'old-api',
			'new-api',
			{
				type: 'http',
				url: 'http://127.0.0.1:1/v2/mcp?api_key=supersecret999',
				headers: { Authorization: 'Bearer sk-live-secret-token-123456789' },
				enabled: true,
			},
			globalFile,
		);
		expect(getGlobalMcpServer('old-api', globalFile)).toBeUndefined();
		expect(getGlobalMcpServer('new-api', globalFile)).toBeDefined();

		expect(isEnvTemplateHeader('Bearer ${MY_TOKEN}')).toBe(true);
		expect(isEnvTemplateHeader('Bearer sk-live-secret-token-123456789')).toBe(false);
		expect(normalizeAuthorizationHeader('my-raw-token')).toBe('Bearer my-raw-token');
		expect(normalizeAuthorizationHeader('Bearer my-raw-token')).toBe('Bearer my-raw-token');
		expect(normalizeAuthorizationHeader('Basic abc123')).toBe('Basic abc123');
		expect(parseMcpArgsString('-y server "C:\\My Folder\\demo" --port 8080')).toEqual([
			'-y',
			'server',
			'C:\\My Folder\\demo',
			'--port',
			'8080',
		]);

		const redacted = redactSensitiveLogText(
			'Authorization: Bearer sk-live-secret-token-123456789 https://x.test/mcp?token=abc12345&ok=1 ghp_1234567890abcdef1234',
		);
		expect(redacted).not.toContain('sk-live-secret-token-123456789');
		expect(redacted).not.toContain('abc12345');
		expect(redacted).not.toContain('ghp_1234567890abcdef1234');
		expect(redacted).toContain('[REDACTED]');

		const manager = new McpManager();
		const statuses = await manager.connectAll(workspace, globalFile);
		await manager.closeAll();

		const apiSrv = statuses.find((s) => s.name === 'new-api');
		expect(apiSrv?.config.hasAuthHeader).toBe(true);
		expect(apiSrv?.config.authHeaderTemplate).toBeUndefined();
		expect(apiSrv?.target).not.toContain('supersecret999');
		expect(apiSrv?.logs.join('\n')).not.toContain('supersecret999');
		expect(apiSrv?.logs.join('\n')).not.toContain('sk-live-secret-token-123456789');
	});
});
