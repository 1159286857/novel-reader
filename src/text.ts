import { open, type FileHandle } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';

export const encodings = ['utf-8', 'gb18030', 'utf-16le', 'utf-16be'] as const;
export type Encoding = typeof encodings[number];
export type Rule = 'standard' | 'numbered' | 'strict';
export interface Chapter { at: number; title: string }
export interface Block { byte: number; size: number; at: number; continued: boolean }
export interface Index {
	encoding: Encoding;
	blocks: Block[];
	chapters: Chapter[];
	length: number;
}

const number = '[0-9零〇一二三四五六七八九十百千万两]+';
const prefix = new RegExp('^(?:正文\\s*)?(?:第\\s*' + number + '\\s*卷\\s*)?第\\s*' + number + '\\s*[章节回]');

export function heading(line: string, rule: Rule): boolean {
	if (line.length > 100) { return false; }
	const title = line.normalize('NFKC').trim().replace(/^[【[(]\s*/, '');
	if (!title || title.length > 64 || /[。！？；]$/.test(title)) { return false; }
	if (prefix.test(title) || /^chapter\s+\d+\b/i.test(title)) { return true; }
	if (rule === 'strict') { return false; }
	return /^(?:序章?|引子|楔子|尾声|番外[一二三四五六七八九十\d]*|后记|完本感言)(?:$|[\s:】\])·-])/.test(title)
		|| (rule === 'numbered' && /^\d{1,6}\s+\S/.test(title));
}

// 仅排除书首密集排列并在正文中按顺序重现的目录
export function chaptersFrom(candidates: Chapter[], rule: Rule) {
	const entries = candidates.filter(c => heading(c.title, rule));
	if (entries.length < 4) { return entries; }
	const first = entries[0];
	const repeat = entries.findIndex((c, i) => i >= 2 && c.title === first.title);
	if (first.at < 1024 && repeat >= 2 && repeat * 2 <= entries.length &&
		entries.slice(0, repeat).every((c, i) => entries[i + 1].at - c.at <= c.title.length + 12 &&
			entries[i + repeat].title === c.title)) {
		return entries.slice(repeat);
	}
	return entries;
}

export function locate(items: { at: number }[], at: number) {
	let low = 0, high = items.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (items[mid].at <= at) { low = mid + 1; } else { high = mid; }
	}
	return low - 1;
}

export function progress(index: Index, at: number, end: boolean) {
	const count = index.chapters.length;
	const current = locate(index.chapters, at);
	const percent = count ? Math.max(0, current) * 100 / count : at * 100 / Math.max(1, index.length);
	return { current, percent: end ? 100 : Math.min(99, Math.floor(percent)) };
}

export function target(index: Index, percent: number) {
	if (percent === 0 || percent === 100) { return percent ? index.length : 0; }
	const chapters = index.chapters;
	return chapters.length ? chapters[Math.floor(chapters.length * percent / 100)].at
		: Math.floor(index.length * percent / 100);
}

export async function detect(file: FileHandle, size: number, signal?: AbortSignal): Promise<Encoding> {
	const buf = Buffer.alloc(128 * 1024);
	let pos = 0;
	while (pos < size) {
		signal?.throwIfAborted();
		const { bytesRead } = await file.read(buf, 0, Math.min(size - pos, buf.length), pos);
		if (!bytesRead) { throw Error('文件读取中断'); }
		if (!pos) {
			if (buf[0] === 255 && buf[1] === 254) { return 'utf-16le'; }
			if (buf[0] === 254 && buf[1] === 255) { return 'utf-16be'; }
			if (buf[0] === 239 && buf[1] === 187 && buf[2] === 191) { return 'utf-8'; }
		}
		let end = bytesRead;
		if (pos + end < size && end > 4) {
			end--;
			while (end > bytesRead - 4 && (buf[end] & 192) === 128) { end--; }
		}
		if (!isUtf8(buf.subarray(0, end))) { return 'gb18030'; }
		pos += end;
	}
	return 'utf-8';
}

export function decode(data: Buffer, encoding: Encoding, first = true) {
	return new TextDecoder(encoding, { ignoreBOM: !first }).decode(data);
}

// 切换编码时通过源文件字节位置找回原段落
export function byteOffset(data: Buffer, encoding: Encoding, chars: number) {
	let low = 0, high = data.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		const length = new TextDecoder(encoding).decode(data.subarray(0, mid), { stream: true }).length;
		if (length < chars) { low = mid + 1; } else { high = mid; }
	}
	return low;
}

export async function inspect(path: string, encoding?: Encoding) {
	const file = await open(path, 'r');
	try {
		const stat = await file.stat();
		const size = stat.size;
		if (!stat.isFile() || !size) { throw Error('文件为空或不是普通文件'); }
		const codec = encoding ?? await detect(file, size);
		const buf = Buffer.alloc(32768);
		for (let pos = 0; pos < size;) {
			const { bytesRead } = await file.read(buf, 0, Math.min(size - pos, buf.length), pos);
			if (!bytesRead) { break; }
			const text = decode(buf.subarray(0, bytesRead), codec, !pos);
			if (text.trim()) { return { encoding: codec, preview: text.trimStart().slice(0, 160) }; }
			pos += bytesRead;
		}
		throw Error('文件没有可读文字');
	} finally { await file.close(); }
}

// 优先按换行切块，超长行按完整字符切分
function boundary(buf: Buffer, encoding: Encoding) {
	const limit = 16384;
	if (buf.length <= limit) { return buf.length; }
	const wide = encoding.startsWith('utf-16');
	const unit = (i: number) => encoding === 'utf-16be' ? buf.readUInt16BE(i) : buf.readUInt16LE(i);
	for (let i = limit - (wide ? 2 : 1); i >= limit / 2; i -= wide ? 2 : 1) {
		if ((wide ? unit(i) : buf[i]) === 10) { return i + (wide ? 2 : 1); }
	}
	let end = limit;
	if (wide) {
		if ((unit(end - 2) & 0xfc00) === 0xd800 || unit(end - 2) === 13) { end -= 2; }
	} else {
		if (encoding === 'utf-8') {
			while (end > limit - 4 && (buf[end] & 192) === 128) { end--; }
		} else {
			let i = 0;
			while (i < limit) {
				end = i;
				const digit = buf[i + 1] >= 48 && buf[i + 1] <= 57;
				i += buf[i] >= 129 && buf[i] <= 254 ? (digit ? 4 : 2) : 1;
			}
		}
		if (buf[end - 1] === 13) { end--; }
	}
	return end;
}

export async function readBlock(file: FileHandle, index: Index, n: number) {
	const block = index.blocks[n];
	const data = Buffer.alloc(block.size);
	const { bytesRead } = await file.read(data, 0, block.size, block.byte);
	if (bytesRead !== block.size) { throw Error('文件读取中断'); }
	return decode(data, index.encoding, n === 0);
}

export async function build(file: FileHandle, size: number, encoding: Encoding, rule: Rule,
	signal: AbortSignal, partial?: (index: Index) => void) {
	const index: Index = { encoding, length: 0, blocks: [], chapters: [] };
	const buf = Buffer.alloc(32768);
	const candidates: Chapter[] = [];
	let continued = false;
	let lastReport = 0;
	for (let byte = 0; byte < size;) {
		signal.throwIfAborted();
		const { bytesRead } = await file.read(buf, 0, Math.min(buf.length, size - byte), byte);
		if (!bytesRead) { throw Error('文件读取中断'); }
		const length = boundary(buf.subarray(0, bytesRead), encoding);
		const text = decode(buf.subarray(0, length), encoding, !byte);
		index.blocks.push({ byte, size: length, at: index.length, continued });
		// 记录候选标题，预览不同规则时无需再次读取全书
		for (const match of text.matchAll(/[^\r\n]+/g)) {
			if ((!match.index && continued) || match[0].length > 100) { continue; }
			if (match.index + match[0].length === text.length && byte + length < size) { continue; }
			const title = match[0].trim();
			if (heading(title, 'numbered')) {
				const chapter = { at: index.length + match.index, title };
				candidates.push(chapter);
				if (heading(title, rule)) { index.chapters.push(chapter); }
			}
		}
		byte += length;
		continued = !/[\r\n]$/.test(text);
		index.length += text.length;
		if (Date.now() - lastReport >= 120 && byte < size) {
			lastReport = Date.now();
			partial?.(index);
		}
	}
	if (!index.length) { throw Error('文件为空'); }
	return { ...index, chapters: chaptersFrom(candidates, rule), candidates };
}
