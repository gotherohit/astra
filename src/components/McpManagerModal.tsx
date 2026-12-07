import { useState } from 'react';
import { Box, Text } from 'ink';
import SelectInput from 'ink-select-input';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import {
	GLOBAL_MCP_CONFIG_FILE,
	removeGlobalMcpServer,
	saveGlobalMcpServer,
	setGlobalMcpServerEnabled,
} from '../mcp/config.js';
import type { McpManager, McpServerStatus } from '../mcp/manager.js';
import { BRAND } from '../theme/brand.js';

interface McpManagerModalProps {
	cwd: string;
	mcp: McpManager;
	statuses: McpServerStatus[];
	onReload: () => Promise<McpServerStatus[]>;
	onDone: (notice?: string) => void;
}

type ModalStep =
	| 'list'
	| 'server-actions'
	| 'add-type'
	| 'add-name'
	| 'add-stdio-cmd'
	| 'add-stdio-args'
	| 'add-http-url'
	| 'add-http-auth'
	| 'reloading';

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
	const [addTransport, setAddTransport] = useState<'stdio' | 'http'>('http');
	const [serverName, setServerName] = useState('');
	const [command, setCommand] = useState('');
	const [argsInput, setArgsInput] = useState('');
	const [urlInput, setUrlInput] = useState('');
	const [authInput, setAuthInput] = useState('');
	const [errorMsg, setErrorMsg] = useState<string | null>(null);

	const runReloadAndFinish = async (summaryMsg: string) => {
		setStep('reloading');
		const next = await onReload();
		const connected = next.filter((s) => s.state === 'connected');
		const totalTools = connected.reduce((sum, s) => sum + s.toolCount, 0);
		onDone(
			`${summaryMsg}\nConnected MCP servers: ${connected.length}/${next.length} (${totalTools} external tool${totalTools === 1 ? '' : 's'}).`,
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

	if (step === 'list') {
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
								setServerName('');
								setCommand('');
								setArgsInput('');
								setUrlInput('');
								setAuthInput('');
								setErrorMsg(null);
								setStep('add-type');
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

	if (step === 'server-actions' && selectedServer) {
		const isGlobal = selectedServer.scope === 'global';
		const items = [
			...(isGlobal
				? [
						{
							label: selectedServer.enabled ? 'Disable server' : 'Enable server',
							value: 'toggle',
						},
						{ label: 'Remove server from ~/.astra/mcp.json', value: 'remove' },
					]
				: []),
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

	if (step === 'add-type') {
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color={BRAND.blueBright}>
					Select MCP connector transport:
				</Text>
				<SelectInput
					items={[
						{
							label: 'HTTP / HTTPS MCP connector (Streamable HTTP + SSE fallback)',
							value: 'http',
						},
						{
							label: 'Local MCP server (stdio command, e.g. npx / node / python)',
							value: 'stdio',
						},
						{ label: '← Back', value: 'back' },
					]}
					onSelect={(item) => {
						if (item.value === 'back') {
							setStep('list');
							return;
						}
						setAddTransport(item.value as 'stdio' | 'http');
						setStep('add-name');
					}}
				/>
			</Box>
		);
	}

	if (step === 'add-name') {
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color={BRAND.blueBright}>
					Name this MCP server:
				</Text>
				{errorMsg && <Text color="red">{errorMsg}</Text>}
				<Box>
					<Text color={BRAND.orange}>{'❯ '}</Text>
					<TextInput
						value={serverName}
						onChange={setServerName}
						placeholder="e.g. github, postgres, local-docs"
						onSubmit={(v) => {
							const clean = v.trim();
							if (clean === '') return;
							setServerName(clean);
							setErrorMsg(null);
							setStep(addTransport === 'stdio' ? 'add-stdio-cmd' : 'add-http-url');
						}}
					/>
				</Box>
			</Box>
		);
	}

	if (step === 'add-stdio-cmd') {
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color={BRAND.blueBright}>
					Executable command for &quot;{serverName}&quot;:
				</Text>
				<Box>
					<Text color={BRAND.orange}>{'❯ '}</Text>
					<TextInput
						value={command}
						onChange={setCommand}
						placeholder="e.g. npx, node, uvx, python"
						onSubmit={(v) => {
							const clean = v.trim();
							if (clean === '') return;
							setCommand(clean);
							setStep('add-stdio-args');
						}}
					/>
				</Box>
			</Box>
		);
	}

	if (step === 'add-stdio-args') {
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color={BRAND.blueBright}>
					Arguments for &quot;{command}&quot; (space-separated, optional):
				</Text>
				<Box>
					<Text color={BRAND.orange}>{'❯ '}</Text>
					<TextInput
						value={argsInput}
						onChange={setArgsInput}
						placeholder="e.g. -y @modelcontextprotocol/server-filesystem ."
						onSubmit={(v) => {
							const args = v
								.trim()
								.split(/\s+/)
								.filter((a) => a !== '');
							saveGlobalMcpServer(serverName, {
								type: 'stdio',
								command,
								args,
								enabled: true,
							});
							void runReloadAndFinish(`Added local stdio MCP server "${serverName}".`);
						}}
					/>
				</Box>
			</Box>
		);
	}

	if (step === 'add-http-url') {
		return (
			<Box flexDirection="column" marginTop={1}>
				<Text bold color={BRAND.blueBright}>
					HTTP / HTTPS endpoint URL for &quot;{serverName}&quot;:
				</Text>
				{errorMsg && <Text color="red">{errorMsg}</Text>}
				<Box>
					<Text color={BRAND.orange}>{'❯ '}</Text>
					<TextInput
						value={urlInput}
						onChange={setUrlInput}
						placeholder="https://mcp.example.com/mcp or http://127.0.0.1:8080/mcp"
						onSubmit={(v) => {
							const clean = v.trim();
							try {
								const parsed = new URL(clean);
								if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
									setErrorMsg('URL must start with http:// or https://');
									return;
								}
							} catch {
								setErrorMsg('Enter a valid http:// or https:// URL');
								return;
							}
							setUrlInput(clean);
							setErrorMsg(null);
							setStep('add-http-auth');
						}}
					/>
				</Box>
			</Box>
		);
	}

	// step === 'add-http-auth'
	return (
		<Box flexDirection="column" marginTop={1}>
			<Text bold color={BRAND.blueBright}>
				Optional Bearer token for &quot;{serverName}&quot; (press Enter to skip):
			</Text>
			<Text color="gray" dimColor>
				Tip: you can reference an env var like ${'{MY_MCP_TOKEN}'} so secrets stay out of mcp.json.
			</Text>
			<Box>
				<Text color={BRAND.orange}>{'❯ '}</Text>
				<TextInput
					value={authInput}
					onChange={setAuthInput}
					placeholder="leave blank for no auth, or paste token / ${ENV_VAR}"
					onSubmit={(v) => {
						const token = v.trim();
						saveGlobalMcpServer(serverName, {
							type: 'http',
							url: urlInput,
							...(token !== ''
								? {
										headers: {
											Authorization: token.toLowerCase().startsWith('bearer ')
												? token
												: `Bearer ${token}`,
										},
									}
								: {}),
							enabled: true,
						});
						void runReloadAndFinish(`Added HTTP/HTTPS MCP connector "${serverName}".`);
					}}
				/>
			</Box>
		</Box>
	);
}
