import { spawn } from 'node:child_process';
import { getVoiceConfig, loadConfig } from '../config/config.js';
import { loadRegistry } from '../config/registry.js';
import { resolveApiKey } from '../config/credentials/index.js';

const MAX_SPEECH_CHARS = 1_800;

/**
 * Cleans Markdown into natural spoken prose so TTS doesn't read raw syntax
 * (code fences, backticks, table borders, URLs) aloud.
 */
export function stripMarkdownForSpeech(markdown: string): string {
	let text = markdown;
	// Replace fenced code blocks with a brief spoken cue
	text = text.replace(/```[\s\S]*?```/g, ' Code snippet omitted. ');
	// Inline code -> keep content without backticks
	text = text.replace(/`([^`]+)`/g, '$1');
	// Markdown links [label](url) -> label
	text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
	// Bare URLs
	text = text.replace(/https?:\/\/\S+/g, 'link');
	// Callout markers [!NOTE], [!TIP], etc.
	text = text.replace(/^>\s*\[!\w+\]\s*$/gm, '');
	// Headings, quotes, bullets, checkboxes, horizontal rules
	text = text.replace(/^[#>*\-\s]+(\[[ xX]\]\s*)?/gm, '');
	// Bold / italic / strike
	text = text.replace(/(\*\*|__|~~|\*|_)/g, '');
	// Table pipes & separator rows
	text = text.replace(/^\|?[\s:|\-]+\|?$/gm, '');
	text = text.replace(/\|/g, ', ');
	// Collapse whitespace
	text = text.replace(/\s+/g, ' ').trim();

	if (text.length > MAX_SPEECH_CHARS) {
		const clipped = text.slice(0, MAX_SPEECH_CHARS);
		const lastStop = Math.max(clipped.lastIndexOf('.'), clipped.lastIndexOf('!'), clipped.lastIndexOf('?'));
		text = lastStop > 400 ? clipped.slice(0, lastStop + 1) : `${clipped}…`;
	}
	return text;
}

export interface SpeechBufferResult {
	audioBuffer: Buffer;
	mediaType: string;
	provider: string;
}

/**
 * Generates an audio buffer for Web Studio TTS when OpenAI TTS is enabled/available.
 * Returns null if the client should use browser `speechSynthesis` instead.
 */
export async function synthesizeSpeechBuffer(
	text: string,
	options?: { voice?: string },
): Promise<SpeechBufferResult | null> {
	const clean = stripMarkdownForSpeech(text);
	if (!clean) return null;

	const config = loadConfig();
	const voiceCfg = getVoiceConfig(config);
	if (voiceCfg.ttsProvider === 'off' || voiceCfg.ttsProvider === 'browser' || voiceCfg.ttsProvider === 'system') {
		return null;
	}

	const registry = await loadRegistry();
	const openaiKey = await resolveApiKey('openai', registry, config).catch(() => null);
	if (!openaiKey) {
		return null;
	}

	const voiceName = options?.voice ?? voiceCfg.ttsVoice ?? 'alloy';
	const res = await fetch('https://api.openai.com/v1/audio/speech', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${openaiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			model: 'gpt-4o-mini-tts',
			voice: voiceName,
			input: clean,
			response_format: 'mp3',
		}),
	});

	if (!res.ok) {
		return null;
	}
	const arr = await res.arrayBuffer();
	return {
		audioBuffer: Buffer.from(arr),
		mediaType: 'audio/mpeg',
		provider: 'openai',
	};
}

/**
 * Speaks text directly from the CLI using zero-install OS-native TTS
 * (Windows System.Speech, macOS `say`, Linux `espeak-ng`/`spd-say`).
 * Immediately cancellable via AbortSignal.
 */
export async function speakInCli(
	text: string,
	options?: { signal?: AbortSignal },
): Promise<void> {
	const clean = stripMarkdownForSpeech(text);
	if (!clean) return;

	const config = loadConfig();
	const voiceCfg = getVoiceConfig(config);
	if (voiceCfg.ttsProvider === 'off') return;

	return new Promise<void>((resolve) => {
		let cmd: string;
		let args: string[];

		if (process.platform === 'win32') {
			const safeText = clean.replace(/'/g, "''");
			const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate = 1; $s.Speak('${safeText}')`;
			const encoded = Buffer.from(ps, 'utf16le').toString('base64');
			cmd = 'powershell.exe';
			args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded];
		} else if (process.platform === 'darwin') {
			cmd = 'say';
			args = [clean];
		} else {
			cmd = 'espeak-ng';
			args = [clean];
		}

		const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });

		const onAbort = () => {
			try {
				child.kill();
			} catch {
				// ignore
			}
			resolve();
		};

		if (options?.signal?.aborted) {
			onAbort();
			return;
		}
		options?.signal?.addEventListener('abort', onAbort, { once: true });

		child.once('error', () => {
			options?.signal?.removeEventListener('abort', onAbort);
			resolve();
		});
		child.once('close', () => {
			options?.signal?.removeEventListener('abort', onAbort);
			resolve();
		});
	});
}
