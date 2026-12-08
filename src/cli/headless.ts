import { AstraAgent } from '../agent/AstraAgent.js';
import { buildProviderOptions } from '../agent/effort.js';
import { formatAgentError } from '../agent/errors.js';
import { expandFileMentions } from '../agent/mentions.js';
import { buildActiveModel } from '../agent/model.js';
import { getReasoningEffort } from '../config/config.js';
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

	let active;
	try {
		active = await buildActiveModel();
	} catch (err) {
		console.error(`Error: ${formatAgentError(err)}`);
		return 1;
	}

	const mcp = new McpManager();
	const agent = new AstraAgent();
	const skills = discoverSkills({ cwd });
	const effort = getReasoningEffort();
	const effortMapping = buildProviderOptions(active.sdkAdapter, effort);

	const controller = new AbortController();
	const onSigint = () => controller.abort();
	process.on('SIGINT', onSigint);

	try {
		await mcp.connectAll(cwd);

		let wroteText = false;
		const output = await agent.run(
			{
				prompt: expanded.prompt,
				conversationHistory: [],
				attachments: expanded.attachments.length > 0 ? expanded.attachments : undefined,
			},
			{
				model: active.model,
				providerOptions: effortMapping.providerOptions,
				mcp,
				skills,
				cwd,
				signal: controller.signal,
				onPermissionRequest: options.allowAllTools
					? async (req) => (req.risk === 'high' ? 'deny' : 'allow-once')
					: undefined,
				onToken: (delta) => {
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
		);

		if (wroteText) {
			process.stdout.write('\n');
		} else if (output.response) {
			process.stdout.write(`${output.response}\n`);
		}
		return output.aborted ? 130 : 0;
	} catch (err) {
		console.error(`Error: ${formatAgentError(err)}`);
		return 1;
	} finally {
		process.off('SIGINT', onSigint);
		await mcp.closeAll();
	}
}
