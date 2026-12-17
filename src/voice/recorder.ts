import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface ActiveCliRecording {
	stop: () => Promise<{ buffer: Buffer; mediaType: string }>;
	cancel: () => void;
}

function getTempWavPath(): string {
	const dir = join(tmpdir(), 'astra-voice');
	mkdirSync(dir, { recursive: true });
	return join(dir, `rec-${Date.now()}.wav`);
}

/**
 * Starts a microphone recording from the CLI without requiring native Node addons:
 * - Windows: built-in `winmm.dll` (`mciSendString`) via PowerShell (zero extra installs!)
 * - macOS: `rec` (SoX) or `ffmpeg` (avfoundation)
 * - Linux: `arecord` (ALSA)
 */
export function startCliRecording(): ActiveCliRecording {
	const wavPath = getTempWavPath();
	let child: ChildProcess | null = null;
	let stopped = false;

	if (process.platform === 'win32') {
		const escapedPath = wavPath.replace(/'/g, "''");
		const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class AstraMic {
  [DllImport("winmm.dll", EntryPoint="mciSendStringA", CharSet=CharSet.Ansi)]
  public static extern int mciSendString(string lpstrCommand, StringBuilder lpstrReturnString, int uReturnLength, IntPtr hwndCallback);
}
"@
[AstraMic]::mciSendString("open new type waveaudio alias recsound", $null, 0, [IntPtr]::Zero) | Out-Null
[AstraMic]::mciSendString("set recsound time format ms bitspersample 16 channels 1 samplespersec 16000", $null, 0, [IntPtr]::Zero) | Out-Null
[AstraMic]::mciSendString("record recsound", $null, 0, [IntPtr]::Zero) | Out-Null
Write-Output "RECORDING_STARTED"
[Console]::In.ReadLine() | Out-Null
[AstraMic]::mciSendString("stop recsound", $null, 0, [IntPtr]::Zero) | Out-Null
[AstraMic]::mciSendString("save recsound '${escapedPath}'", $null, 0, [IntPtr]::Zero) | Out-Null
[AstraMic]::mciSendString("close recsound", $null, 0, [IntPtr]::Zero) | Out-Null
Write-Output "RECORDING_SAVED"
`;
		const encoded = Buffer.from(ps, 'utf16le').toString('base64');
		child = spawn(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
			{ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
		);
	} else if (process.platform === 'darwin') {
		child = spawn('rec', ['-q', '-r', '16000', '-c', '1', '-b', '16', wavPath], {
			stdio: 'ignore',
		});
	} else {
		child = spawn('arecord', ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', wavPath], {
			stdio: 'ignore',
		});
	}

	const cleanupFile = () => {
		try {
			if (existsSync(wavPath)) rmSync(wavPath, { force: true });
		} catch {
			// ignore
		}
	};

	return {
		cancel() {
			stopped = true;
			try {
				child?.kill();
			} catch {
				// ignore
			}
			cleanupFile();
		},

		stop(): Promise<{ buffer: Buffer; mediaType: string }> {
			if (stopped) {
				return Promise.resolve({ buffer: Buffer.alloc(0), mediaType: 'audio/wav' });
			}
			stopped = true;
			return new Promise((resolve, reject) => {
				if (!child) {
					resolve({ buffer: Buffer.alloc(0), mediaType: 'audio/wav' });
					return;
				}
				const finish = () => {
					try {
						if (!existsSync(wavPath)) {
							resolve({ buffer: Buffer.alloc(0), mediaType: 'audio/wav' });
							return;
						}
						const buffer = readFileSync(wavPath);
						cleanupFile();
						resolve({ buffer, mediaType: 'audio/wav' });
					} catch (err) {
						cleanupFile();
						reject(err);
					}
				};

				const timer = setTimeout(() => {
					try {
						child?.kill();
					} catch {
						// ignore
					}
					finish();
				}, 5_000);

				child.once('close', () => {
					clearTimeout(timer);
					finish();
				});
				child.once('error', (err) => {
					clearTimeout(timer);
					cleanupFile();
					reject(
						new Error(
							process.platform === 'darwin'
								? `Microphone recorder ("rec" from SoX) not found. Install via "brew install sox". (${err.message})`
								: `Microphone recorder error: ${err.message}`,
						),
					);
				});

				if (process.platform === 'win32') {
					try {
						child.stdin?.write('\n');
						child.stdin?.end();
					} catch {
						child.kill();
					}
				} else {
					try {
						child.kill('SIGINT');
					} catch {
						child.kill();
					}
				}
			});
		},
	};
}
