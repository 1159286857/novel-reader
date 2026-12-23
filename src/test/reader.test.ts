import * as assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build, byteOffset, chaptersFrom, detect, heading, inspect, progress, readBlock, target } from '../text';
import { add, Library, recent } from '../library';

suite('TXT 和书架', () => {
	let root: string;
	setup(async () => { root = await mkdtemp(join(__dirname, 'reader-')); });
	teardown(async () => { await rm(root, { recursive: true, force: true }); });

	test('中文、全角、英文、番外和正文引用', () => {
		for (const text of ['第一千零一章', '第 1 章', '第１２章', '第一卷 第一章', '正文 第一章', '【第一章】', '番外一', 'CHAPTER 12']) {
			assert.ok(heading(text, 'standard'), text);
		}
		assert.ok(!heading('他翻到第三章，忽然停了下来。', 'standard'));
		assert.ok(!heading('卷一', 'standard'));
		assert.ok(heading('001 初入江湖', 'numbered'));
		assert.ok(!heading('001 初入江湖', 'strict'));
	});

	test('保留重名章节，排除重复的书首目录', () => {
		const list = [0, 6, 12, 100, 300].map((at, i) => ({ at, title: i % 2 ? '第二章' : '第一章' }));
		assert.deepEqual(chaptersFrom(list, 'standard'), list.slice(2));
	});

	test('分章和无章节进度、跳转边界', () => {
		const chapters = Array.from({ length: 40 }, (_, i) => ({ title: String(i), at: i * 100 + 10 }));
		const index = { encoding: 'utf-8' as const, length: 4100, blocks: [], chapters };
		assert.equal(progress(index, 1250, false).percent, 30);
		assert.equal(target(index, 50), 2010);
		assert.equal(target(index, 0), 0);
		assert.equal(target(index, 100), 4100);
		assert.equal(progress(index, 4050, true).percent, 100);
		assert.equal(target({ ...index, chapters: [] }, 50), 2050);
		assert.equal(progress({ ...index, chapters: [] }, 2050, false).percent, 50);
	});

	test('空白文件拒绝导入', async () => {
		const path = join(root, 'empty.txt');
		await writeFile(path, '\uFEFF \n　\t');
		await assert.rejects(inspect(path));
	});

	const sample = '说明\r\n第一章 开端\n' + '中文😀'.repeat(24000) + '\r\n第二章 结尾\n尾声';
	for (const [encoding, data, original] of [
		['utf-8', Buffer.from(sample), sample],
		['utf-8', Buffer.from('\uFEFF' + sample), sample],
		['utf-16le', Buffer.from('\uFEFF' + sample, 'utf16le'), sample],
		['utf-16be', Buffer.from('\uFEFF' + sample, 'utf16le').swap16(), sample],
		['gb18030', Buffer.from('d6d0cec4'.repeat(30000), 'hex'), '中文'.repeat(30000)]
	] as const) {
		test(encoding + ' 分块往返 ' + data.length, async () => {
			const path = join(root, 'book.txt');
			await writeFile(path, data);
			const file = await open(path, 'r');
			try {
				assert.equal(await detect(file, data.length), encoding);
				const offset = byteOffset(data, encoding, 8);
				assert.equal(new TextDecoder(encoding).decode(data.subarray(0, offset)), original.slice(0, 8));
				const controller = new AbortController();
				const index = await build(file, data.length, encoding, 'standard', controller.signal);
				const parts = await Promise.all(index.blocks.map((_, i) => readBlock(file, index, i)));
				assert.equal(parts.join(''), original);
				if (original === sample) { assert.equal(index.chapters[1].at, sample.indexOf('第二章')); }
				controller.abort();
				await assert.rejects(build(file, data.length, encoding, 'standard', controller.signal));
			} finally { await file.close(); }
		});
	}

	test('重新打开旧书只更新最近阅读时间', async () => {
		const library = new Library(root);
		const { book } = await library.update(list => add(list, 'D:/书.txt'));
		const position = { at: 29, time: 1, end: false, offset: 0 };
		await library.save(book, position);
		await library.markOpened(book, 3);
		const [stored] = await library.read();
		assert.equal(recent(stored), 3);
		assert.deepEqual(stored.position, position);
	});

	test('并发新增去重、过期写入、主动回读及移除', async () => {
		const a = new Library(root), b = new Library(root);
		const [first] = await Promise.all([a.update(list => add(list, 'D:/a/书.txt')),
			b.update(list => add(list, 'E:/b/书.txt'))]);
		assert.equal((await a.update(list => add(list, 'd:/a/书.txt'))).added, false);
		assert.equal((await a.read()).length, 2);
		const old = { ...first.book };
		const position = { at: 250, offset: 0, time: 2, end: false };
		await b.save(first.book, position);
		await a.save(old, { ...position, time: 1, at: 200 });
		assert.equal((await a.read()).find(item => item.id === old.id)?.position?.at, 250);
		await a.save(old, { ...position, time: 3, at: 180 });
		assert.equal((await b.read()).find(item => item.id === old.id)?.position?.at, 180);
		await b.update(list => list.splice(list.findIndex(item => item.id === old.id), 1));
		await a.save(old, { ...position, time: 4 });
		assert.equal((await b.read()).length, 1);
	});
});
