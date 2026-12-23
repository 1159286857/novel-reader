import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
	files: 'out/test/**/*.test.js',
	useInstallation: { fromPath: process.env.VSCODE_EXECUTABLE_PATH },
});
