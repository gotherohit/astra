#!/usr/bin/env node
import { render } from 'ink';
import { App } from './App.js';
import { PACKAGE_META } from './meta.js';
import { runSelfUninstall, runSelfUpdate } from './updater/index.js';
import { runHeadless } from './cli/headless.js';

const CLI_HELP = `${PACKAGE_META.name} v${PACKAGE_META.version}
An agentic terminal UI harness built with React + Ink.

Usage:
  astra                       Launch the interactive terminal harness
  astra -p "<prompt>"         Run a single one-shot prompt (supports piped stdin)
  astra -p "<prompt>" --yes   One-shot mode with non-destructive tool approval
  astra --resume, -r          Pick and resume a saved session in the current folder
  astra update                Update to the latest version from npm
  astra uninstall [--purge]   Uninstall Astra (add --purge to also delete ~/.astra/)
  astra --version, -v         Show installed version
  astra --help, -h            Show this help message`;

async function main() {
	const args = process.argv.slice(2);
	const first = args[0];

	if (first === '--version' || first === '-v') {
		console.log(`${PACKAGE_META.name} v${PACKAGE_META.version}`);
		return;
	}

	if (first === '--help' || first === '-h') {
		console.log(CLI_HELP);
		return;
	}

	if (first === 'update') {
		const force = args.includes('--force') || args.includes('-f');
		const exitCode = await runSelfUpdate({ force });
		process.exitCode = exitCode;
		return;
	}

	if (first === 'uninstall') {
		const purge = args.includes('--purge') || args.includes('--all');
		const yes = args.includes('--yes') || args.includes('-y');
		const force = args.includes('--force') || args.includes('-f');
		const exitCode = await runSelfUninstall({ purge, yes, force });
		process.exitCode = exitCode;
		return;
	}

	if (first === '-p' || first === '--print' || first === '--prompt') {
		const allowAllTools = args.includes('--yes') || args.includes('-y');
		const promptParts = args
			.slice(1)
			.filter((a) => a !== '--yes' && a !== '-y');
		const prompt = promptParts.join(' ').trim();
		if (prompt === '') {
			console.error('Error: Missing prompt text.\nExample: astra -p "Explain src/App.tsx"');
			process.exitCode = 1;
			return;
		}
		process.exitCode = await runHeadless({ prompt, allowAllTools });
		return;
	}

	if (first === '--resume' || first === '-r') {
		const { waitUntilExit } = render(<App openSessionPickerOnStart />);
		await waitUntilExit();
		return;
	}

	if (first !== undefined) {
		console.error(`Unknown argument: "${first}"\n\n${CLI_HELP}`);
		process.exitCode = 1;
		return;
	}

	const { waitUntilExit } = render(<App />);
	await waitUntilExit();
}

void main();
