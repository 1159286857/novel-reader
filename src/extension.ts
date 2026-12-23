import * as vscode from 'vscode';
import { open, readFile, writeFile, mkdir, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { add, Library, recent, title, type Book, type Position } from './library';
import { build, byteOffset, chaptersFrom, detect, encodings, inspect, locate, progress, readBlock, target,
	type Chapter, type Index, type Rule } from './text';

const actions = ['back', 'toc', 'resume', 'jump', 'progress', 'style', 'encoding', 'rules', 'reload'];
type Session = {
	key: string;
	book: Book;
	file: FileHandle;
	index: Index;
	candidates?: Chapter[];
	position: Position;
};

let reader: Reader | undefined;

export function activate(context: vscode.ExtensionContext) {
	const provider = reader = new Reader(context);
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider('novelReader', provider),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('novelReader')) { provider.settings(); }
		}),
		vscode.window.onDidChangeWindowState(e => {
			if (e.focused) { provider.refresh(); }
		}),
		...actions.map(action => vscode.commands.registerCommand('novel-reader.' + action,
			() => provider.run(provider.command(action))))
	);
}

export function deactivate() {
	return reader?.stop();
}

class Reader implements vscode.WebviewViewProvider {
	private view?: vscode.WebviewView;
	private library: Library;
	private session?: Session;
	private controller?: AbortController;
	private page = 'shelf';
	private selected?: string;
	private expanded = true;
	private missing = new Set<string>();
	private timer?: NodeJS.Timeout;
	private pending?: { book: Book; position: Position };
	private writes = Promise.resolve();
	private shelfRequest = 0;
	private importing = false;

	constructor(private context: vscode.ExtensionContext) {
		this.library = new Library(context.globalStorageUri.fsPath);
	}

	resolveWebviewView(view: vscode.WebviewView) {
		this.view = view;
		const web = view.webview;
		const root = vscode.Uri.joinPath(this.context.extensionUri, 'media');
		// 更改选项会触发页面初始化，先为过渡页声明资源策略
		web.html = '<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'">';
		web.options = { enableScripts: true, localResourceRoots: [root] };
		const asset = (name: string) => web.asWebviewUri(vscode.Uri.joinPath(root, name));
		const nonce = randomUUID();
		web.onDidReceiveMessage(m => this.run(this.receive(m)));
		view.onDidChangeVisibility(() => {
			if (!view.visible) { void this.flush(); }
			else { this.refresh(); }
		});
		view.onDidDispose(() => {
			if (this.view === view) { this.view = undefined; void this.flush(); }
		});
		web.html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">' +
			'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' +
			web.cspSource + '; script-src \'nonce-' + nonce + '\'">' +
			'<link rel="stylesheet" href="' + asset('reader.css') + '"></head>' +
			'<body><main></main><div id="notice" role="status"></div>' +
			'<script nonce="' + nonce + '" src="' + asset('reader.js') + '"></script></body></html>';
	}

	run(task: Promise<unknown>) {
		return task.catch(() => this.notice('操作失败，请检查文件或本机存储后重试。'));
	}

	private send(type: string, data: object = {}) {
		void this.view?.webview.postMessage({ type, ...data });
	}

	private notice(text: string) { this.send('notice', { text }); }

	settings() {
		const config = vscode.workspace.getConfiguration('novelReader');
		this.send('settings', { size: config.get('fontSize'), height: config.get('lineHeight') });
	}

	refresh() {
		if (this.page === 'shelf' && this.view?.visible) { void this.run(this.shelf()); }
	}

	private setPage(page: string) {
		this.page = page;
		void vscode.commands.executeCommand('setContext', 'novelReader.page', page);
		void vscode.commands.executeCommand('setContext', 'novelReader.hasChapters', !!this.session?.index.chapters.length);
	}

	private async shelf(report?: { text: string; errors: string[] }) {
		const request = ++this.shelfRequest;
		const books = await this.library.read();
		if (request !== this.shelfRequest || this.page !== 'shelf') { return; }
		books.sort((a, b) => recent(b) - recent(a));
		this.setPage('shelf');
		this.send('shelf', {
			books: books.map(b => ({ id: b.id, name: title(b), missing: this.missing.has(b.id),
				opened: !!recent(b), percent: b.position?.percent })),
			selected: this.selected, expanded: this.expanded, report, importing: this.importing
		});
	}

	private async choose(many: boolean) {
		const dir = this.context.globalState.get<string>('lastDirectory');
		const result = await vscode.window.showOpenDialog({
			canSelectMany: many, canSelectFolders: false, filters: { 'TXT 小说': ['txt'] },
			defaultUri: dir ? vscode.Uri.file(dir) : undefined,
			title: many ? '导入图书' : '重新定位'
		});
		const paths = result?.filter(uri => uri.scheme === 'file' && extname(uri.fsPath).toLowerCase() === '.txt')
			.map(uri => uri.fsPath);
		if (paths?.length) { await this.context.globalState.update('lastDirectory', dirname(paths[0])); }
		return paths ?? [];
	}

	private async importBooks() {
		if (this.importing) { return; }
		this.importing = true;
		try {
			const paths = await this.choose(true);
			if (!paths.length) { return; }
			this.send('busy');
			const errors: string[] = [];
			const valid: string[] = [];
			for (const path of paths) {
				try {
					await inspect(path);
					valid.push(path);
				} catch (e) {
					const reason = (e as NodeJS.ErrnoException).code ? '无法读取' : '文件为空或没有可读文字';
					errors.push(basename(path) + ' · ' + reason);
				}
			}
			const results = await this.library.update(books => valid.map(path => add(books, path)));
			const added = results.filter(r => r.added);
			for (const r of results) { this.missing.delete(r.book.id); }
			this.selected = (added[0] ?? results[0])?.book.id;
			this.expanded = true;
			this.importing = false;
			const text = '新增 ' + added.length + ' 本，已有 ' + (valid.length - added.length) + ' 本，失败 ' + errors.length + ' 本';
			await this.shelf({ text, errors });
		} finally {
			this.importing = false;
			this.send('idle');
		}
	}

	private cache(book: Book) { return join(this.library.root, book.id + '.index.json'); }

	private async manage(book: Book, action?: string) {
		const choices = ['重试', '重新定位', '移除'];
		const operation = action ?? await vscode.window.showQuickPick(choices, { title: '文件失效 · ' + title(book) });
		if (operation === '重试') { return this.start(book); }
		if (operation === 'details') {
			await vscode.window.showInformationMessage(title(book), { modal: true, detail: book.path });
		} else if (operation === 'remove' || operation === '移除') {
			const yes = await vscode.window.showWarningMessage('从书架移除《' + title(book) + '》？',
				{ modal: true, detail: '将移除书架记录和阅读进度，原文件保留。' }, '移除');
			if (!yes) { return; }
			await this.library.update(books => {
				const i = books.findIndex(b => b.id === book.id);
				if (i >= 0) { books.splice(i, 1); }
			});
			await unlink(this.cache(book)).catch(() => undefined);
			await this.shelf();
		} else if (operation === '重新定位' || operation === 'relocate') {
			const [path] = await this.choose(false);
			if (!path) { return; }
			await inspect(path, book.encoding);
			await this.change(book, { path });
			this.missing.delete(book.id);
			await this.shelf();
		} else if (operation === 'reload') {
			await this.start(book, true);
		}
	}

	private async change(book: Book, updates: Partial<Pick<Book, 'path' | 'encoding' | 'rule'>>) {
		const version = await this.library.update(books => {
			const b = books.find(item => item.id === book.id);
			if (!b) { throw Error('图书已移除'); }
			Object.assign(b, updates);
			return ++b.version;
		});
		Object.assign(book, updates, { version });
	}

	private flush() {
		clearTimeout(this.timer);
		const pending = this.pending;
		this.pending = undefined;
		if (pending) {
			this.writes = this.writes.then(() => this.library.save(pending.book, pending.position))
				.catch(() => { this.notice('阅读进度保存失败，请检查本机存储。'); });
		}
		return this.writes;
	}

	private remember(s: Session, position: Position) {
		s.position = position;
		s.book.position = position;
		this.pending = { book: s.book, position };
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.flush(), 350);
	}

	async stop() {
		this.controller?.abort();
		const previous = this.session;
		this.session = undefined;
		await Promise.all([this.flush(), previous?.file.close()]);
	}

	private async home() {
		this.setPage('shelf');
		await this.stop();
		await this.shelf();
	}

	private show(s: Session) {
		this.setPage('reading');
		this.send('reading', { key: s.key, position: s.position,
			block: s.position.end ? s.index.blocks.length - 1 : Math.max(0, locate(s.index.blocks, s.position.at)), count: s.index.blocks.length,
			complete: !!s.candidates });
	}

	private async start(book: Book, force = false, byteAnchor?: number) {
		const openedAt = Date.now();
		const closed = this.stop();
		const signal = (this.controller = new AbortController()).signal;
		this.selected = book.id;
		this.setPage('loading');
		this.send('loading');
		await closed;
		let file: FileHandle | undefined;
		try {
			signal.throwIfAborted();
			file = await open(book.path, 'r');
			const { size, mtimeMs } = await file.stat();
			const tag = JSON.stringify([1, book.path, book.encoding, size, mtimeMs]);
			const cache = this.cache(book);
			const cached = force ? null : await readFile(cache, 'utf8').then(data => JSON.parse(data)).catch(() => null);
			signal.throwIfAborted();
			const encoding = book.encoding ?? (cached?.tag === tag ? cached.encoding : await detect(file, size, signal));
			const position = book.position ?? { at: 0, offset: 0, end: false, time: Date.now() };
			const s: Session = { key: randomUUID(), book, file, position,
				index: { encoding, length: 0, blocks: [], chapters: [] } };
			let shown = false;
			const partial = (index: Index) => {
				if (signal.aborted || position.at >= index.length || position.end || byteAnchor !== undefined) { return; }
				s.index = index;
				if (!shown) {
					shown = true;
					this.session = s;
					this.show(s);
				} else {
					this.send('extend', { key: s.key, count: index.blocks.length });
				}
			};
			const result = cached?.tag === tag && cached.blocks?.length && Array.isArray(cached.candidates)
				? cached : await build(file, size, encoding, book.rule, signal, partial);
			signal.throwIfAborted();
			const candidates: Chapter[] = result.candidates;
			s.candidates = candidates;
			s.index = { blocks: result.blocks, encoding, length: result.length,
				chapters: result === cached ? chaptersFrom(candidates, book.rule) : result.chapters };
			this.session = s;
			this.missing.delete(book.id);
			if (!force) {
				this.writes = this.writes.then(() => this.library.markOpened(book, openedAt))
					.catch(() => this.notice('最近阅读记录保存失败。'));
			}
			if (byteAnchor !== undefined) {
				const block = s.index.blocks.find(b => b.byte + b.size > byteAnchor);
				if (block) {
					const bytes = Buffer.alloc(Math.max(0, byteAnchor - block.byte));
					await file.read(bytes, 0, bytes.length, block.byte);
					signal.throwIfAborted();
					const chars = new TextDecoder(encoding).decode(bytes, { stream: true }).length;
					s.position = { ...s.position, at: block.at + chars };
				}
			}
			if (s.position.at >= s.index.length) { s.position = { ...s.position, at: 0, end: false }; }
			const percent = progress(s.index, s.position.at, s.position.end).percent;
			if (!book.position || book.position.percent !== percent || book.position.at !== s.position.at) {
				this.remember(s, { ...s.position, percent });
			}
			if (!shown) { this.show(s); }
			else {
				this.setPage(this.page);
				this.send('extend', { key: s.key, count: s.index.blocks.length, complete: true });
			}
			if (result !== cached) {
				void mkdir(this.library.root, { recursive: true }).then(() =>
					writeFile(cache, JSON.stringify({ tag, encoding, blocks: result.blocks, length: result.length, candidates })))
					.catch(() => this.notice('章节索引无法缓存，下次打开时将重新识别。'));
			}
		} catch {
			await file?.close();
			if (!signal.aborted) {
				this.missing.add(book.id);
				await this.home();
				await this.manage(book);
			}
		}
	}

	private async chunk(s: Session, n: number) {
		const key = s.key;
		if (!Number.isInteger(n) || !s.index.blocks[n]) { return; }
		const block = s.index.blocks[n];
		const text = await readBlock(s.file, s.index, n);
		if (s !== this.session || key !== s.key) { return; }
		const headings = [];
		const chapters = s.index.chapters;
		for (let i = locate(chapters, block.at - 1) + 1; i < chapters.length && chapters[i].at < block.at + text.length; i++) {
			headings.push(chapters[i].at);
		}
		this.send('chunk', { key: s.key, n, text, at: block.at, continued: block.continued, headings });
	}

	private async receive(m: Record<string, unknown>) {
		if (!m || typeof m.type !== 'string') { return; }
		const s = this.session;
		if (m.type === 'ready') {
			this.settings();
			if (this.page === 'shelf') { return this.shelf(); }
			if (!s) { return this.send('loading'); }
			if (this.page === 'toc') { return this.command('toc'); }
			return this.show(s);
		}
		if (m.type === 'home') { return this.home(); }
		if (m.type === 'focus') {
			if (vscode.window.activeTextEditor) { await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup'); }
			return;
		}
		if (this.page === 'shelf') {
			if (m.type === 'import') { return this.importBooks(); }
			if (m.type === 'expand') { this.expanded = !!m.expanded; return; }
			const book = (await this.library.read()).find(b => b.id === m.id);
			if (!book || this.page !== 'shelf') { return; }
			if (m.type === 'open') { return this.missing.has(book.id) ? this.manage(book) : this.start(book); }
			if (m.type === 'manage' && typeof m.action === 'string') { return this.manage(book, m.action); }
			return;
		}
		if (!s || m.key !== s.key) { return; }
		if (m.type === 'chapter' && this.page === 'toc' && typeof m.i === 'number') {
			const chapter = s.index.chapters[m.i];
			if (chapter) { this.jump(s, chapter.at); }
		} else if (m.type === 'chunk' && typeof m.n === 'number') {
			try {
				await this.chunk(s, m.n);
			} catch {
				if (s === this.session) {
					this.missing.add(s.book.id);
					await this.home();
					this.notice('正文读取失败，请重试或重新定位。');
				}
			}
		} else if (m.type === 'position' && typeof m.at === 'number' && typeof m.offset === 'number'
			&& Number.isInteger(m.at) && m.at >= 0 && m.at < s.index.length && Number.isFinite(m.offset)) {
			const end = !!s.candidates && !!m.end;
			const percent = s.candidates ? progress(s.index, m.at, end).percent : undefined;
			const time = typeof m.time === 'number' && Number.isFinite(m.time) ? Math.min(Date.now(), m.time) : Date.now();
			this.remember(s, { at: m.at, offset: m.offset, end, percent, time });
		}
	}

	private jump(s: Session, at: number) {
		if (this.session !== s) { return; }
		const end = at === s.index.length;
		at = Math.min(at, s.index.length - 1);
		this.remember(s, { at, end, offset: 0, time: Date.now(), percent: progress(s.index, at, end).percent });
		s.key = randomUUID();
		this.show(s);
	}

	async command(action: string) {
		if (action === 'back') { return this.home(); }
		const s = this.session;
		if (!s) { return; }
		const { book, index, position } = s;
		if (action === 'resume') { return this.show(s); }
		if (action === 'reload') { return this.start(book, true); }
		if (action === 'style') {
			const config = vscode.workspace.getConfiguration('novelReader');
			const option = await vscode.window.showQuickPick(['正文字号', '行高']);
			if (!option) { return; }
			const font = option === '正文字号';
			const key = font ? 'fontSize' : 'lineHeight';
			const min = font ? 10 : 1.1, max = font ? 32 : 3;
			const value = await vscode.window.showInputBox({ title: option, value: String(config.get(key)),
				validateInput: v => Number(v) >= min && Number(v) <= max ? null : '请输入 ' + min + '～' + max + ' 之间的数值' });
			if (value) { await config.update(key, Number(value), vscode.ConfigurationTarget.Global); }
			return;
		}
		if (action === 'encoding') {
			const selected = await vscode.window.showQuickPick([...encodings], { title: '切换编码 · 当前 ' + index.encoding });
			const chosen = encodings.find(e => e === selected);
			if (!chosen) { return; }
			const { preview } = await inspect(book.path, chosen);
			const yes = await vscode.window.showInformationMessage('编码预览 · ' + chosen,
				{ modal: true, detail: preview }, '确认');
			if (yes && this.session === s) {
				const n = locate(index.blocks, s.position.at);
				const block = index.blocks[n];
				const data = Buffer.alloc(block.size);
				await s.file.read(data, 0, block.size, block.byte);
				const byteAnchor = block.byte + byteOffset(data, index.encoding, s.position.at - block.at);
				await this.flush();
				await this.change(book, { encoding: chosen });
				await this.start(book, true, byteAnchor);
				this.notice('已重新解码，请核对阅读位置。');
			}
			return;
		}
		if (!s.candidates) { return this.notice('正在建立目录，完成后即可使用。'); }
		const { current, percent } = progress(index, position.at, position.end);
		const info = (index.chapters.length ? (current < 0 ? '序言' : '第 ' + (current + 1) + ' 章')
			+ ' / 共 ' + index.chapters.length + ' 章 · ' : '') + percent + '%';
		if (action === 'progress') { this.notice(info); }
		if (action === 'toc') {
			this.setPage('toc');
			this.send('toc', { key: s.key, chapters: index.chapters.map(c => c.title), current });
		}
		if (action === 'jump') {
			const value = await vscode.window.showInputBox({ title: '跳转到进度 · 当前 ' + info, placeHolder: '输入百分比（0～100）',
				validateInput: v => /^\d{1,3}$/.test(v) && Number(v) <= 100 ? null : '请输入 0～100 的整数' });
			if (value !== undefined && this.session === s) { this.jump(s, target(index, Number(value))); }
		}
		if (action === 'rules') {
			const rules: { label: string; id: Rule }[] = [{ label: '常规章节及序章、番外', id: 'standard' },
				{ label: '同时识别数字开头的标题', id: 'numbered' }, { label: '仅识别明确的章节编号', id: 'strict' }];
			const rule = await vscode.window.showQuickPick(rules, { title: '重新识别章节' });
			if (!rule) { return; }
			const chapters = chaptersFrom(s.candidates, rule.id);
			const yes = await vscode.window.showInformationMessage('识别到 ' + chapters.length + ' 章',
				{ modal: true, detail: chapters.slice(0, 5).map(c => c.title).join('\n') || '保留全文连续阅读' }, '确认');
			if (yes && this.session === s) {
				await this.change(book, { rule: rule.id });
				index.chapters = chapters;
				this.remember(s, { ...s.position, percent: progress(index, s.position.at, s.position.end).percent });
				s.key = randomUUID();
				this.show(s);
			}
		}
	}
}
