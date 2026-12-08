import { useState } from 'react';
import { Box, Text } from 'ink';
import SelectInput from 'ink-select-input';
import Spinner from 'ink-spinner';
import {
	getGlobalMcpServer,
	GLOBAL_MCP_CONFIG_FILE,
	removeGlobalMcpServer,
	saveGlobalMcpServer,
	setGlobalMcpServerEnabled,
	updateGlobalMcpServer,
} from '../mcp/config.js';
import type { McpManager, McpServerStatus } from '../mcp/manager.js';
import { BRAND } from '../theme/brand.js';
import { FormBox, type FormField } from './FormBox.js';

interface McpManagerModalProps {
	cwd: string;
	mcp: McpManager;
	statuses: McpServerStatus[];
	onReload: () => Promise<McpServerStatus[]>;
	onDone: (notice?: string) => void;
}

type ModalStep = 'list' | 'server-actions' | 'server-logs' | 'add-form' | 'reloading';

const ADD_VALUE = '__add__';
const RELOAD_VALUE = '__reload__';
const CLOSE_VALUE = '__close__';

function statusBadge(s: McpServerStatus): string {
	if (s.state === 'connected') return `● ${s.name} [${s.transport}] (${s.toolCount} tools)`;
	if (s.state === 'disabled') return `○ ${s.name} [${s.transport}] (disabled)`;
	return `✗ ${s.name} [${s.transport}] (error)`;
}

export function McpManagerModal({
	cwd,
	statuses,
	onReload,
	onDone,
}: McpManagerModalProps) {
	const [step, setStep] = useState<ModalStep>('list');
	const [selectedServer, setSelectedServer] = useState<McpServerStatus | null>(null);
	const [editingOriginalName, setEditingOriginalName] = useState<string | null>(null);

	// Unified single-screen Add / Edit Form state
	const [transport, setTransport] = useState<'http' | 'sse' | 'stdio'>('http');
	const [serverName, setServerName] = useState('');
	const [urlInput, setUrlInput] = useState('');
	const [authInput, setAuthInput] = useState('');
	const [hasExistingAuth, setHasExistingAuth] = useState(false);
	const [command, setCommand] = useState('');
	const [argsInput, setArgsInput] = useState('');
	const [cwdInput, setCwdInput] = useState('');
	const [errorMsg, setErrorMsg] = useState<string | null>(null);

	const openEditForm = (srv: McpServerStatus) => {
		setEditingOriginalName(srv.name);
		setServerName(srv.name);
		setTransport(srv.config.transport);
		setUrlInput(srv.config.url ?? '');
		setAuthInput(srv.config.authHeaderTemplate ?? '');
		setHasExistingAuth(Boolean(srv.config.hasAuthHeader));
		setCommand(srv.config.command ?? '');
		setArgsInput((srv.config.args ?? []).join(' '));
		setCwdInput(srv.config.cwd ?? '');
		setErrorMsg(null);
		setStep('add-form');
	};

	const runReloadAndFinish = async (summaryMsg: string) => {
		setStep('reloading');
		const next = await onReload();
		const connected = next.filter((s) => s.state === 'connected');
		const totalTools = connected.reduce((sum, s) => sum + s.toolCount, 0);
		onDone(
			`${summaryMsg}\nConnected MCP servers: ${connected.length}/${next.length} (${totalTools} external tool${totalTools === 1 ? '' : 's'}).`,
		);
	};

	const handleFormSubmit = () => {
		const cleanName = serverName.trim();
		if (cleanName === '') {
			setErrorMsg('Server name is required.');
			return;
		}
		const existing = editingOriginalName ? getGlobalMcpServer(editingOriginalName) : undefined;
		const preservedEnabled = existing?.enabled ?? true;

		if (transport === 'http' || transport === 'sse') {
			const cleanUrl = urlInput.trim();
			try {
				const parsed = new URL(cleanUrl);
				if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
					setErrorMsg('URL must start with http:// or https://');
					return;
				}
			} catch {
				setErrorMsg('Enter a valid http:// or https:// URL.');
				return;
			}

			const token = authInput.trim();
			const headers: Record<string, string> =
				existing && existing.type !== 'stdio' && existing.headers
					? { ...existing.headers }
					: {};
			if (token !== '') {
				headers['Authorization'] = token.toLowerCase().startsWith('bearer ')
					? token
					: `Bearer ${token}`;
			}
			const nextCfg = {
				type: transport,
				url: cleanUrl,
				...(Object.keys(headers).length > 0 ? { headers } : {}),
				enabled: preservedEnabled,
			} as const;
			if (editingOriginalName) {
				updateGlobalMcpServer(editingOriginalName, cleanName, nextCfg);
			} else {
				saveGlobalMcpServer(cleanName, nextCfg);
			}
			setErrorMsg(null);
			void runReloadAndFinish(
				`${editingOriginalName ? 'Updated' : 'Added'} ${transport.toUpperCase()} MCP connector "${cleanName}".`,
			);
			return;
		}

		// stdio
		const cleanCmd = command.trim();
		if (cleanCmd === '') {
			setErrorMsg('Command is required (e.g. npx, node, uvx, python).');
			return;
		}
		const args = argsInput
			.trim()
			.split(/\s+/)
			.filter((a) => a !== '');
		const cleanCwd = cwdInput.trim();
		const preservedEnv = existing && existing.type === 'stdio' ? existing.env : undefined;
		const nextStdio = {
			type: 'stdio' as const,
			command: cleanCmd,
			args,
			...(cleanCwd !== '' ? { cwd: cleanCwd } : {}),
			...(preservedEnv ? { env: preservedEnv } : {}),
			enabled: preservedEnabled,
		};

		if (editingOriginalName) {
			updateGlobalMcpServer(editingOriginalName, cleanName, nextStdio);
		} else {
			saveGlobalMcpServer(cleanName, nextStdio);
		}
		setErrorMsg(null);
		void runReloadAndFinish(
			`${editingOriginalName ? 'Updated' : 'Added'} local stdio MCP server "${cleanName}".`,
		);
	};

	if (step === 'reloading') {
		return (
			<Box marginTop={1} gap={1}>
				<Text color={BRAND.orangeBright}>
					<Spinner type="dots" /> Connecting MCP servers…
				</Text>
			</Box>
		);
	}

	if (step === 'add-form') {
		const fields: FormField[] = [
			{
				id: 'transport',
				kind: 'select',
				label: 'Transport',
				value: transport,
				options: [
					{ label: 'HTTP / HTTPS (Streamable + SSE)', value: 'http' },
					{ label: 'SSE (Legacy)', value: 'sse' },
					{ label: 'Local stdio command', value: 'stdio' },
				],
				onChange: (v) => {
					setTransport(v as 'http' | 'sse' | 'stdio');
					setErrorMsg(null);
				},
			},
			{
				id: 'name',
				kind: 'text',
				label: 'Name',
				value: serverName,
				placeholder: 'e.g. github, local-docs, filesystem',
				onChange: setServerName,
			},
			...(transport === 'http' || transport === 'sse'
				? ([
						{
							id: 'url',
							kind: 'text',
							label: 'Endpoint URL',
							value: urlInput,
							placeholder: 'https://mcp.example.com/mcp or http://127.0.0.1:8080/mcp',
							onChange: setUrlInput,
						},
						{
							id: 'auth',
							kind: 'text',
							label: 'Auth Token',
							value: authInput,
							placeholder:
								editingOriginalName && hasExistingAuth
									? 'leave blank to keep existing header, or enter new'
									: 'optional (paste Bearer token or ${ENV_VAR})',
							hint: 'Supports ${ENV_VAR} syntax so secrets stay out of ~/.astra/mcp.json',
							onChange: setAuthInput,
						},
					] satisfies FormField[])
				: ([
						{
							id: 'command',
							kind: 'text',
							label: 'Command',
							value: command,
							placeholder: 'e.g. npx, node, uvx, python',
							onChange: setCommand,
						},
						{
							id: 'args',
							kind: 'text',
							label: 'Arguments',
							value: argsInput,
							placeholder: 'e.g. -y @modelcontextprotocol/server-filesystem .',
							onChange: setArgsInput,
						},
						{
							id: 'cwd',
							kind: 'text',
							label: 'Working Dir',
							value: cwdInput,
							placeholder: 'optional (defaults to current workspace)',
							onChange: setCwdInput,
						},
					] satisfies FormField[])),
		];

		return (
			<FormBox
				title={
					editingOriginalName
						? `Edit MCP Server: ${editingOriginalName}`
						: 'Add MCP Server / Connector'
				}
				subtitle={`Saved to ${GLOBAL_MCP_CONFIG_FILE} and reconnected immediately`}
				fields={fields}
				submitLabel={editingOriginalName ? 'Save Changes & Reconnect' : 'Save & Connect'}
				cancelLabel="Back"
				error={errorMsg}
				onSubmit={handleFormSubmit}
				onCancel={() => {
					setErrorMsg(null);
					setStep(editingOriginalName ? 'server-actions' : 'list');
				}}
			/>
		);
	}

	if (step === 'server-logs' && selectedServer) {
		const logs = selectedServer.logs ?? [];
		return (
			<Box
				flexDirection="column"
				borderStyle="round"
				borderColor={BRAND.blue}
				paddingX={2}
				paddingY={1}
				marginTop={1}
			>
				<Text bold color={BRAND.blueBright}>
					Diagnostic Logs: {selectedServer.name} ({selectedServer.transport} · {selectedServer.state})
				</Text>
				<Text color="gray" dimColor>
					Sensitive tokens, Authorization headers, and API keys are automatically redacted.
				</Text>
				<Box flexDirection="column" marginTop={1}>
					{logs.length === 0 ? (
						<Text color="gray" dimColor>
							No log entries recorded yet. Try reconnecting to capture startup diagnostics.
						</Text>
					) : (
						logs.slice(-20).map((line, i) => (
							<Text key={i} color={line.includes('failed') || line.includes('stderr:') ? 'yellow' : 'gray'}>
								{line}
							</Text>
						))
					)}
				</Box>
				<Box marginTop={1}>
					<SelectInput
						items={[
							{ label: '↻ Reconnect & refresh logs', value: 'reload' },
							{ label: '← Back to server actions', value: 'back' },
						]}
						onSelect={(item) => {
							if (item.value === 'reload') {
								void runReloadAndFinish(`Reconnected MCP server "${selectedServer.name}".`);
							} else {
								setStep('server-actions');
							}
						}}
					/>
				</Box>
			</Box>
		);
	}

	if (step === 'server-actions' && selectedServer) {
		const isGlobal = selectedServer.scope === 'global';
		const items = [
			...(isGlobal
				? [
						{ label: '✎ Edit server settings', value: 'edit' },
						{
							label: selectedServer.enabled ? 'Disable server' : 'Enable server',
							value: 'toggle',
						},
						{ label: 'Remove server from ~/.astra/mcp.json', value: 'remove' },
					]
				: []),
			{
				label: `≡ View detailed logs (${selectedServer.logs?.length ?? 0} lines, redacted)`,
				value: 'logs',
			},
			{ label: '↻ Reconnect all servers', value: 'reload' },
			{ label: '← Back', value: 'back' },
		];

		return (
			<Box
				flexDirection="column"
				borderStyle="round"
				borderColor={BRAND.blue}
				paddingX={2}
				paddingY={1}
				marginTop={1}
			>
				<Text bold color={BRAND.blueBright}>
					{selectedServer.name} ({selectedServer.transport} · {selectedServer.scope})
				</Text>
				<Text color="gray" dimColor>
					Target: {selectedServer.target}
				</Text>
				{selectedServer.state === 'connected' && (
					<Text color="green">
						Connected · {selectedServer.toolCount} tool(s)
						{selectedServer.toolNames.length > 0
							? `: ${selectedServer.toolNames.slice(0, 6).join(', ')}${selectedServer.toolNames.length > 6 ? '…' : ''}`
							: ''}
					</Text>
				)}
				{selectedServer.error && <Text color="red">Error: {selectedServer.error}</Text>}
				{!isGlobal && (
					<Text color="gray" dimColor>
						Defined in workspace .astra/mcp.json (edit file to modify/remove).
					</Text>
				)}
				<Box marginTop={1}>
					<SelectInput
						items={items}
						onSelect={(item) => {
							if (item.value === 'back') {
								setStep('list');
								return;
							}
							if (item.value === 'edit') {
								openEditForm(selectedServer);
								return;
							}
							if (item.value === 'logs') {
								setStep('server-logs');
								return;
							}
							if (item.value === 'toggle') {
								setGlobalMcpServerEnabled(
									selectedServer.name,
									!selectedServer.enabled,
								);
								void runReloadAndFinish(
									`${selectedServer.enabled ? 'Disabled' : 'Enabled'} MCP server "${selectedServer.name}".`,
								);
								return;
							}
							if (item.value === 'remove') {
								removeGlobalMcpServer(selectedServer.name);
								void runReloadAndFinish(
									`Removed MCP server "${selectedServer.name}".`,
								);
								return;
							}
							if (item.value === 'reload') {
								void runReloadAndFinish('Reconnected MCP servers.');
							}
						}}
					/>
				</Box>
			</Box>
		);
	}

	const items = [
		...statuses.map((s) => ({ label: statusBadge(s), value: `srv:${s.name}` })),
		{ label: '+ Add MCP server / HTTP connector…', value: ADD_VALUE },
		{ label: '↻ Reload all MCP connections', value: RELOAD_VALUE },
		{ label: 'Close (Esc)', value: CLOSE_VALUE },
	];

	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor={BRAND.blue}
			paddingX={2}
			paddingY={1}
			marginTop={1}
		>
			<Text bold color={BRAND.blueBright}>
				MCP Servers &amp; Connectors
			</Text>
			<Text color="gray" dimColor>
				Config: {GLOBAL_MCP_CONFIG_FILE} + {cwd}\.astra\mcp.json
			</Text>
			{statuses.length === 0 && (
				<Text color="gray" dimColor>
					No MCP servers configured yet. Add a local (stdio) or HTTP/HTTPS connector below.
				</Text>
			)}
			<Box marginTop={1}>
				<SelectInput
					items={items}
					limit={12}
					onSelect={(item) => {
						if (item.value === CLOSE_VALUE) {
							onDone();
							return;
						}
						if (item.value === RELOAD_VALUE) {
							void runReloadAndFinish('Reloaded MCP servers.');
							return;
						}
						if (item.value === ADD_VALUE) {
							setEditingOriginalName(null);
							setHasExistingAuth(false);
							setTransport('http');
							setServerName('');
							setCommand('');
							setArgsInput('');
							setCwdInput('');
							setUrlInput('');
							setAuthInput('');
							setErrorMsg(null);
							setStep('add-form');
							return;
						}
						const name = item.value.slice(4);
						const found = statuses.find((s) => s.name === name) ?? null;
						setSelectedServer(found);
						setStep('server-actions');
					}}
				/>
			</Box>
		</Box>
	);
}
