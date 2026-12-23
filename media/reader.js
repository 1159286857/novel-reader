'use strict';

const api = acquireVsCodeApi();
const main = document.querySelector('main');
const notice = document.querySelector('#notice');
let page;
let reader;
let shelfTop = 0;
let noticeTimer;
let menu;

function send(type, data = {}) {
	api.postMessage({ type, key: reader?.key, ...data });
}

function element(tag, text, style) {
	const node = document.createElement(tag);
	if (text !== undefined) { node.textContent = text; }
	if (style) { node.className = style; }
	return node;
}

function button(text, onClick, style) {
	const node = element('button', text, style);
	node.addEventListener('click', onClick);
	return node;
}

function closeMenu() {
	menu?.remove();
	menu = undefined;
}

function reset(next) {
	closeMenu();
	if (page === 'shelf') { shelfTop = main.scrollTop; }
	page = next;
	reader = undefined;
	main.className = next;
	main.replaceChildren();
	main.scrollTop = 0;
	main.tabIndex = next === 'reading' ? 0 : -1;
	notice.hidden = true;
}

function showMenu(book, x, y) {
	closeMenu();
	menu = element('div', undefined, 'menu');
	for (const [action, label] of [['details', '查看路径'], ['reload', '重新加载'], ['relocate', '重新定位'], ['remove', '从书架移除']]) {
		menu.append(button(label, () => {
			closeMenu();
			send('manage', { id: book.id, action });
		}));
	}
	document.body.append(menu);
	menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth)) + 'px';
	menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight)) + 'px';
	menu.firstChild.focus();
}

function shelf(m) {
	reset('shelf');
	const recent = m.books.find(b => b.opened);
	const open = b => send('open', { id: b.id });
	if (recent) {
		const resume = button('继续阅读', () => open(recent), 'resume');
		resume.append(element('span', recent.name, 'muted truncate'));
		resume.title = recent.name;
		main.append(resume);
	}
	const add = button(m.importing ? '正在导入…' : '＋ 导入图书', () => send('import'), 'import');
	add.disabled = m.importing;
	main.append(add);
	if (m.report) {
		const result = element(m.report.errors.length ? 'details' : 'div', undefined, 'report');
		result.append(element(m.report.errors.length ? 'summary' : 'span', m.report.text));
		for (const text of m.report.errors) { result.append(element('div', text)); }
		main.append(result);
	}
	const list = element('section');
	const toggle = button('我的书架', () => {
		list.hidden = !list.hidden;
		toggle.setAttribute('aria-expanded', String(!list.hidden));
		send('expand', { expanded: !list.hidden });
	}, 'toggle');
	toggle.append(element('span', String(m.books.length), 'muted'));
	toggle.setAttribute('aria-expanded', String(m.expanded));
	list.hidden = !m.expanded;
	main.append(toggle, list);
	if (!m.books.length) {
		list.append(element('p', '请选择本机的 TXT 文件。添加到书架后，原文件仍保留在原处。', 'empty muted'));
	}
	let selected;
	for (const b of m.books) {
		const row = element('div', undefined, 'row');
		const status = b.missing ? '文件失效' : !b.opened ? '未读' : b.percent === undefined ? '在读' : b.percent + '%';
		const entry = button('', () => open(b), 'book');
		entry.append(element('span', b.name, 'truncate'), element('span', status, 'status muted'));
		entry.title = b.name + ' · ' + status;
		const more = button('…', e => {
			const rect = e.currentTarget.getBoundingClientRect();
			showMenu(b, rect.left, rect.bottom);
		}, 'more');
		more.setAttribute('aria-label', b.name + '的更多操作');
		row.append(entry, more);
		row.oncontextmenu = e => {
			e.preventDefault();
			showMenu(b, e.clientX, e.clientY);
		};
		if (b.id === m.selected) {
			row.classList.add('selected');
			selected = row;
		}
		list.append(row);
	}
	main.scrollTop = shelfTop;
	selected?.scrollIntoView({ block: 'nearest' });
}

function toc(m) {
	reset('toc');
	let active;
	m.chapters.forEach((name, i) => {
		const entry = button('', () => send('chapter', { key: m.key, i }));
		entry.append(element('span', name, 'truncate'));
		entry.title = name;
		if (i === m.current) {
			entry.append(element('small', '当前'));
			entry.setAttribute('aria-current', 'true');
			active = entry;
		}
		main.append(entry);
	});
	active?.scrollIntoView({ block: 'center' });
}

// 用可见字符的原文偏移恢复位置，避免按滚动条比例恢复
function rectAt(line, index) {
	const text = line.firstChild;
	const range = document.createRange();
	range.setStart(text, Math.max(0, Math.min(text.length - 1, index)));
	range.setEnd(text, range.startOffset + 1);
	return range.getBoundingClientRect();
}

function firstVisible(nodes) {
	let lo = 0, hi = nodes.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (nodes[mid].getBoundingClientRect().bottom <= 0) { lo = mid + 1; } else { hi = mid; }
	}
	return nodes[lo];
}

function anchor() {
	const block = firstVisible(main.children);
	const line = block && firstVisible(block.children);
	if (!line) { return; }
	let lo = 0, hi = line.firstChild.length - 1;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (rectAt(line, mid).bottom <= 0) { lo = mid + 1; } else { hi = mid; }
	}
	const end = reader.complete && reader.last === reader.count - 1 &&
		main.scrollTop + main.clientHeight >= main.scrollHeight - 1;
	return { at: Number(line.dataset.at) + lo, offset: rectAt(line, lo).top, end };
}

function align(position) {
	if (position.end) {
		main.scrollTop = main.scrollHeight;
	} else {
		let block = main.lastElementChild;
		while (block?.previousElementSibling && Number(block.dataset.at) > position.at) {
			block = block.previousElementSibling;
		}
		let line = block?.lastElementChild;
		while (line?.previousElementSibling && Number(line.dataset.at) > position.at) {
			line = line.previousElementSibling;
		}
		if (line) {
			main.scrollTop += rectAt(line, position.at - Number(line.dataset.at)).top - position.offset;
		}
	}
	reader.top = main.scrollTop;
}

function request(n) {
	if (n < 0 || n >= reader.count || reader.pending.has(n)) { return; }
	reader.pending.add(n);
	send('chunk', { n });
}

function prefetch() {
	if (!reader?.loaded) { return; }
	const margin = Math.max(1000, 2 * main.clientHeight);
	if (main.scrollTop < margin) { request(reader.first - 1); }
	if (main.scrollHeight - main.clientHeight - main.scrollTop < margin) { request(reader.last + 1); }
}

function chunk(m) {
	if (reader?.key !== m.key || !reader.pending.delete(m.n)) { return; }
	const section = element('article');
	section.dataset.at = m.at;
	const headings = new Set(m.headings);
	for (const part of m.text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
		if (!part[0]) { continue; }
		const at = m.at + part.index;
		const title = headings.has(at);
		const line = element(title ? 'h2' : 'p', part[1] || '\u200b');
		if (!title && !/^\s/.test(part[1]) && (part.index || !m.continued)) { line.className = 'indent'; }
		line.dataset.at = at;
		section.append(line);
	}
	const before = reader.loaded && m.n < reader.first;
	const previous = reader.loaded ? anchor() : undefined;
	if (before) {
		main.prepend(section);
		reader.first = m.n;
	} else {
		main.append(section);
		reader.last = m.n;
	}
	// 上下文仅保留视口附近的文本块
	if (main.childElementCount > 5) {
		if (before && main.lastElementChild.getBoundingClientRect().top > innerHeight) {
			main.lastElementChild.remove();
			reader.last--;
		} else if (!before && main.firstElementChild.getBoundingClientRect().bottom < 0) {
			main.firstElementChild.remove();
			reader.first++;
		}
	}
	reader.loaded = true;
	align(previous ?? reader.position);
	reader.position = anchor() ?? reader.position;
	prefetch();
}

main.addEventListener('scroll', () => {
	if (!reader?.loaded || reader.top === main.scrollTop || !main.clientHeight) { return; }
	reader.top = main.scrollTop;
	const position = anchor();
	if (position) {
		reader.position = position;
		send('position', { ...position, time: Date.now() });
	}
	prefetch();
});

function reflow() {
	if (!reader?.loaded || !main.clientHeight) { return; }
	align(reader.position);
	prefetch();
}

window.addEventListener('resize', reflow);
document.addEventListener('pointerdown', e => {
	if (menu && !menu.contains(e.target)) { closeMenu(); }
});
document.addEventListener('keydown', e => {
	if (e.key !== 'Escape') { return; }
	if (menu) { closeMenu(); }
	else if (page === 'reading') { send('focus'); }
});
window.addEventListener('message', ({ data: m }) => {
	switch (m.type) {
		case 'settings':
			main.style.setProperty('--size', m.size + 'px');
			main.style.setProperty('--height', m.height);
			reflow();
			break;
		case 'shelf': shelf(m); break;
		case 'busy':
		case 'idle': {
			const add = main.querySelector('.import');
			if (add) {
				add.disabled = m.type === 'busy';
				add.textContent = add.disabled ? '正在导入…' : '＋ 导入图书';
			}
			break;
		}
		case 'loading':
			reset('loading');
			main.append(element('span', '正在读取…', 'muted'), button('返回书架', () => send('home')));
			break;
		case 'reading':
			reset('reading');
			reader = { ...m, first: m.block, last: m.block, pending: new Set(), loaded: false };
			request(m.block);
			break;
		case 'extend':
			if (reader?.key === m.key) {
				reader.count = m.count;
				reader.complete = m.complete;
				prefetch();
			}
			break;
		case 'chunk': chunk(m); break;
		case 'toc': toc(m); break;
		case 'notice':
			clearTimeout(noticeTimer);
			notice.textContent = m.text;
			notice.hidden = false;
			noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
			break;
	}
});
send('ready');
