import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		// Tests get their own home folder, so they never read or change your real ~/.astra.
		setupFiles: ['./test/setupHome.ts'],
		include: ['src/**/*.test.{ts,tsx}'],
		testTimeout: 20_000,
	},
});
