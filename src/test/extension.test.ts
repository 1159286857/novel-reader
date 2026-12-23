import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

suite('码间阅读', () => {
	test('展开资源管理器中的阅读视图并注册操作', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(e => e.packageJSON.name === 'novel-reader');
		assert.ok(extension);
		await vscode.commands.executeCommand('novelReader.focus');
		for (let i = 0; i < 100 && !extension.isActive; i++) {
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		assert.ok(extension.isActive);
		const commands = await vscode.commands.getCommands();
		for (const id of ['back', 'toc', 'resume', 'jump', 'progress', 'style', 'encoding', 'rules', 'reload']) {
			assert.ok(commands.includes('novel-reader.' + id));
		}
	});
});
