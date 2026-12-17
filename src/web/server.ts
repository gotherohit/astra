import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import type {
	AgentActivity,
	Attachment,
	ConversationTurn,
	Segment,
	SessionUsage,
} from '../agent/types.js';
import { AstraAgent } from '../agent/AstraAgent.js';
import {
	MAX_ATTACHMENTS_PER_TURN,
	parseUploadedAttachment,
	toAttachmentSummary,
	type RawUploadedAttachment,
} from '../agent/attachments.js';
import { compactConversation, shouldAutoCompact } from '../agent/context.js';
import { estimateCostUsd, formatCostUsd } from '../agent/cost.js';
import { buildProviderOptions } from '../agent/effort.js';
import { formatAgentError } from '../agent/errors.js';
import { getWorkspaceGitDiff, getWorkspaceGitDiffDetailed } from '../agent/gitDiff.js';
import { expandFileMentions, listWorkspaceFiles } from '../agent/mentions.js';
import { buildActiveModel, getActiveModelSummary } from '../agent/model.js';
import type { PermissionDecision, PermissionRequest } from '../agent/permissions.js';
import {
	getAvailableModels,
	getReasoningEffort,
	getVoiceConfig,
	loadConfig,
	ReasoningEffortSchema,
	saveConfig,
	setProviderModel,
	setReasoningEffort,
	setVoiceConfig,
} from '../config/config.js';
import { closeSharedBrowserSession } from '../agent/browser/BrowserSession.js';
import {
	getVoiceCapabilities,
	stripMarkdownForSpeech,
	synthesizeSpeechBuffer,
	transcribeAudio,
} from '../voice/index.js';
import { createCredentialStore } from '../config/credentials/index.js';
import {
	fetchOpenAICompatibleModels,
	loadRegistry,
} from '../config/registry.js';
import {
	DEFAULT_VERTEX_LOCATION,
	inspectGoogleAdc,
	isValidVertexLocation,
	resolveVertexSettings,
	VERTEX_LOCATION_PRESETS,
} from '../config/vertex.js';
import {
	getGlobalMcpServer,
	normalizeAuthorizationHeader,
	parseMcpArgsString,
	removeGlobalMcpServer,
	saveGlobalMcpServer,
	setGlobalMcpServerEnabled,
	updateGlobalMcpServer,
	type McpServerConfig,
} from '../mcp/config.js';
import { McpManager } from '../mcp/manager.js';
import { discoverCustomCommands, expandCustomCommand } from '../commands/custom.js';
import {
	clearProjectMemory,
	deleteProjectMemory,
	loadProjectMemory,
	upsertProjectMemory,
} from '../memory/index.js';
import { PACKAGE_META } from '../meta.js';
import { discoverSkills, scaffoldSkill } from '../skills/index.js';
import { exportSessionToMarkdown } from '../storage/export.js';
import { appendPromptHistory, loadPromptHistory } from '../storage/promptHistory.js';
import {
	deleteSession,
	listSessions,
	loadSession,
	saveSession,
} from '../storage/sessions.js';
import { checkForUpdate, type UpdateCheckResult } from '../updater/index.js';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_CHAT_BODY_BYTES = 24 * 1024 * 1024; // 24 MB for base64-encoded images, PDFs & files
const SESSION_COOKIE_NAME = 'astra_session';

const MIME_TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'application/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
};

const EMPTY_USAGE: SessionUsage = {
	inputTokens: 0,
	outputTokens: 0,
	totalTokens: 0,
	turns: 0,
};

function safeEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, 'utf-8');
	const bufB = Buffer.from(b, 'utf-8');
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function parseCookies(header: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const pair of header.split(';')) {
		const idx = pair.indexOf('=');
		if (idx === -1) continue;
		const key = pair.slice(0, idx).trim();
		const val = pair.slice(idx + 1).trim();
		if (key) out[key] = decodeURIComponent(val);
	}
	return out;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
	});
	res.end(payload);
}

async function readJsonBody(
	req: IncomingMessage,
	maxBytes: number = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > maxBytes) {
			throw new Error('Request body too large.');
		}
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString('utf-8').trim();
	if (raw === '') return {};
	const parsed: unknown = JSON.parse(raw);
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new Error('Expected JSON object body.');
	}
	return parsed as Record<string, unknown>;
}

export function resolveWebPublicDir(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const direct = join(here, 'public');
	if (existsSync(direct)) return direct;
	const fallback = join(here, '..', '..', 'src', 'web', 'public');
	return fallback;
}

export function openBrowser(url: string): void {
	try {
		if (process.platform === 'win32') {
			const child = spawn('cmd', ['/c', 'start', '', url], {
				stdio: 'ignore',
				detached: true,
				windowsHide: true,
			});
			child.unref();
		} else if (process.platform === 'darwin') {
			const child = spawn('open', [url], { stdio: 'ignore', detached: true });
			child.unref();
		} else {
			const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
			child.unref();
		}
	} catch {
		// Best-effort browser open; URL is always printed in terminal too
	}
}

export interface AstraWebServerOptions {
	cwd?: string;
	port?: number;
	token?: string;
	publicDir?: string;
	skipMcpConnect?: boolean;
	skipUpdateCheck?: boolean;
}

export interface AstraWebServerHandle {
	server: Server;
	port: number;
	url: string;
	authUrl: string;
	token: string;
	close: () => Promise<void>;
}

interface PendingPermission {
	id: string;
	request: PermissionRequest;
	resolve: (decision: PermissionDecision) => void;
}

function serializeTurn(t: ConversationTurn) {
	return {
		id: t.id,
		userPrompt: t.userPrompt,
		agentResponse: t.agentResponse,
		segments: t.segments ?? [],
		attachments: t.attachments ?? [],
		usage: t.usage,
		durationMs: t.durationMs,
		timestamp: t.timestamp.toISOString(),
		isSystemNotice: Boolean(t.isSystemNotice),
	};
}

function serializeSessions(cwd: string) {
	return listSessions(cwd).map((s) => ({
		id: s.id,
		title: s.title,
		turnCount: s.turnCount,
		totalTokens: s.totalTokens,
		hasSummary: s.hasSummary,
		updatedAt: s.updatedAt.toISOString(),
	}));
}

export async function startAstraWebServer(
	options: AstraWebServerOptions = {},
): Promise<AstraWebServerHandle> {
	const cwd = resolve(options.cwd ?? process.cwd());
	const token = options.token ?? randomBytes(32).toString('hex');
	const publicDir = options.publicDir ?? resolveWebPublicDir();

	const agent = new AstraAgent();
	const mcp = new McpManager();

	let sessionId: string = randomUUID();
	let sessionCreatedAt = new Date();
	let history: ConversationTurn[] = [];
	let sessionUsage: SessionUsage = { ...EMPTY_USAGE };
	let compactedSummary: string | undefined;
	let isRunning = false;
	let activeAbort: AbortController | null = null;
	let pendingPermission: PendingPermission | null = null;
	let planMode = false;
	let skills = discoverSkills({ cwd });
	let customCommands = discoverCustomCommands(cwd);
	let workspaceFiles: string[] = [];
	let promptHistory = loadPromptHistory();
	let updateStatus: UpdateCheckResult | null = null;

	const sseClients = new Set<ServerResponse>();

	const emit = (event: string, data: unknown) => {
		const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const client of sseClients) {
			try {
				client.write(chunk);
			} catch {
				sseClients.delete(client);
			}
		}
	};

	const serializeCheckpoints = () =>
		agent.checkpoints.list().map((c) => ({
			id: c.id,
			turnId: c.turnId ?? null,
			label: c.label,
			fileCount: c.snapshots.length,
			files: c.snapshots.map((s) => s.filePath),
			timestamp: c.timestamp.toISOString(),
		}));

	const getSessionCost = () => {
		const summary = getActiveModelSummary();
		const usd = estimateCostUsd(summary.modelId, sessionUsage, summary.providerId);
		return {
			estimatedCostUsd: usd,
			formattedCost: formatCostUsd(usd),
		};
	};

	const buildSnapshot = () => {
		const cost = getSessionCost();
		return {
			version: PACKAGE_META.version,
			packageName: PACKAGE_META.name,
			platform: process.platform,
			cwd,
			model: getActiveModelSummary(),
			effort: getReasoningEffort(),
			planMode,
			estimatedCostUsd: cost.estimatedCostUsd,
			formattedCost: cost.formattedCost,
			session: {
				id: sessionId,
				createdAt: sessionCreatedAt.toISOString(),
				turns: history.map(serializeTurn),
				usage: sessionUsage,
				compactedSummary: compactedSummary ?? null,
			},
			isRunning,
			pendingPermission: pendingPermission
				? {
						id: pendingPermission.id,
						toolName: pendingPermission.request.toolName,
						summary: pendingPermission.request.summary,
						risk: pendingPermission.request.risk,
					}
				: null,
			undoCount: agent.checkpoints.getCount(),
			checkpoints: serializeCheckpoints(),
			sessionAllowedTools: agent.permissions.getSessionAllowed(),
			mcpStatuses: mcp.getStatuses(),
			skills: skills.map((s) => ({
				name: s.name,
				description: s.description,
				scope: s.scope,
				filePath: s.filePath,
			})),
			customCommands: customCommands.map((c) => ({
				name: c.name,
				description: c.description,
				scope: c.scope,
				filePath: c.filePath,
			})),
			memories: loadProjectMemory(cwd),
			sessions: serializeSessions(cwd),
			workspaceFiles,
			promptHistory,
			updateStatus,
		};
	};

	const persistCurrentSession = () => {
		if (!compactedSummary && !history.some((t) => !t.isSystemNotice)) return;
		saveSession({
			id: sessionId,
			cwd,
			createdAt: sessionCreatedAt,
			compactedSummary,
			usage: sessionUsage,
			turns: history,
		});
	};

	const startFreshSession = () => {
		sessionId = randomUUID();
		sessionCreatedAt = new Date();
		history = [];
		sessionUsage = { ...EMPTY_USAGE };
		compactedSummary = undefined;
		agent.checkpoints.clear();
		emit('state', buildSnapshot());
	};

	const appendNotice = (promptLabel: string, message: string) => {
		const turn: ConversationTurn = {
			id: randomUUID(),
			userPrompt: promptLabel,
			agentResponse: message,
			timestamp: new Date(),
			isSystemNotice: true,
		};
		history = [...history, turn];
		emit('turn-complete', {
			turn: serializeTurn(turn),
			usage: sessionUsage,
			undoCount: agent.checkpoints.getCount(),
			sessions: serializeSessions(cwd),
			compactedSummary: compactedSummary ?? null,
		});
	};

	const requestWebPermission = (req: PermissionRequest): Promise<PermissionDecision> => {
		return new Promise<PermissionDecision>((resolveDecision) => {
			const id = randomUUID();
			pendingPermission = { id, request: req, resolve: resolveDecision };
			emit('permission-request', {
				id,
				toolName: req.toolName,
				summary: req.summary,
				risk: req.risk,
			});
		});
	};

	const handleRunPrompt = async (rawPrompt: string, uploadedAttachments: Attachment[] = []) => {
		const trimmed = rawPrompt.trim();
		if ((trimmed === '' && uploadedAttachments.length === 0) || isRunning) return;

		const effectiveRaw = trimmed || 'Inspect the attached file(s) and explain what you see.';
		if (trimmed !== '') {
			promptHistory = appendPromptHistory(trimmed, promptHistory);
		}

		// Handle direct /<skill> or custom /<command> invocation identically to TUI
		let promptToSend = effectiveRaw;
		let displayPrompt = trimmed || `Attached ${uploadedAttachments.map((a) => a.name).join(', ')}`;
		if (effectiveRaw.startsWith('/')) {
			const spaceIdx = effectiveRaw.indexOf(' ');
			const head = (spaceIdx === -1 ? effectiveRaw : effectiveRaw.slice(0, spaceIdx)).toLowerCase();
			const rest = spaceIdx === -1 ? '' : effectiveRaw.slice(spaceIdx + 1).trim();
			const matchedSkill = skills.find((s) => `/${s.name.toLowerCase()}` === head);
			if (matchedSkill) {
				promptToSend =
					`Apply the installed skill "${matchedSkill.name}" (${matchedSkill.filePath}).\n` +
					`Follow these skill instructions strictly:\n\n${matchedSkill.body}\n\n` +
					`User request: ${rest || `Run the ${matchedSkill.name} skill for the current workspace.`}`;
				displayPrompt = effectiveRaw;
			} else {
				customCommands = discoverCustomCommands(cwd);
				const matchedCmd = customCommands.find((c) => `/${c.name.toLowerCase()}` === head);
				if (matchedCmd) {
					promptToSend = expandCustomCommand(matchedCmd, rest);
					displayPrompt = effectiveRaw;
				}
			}
		}

		// Expand @file mentions securely inside cwd (supports text, CSV, MD, code, images, PDFs)
		const expanded = expandFileMentions(promptToSend, cwd);
		promptToSend = expanded.prompt;

		const allAttachments: Attachment[] = [...expanded.attachments, ...uploadedAttachments].slice(
			0,
			MAX_ATTACHMENTS_PER_TURN,
		);
		const attachmentSummaries = [
			...expanded.attachedSummaries,
			...uploadedAttachments.map(toAttachmentSummary),
		].slice(0, MAX_ATTACHMENTS_PER_TURN);

		isRunning = true;
		const controller = new AbortController();
		activeAbort = controller;
		const startedAt = Date.now();
		emit('run-start', {
			prompt: displayPrompt,
			attachedFiles: [
				...expanded.attachedFiles,
				...uploadedAttachments.map((a) => a.name),
			],
			attachments: attachmentSummaries,
			missingFiles: expanded.missingFiles,
		});

		try {
			const active = await buildActiveModel();
			const currentEffort = getReasoningEffort();
			const effortCfg = buildProviderOptions(active.sdkAdapter, currentEffort);

			// Auto-compact before overflowing context budget
			if (shouldAutoCompact(history)) {
				emit('activity', { phase: 'connecting', step: 0, detail: 'Auto-compacting context…' });
				try {
					const lowEffort = buildProviderOptions(active.sdkAdapter, 'low');
					const compacted = await compactConversation(history, active.model, {
						existingSummary: compactedSummary,
						providerOptions: lowEffort.providerOptions,
						signal: controller.signal,
					});
					compactedSummary = compacted.summary;
					history = compacted.keptTurns;
				} catch {
					// Proceed with bounded sliding window if auto-compact fails
				}
			}

			const prevCkptCount = agent.checkpoints.getCount();
			const runSegments: Segment[] = [];
			const output = await agent.run(
				{
					prompt: promptToSend,
					conversationHistory: history,
					compactedSummary,
					attachments: allAttachments.length > 0 ? allAttachments : undefined,
				},
				{
					model: active.model,
					cwd,
					mcp,
					skills,
					planMode,
					signal: controller.signal,
					providerOptions: effortCfg.providerOptions,
					onToken: (delta) => {
						emit('token', { delta });
					},
					onActivity: (activity: AgentActivity) => {
						emit('activity', activity);
					},
					onEvent: (event) => {
						let seg: Segment;
						if (event.type === 'tool-call') {
							seg = {
								type: 'tool-call',
								toolName: event.toolName,
								input: event.input,
								summary: event.summary,
							};
						} else if (event.type === 'tool-result') {
							seg = {
								type: 'tool-result',
								toolName: event.toolName,
								output: event.output,
								isError: event.isError,
							};
						} else {
							seg = { type: 'notice', message: event.message };
						}
						runSegments.push(seg);
						emit('segment', seg);
					},
					onPermissionRequest: requestWebPermission,
				},
			);

			const turn: ConversationTurn = {
				id: randomUUID(),
				userPrompt: displayPrompt,
				agentResponse: output.response,
				segments: output.segments.length > 0 ? output.segments : runSegments,
				...(attachmentSummaries.length > 0 ? { attachments: attachmentSummaries } : {}),
				usage: output.usage,
				durationMs: Date.now() - startedAt,
				timestamp: new Date(),
			};

			if (agent.checkpoints.getCount() > prevCkptCount) {
				agent.checkpoints.tagLatestTurn(turn.id);
			}

			history = [...history, turn];
			sessionUsage = {
				inputTokens: sessionUsage.inputTokens + (output.usage?.inputTokens ?? 0),
				outputTokens: sessionUsage.outputTokens + (output.usage?.outputTokens ?? 0),
				totalTokens: sessionUsage.totalTokens + (output.usage?.totalTokens ?? 0),
				turns: sessionUsage.turns + 1,
			};
			workspaceFiles = listWorkspaceFiles(cwd);
			persistCurrentSession();

			const cost = getSessionCost();
			emit('turn-complete', {
				turn: serializeTurn(turn),
				usage: sessionUsage,
				estimatedCostUsd: cost.estimatedCostUsd,
				formattedCost: cost.formattedCost,
				memories: loadProjectMemory(cwd),
				undoCount: agent.checkpoints.getCount(),
				checkpoints: serializeCheckpoints(),
				sessions: serializeSessions(cwd),
				workspaceFiles,
				compactedSummary: compactedSummary ?? null,
			});
		} catch (err) {
			const msg = formatAgentError(err);
			appendNotice(displayPrompt, `⚠ ${msg}`);
			emit('run-error', { message: msg });
		} finally {
			isRunning = false;
			activeAbort = null;
			if (pendingPermission) {
				const pending = pendingPermission;
				pendingPermission = null;
				pending.resolve('deny');
				emit('permission-resolved', { id: pending.id });
			}
			emit('activity', { phase: 'idle' });
		}
	};

	let boundPort = 0;

	const isAllowedHost = (hostHeader: string | undefined): boolean => {
		if (!hostHeader) return false;
		const lower = hostHeader.toLowerCase();
		return lower === `127.0.0.1:${boundPort}` || lower === `localhost:${boundPort}`;
	};

	const isAllowedOrigin = (originHeader: string | undefined): boolean => {
		if (!originHeader) return true; // non-browser / same-origin requests without Origin header
		const lower = originHeader.toLowerCase();
		return (
			lower === `http://127.0.0.1:${boundPort}` || lower === `http://localhost:${boundPort}`
		);
	};

	const isAuthenticated = (req: IncomingMessage): boolean => {
		const auth = req.headers.authorization;
		if (auth && auth.startsWith('Bearer ')) {
			if (safeEqual(auth.slice(7).trim(), token)) return true;
		}
		const cookies = parseCookies(req.headers.cookie);
		const cookieVal = cookies[SESSION_COOKIE_NAME];
		if (cookieVal && safeEqual(cookieVal, token)) return true;
		return false;
	};

	const server = createServer(async (req, res) => {
		try {
			if (!isAllowedHost(req.headers.host)) {
				sendJson(res, 403, { error: 'Forbidden host header.' });
				return;
			}

			const method = (req.method ?? 'GET').toUpperCase();
			if (method !== 'GET' && method !== 'HEAD' && !isAllowedOrigin(req.headers.origin)) {
				sendJson(res, 403, { error: 'Forbidden origin.' });
				return;
			}

			const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
			const pathname = url.pathname;

			// 1. Token bootstrap on root URL -> set HttpOnly SameSite=Strict cookie and strip token from URL
			if (method === 'GET' && pathname === '/') {
				const queryToken = url.searchParams.get('token');
				if (queryToken && safeEqual(queryToken, token)) {
					res.writeHead(302, {
						Location: '/',
						'Set-Cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
						'Cache-Control': 'no-store',
					});
					res.end();
					return;
				}
			}

			// 2. API routes require authentication
			if (pathname.startsWith('/api/')) {
				if (!isAuthenticated(req)) {
					sendJson(res, 401, {
						error: 'Unauthorized. Open Astra UI via the tokenized URL printed by "astra ui".',
					});
					return;
				}

				if (method === 'GET' && pathname === '/api/state') {
					sendJson(res, 200, buildSnapshot());
					return;
				}

				if (method === 'GET' && pathname === '/api/events') {
					res.writeHead(200, {
						'Content-Type': 'text/event-stream; charset=utf-8',
						'Cache-Control': 'no-cache, no-transform',
						Connection: 'keep-alive',
						'X-Content-Type-Options': 'nosniff',
					});
					res.write(`event: state\ndata: ${JSON.stringify(buildSnapshot())}\n\n`);
					sseClients.add(res);
					const keepAlive = setInterval(() => {
						try {
							res.write(': ping\n\n');
						} catch {
							clearInterval(keepAlive);
							sseClients.delete(res);
						}
					}, 20_000);
					req.on('close', () => {
						clearInterval(keepAlive);
						sseClients.delete(res);
					});
					return;
				}

				if (method === 'POST' && pathname === '/api/chat') {
					const body = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
					const prompt = typeof body['prompt'] === 'string' ? body['prompt'] : '';
					const rawList = Array.isArray(body['attachments'])
						? (body['attachments'] as RawUploadedAttachment[])
						: [];

					if (rawList.length > MAX_ATTACHMENTS_PER_TURN) {
						sendJson(res, 400, {
							error: `Too many attachments (max ${MAX_ATTACHMENTS_PER_TURN} per message).`,
						});
						return;
					}

					const parsedAttachments: Attachment[] = [];
					for (const item of rawList) {
						if (typeof item !== 'object' || item === null) continue;
						const parsed = parseUploadedAttachment(item);
						if (!parsed.ok) {
							const itemName = typeof item.name === 'string' ? item.name : 'file';
							sendJson(res, 400, { error: `Could not attach "${itemName}": ${parsed.reason}` });
							return;
						}
						parsedAttachments.push(parsed.attachment);
					}

					if (prompt.trim() === '' && parsedAttachments.length === 0) {
						sendJson(res, 400, { error: 'Prompt or attachment is required.' });
						return;
					}
					if (isRunning) {
						sendJson(res, 409, { error: 'A turn is already in progress.' });
						return;
					}
					void handleRunPrompt(prompt, parsedAttachments);
					sendJson(res, 202, {
						accepted: true,
						attachments: parsedAttachments.map(toAttachmentSummary),
					});
					return;
				}

				if (method === 'POST' && pathname === '/api/cancel') {
					if (pendingPermission) {
						const pending = pendingPermission;
						pendingPermission = null;
						pending.resolve('deny');
						emit('permission-resolved', { id: pending.id });
					}
					if (activeAbort) {
						activeAbort.abort();
					}
					sendJson(res, 200, { cancelled: true });
					return;
				}

				if (method === 'POST' && pathname === '/api/permissions/reset') {
					agent.permissions.resetSession();
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, sessionAllowedTools: [] });
					return;
				}

				if (method === 'POST' && pathname === '/api/plan-mode') {
					const body = await readJsonBody(req);
					planMode = typeof body['enabled'] === 'boolean' ? body['enabled'] : !planMode;
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, planMode });
					return;
				}

				if (method === 'GET' && pathname === '/api/memory') {
					sendJson(res, 200, { memories: loadProjectMemory(cwd) });
					return;
				}

				if (method === 'POST' && pathname === '/api/memory') {
					const body = await readJsonBody(req);
					const key = typeof body['key'] === 'string' ? body['key'].trim() : '';
					const content = typeof body['content'] === 'string' ? body['content'].trim() : '';
					if (!key || !content) {
						sendJson(res, 400, { error: 'Both key and content are required.' });
						return;
					}
					const saved = upsertProjectMemory(cwd, key, content);
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, entry: saved, memories: loadProjectMemory(cwd) });
					return;
				}

				if (method === 'DELETE' && pathname === '/api/memory') {
					const keyParam = url.searchParams.get('key')?.trim() ?? '';
					if (keyParam) {
						const removed = deleteProjectMemory(cwd, keyParam);
						emit('state', buildSnapshot());
						sendJson(res, 200, { ok: true, removed, memories: loadProjectMemory(cwd) });
						return;
					}
					const count = clearProjectMemory(cwd);
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, cleared: count, memories: [] });
					return;
				}

				if (method === 'GET' && pathname === '/api/session/export') {
					const summary = getActiveModelSummary();
					const markdown = exportSessionToMarkdown({
						id: sessionId,
						cwd,
						createdAt: sessionCreatedAt,
						turns: history,
						usage: sessionUsage,
						compactedSummary,
						modelId: summary.modelId,
						providerId: summary.providerId,
					});
					const safeId = sessionId.slice(0, 8);
					res.writeHead(200, {
						'Content-Type': 'text/markdown; charset=utf-8',
						'Content-Disposition': `attachment; filename="astra-session-${safeId}.md"`,
						'Cache-Control': 'no-store',
					});
					res.end(markdown);
					return;
				}

				if (method === 'POST' && pathname.startsWith('/api/permissions/')) {
					const reqId = pathname.slice('/api/permissions/'.length);
					const body = await readJsonBody(req);
					const decision = body['decision'];
					if (
						decision !== 'allow-once' &&
						decision !== 'allow-session' &&
						decision !== 'deny'
					) {
						sendJson(res, 400, { error: 'Invalid permission decision.' });
						return;
					}
					if (!pendingPermission || pendingPermission.id !== reqId) {
						sendJson(res, 404, { error: 'No matching pending permission request.' });
						return;
					}
					const pending = pendingPermission;
					pendingPermission = null;
					pending.resolve(decision);
					emit('permission-resolved', { id: pending.id });
					sendJson(res, 200, { ok: true });
					return;
				}

				if (method === 'GET' && pathname === '/api/config') {
					const reg = await loadRegistry();
					const cfg = loadConfig();
					const store = createCredentialStore('plain');
					const adc = inspectGoogleAdc();

					const providers: Record<string, unknown> = {};
					for (const [pid, info] of Object.entries(reg.providers)) {
						const pc = cfg.providers[pid];
						let models = getAvailableModels(info.models, pc);
						if (
							info.sdkAdapter === 'openai-compatible' &&
							info.baseUrl &&
							!info.requiresApiKey
						) {
							const discovered = await fetchOpenAICompatibleModels(info.baseUrl);
							models = [...new Set([...discovered, ...models])];
						}
						const hasStoredKey = info.requiresApiKey
							? (await store.get(pid)) !== null
							: false;
						const envPresent = info.envVar !== '' && Boolean(process.env[info.envVar]);
						const vertexCfg =
							info.sdkAdapter === 'google-vertex'
								? resolveVertexSettings(pc?.extraAuthConfig, process.env, adc)
								: null;

						providers[pid] = {
							id: pid,
							name: info.name,
							sdkAdapter: info.sdkAdapter,
							requiresApiKey: info.requiresApiKey,
							envVar: info.envVar,
							envPresent,
							hasStoredKey,
							models,
							selectedModel: pc?.selectedModel ?? models[0] ?? '',
							...(vertexCfg
								? {
										vertexProject: vertexCfg.project ?? '',
										vertexLocation: vertexCfg.location,
									}
								: {}),
						};
					}

					sendJson(res, 200, {
						activeProvider: cfg.activeProvider,
						effort: getReasoningEffort(cfg),
						providers,
						adc,
						vertexLocationPresets: VERTEX_LOCATION_PRESETS,
					});
					return;
				}

				if (method === 'POST' && pathname === '/api/config') {
					const body = await readJsonBody(req);
					const reg = await loadRegistry();
					const providerId =
						typeof body['providerId'] === 'string' ? body['providerId'].trim() : '';
					const modelId =
						typeof body['modelId'] === 'string' ? body['modelId'].trim() : '';
					const saveAsCustom = Boolean(body['saveAsCustom']);
					const prov = reg.providers[providerId];
					if (!prov) {
						sendJson(res, 400, { error: `Unknown provider "${providerId}".` });
						return;
					}
					if (modelId === '') {
						sendJson(res, 400, { error: 'Model ID cannot be empty.' });
						return;
					}

					const cfg = loadConfig();
					const existing = cfg.providers[providerId];
					const customModels = existing?.customModels ? [...existing.customModels] : [];
					if (saveAsCustom && !customModels.includes(modelId)) {
						customModels.push(modelId);
					}

					if (prov.sdkAdapter === 'google-vertex') {
						const project =
							typeof body['vertexProject'] === 'string'
								? body['vertexProject'].trim()
								: '';
						const location =
							typeof body['vertexLocation'] === 'string' &&
							body['vertexLocation'].trim() !== ''
								? body['vertexLocation'].trim()
								: DEFAULT_VERTEX_LOCATION;
						if (project === '') {
							sendJson(res, 400, { error: 'GCP Project ID is required for Vertex AI.' });
							return;
						}
						if (!isValidVertexLocation(location)) {
							sendJson(res, 400, { error: `Invalid GCP location "${location}".` });
							return;
						}
						cfg.providers[providerId] = {
							authSelected: 'adc',
							credentialStorage: existing?.credentialStorage ?? 'plain',
							selectedModel: modelId,
							...(customModels.length > 0 ? { customModels } : {}),
							extraAuthConfig: { project, location },
						};
					} else {
						const apiKey = typeof body['apiKey'] === 'string' ? body['apiKey'].trim() : '';
						if (prov.requiresApiKey && apiKey !== '') {
							const store = createCredentialStore('plain');
							await store.set(providerId, apiKey);
						}
						cfg.providers[providerId] = {
							authSelected: existing?.authSelected ?? 'apiKey',
							credentialStorage: existing?.credentialStorage ?? 'plain',
							selectedModel: modelId,
							...(customModels.length > 0 ? { customModels } : {}),
							extraAuthConfig: existing?.extraAuthConfig ?? {},
						};
					}

					cfg.activeProvider = providerId;
					saveConfig(cfg);
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, model: getActiveModelSummary() });
					return;
				}

				if (method === 'POST' && pathname === '/api/model') {
					const body = await readJsonBody(req);
					const modelId = typeof body['modelId'] === 'string' ? body['modelId'].trim() : '';
					const cfg = loadConfig();
					if (!cfg.activeProvider) {
						sendJson(res, 400, { error: 'No active provider configured yet.' });
						return;
					}
					setProviderModel(cfg.activeProvider, modelId, { saveAsCustom: true });
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, model: getActiveModelSummary() });
					return;
				}

				if (method === 'POST' && pathname === '/api/effort') {
					const body = await readJsonBody(req);
					const parsed = ReasoningEffortSchema.safeParse(body['effort']);
					if (!parsed.success) {
						sendJson(res, 400, { error: 'Invalid reasoning effort. Use auto, low, medium, or high.' });
						return;
					}
					setReasoningEffort(parsed.data);
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, effort: parsed.data });
					return;
				}

				if (method === 'POST' && pathname === '/api/sessions/new') {
					if (isRunning) {
						sendJson(res, 409, { error: 'Cannot switch sessions while running.' });
						return;
					}
					startFreshSession();
					sendJson(res, 200, { ok: true, sessionId });
					return;
				}

				if (method === 'POST' && pathname === '/api/sessions/load') {
					if (isRunning) {
						sendJson(res, 409, { error: 'Cannot switch sessions while running.' });
						return;
					}
					const body = await readJsonBody(req);
					const id = typeof body['id'] === 'string' ? body['id'].trim() : '';
					if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
						sendJson(res, 400, { error: 'Invalid session ID.' });
						return;
					}
					const loaded = loadSession(cwd, id);
					if (!loaded) {
						sendJson(res, 404, { error: 'Session not found.' });
						return;
					}
					sessionId = loaded.id;
					sessionCreatedAt = loaded.createdAt;
					history = loaded.turns;
					sessionUsage = loaded.usage;
					compactedSummary = loaded.compactedSummary;
					agent.checkpoints.clear();
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, session: buildSnapshot().session });
					return;
				}

				if (method === 'POST' && pathname === '/api/sessions/delete') {
					const body = await readJsonBody(req);
					const id = typeof body['id'] === 'string' ? body['id'].trim() : '';
					if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
						sendJson(res, 400, { error: 'Invalid session ID.' });
						return;
					}
					deleteSession(cwd, id);
					if (id === sessionId && !isRunning) {
						startFreshSession();
					} else {
						emit('state', buildSnapshot());
					}
					sendJson(res, 200, { ok: true });
					return;
				}

				if (method === 'POST' && pathname === '/api/compact') {
					if (isRunning) {
						sendJson(res, 409, { error: 'Cannot compact while a turn is running.' });
						return;
					}
					const realTurns = history.filter((t) => !t.isSystemNotice);
					if (realTurns.length === 0) {
						sendJson(res, 400, { error: 'Nothing to compact yet.' });
						return;
					}
					const body = await readJsonBody(req);
					const focus = typeof body['focus'] === 'string' ? body['focus'].trim() : undefined;
					const controller = new AbortController();
					activeAbort = controller;
					isRunning = true;
					emit('compact-start', {
						turnCount: realTurns.length,
						focus: focus || null,
					});
					emit('activity', {
						phase: 'connecting',
						step: 1,
						detail: `Compacting ${realTurns.length} turn${realTurns.length === 1 ? '' : 's'} into working memory…`,
					});
					try {
						const active = await buildActiveModel();
						const lowEffort = buildProviderOptions(active.sdkAdapter, 'low');
						const result = await compactConversation(history, active.model, {
							existingSummary: compactedSummary,
							focus: focus || undefined,
							providerOptions: lowEffort.providerOptions,
							signal: controller.signal,
						});
						compactedSummary = result.summary;
						history = result.keptTurns;
						if (result.usage) {
							sessionUsage = {
								inputTokens: sessionUsage.inputTokens + (result.usage.inputTokens ?? 0),
								outputTokens: sessionUsage.outputTokens + (result.usage.outputTokens ?? 0),
								totalTokens: sessionUsage.totalTokens + (result.usage.totalTokens ?? 0),
								turns: sessionUsage.turns,
							};
						}
						persistCurrentSession();
						isRunning = false;
						activeAbort = null;
						emit('activity', { phase: 'idle' });
						emit('state', buildSnapshot());
						emit('compact-complete', {
							compactedCount: result.compactedTurnCount,
							keptCount: result.keptTurns.length,
							tokensBefore: result.estimatedTokensBefore,
							tokensAfter: result.estimatedTokensAfter,
							savedPercent: result.savedPercent,
						});
						sendJson(res, 200, {
							ok: true,
							compactedCount: result.compactedTurnCount,
							keptCount: result.keptTurns.length,
							tokensBefore: result.estimatedTokensBefore,
							tokensAfter: result.estimatedTokensAfter,
							savedPercent: result.savedPercent,
						});
					} catch (err) {
						isRunning = false;
						activeAbort = null;
						emit('activity', { phase: 'idle' });
						emit('state', buildSnapshot());
						const aborted = controller.signal.aborted;
						sendJson(res, aborted ? 499 : 500, {
							error: aborted ? 'Compaction cancelled.' : formatAgentError(err),
						});
					}
					return;
				}

				if (method === 'POST' && pathname === '/api/undo') {
					if (isRunning) {
						sendJson(res, 409, { error: 'Cannot undo files while a turn is running.' });
						return;
					}
					const undone = agent.checkpoints.undoLast();
					if (!undone) {
						sendJson(res, 404, { error: 'Nothing to undo in this session.' });
						return;
					}
					workspaceFiles = listWorkspaceFiles(cwd);
					emit('state', buildSnapshot());
					sendJson(res, 200, {
						ok: true,
						label: undone.checkpoint.label,
						revertedCount: undone.revertedCount,
						restored: undone.restored,
						removed: undone.removed,
						errors: undone.errors,
					});
					return;
				}

				if (method === 'POST' && pathname === '/api/checkpoints/restore') {
					if (isRunning) {
						sendJson(res, 409, { error: 'Cannot restore files while a turn is running.' });
						return;
					}
					const body = await readJsonBody(req);
					const checkpointId =
						typeof body['checkpointId'] === 'string' ? body['checkpointId'].trim() : '';
					if (!checkpointId) {
						sendJson(res, 400, { error: 'checkpointId is required.' });
						return;
					}
					const undone = agent.checkpoints.restoreBeforeCheckpoint(checkpointId);
					if (!undone) {
						sendJson(res, 404, { error: 'Checkpoint not found (already reverted or from a prior session).' });
						return;
					}
					workspaceFiles = listWorkspaceFiles(cwd);
					emit('state', buildSnapshot());
					sendJson(res, 200, {
						ok: true,
						label: undone.checkpoint.label,
						revertedCount: undone.revertedCount,
						restored: undone.restored,
						removed: undone.removed,
						errors: undone.errors,
					});
					return;
				}

				if (method === 'GET' && pathname === '/api/diff') {
					sendJson(res, 200, {
						diff: getWorkspaceGitDiff(cwd),
						detailed: getWorkspaceGitDiffDetailed(cwd),
					});
					return;
				}

				if (method === 'GET' && pathname === '/api/mcp') {
					sendJson(res, 200, { servers: mcp.getStatuses() });
					return;
				}

				if (method === 'POST' && pathname === '/api/mcp') {
					const body = await readJsonBody(req);
					const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
					const originalName =
						typeof body['originalName'] === 'string' ? body['originalName'].trim() : '';
					const clearAuthHeader = Boolean(body['clearAuthHeader']);
					const transport = body['transport'];
					if (name === '') {
						sendJson(res, 400, { error: 'Server name is required.' });
						return;
					}

					const existing = getGlobalMcpServer(originalName || name);
					const preservedEnabled = existing?.enabled ?? true;

					let cfg: McpServerConfig;
					if (transport === 'http' || transport === 'sse') {
						const urlVal = typeof body['url'] === 'string' ? body['url'].trim() : '';
						if (!/^https?:\/\//i.test(urlVal)) {
							sendJson(res, 400, { error: 'Endpoint URL must start with http:// or https://.' });
							return;
						}
						const headers: Record<string, string> =
							existing && existing.type !== 'stdio' && existing.headers
								? { ...existing.headers }
								: {};
						const authHeader =
							typeof body['authHeader'] === 'string' ? body['authHeader'].trim() : '';
						if (clearAuthHeader) {
							delete headers['Authorization'];
							delete headers['authorization'];
						} else if (authHeader !== '') {
							headers['Authorization'] = normalizeAuthorizationHeader(authHeader);
						}
						cfg = {
							type: transport,
							url: urlVal,
							...(Object.keys(headers).length > 0 ? { headers } : {}),
							enabled: preservedEnabled,
						};
					} else {
						const command = typeof body['command'] === 'string' ? body['command'].trim() : '';
						if (command === '') {
							sendJson(res, 400, { error: 'Command is required for stdio MCP servers.' });
							return;
						}
						const rawArgs = typeof body['args'] === 'string' ? body['args'].trim() : '';
						const args = rawArgs === '' ? [] : parseMcpArgsString(rawArgs);
						const rawCwd = typeof body['cwd'] === 'string' ? body['cwd'].trim() : '';
						const preservedEnv = existing && existing.type === 'stdio' ? existing.env : undefined;
						cfg = {
							type: 'stdio',
							command,
							args,
							...(rawCwd !== '' ? { cwd: rawCwd } : {}),
							...(preservedEnv ? { env: preservedEnv } : {}),
							enabled: preservedEnabled,
						};
					}

					if (originalName !== '') {
						updateGlobalMcpServer(originalName, name, cfg);
					} else {
						saveGlobalMcpServer(name, cfg);
					}
					const statuses = await mcp.connectAll(cwd);
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, servers: statuses });
					return;
				}

				if (method === 'POST' && pathname === '/api/mcp/toggle') {
					const body = await readJsonBody(req);
					const name = typeof body['name'] === 'string' ? body['name'] : '';
					const enabled = Boolean(body['enabled']);
					setGlobalMcpServerEnabled(name, enabled);
					const statuses = await mcp.connectAll(cwd);
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, servers: statuses });
					return;
				}

				if (method === 'POST' && pathname === '/api/mcp/delete') {
					const body = await readJsonBody(req);
					const name = typeof body['name'] === 'string' ? body['name'] : '';
					removeGlobalMcpServer(name);
					const statuses = await mcp.connectAll(cwd);
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, servers: statuses });
					return;
				}

				if (method === 'POST' && pathname === '/api/mcp/reload') {
					const statuses = await mcp.connectAll(cwd);
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, servers: statuses });
					return;
				}

				if (method === 'POST' && pathname === '/api/skills/create') {
					const body = await readJsonBody(req);
					const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
					if (name === '') {
						sendJson(res, 400, { error: 'Skill name is required.' });
						return;
					}
					const created = scaffoldSkill(name);
					skills = discoverSkills({ cwd });
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, skill: created });
					return;
				}

				if (method === 'POST' && pathname === '/api/skills/reload') {
					skills = discoverSkills({ cwd });
					emit('state', buildSnapshot());
					sendJson(res, 200, { ok: true, count: skills.length });
					return;
				}

				if (method === 'POST' && pathname === '/api/update/check') {
					updateStatus = await checkForUpdate({ force: true });
					emit('state', buildSnapshot());
					sendJson(res, 200, { updateStatus });
					return;
				}

				if (method === 'GET' && pathname === '/api/voice/config') {
					const capabilities = await getVoiceCapabilities();
					sendJson(res, 200, { voice: getVoiceConfig(), capabilities });
					return;
				}

				if (method === 'POST' && pathname === '/api/voice/config') {
					const body = await readJsonBody(req);
					const sttApiKey = typeof body['apiKey'] === 'string' ? body['apiKey'].trim() : '';
					const keyProvider =
						body['apiKeyProvider'] === 'groq'
							? 'groq'
							: body['apiKeyProvider'] === 'openai'
								? 'openai'
								: body['apiKeyProvider'] === 'gemini'
									? 'google'
									: null;
					if (sttApiKey && keyProvider) {
						const store = createCredentialStore('plain');
						await store.set(keyProvider, sttApiKey);
						const cfg = loadConfig();
						if (!cfg.providers[keyProvider]) {
							cfg.providers[keyProvider] = {
								authSelected: 'apiKey',
								credentialStorage: 'plain',
								selectedModel:
									keyProvider === 'groq'
										? 'llama-3.3-70b-versatile'
										: keyProvider === 'google'
											? 'gemini-2.5-flash'
											: 'gpt-4o-mini',
								extraAuthConfig: {},
							};
							saveConfig(cfg);
						}
					}
					const updated = setVoiceConfig({
						...(typeof body['sttProvider'] === 'string'
							? { sttProvider: body['sttProvider'] as ReturnType<typeof getVoiceConfig>['sttProvider'] }
							: {}),
						...(typeof body['ttsProvider'] === 'string'
							? { ttsProvider: body['ttsProvider'] as ReturnType<typeof getVoiceConfig>['ttsProvider'] }
							: {}),
						...(typeof body['ttsVoice'] === 'string' ? { ttsVoice: body['ttsVoice'] } : {}),
						...(typeof body['autoSpeak'] === 'boolean' ? { autoSpeak: body['autoSpeak'] } : {}),
						...(typeof body['handsFree'] === 'boolean' ? { handsFree: body['handsFree'] } : {}),
						...(typeof body['language'] === 'string' ? { language: body['language'] } : {}),
					});
					const capabilities = await getVoiceCapabilities();
					sendJson(res, 200, { ok: true, voice: updated, capabilities });
					return;
				}

				if (method === 'POST' && pathname === '/api/voice/transcribe') {
					const body = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
					const dataBase64 = typeof body['dataBase64'] === 'string' ? body['dataBase64'] : '';
					const mediaType =
						typeof body['mediaType'] === 'string' && body['mediaType'].trim() !== ''
							? body['mediaType'].trim()
							: 'audio/webm';
					const language = typeof body['language'] === 'string' ? body['language'] : undefined;
					if (!dataBase64) {
						sendJson(res, 400, { error: 'Audio dataBase64 is required.' });
						return;
					}
					const audioBuffer = Buffer.from(dataBase64, 'base64');
					const result = await transcribeAudio({ audioBuffer, mediaType, language });
					sendJson(res, 200, result);
					return;
				}

				if (method === 'POST' && pathname === '/api/voice/speak') {
					const body = await readJsonBody(req);
					const text = typeof body['text'] === 'string' ? body['text'] : '';
					const voice = typeof body['voice'] === 'string' ? body['voice'] : undefined;
					const cleanText = stripMarkdownForSpeech(text);
					if (!cleanText) {
						sendJson(res, 200, { fallback: 'none', cleanText: '' });
						return;
					}
					const synth = await synthesizeSpeechBuffer(text, { voice }).catch(() => null);
					if (synth) {
						sendJson(res, 200, {
							provider: synth.provider,
							mediaType: synth.mediaType,
							audioBase64: synth.audioBuffer.toString('base64'),
							cleanText,
						});
						return;
					}
					sendJson(res, 200, { fallback: 'browser', cleanText });
					return;
				}

				sendJson(res, 404, { error: `Unknown API endpoint: ${method} ${pathname}` });
				return;
			}

			// 3. Static SPA asset serving (strictly confined inside publicDir)
			const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
			const resolvedFile = resolve(publicDir, relPath);
			const normalizedRoot = resolve(publicDir);
			if (
				!resolvedFile.startsWith(normalizedRoot + sep) ||
				!existsSync(resolvedFile) ||
				!statSync(resolvedFile).isFile()
			) {
				sendJson(res, 404, { error: 'Not found' });
				return;
			}
			const ext = extname(resolvedFile).toLowerCase();
			const content = readFileSync(resolvedFile);
			res.writeHead(200, {
				'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
				'Cache-Control': 'no-cache',
				'X-Content-Type-Options': 'nosniff',
			});
			res.end(content);
		} catch (err) {
			sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
		}
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once('error', rejectListen);
		server.listen(options.port ?? 0, '127.0.0.1', () => {
			server.off('error', rejectListen);
			const addr = server.address();
			boundPort = typeof addr === 'object' && addr !== null ? addr.port : 0;
			resolveListen();
		});
	});

	// Populate @file index, connect MCP servers, and check for updates in the background (non-blocking)
	const fileScanTimer = setImmediate(() => {
		try {
			workspaceFiles = listWorkspaceFiles(cwd);
			emit('state', buildSnapshot());
		} catch {
			// Best-effort workspace file index
		}
	});
	if (!options.skipMcpConnect) {
		void mcp.connectAll(cwd).then(() => emit('state', buildSnapshot())).catch(() => {});
	}
	if (!options.skipUpdateCheck) {
		void checkForUpdate()
			.then((res) => {
				updateStatus = res;
				emit('state', buildSnapshot());
			})
			.catch(() => {});
	}

	const url = `http://127.0.0.1:${boundPort}/`;
	const authUrl = `${url}?token=${token}`;

	const close = async () => {
		clearImmediate(fileScanTimer);
		if (pendingPermission) {
			const pending = pendingPermission;
			pendingPermission = null;
			pending.resolve('deny');
		}
		if (activeAbort) {
			activeAbort.abort();
		}
		for (const client of sseClients) {
			try {
				client.end();
			} catch {
				// Ignore
			}
		}
		sseClients.clear();
		await closeSharedBrowserSession().catch(() => {});
		await mcp.closeAll().catch(() => {});
		await new Promise<void>((resolveClose) => {
			server.close(() => resolveClose());
		});
	};

	return { server, port: boundPort, url, authUrl, token, close };
}

export async function runWebUiCommand(options: {
	port?: number;
	open?: boolean;
	cwd?: string;
} = {}): Promise<number> {
	const handle = await startAstraWebServer({
		cwd: options.cwd ?? process.cwd(),
		port: options.port,
	});

	console.log(`\n  ASTRA Web UI v${PACKAGE_META.version} (by MORE)`);
	console.log(`  Workspace : ${resolve(options.cwd ?? process.cwd())}`);
	console.log(`  Local URL : ${handle.authUrl}`);
	console.log(`  Security  : 127.0.0.1 loopback only · per-launch auth token`);
	console.log(`  Press Ctrl+C to stop.\n`);

	if (options.open !== false) {
		openBrowser(handle.authUrl);
	}

	await new Promise<void>((resolveExit) => {
		const shutdown = () => {
			console.log('\nStopping Astra Web UI…');
			void handle.close().finally(() => resolveExit());
		};
		process.once('SIGINT', shutdown);
		process.once('SIGTERM', shutdown);
	});

	return 0;
}
