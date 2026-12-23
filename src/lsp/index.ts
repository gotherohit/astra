import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, extname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLspEnabled } from '../config/trust.js';
import { killProcessTree } from '../agent/shell.js';

/**
 * Minimal language-server client: after an edit, returns the errors the project's
 * own tooling sees, so the model fixes a broken import now rather than at build time.
 */

interface ServerSpec {
	id: string;
	command: string;
	args: string[];
	languages: Record<string, string>;
	install: string;
}

const SERVERS: ServerSpec[] = [
	{
		id: 'typescript',
		command: 'typescript-language-server',
		args: ['--stdio'],
		languages: {
			'.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
			'.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
		},
		install: 'npm install -g typescript-language-server typescript',
	},
	{
		id: 'python',
		command: 'pyright-langserver',
		args: ['--stdio'],
		languages: { '.py': 'python', '.pyi': 'python' },
		install: 'npm install -g pyright',
	},
	{
		id: 'go',
		command: 'gopls',
		args: [],
		languages: { '.go': 'go' },
		install: 'go install golang.org/x/tools/gopls@latest',
	},
	{
		id: 'rust',
		command: 'rust-analyzer',
		args: [],
		languages: { '.rs': 'rust' },
		install: 'rustup component add rust-analyzer',
	},
];

const REQUEST_TIMEOUT_MS = 20_000;
const DIAGNOSTICS_TIMEOUT_MS = 8_000;
/** Servers publish several times while checking; use the result once they go quiet. */
const SETTLE_MS = 400;
const MAX_ERRORS = 10;

interface Diagnostic {
	range: { start: { line: number; character: number } };
	severity?: number;
	message: string;
}

function findCommand(command: string, cwd: string): string | null {
	const names = process.platform === 'win32' ? [`${command}.cmd`, `${command}.exe`] : [command];
	const dirs = [join(cwd, 'node_modules', '.bin'), ...(process.env.PATH ?? '').split(delimiter)];
	for (const dir of dirs) {
		if (dir === '') continue;
		for (const name of names) {
			const path = join(dir, name);
			if (existsSync(path)) return path;
		}
	}
	return null;
}

const uriKey = (uri: string) => decodeURIComponent(uri).toLowerCase();

class LspClient {
	private buffer = Buffer.alloc(0);
	private nextId = 1;
	private readonly pending = new Map<number, (result: unknown) => void>();
	private readonly versions = new Map<string, number>();
	private readonly listeners = new Map<string, (diagnostics: Diagnostic[]) => void>();
	private readonly child: ChildProcess;
	private readonly ready: Promise<void>;
	isAlive = true;

	constructor(path: string, spec: ServerSpec, cwd: string) {
		// .cmd shims need a shell on Windows; both parts are fixed strings, not user input.
		const viaShell = path.endsWith('.cmd');
		const command = viaShell ? `"${path}" ${spec.args.join(' ')}` : path;
		this.child = spawn(command, viaShell ? [] : spec.args, {
			cwd,
			shell: viaShell,
			windowsHide: true,
			detached: process.platform !== 'win32',
			stdio: ['pipe', 'pipe', 'ignore'],
		});
		const onEnd = () => {
			this.isAlive = false;
			for (const resolve of this.pending.values()) resolve(null);
			this.pending.clear();
		};
		this.child.on('error', onEnd);
		this.child.on('exit', onEnd);
		this.child.stdin?.on('error', onEnd);
		this.child.stdout?.on('data', (chunk: Buffer) => this.receive(chunk));

		const rootUri = pathToFileURL(cwd).href;
		this.ready = this.request('initialize', {
			processId: process.pid,
			rootUri,
			workspaceFolders: [{ uri: rootUri, name: 'workspace' }],
			capabilities: {
				textDocument: { publishDiagnostics: {}, synchronization: {} },
				workspace: { configuration: true, workspaceFolders: true },
			},
		}).then(() => this.send({ method: 'initialized', params: {} }));
	}

	private send(message: Record<string, unknown>): void {
		if (!this.isAlive) return;
		const body = JSON.stringify({ jsonrpc: '2.0', ...message });
		this.child.stdin?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	}

	private request(method: string, params: unknown): Promise<unknown> {
		const id = this.nextId++;
		return new Promise((resolve) => {
			const timer = setTimeout(() => finish(null), REQUEST_TIMEOUT_MS);
			const finish = (result: unknown) => {
				clearTimeout(timer);
				this.pending.delete(id);
				resolve(result);
			};
			this.pending.set(id, finish);
			this.send({ id, method, params });
		});
	}

	private receive(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const headerEnd = this.buffer.indexOf('\r\n\r\n');
			if (headerEnd === -1) return;
			const length = Number(/content-length:\s*(\d+)/i.exec(this.buffer.toString('ascii', 0, headerEnd))?.[1]);
			const end = headerEnd + 4 + length;
			if (!Number.isFinite(length) || this.buffer.length < end) return;
			const body = this.buffer.toString('utf8', headerEnd + 4, end);
			this.buffer = this.buffer.subarray(end);
			try {
				this.handle(JSON.parse(body) as Record<string, unknown>);
			} catch {
				// Ignore malformed messages
			}
		}
	}

	private handle(msg: Record<string, unknown>): void {
		if (msg.method === 'textDocument/publishDiagnostics') {
			const params = msg.params as { uri: string; diagnostics: Diagnostic[] };
			this.listeners.get(uriKey(params.uri))?.(params.diagnostics);
		} else if (msg.method !== undefined && msg.id !== undefined) {
			// Servers wait for answers to their own requests; default settings are fine.
			const items = (msg.params as { items?: unknown[] } | undefined)?.items ?? [];
			const result = msg.method === 'workspace/configuration' ? items.map(() => null) : null;
			this.send({ id: msg.id, result });
		} else if (typeof msg.id === 'number') {
			this.pending.get(msg.id)?.(msg.result);
		}
	}

	async check(path: string, content: string, languageId: string): Promise<Diagnostic[] | null> {
		await this.ready;
		if (!this.isAlive) return null;
		const uri = pathToFileURL(path).href;
		const key = uriKey(uri);
		const version = (this.versions.get(key) ?? 0) + 1;
		this.versions.set(key, version);
		return new Promise((resolve) => {
			let latest: Diagnostic[] | null = null;
			let settle: NodeJS.Timeout | undefined;
			const finish = () => {
				clearTimeout(limit);
				clearTimeout(settle);
				this.listeners.delete(key);
				resolve(latest);
			};
			const limit = setTimeout(finish, DIAGNOSTICS_TIMEOUT_MS);
			this.listeners.set(key, (diagnostics) => {
				latest = diagnostics;
				clearTimeout(settle);
				settle = setTimeout(finish, SETTLE_MS);
			});
			this.send(
				version === 1
					? { method: 'textDocument/didOpen', params: { textDocument: { uri, languageId, version, text: content } } }
					: { method: 'textDocument/didChange', params: { textDocument: { uri, version }, contentChanges: [{ text: content }] } },
			);
		});
	}

	stop(sync = false): void {
		if (this.isAlive) killProcessTree(this.child, { sync });
		this.isAlive = false;
	}
}

const clients = new Map<string, LspClient>();
let hasExitHook = false;

function getClient(spec: ServerSpec, cwd: string): LspClient | null {
	const key = `${spec.id}\0${cwd}`;
	const existing = clients.get(key);
	if (existing) return existing.isAlive ? existing : null; // do not restart a crashing server on every edit
	const path = findCommand(spec.command, cwd);
	if (!path) return null;
	if (!hasExitHook) {
		hasExitHook = true;
		process.on('exit', () => stopLanguageServers(true));
	}
	const client = new LspClient(path, spec, cwd);
	clients.set(key, client);
	return client;
}

export function stopLanguageServers(sync = false): void {
	for (const client of clients.values()) client.stop(sync);
	clients.clear();
}

/** Text to append to an edit result, or '' when there is nothing to report. */
export async function getEditDiagnostics(path: string, content: string, cwd: string): Promise<string> {
	const extension = extname(path).toLowerCase();
	const spec = SERVERS.find((s) => extension in s.languages);
	if (!spec || !isLspEnabled(cwd)) return '';
	const diagnostics = await getClient(spec, cwd)?.check(path, content, spec.languages[extension]!);
	const errors = (diagnostics ?? []).filter((d) => (d.severity ?? 1) === 1);
	if (errors.length === 0) return '';
	const file = relative(cwd, path).replace(/\\/g, '/');
	const lines = errors
		.slice(0, MAX_ERRORS)
		.map((d) => `- ${file}:${d.range.start.line + 1}:${d.range.start.character + 1} ${d.message.replace(/\s+/g, ' ')}`);
	const more = errors.length > MAX_ERRORS ? `\n- … and ${errors.length - MAX_ERRORS} more` : '';
	return `\nLanguage server errors in this file (fix them if your change caused them):\n${lines.join('\n')}${more}`;
}

export function describeLanguageServers(cwd: string): string[] {
	return SERVERS.map((s) => {
		const isInstalled = findCommand(s.command, cwd) !== null;
		return `${isInstalled ? '✓' : '–'} ${s.id}: ${isInstalled ? s.command : `not installed (${s.install})`}`;
	});
}
