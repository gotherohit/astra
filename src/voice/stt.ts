import { generateText } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { getVoiceConfig, loadConfig } from '../config/config.js';
import { loadRegistry } from '../config/registry.js';
import { resolveApiKey } from '../config/credentials/index.js';
import { buildActiveModel } from '../agent/model.js';

export interface TranscribeRequest {
	audioBuffer: Buffer;
	mediaType: string;
	language?: string;
}

export interface TranscribeResult {
	text: string;
	provider: string;
}

export interface VoiceCapabilities {
	sttAvailable: string[];
	ttsAvailable: string[];
	recommendedStt: string;
	recommendedTts: string;
	cliRecorderAvailable: boolean;
}

function extensionForMediaType(mediaType: string): string {
	const lower = mediaType.toLowerCase();
	if (lower.includes('wav')) return 'wav';
	if (lower.includes('ogg')) return 'ogg';
	if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
	if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
	return 'webm';
}

const WHISPER_HALLUCINATIONS = new Set([
	'thank you',
	'thanks for watching',
	'thank you for watching',
	'you',
	'bye',
	'silence',
]);

const WHISPER_ARTIFACT_RE = /^(\[?(blank_audio|music|applause|laughter|silence)\]?|subtitles by .+|amara\.org|[.\s…!?,-]+)$/i;

export function cleanTranscript(raw: string): string {
	const t = raw.trim();
	if (!t) return '';
	if (WHISPER_ARTIFACT_RE.test(t)) return '';
	const normalized = t.toLowerCase().replace(/[.!?,…]+$/g, '').trim();
	if (WHISPER_HALLUCINATIONS.has(normalized)) return '';
	return t;
}

async function transcribeWithOpenAICompatible(
	url: string,
	apiKey: string,
	model: string,
	req: TranscribeRequest,
): Promise<string> {
	const ext = extensionForMediaType(req.mediaType);
	const form = new FormData();
	const blob = new Blob([new Uint8Array(req.audioBuffer)], { type: req.mediaType });
	form.append('file', blob, `audio.${ext}`);
	form.append('model', model);
	form.append(
		'prompt',
		'Astra, VS Code, Chrome, terminal, allow once, allow for session, deny, stop.',
	);
	if (req.language && req.language.trim() !== '') {
		form.append('language', req.language.trim());
	}

	const res = await fetch(url, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiKey}`,
		},
		body: form,
	});

	if (!res.ok) {
		const errText = await res.text().catch(() => '');
		throw new Error(`STT HTTP ${res.status}: ${errText.slice(0, 240)}`);
	}
	const data = (await res.json()) as { text?: string };
	return cleanTranscript(data.text ?? '');
}

async function transcribeWithGemini(
	req: TranscribeRequest,
	googleApiKey: string | null,
): Promise<string> {
	const model = googleApiKey
		? createGoogleGenerativeAI({ apiKey: googleApiKey })('gemini-2.5-flash')
		: (await buildActiveModel()).model;
	const res = await generateText({
		model,
		messages: [
			{
				role: 'user',
				content: [
					{
						type: 'text',
						text:
							'Transcribe the spoken audio verbatim. Return ONLY the plain transcript text ' +
							'with no commentary, timestamps, or formatting. If silent or unintelligible, return empty string.',
					},
					{
						type: 'file',
						data: req.audioBuffer,
						mediaType: req.mediaType,
					},
				],
			},
		],
	});
	return res.text.trim();
}

export async function getVoiceCapabilities(): Promise<VoiceCapabilities> {
	const config = loadConfig();
	const registry = await loadRegistry();

	const openaiKey = await resolveApiKey('openai', registry, config).catch(() => null);
	const groqKey = await resolveApiKey('groq', registry, config).catch(() => null);
	const googleKey = await resolveApiKey('google', registry, config).catch(() => null);
	const activeIsGemini =
		config.activeProvider === 'google' || config.activeProvider === 'vertex';

	const sttAvailable: string[] = [];
	if (openaiKey) sttAvailable.push('openai');
	if (groqKey) sttAvailable.push('groq');
	if (googleKey || activeIsGemini) sttAvailable.push('gemini');
	sttAvailable.push('browser');

	const ttsAvailable: string[] = [];
	if (openaiKey) ttsAvailable.push('openai');
	ttsAvailable.push('system', 'browser');

	const recommendedStt = openaiKey
		? 'openai'
		: groqKey
			? 'groq'
			: googleKey || activeIsGemini
				? 'gemini'
				: 'browser';
	const recommendedTts = openaiKey ? 'openai' : 'system';

	return {
		sttAvailable,
		ttsAvailable,
		recommendedStt,
		recommendedTts,
		cliRecorderAvailable: process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux',
	};
}

export async function transcribeAudio(req: TranscribeRequest): Promise<TranscribeResult> {
	if (req.audioBuffer.length < 256) {
		return { text: '', provider: 'none' };
	}

	const config = loadConfig();
	const voice = getVoiceConfig(config);
	const registry = await loadRegistry();
	const language = req.language ?? voice.language;

	const openaiKey = await resolveApiKey('openai', registry, config).catch(() => null);
	const groqKey = await resolveApiKey('groq', registry, config).catch(() => null);
	const googleKey = await resolveApiKey('google', registry, config).catch(() => null);
	const activeIsGemini =
		config.activeProvider === 'google' || config.activeProvider === 'vertex';

	const requested = voice.sttProvider;

	if (requested === 'openai' || (requested === 'auto' && openaiKey)) {
		if (!openaiKey) {
			throw new Error('OpenAI API key not configured for STT. Run /config or switch Voice STT provider.');
		}
		for (const model of ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1']) {
			try {
				const text = await transcribeWithOpenAICompatible(
					'https://api.openai.com/v1/audio/transcriptions',
					openaiKey,
					model,
					{ ...req, language },
				);
				return { text, provider: `openai/${model}` };
			} catch {
				// try next fallback model
			}
		}
		throw new Error('OpenAI transcription failed across all models. Check API key/credits.');
	}

	if (requested === 'groq' || (requested === 'auto' && groqKey)) {
		if (!groqKey) {
			throw new Error('Groq API key not configured for STT. Run /config or switch Voice STT provider.');
		}
		const text = await transcribeWithOpenAICompatible(
			'https://api.groq.com/openai/v1/audio/transcriptions',
			groqKey,
			'whisper-large-v3',
			{ ...req, language },
		);
		return { text, provider: 'groq/whisper-large-v3' };
	}

	if (requested === 'gemini' || (requested === 'auto' && (googleKey || activeIsGemini))) {
		const text = await transcribeWithGemini({ ...req, language }, googleKey);
		return { text, provider: 'gemini' };
	}

	throw new Error(
		'No server-side STT provider is configured (OpenAI, Groq, or active Gemini/Vertex). ' +
			'Configure a provider via /config, or use Web Studio browser speech recognition.',
	);
}
