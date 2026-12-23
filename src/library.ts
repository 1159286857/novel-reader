import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, basename, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Encoding, Rule } from './text';

export interface Position {
	at: number;
	offset: number;
	end: boolean;
	time: number;
	percent?: number;
}

export interface Book {
	id: string;
	path: string;
	version: number;
	openedAt?: number;
	encoding?: Encoding;
	rule: Rule;
	position?: Position;
}

export function recent(book: Book) {
	return Math.max(book.openedAt ?? 0, book.position?.time ?? 0);
}

export function title(book: Book) {
	return basename(book.path).replace(/\.txt$/i, '');
}

export function add(books: Book[], path: string) {
	const key = normalize(path).toLowerCase();
	const existing = books.find(b => normalize(b.path).toLowerCase() === key);
	if (existing) { return { book: existing, added: false }; }
	const book: Book = { id: randomUUID(), path, version: 0, rule: 'standard' };
	books.push(book);
	return { book, added: true };
}

export class Library {
	private readonly path: string;
	constructor(readonly root: string) {
		this.path = join(root, 'library.json');
	}

	async read(): Promise<Book[]> {
		try {
			const books = JSON.parse(await readFile(this.path, 'utf8'));
			if (!Array.isArray(books)) { throw Error('书架记录无效'); }
			return books;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
			throw error;
		}
	}

	// 多窗口共用一个短时写锁，在锁内重新读取最新记录并原子替换
	async update<T>(change: (books: Book[]) => T): Promise<T> {
		await mkdir(this.root, { recursive: true });
		const lock = this.path + '.lock';
		for (let attempt = 0; ; attempt++) {
			try {
				await writeFile(lock, String(process.pid), { flag: 'wx' });
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 100) { throw error; }
				const owner = Number(await readFile(lock, 'utf8').catch(() => ''));
				if (owner > 0) {
					try { process.kill(owner, 0); } catch (e) {
						if ((e as NodeJS.ErrnoException).code === 'ESRCH') {
							await unlink(lock).catch(() => undefined);
						}
					}
				}
				await delay(20);
			}
		}
		try {
			const books = await this.read();
			const result = change(books);
			await writeFile(this.path + '.tmp', JSON.stringify(books));
			await rename(this.path + '.tmp', this.path);
			return result;
		} finally { await unlink(lock); }
	}

	async markOpened(book: Book, time: number) {
		return this.update(books => {
			const entry = books.find(b => b.id === book.id);
			if (entry && (entry.openedAt ?? 0) < time) {
				entry.openedAt = time;
			}
		});
	}

	async save(book: Book, position: Position) {
		const version = book.version;
		const latest = await this.update(books => {
			const stored = books.find(b => b.id === book.id);
			if (!stored || stored.path !== book.path || stored.encoding !== book.encoding) { return; }
			const previous = stored.position;
			if (previous && (previous.time > position.time ||
				(stored.version !== version && previous.time === position.time))) { return; }
			stored.position = position;
			return ++stored.version;
		});
		if (latest !== undefined) { book.version = latest; }
	}
}
