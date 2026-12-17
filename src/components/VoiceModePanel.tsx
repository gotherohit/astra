import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
	getVoiceCapabilities,
	startCliRecording,
	transcribeAudio,
	type ActiveCliRecording,
} from '../voice/index.js';
import { getVoiceConfig, setVoiceConfig } from '../config/config.js';

export interface VoiceModePanelProps {
	onTranscript: (text: string, autoSpeak: boolean) => void;
	onExit: () => void;
}

export function VoiceModePanel({ onTranscript, onExit }: VoiceModePanelProps) {
	const [phase, setPhase] = useState<'ready' | 'recording' | 'transcribing'>('ready');
	const [seconds, setSeconds] = useState(0);
	const [error, setError] = useState<string | null>(null);
	const [sttSummary, setSttSummary] = useState<string>('checking…');
	const [autoSpeak, setAutoSpeak] = useState<boolean>(() => getVoiceConfig().autoSpeak);
	const recRef = useRef<ActiveCliRecording | null>(null);

	useEffect(() => {
		let mounted = true;
		void getVoiceCapabilities().then((caps) => {
			if (!mounted) return;
			setSttSummary(`${caps.recommendedStt} (available: ${caps.sttAvailable.join(', ')})`);
		});
		return () => {
			mounted = false;
			recRef.current?.cancel();
		};
	}, []);

	useEffect(() => {
		if (phase !== 'recording') {
			setSeconds(0);
			return;
		}
		const id = setInterval(() => setSeconds((s) => s + 1), 1000);
		return () => clearInterval(id);
	}, [phase]);

	useInput((input, key) => {
		if (key.escape) {
			recRef.current?.cancel();
			recRef.current = null;
			onExit();
			return;
		}

		if (input.toLowerCase() === 't' && phase === 'ready') {
			const next = !autoSpeak;
			setAutoSpeak(next);
			setVoiceConfig({ autoSpeak: next });
			return;
		}

		if (input === ' ' || key.return) {
			if (phase === 'ready') {
				setError(null);
				try {
					recRef.current = startCliRecording();
					setPhase('recording');
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			} else if (phase === 'recording' && recRef.current) {
				const active = recRef.current;
				recRef.current = null;
				setPhase('transcribing');
				void active
					.stop()
					.then(async ({ buffer, mediaType }) => {
						const res = await transcribeAudio({ audioBuffer: buffer, mediaType });
						const text = res.text.trim();
						if (!text) {
							setError('No speech detected. Press Space to try again.');
							setPhase('ready');
							return;
						}
						onTranscript(text, autoSpeak);
					})
					.catch((err) => {
						setError(err instanceof Error ? err.message : String(err));
						setPhase('ready');
					});
			}
		}
	});

	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor={phase === 'recording' ? 'red' : 'cyan'}
			paddingX={1}
			marginTop={1}
		>
			<Box justifyContent="space-between">
				<Text bold color={phase === 'recording' ? 'red' : 'cyan'}>
					{phase === 'recording'
						? `● Recording… (${seconds}s)`
						: phase === 'transcribing'
							? '◌ Transcribing audio…'
							: '🎙 Astra Voice Mode'}
				</Text>
				<Text dimColor>
					TTS: {autoSpeak ? 'ON' : 'OFF'} (t) · Esc to exit
				</Text>
			</Box>
			<Text dimColor>STT engine: {sttSummary}</Text>
			{error && <Text color="red">⚠ {error}</Text>}
			<Text>
				{phase === 'ready'
					? 'Press [Space] or [Enter] to start speaking.'
					: phase === 'recording'
						? 'Press [Space] or [Enter] again to stop & send.'
						: 'Sending transcript to Astra…'}
			</Text>
		</Box>
	);
}
