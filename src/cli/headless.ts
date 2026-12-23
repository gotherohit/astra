import { AstraAgent } from '../agent/AstraAgent.js';
import { formatAgentError } from '../agent/errors.js';
import { expandFileMentions } from '../agent/mentions.js';
import { buildActiveModel, getRunSettings } from '../agent/model.js';
import { backgroundProcesses } from '../agent/processes.js';
import { createTurn, recoverPartialOutput } from '../agent/turns.js';
import { refreshCatalog } from '../config/catalog.js';
import { getReasoningEffort } from '../config/config.js';
import { resolveModelRef } from '../config/models.js';
import { getProjectTrust, trustProject } from '../config/trust.js';
import { stopLanguageServers } from '../lsp/index.js';
import { McpManager } from '../mcp/manager.js';
import { discoverSkills } from '../skills/index.js';

async function readPipedStdin(): Promise<string> {
	if (process.stdin.isTTY) return '';
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
	}
	return Buffer.concat(chunks).toString('utf-8').trim();
}

export interface HeadlessOptions {
	prompt: string;
	allowAllTools?: boolean;
	cwd?: string;
	/** "provider/model" for this run only; the saved default stays as it is. */
	model?: string;
	/** Print one JSON object instead of streaming text. */
	json?: boolean;
	/** Trust this folder's .astra MCP servers, hooks and rules (for CI on your own repo). */
	trustProject?: boolean;
}

/**
 * Runs Astra non-interactively (`astra -p "..."`), streaming text to stdout
 * and concise status/tool notices to stderr so stdout remains pipeable.
 */
export async function runHeadless(options: HeadlessOptions): Promise<number> {
	const cwd = options.cwd ?? process.cwd();
	const piped = await readPipedStdin();
	const basePrompt =
		piped !== ''
			? `${options.prompt}\n\n[Piped stdin]\n${piped}`
			: options.prompt;

	const expanded = expandFileMentions(basePrompt, cwd);
	if (expanded.attachedFiles.length > 0) {
		process.stderr.write(`[astra] 📎 Attached: ${expanded.attachedFiles.join(', ')}\n`);
	}
	if (expanded.missingFiles.length > 0) {
		process.stderr.write(`[astra] ⚠ Could not attach: ${expanded.missingFiles.join(', ')}\n`);
	}

	const fail = (message: string): number => {
		if (options.json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
		else console.error(`Error: ${message}`);
		return 1;
	};

	if (options.trustProject) {
		trustProject(cwd);
	} else if (getProjectTrust(cwd).needsReview) {
		process.stderr.write(
			"[astra] ⚠ This folder's MCP servers, hooks and allow rules are off because it is not trusted. Use --trust-project if it is yours.\n",
		);
	}

	let active;
	try {
		// A cached catalogue is used at once; the first ever run waits briefly for real limits.
		await Promise.race([refreshCatalog(), new Promise((r) => setTimeout(r, 1500).unref())]);
		let modelRef: string | undefined;
		if (options.model !== undefined) {
			const resolved = await resolveModelRef(options.model);
			if (!resolved.ok) return fail(resolved.error);
			modelRef = `${resolved.providerId}/${resolved.modelId}`;
		}
		active = await buildActiveModel(modelRef ? { modelRef } : undefined);
	} catch (err) {
		return fail(formatAgentError(err));
	}

	const mcp = new McpManager();
	const agent = new AstraAgent();
	const skills = discoverSkills({ cwd });

	const controller = new AbortController();
	const onSigint = () => controller.abort();
	process.on('SIGINT', onSigint);

	try {
		await mcp.connectAll(cwd);

		let wroteText = false;
		let failure: string | undefined;
		const output = await agent
			.run(
			{
				prompt: expanded.prompt,
				conversationHistory: [],
				attachments: expanded.attachments.length > 0 ? expanded.attachments : undefined,
			},
			{
				...getRunSettings(active, getReasoningEffort()),
				mcp,
				skills,
				cwd,
				signal: controller.signal,
				onPermissionRequest: options.allowAllTools
					? async (req) => (req.risk === 'high' ? 'deny' : 'allow-once')
					: undefined,
				onToken: (delta) => {
					if (options.json) return;
					wroteText = true;
					process.stdout.write(delta);
				},
				onEvent: (event) => {
					if (event.type === 'tool-call') {
						process.stderr.write(
							`[astra] ⚙ ${event.toolName}(${event.summary ?? ''})\n`,
						);
					} else if (event.type === 'notice') {
						process.stderr.write(`[astra] ℹ ${event.message}\n`);
					}
				},
			},
			)
			.catch((err: unknown) => {
				const partial = recoverPartialOutput(err);
				if (!partial) throw err;
				failure = formatAgentError(err);
				return partial;
			});

		if (options.json) {
			const turn = createTurn(output, active, { userPrompt: options.prompt });
			process.stdout.write(
				`${JSON.stringify({
					ok: failure === undefined && !output.aborted,
					...(failure !== undefined ? { error: failure } : {}),
					model: turn.modelRef,
					response: output.response,
					steps: turn.segments,
					usage: output.usage,
					costUsd: turn.costUsd ?? null,
					durationMs: output.durationMs,
				})}\n`,
			);
			return output.aborted ? 130 : failure !== undefined ? 1 : 0;
		}
		if (failure !== undefined) {
			process.stdout.write('\n');
			console.error(`Error: ${failure}`);
			return 1;
		}
		if (wroteText) {
			process.stdout.write('\n');
		} else if (output.response) {
			process.stdout.write(`${output.response}\n`);
		}
		return output.aborted ? 130 : 0;
	} catch (err) {
		return fail(formatAgentError(err));
	} finally {
		process.off('SIGINT', onSigint);
		await mcp.closeAll();
		stopLanguageServers();
		await backgroundProcesses.stopAll();
	}
}
