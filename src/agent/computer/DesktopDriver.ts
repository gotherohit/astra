import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DesktopScreenshotResult {
	screenWidth: number;
	screenHeight: number;
	imageWidth: number;
	imageHeight: number;
	scaleX: number;
	scaleY: number;
	base64: string;
	mediaType: 'image/jpeg';
	savedPath: string;
}

export interface DesktopWindowInfo {
	title: string;
	process: string;
	pid?: number;
}

const MAX_SCREENSHOT_WIDTH = 1280;
const EXEC_TIMEOUT_MS = 15_000;

interface LastScreenMetrics {
	screenWidth: number;
	screenHeight: number;
	imageWidth: number;
	imageHeight: number;
}

let lastMetrics: LastScreenMetrics | null = null;

function mapCoordinates(x: number, y: number): { nx: number; ny: number } {
	if (!lastMetrics || lastMetrics.imageWidth <= 0 || lastMetrics.imageHeight <= 0) {
		return { nx: Math.round(x), ny: Math.round(y) };
	}
	const scaleX = lastMetrics.screenWidth / lastMetrics.imageWidth;
	const scaleY = lastMetrics.screenHeight / lastMetrics.imageHeight;
	return {
		nx: Math.round(x * scaleX),
		ny: Math.round(y * scaleY),
	};
}

function getScreenshotPath(): string {
	const dir = join(homedir(), '.astra', 'screenshots');
	mkdirSync(dir, { recursive: true });
	return join(dir, `desktop-${Date.now()}.jpg`);
}

async function runPowerShell(script: string): Promise<string> {
	const encoded = Buffer.from(script, 'utf16le').toString('base64');
	const { stdout } = await execFileAsync(
		'powershell.exe',
		['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
		{ timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
	);
	return stdout.trim();
}

async function runCommand(cmd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync(cmd, args, {
		timeout: EXEC_TIMEOUT_MS,
		maxBuffer: 4 * 1024 * 1024,
	});
	return stdout.trim();
}

/**
 * Maps human-friendly key names (e.g. "Ctrl+C", "Enter", "Alt+Tab") to
 * Windows SendKeys syntax.
 */
export function toWindowsSendKeys(combo: string): string {
	const parts = combo
		.split('+')
		.map((p) => p.trim())
		.filter(Boolean);
	if (parts.length === 0) return '';

	let prefix = '';
	const keyPart = parts[parts.length - 1]!;
	for (const mod of parts.slice(0, -1)) {
		const m = mod.toLowerCase();
		if (m === 'ctrl' || m === 'control') prefix += '^';
		else if (m === 'alt') prefix += '%';
		else if (m === 'shift') prefix += '+';
	}

	const specialMap: Record<string, string> = {
		enter: '{ENTER}',
		return: '{ENTER}',
		tab: '{TAB}',
		esc: '{ESC}',
		escape: '{ESC}',
		backspace: '{BACKSPACE}',
		delete: '{DELETE}',
		del: '{DELETE}',
		up: '{UP}',
		down: '{DOWN}',
		left: '{LEFT}',
		right: '{RIGHT}',
		home: '{HOME}',
		end: '{END}',
		pageup: '{PGUP}',
		pagedown: '{PGDN}',
		space: ' ',
		f1: '{F1}',
		f2: '{F2}',
		f3: '{F3}',
		f4: '{F4}',
		f5: '{F5}',
		f6: '{F6}',
		f7: '{F7}',
		f8: '{F8}',
		f9: '{F9}',
		f10: '{F10}',
		f11: '{F11}',
		f12: '{F12}',
	};

	const lower = keyPart.toLowerCase();
	if (specialMap[lower]) {
		return prefix + specialMap[lower];
	}
	// Escape special SendKeys chars when pressing literal character
	const escaped = keyPart.replace(/([+^%~(){}])/g, '{$1}');
	return prefix + (prefix ? escaped.toLowerCase() : escaped);
}

/**
 * Escapes arbitrary text for Windows SendKeys.SendWait().
 */
export function escapeSendKeysText(text: string): string {
	return text
		.replace(/([+^%~(){}[\]])/g, '{$1}')
		.replace(/\r?\n/g, '{ENTER}');
}

export async function captureDesktopScreenshot(): Promise<DesktopScreenshotResult> {
	const outPath = getScreenshotPath();

	if (process.platform === 'win32') {
		const escapedPath = outPath.replace(/'/g, "''");
		const ps = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$sw = $bounds.Width
$sh = $bounds.Height
$bmp = New-Object System.Drawing.Bitmap($sw, $sh)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$g.Dispose()
$targetW = $sw
$targetH = $sh
if ($sw -gt ${MAX_SCREENSHOT_WIDTH}) {
  $targetW = ${MAX_SCREENSHOT_WIDTH}
  $targetH = [int][Math]::Round($sh * (${MAX_SCREENSHOT_WIDTH} / $sw))
}
$finalBmp = $bmp
if ($targetW -ne $sw) {
  $resized = New-Object System.Drawing.Bitmap($targetW, $targetH)
  $rg = [System.Drawing.Graphics]::FromImage($resized)
  $rg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $rg.DrawImage($bmp, 0, 0, $targetW, $targetH)
  $rg.Dispose()
  $bmp.Dispose()
  $finalBmp = $resized
}
$encoder = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]74)
$finalBmp.Save('${escapedPath}', $encoder, $ep)
$finalBmp.Dispose()
@{ screenWidth = $sw; screenHeight = $sh; imageWidth = $targetW; imageHeight = $targetH } | ConvertTo-Json -Compress
`;
		const out = await runPowerShell(ps);
		const parsed = JSON.parse(out) as LastScreenMetrics;
		lastMetrics = parsed;
		const buf = readFileSync(outPath);
		return {
			...parsed,
			scaleX: parsed.screenWidth / parsed.imageWidth,
			scaleY: parsed.screenHeight / parsed.imageHeight,
			base64: buf.toString('base64'),
			mediaType: 'image/jpeg',
			savedPath: outPath,
		};
	}

	if (process.platform === 'darwin') {
		await runCommand('screencapture', ['-x', '-t', 'jpg', outPath]);
		const dimOut = await runCommand('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', outPath]);
		const sw = Number(/pixelWidth:\s*(\d+)/.exec(dimOut)?.[1] ?? 1440);
		const sh = Number(/pixelHeight:\s*(\d+)/.exec(dimOut)?.[1] ?? 900);
		let iw = sw;
		let ih = sh;
		if (sw > MAX_SCREENSHOT_WIDTH) {
			await runCommand('sips', ['--resampleWidth', String(MAX_SCREENSHOT_WIDTH), outPath]);
			const newDim = await runCommand('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', outPath]);
			iw = Number(/pixelWidth:\s*(\d+)/.exec(newDim)?.[1] ?? MAX_SCREENSHOT_WIDTH);
			ih = Number(/pixelHeight:\s*(\d+)/.exec(newDim)?.[1] ?? Math.round((sh * MAX_SCREENSHOT_WIDTH) / sw));
		}
		lastMetrics = { screenWidth: sw, screenHeight: sh, imageWidth: iw, imageHeight: ih };
		const buf = readFileSync(outPath);
		return {
			...lastMetrics,
			scaleX: sw / iw,
			scaleY: sh / ih,
			base64: buf.toString('base64'),
			mediaType: 'image/jpeg',
			savedPath: outPath,
		};
	}

	// Linux: try scrot -> grim -> gnome-screenshot
	let captured = false;
	for (const [cmd, args] of [
		['scrot', ['-q', '75', outPath]],
		['grim', ['-t', 'jpeg', '-q', '75', outPath]],
		['gnome-screenshot', ['-f', outPath]],
	] as const) {
		try {
			await runCommand(cmd, [...args]);
			captured = true;
			break;
		} catch {
			// try next
		}
	}
	if (!captured) {
		throw new Error(
			'No Linux screenshot tool found. Install `scrot` (X11) or `grim` (Wayland) and retry.',
		);
	}
	const buf = readFileSync(outPath);
	lastMetrics = { screenWidth: 1920, screenHeight: 1080, imageWidth: 1920, imageHeight: 1080 };
	return {
		...lastMetrics,
		scaleX: 1,
		scaleY: 1,
		base64: buf.toString('base64'),
		mediaType: 'image/jpeg',
		savedPath: outPath,
	};
}

export async function desktopMouseAction(
	action: 'move' | 'click' | 'double_click' | 'right_click',
	x: number,
	y: number,
): Promise<string> {
	const { nx, ny } = mapCoordinates(x, y);

	if (process.platform === 'win32') {
		const clicksCode =
			action === 'move'
				? ''
				: action === 'right_click'
					? '[AstraMouse]::mouse_event(0x0008, 0, 0, 0, 0); [AstraMouse]::mouse_event(0x0010, 0, 0, 0, 0);'
					: action === 'double_click'
						? '[AstraMouse]::mouse_event(0x0002, 0, 0, 0, 0); [AstraMouse]::mouse_event(0x0004, 0, 0, 0, 0); Start-Sleep -Milliseconds 60; [AstraMouse]::mouse_event(0x0002, 0, 0, 0, 0); [AstraMouse]::mouse_event(0x0004, 0, 0, 0, 0);'
						: '[AstraMouse]::mouse_event(0x0002, 0, 0, 0, 0); [AstraMouse]::mouse_event(0x0004, 0, 0, 0, 0);';

		const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class AstraMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, int dwExtraInfo);
}
"@
[AstraMouse]::SetCursorPos(${nx}, ${ny}) | Out-Null
Start-Sleep -Milliseconds 40
${clicksCode}
`;
		await runPowerShell(ps);
		return `Performed ${action} at (${x}, ${y}) [screen ${nx}, ${ny}].`;
	}

	if (process.platform === 'darwin') {
		const jxa = `
ObjC.import('CoreGraphics');
var pt = $.CGPointMake(${nx}, ${ny});
function post(type, btn) {
  var ev = $.CGEventCreateMouseEvent(null, type, pt, btn);
  $.CGEventPost($.kCGHIDEventTap, ev);
}
post($.kCGEventMouseMoved, $.kCGMouseButtonLeft);
${
	action === 'click'
		? 'post($.kCGEventLeftMouseDown, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseUp, $.kCGMouseButtonLeft);'
		: action === 'right_click'
			? 'post($.kCGEventRightMouseDown, $.kCGMouseButtonRight); post($.kCGEventRightMouseUp, $.kCGMouseButtonRight);'
			: action === 'double_click'
				? 'post($.kCGEventLeftMouseDown, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseUp, $.kCGMouseButtonLeft); delay(0.06); post($.kCGEventLeftMouseDown, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseUp, $.kCGMouseButtonLeft);'
				: ''
}
`;
		await runCommand('osascript', ['-l', 'JavaScript', '-e', jxa]);
		return `Performed ${action} at (${x}, ${y}) [screen ${nx}, ${ny}].`;
	}

	// Linux xdotool
	const args = ['mousemove', String(nx), String(ny)];
	if (action === 'click') args.push('click', '1');
	else if (action === 'right_click') args.push('click', '3');
	else if (action === 'double_click') args.push('click', '--repeat', '2', '1');
	await runCommand('xdotool', args);
	return `Performed ${action} at (${x}, ${y}) [screen ${nx}, ${ny}].`;
}

export async function desktopDrag(x1: number, y1: number, x2: number, y2: number): Promise<string> {
	const p1 = mapCoordinates(x1, y1);
	const p2 = mapCoordinates(x2, y2);

	if (process.platform === 'win32') {
		const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class AstraMouseDrag {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, int dwExtraInfo);
}
"@
[AstraMouseDrag]::SetCursorPos(${p1.nx}, ${p1.ny}) | Out-Null
Start-Sleep -Milliseconds 50
[AstraMouseDrag]::mouse_event(0x0002, 0, 0, 0, 0)
Start-Sleep -Milliseconds 80
[AstraMouseDrag]::SetCursorPos(${p2.nx}, ${p2.ny}) | Out-Null
Start-Sleep -Milliseconds 80
[AstraMouseDrag]::mouse_event(0x0004, 0, 0, 0, 0)
`;
		await runPowerShell(ps);
		return `Dragged from (${x1}, ${y1}) to (${x2}, ${y2}).`;
	}

	if (process.platform === 'darwin') {
		const jxa = `
ObjC.import('CoreGraphics');
var p1 = $.CGPointMake(${p1.nx}, ${p1.ny});
var p2 = $.CGPointMake(${p2.nx}, ${p2.ny});
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, p1, $.kCGMouseButtonLeft));
delay(0.08);
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, p2, $.kCGMouseButtonLeft));
delay(0.08);
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, p2, $.kCGMouseButtonLeft));
`;
		await runCommand('osascript', ['-l', 'JavaScript', '-e', jxa]);
		return `Dragged from (${x1}, ${y1}) to (${x2}, ${y2}).`;
	}

	await runCommand('xdotool', [
		'mousemove',
		String(p1.nx),
		String(p1.ny),
		'mousedown',
		'1',
		'mousemove',
		String(p2.nx),
		String(p2.ny),
		'mouseup',
		'1',
	]);
	return `Dragged from (${x1}, ${y1}) to (${x2}, ${y2}).`;
}

export async function desktopScroll(direction: 'up' | 'down', amount = 3): Promise<string> {
	const ticks = Math.min(Math.max(Math.round(amount), 1), 20);

	if (process.platform === 'win32') {
		const delta = direction === 'up' ? ticks * 120 : -ticks * 120;
		const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class AstraWheel {
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, int dwExtraInfo);
}
"@
[AstraWheel]::mouse_event(0x0800, 0, 0, ${delta}, 0)
`;
		await runPowerShell(ps);
		return `Scrolled ${direction} (${ticks} ticks).`;
	}

	if (process.platform === 'darwin') {
		const delta = direction === 'up' ? ticks * 3 : -ticks * 3;
		const jxa = `
ObjC.import('CoreGraphics');
var ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, ${delta});
$.CGEventPost($.kCGHIDEventTap, ev);
`;
		await runCommand('osascript', ['-l', 'JavaScript', '-e', jxa]);
		return `Scrolled ${direction} (${ticks} ticks).`;
	}

	const btn = direction === 'up' ? '4' : '5';
	await runCommand('xdotool', ['click', '--repeat', String(ticks), btn]);
	return `Scrolled ${direction} (${ticks} ticks).`;
}

export async function desktopTypeText(text: string): Promise<string> {
	if (process.platform === 'win32') {
		const escaped = escapeSendKeysText(text).replace(/'/g, "''");
		const ps = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${escaped}')
`;
		await runPowerShell(ps);
		return `Typed ${text.length} character(s).`;
	}

	if (process.platform === 'darwin') {
		const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
		await runCommand('osascript', [
			'-e',
			`tell application "System Events" to keystroke "${escaped}"`,
		]);
		return `Typed ${text.length} character(s).`;
	}

	await runCommand('xdotool', ['type', '--delay', '12', '--', text]);
	return `Typed ${text.length} character(s).`;
}

export async function desktopPressKey(combo: string): Promise<string> {
	if (process.platform === 'win32') {
		const keys = toWindowsSendKeys(combo).replace(/'/g, "''");
		const ps = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${keys}')
`;
		await runPowerShell(ps);
		return `Pressed key "${combo}".`;
	}

	if (process.platform === 'darwin') {
		const parts = combo.split('+').map((p) => p.trim().toLowerCase());
		const key = parts[parts.length - 1] ?? '';
		const mods: string[] = [];
		for (const m of parts.slice(0, -1)) {
			if (m === 'cmd' || m === 'command' || m === 'meta') mods.push('command down');
			else if (m === 'ctrl' || m === 'control') mods.push('control down');
			else if (m === 'alt' || m === 'option') mods.push('option down');
			else if (m === 'shift') mods.push('shift down');
		}
		const usingClause = mods.length > 0 ? ` using {${mods.join(', ')}}` : '';
		const codeMap: Record<string, number> = {
			enter: 36,
			return: 36,
			tab: 48,
			space: 49,
			backspace: 51,
			esc: 53,
			escape: 53,
			left: 123,
			right: 124,
			down: 125,
			up: 126,
		};
		const cmd =
			codeMap[key] !== undefined
				? `tell application "System Events" to key code ${codeMap[key]}${usingClause}`
				: `tell application "System Events" to keystroke "${key.replace(/"/g, '\\"')}"${usingClause}`;
		await runCommand('osascript', ['-e', cmd]);
		return `Pressed key "${combo}".`;
	}

	await runCommand('xdotool', ['key', combo]);
	return `Pressed key "${combo}".`;
}

export async function listDesktopWindows(): Promise<DesktopWindowInfo[]> {
	if (process.platform === 'win32') {
		const ps = `
Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Trim() -ne '' } |
  Select-Object -First 30 @{n='title';e={$_.MainWindowTitle}}, @{n='process';e={$_.ProcessName}}, @{n='pid';e={$_.Id}} |
  ConvertTo-Json -Compress
`;
		const out = await runPowerShell(ps);
		if (!out) return [];
		const parsed = JSON.parse(out) as DesktopWindowInfo | DesktopWindowInfo[];
		return Array.isArray(parsed) ? parsed : [parsed];
	}

	if (process.platform === 'darwin') {
		const out = await runCommand('osascript', [
			'-e',
			'tell application "System Events" to get name of (processes where background only is false)',
		]);
		return out
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((name) => ({ title: name, process: name }));
	}

	try {
		const out = await runCommand('wmctrl', ['-l']);
		return out
			.split('\n')
			.filter(Boolean)
			.slice(0, 30)
			.map((line) => {
				const title = line.split(/\s+/).slice(3).join(' ');
				return { title, process: 'x11' };
			});
	} catch {
		return [];
	}
}

export async function focusDesktopWindow(titleQuery: string): Promise<string> {
	if (process.platform === 'win32') {
		const q = titleQuery.replace(/'/g, "''");
		const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class AstraWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$proc = Get-Process | Where-Object { $_.MainWindowTitle -like '*${q}*' } | Select-Object -First 1
if (-not $proc) { Write-Output 'NOT_FOUND'; exit 0 }
[AstraWin]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null
[AstraWin]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
Write-Output ("FOCUSED:" + $proc.MainWindowTitle)
`;
		const out = await runPowerShell(ps);
		if (out === 'NOT_FOUND') {
			return `Error: No open window matching "${titleQuery}".`;
		}
		return `Focused window: ${out.replace(/^FOCUSED:/, '')}`;
	}

	if (process.platform === 'darwin') {
		const escaped = titleQuery.replace(/"/g, '\\"');
		await runCommand('osascript', ['-e', `tell application "${escaped}" to activate`]);
		return `Focused application "${titleQuery}".`;
	}

	await runCommand('wmctrl', ['-a', titleQuery]);
	return `Focused window matching "${titleQuery}".`;
}
