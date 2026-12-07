import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	expandEnvPlaceholders,
	loadMcpServers,
	removeGlobalMcpServer,
	saveGlobalMcpServer,
	setGlobalMcpServerEnabled,
} from './config.js';
import { buildQualifiedMcpToolName, McpManager } from './manager.js';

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

		const merged = loadMcpServers(workspace, globalFile);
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
	});
});
