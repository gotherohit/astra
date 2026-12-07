#!/usr/bin/env node
import { render } from 'ink';
import { createElement } from 'react';
import { App } from './App.js';
import { PACKAGE_META } from './meta.js';
import { runSelfUpdate } from './updater/index.js';

const CLI_HELP = `${PACKAGE_META.name} v${PACKAGE_META.version}
An agentic terminal UI harness built with React + Ink.

Usage:
  astra                 Launch the interactive terminal harness
  astra update          Update to the latest version from npm
  astra --version, -v   Show installed version
  astra --help, -h      Show this help message`;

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

	if (first !== undefined) {
		console.error(`Unknown argument: "${first}"\n\n${CLI_HELP}`);
		process.exitCode = 1;
		return;
	}

	const { waitUntilExit } = render(createElement(App));
	await waitUntilExit();
}

void main();
