import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripMarkdownForSpeech } from './tts.js';
import { cleanTranscript } from './stt.js';
import { getVoiceConfig, loadConfig, setVoiceConfig } from '../config/config.js';
import { parseSlashCommand } from '../commands/index.js';

describe('Voice Mode — speech cleanup, config & slash command', () => {
	it('strips Markdown syntax and code blocks into clean spoken text', () => {
		const md = [
			'# Summary',
			'',
			'> [!TIP]',
			'> All **84 tests** passed in `src/App.tsx`.',
			'',
			'```ts',
			'const x = 1;',
			'```',
			'',
			'See [the docs](https://example.com/docs) for details.',
		].join('\n');

		const clean = stripMarkdownForSpeech(md);
		expect(clean).not.toContain('```');
		expect(clean).not.toContain('**');
		expect(clean).not.toContain('https://');
		expect(clean).toContain('All 84 tests passed in src/App.tsx.');
		expect(clean).toContain('Code snippet omitted.');
		expect(clean).toContain('See the docs for details.');
	});

	it('persists voice settings in config.json cleanly', () => {
		const dir = mkdtempSync(join(tmpdir(), 'astra-voice-cfg-'));
		const file = join(dir, 'config.json');
		try {
			const defaults = getVoiceConfig(loadConfig(file));
			expect(defaults.sttProvider).toBe('auto');
			expect(defaults.ttsProvider).toBe('auto');

			const updated = setVoiceConfig(
				{ sttProvider: 'groq', ttsVoice: 'nova', autoSpeak: false },
				file,
			);
			expect(updated.sttProvider).toBe('groq');
			expect(updated.ttsVoice).toBe('nova');
			expect(updated.autoSpeak).toBe(false);

			const reloaded = getVoiceConfig(loadConfig(file));
			expect(reloaded.sttProvider).toBe('groq');
			expect(reloaded.ttsVoice).toBe('nova');
			expect(reloaded.autoSpeak).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('parses /voice slash command', () => {
		expect(parseSlashCommand('/voice')).toEqual({ kind: 'voice' });
	});

	it('filters common Whisper silence hallucinations while preserving real speech', () => {
		expect(cleanTranscript('Thank you.')).toBe('');
		expect(cleanTranscript('Thanks for watching!')).toBe('');
		expect(cleanTranscript('[BLANK_AUDIO]')).toBe('');
		expect(cleanTranscript('Subtitles by Amara.org')).toBe('');
		expect(cleanTranscript('  Open src/App.tsx and fix the bug  ')).toBe('Open src/App.tsx and fix the bug');
	});
});
