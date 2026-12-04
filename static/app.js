// CryptPad on Dopame OS: the app's front end.
//
// Everything runs in the app page itself (no nested frames: the platform does not give
// iframes access to documents), and edits travel to the backend, which stores the
// document and fans it out to the other windows that have it open.

const origin = Math.random().toString(36).slice(2);
const state = { user: null, docs: [], doc: null, view: 'auth', stream: null, saving: 0 };

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const TOKEN_KEY = 'cp_token';
const token = {
    get: () => localStorage.getItem(TOKEN_KEY) || '',
    set: (value) => value ? localStorage.setItem(TOKEN_KEY, value) : localStorage.removeItem(TOKEN_KEY),
};

const api = async (path, options = {}) => {
    const headers = {};
    if (options.body) { headers['content-type'] = 'application/json'; }
    const held = token.get();
    if (held) { headers['x-cp-token'] = held; }
    const res = await fetch(path, {
        credentials: 'same-origin',
        ...options,
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { token.set(''); }
    if (!res.ok) { throw new Error(data.error || `request failed (${res.status})`); }
    return data;
};

const status = (text) => { $('#doc-status').textContent = text; };

const setView = (view) => {
    state.view = view;
    for (const el of $$('.view')) { el.hidden = true; }
    const isDoc = ['pad', 'sheet', 'kanban'].includes(view);
    $('#view-doc').hidden = !isDoc;
    if (view === 'auth') { $('#view-auth').hidden = false; }
    if (view === 'cabinet') { $('#view-cabinet').hidden = false; }
    for (const [name, sel] of [['pad', '#editor-pad'], ['sheet', '#editor-sheet'], ['kanban', '#editor-kanban']]) {
        $(sel).hidden = view !== name;
    }
    $('#nav').hidden = !state.user;
    $('#logout').hidden = !state.user;
    for (const btn of $$('#nav button')) { btn.classList.toggle('active', btn.dataset.view === view); }
    if (!isDoc) { closeDoc(); }
};

// ---------------------------------------------------------------------------
// Accounts

const refreshUser = async () => {
    const { user } = await api('/api/me');
    state.user = user;
    $('#uname').textContent = user ? user.name : '';
    setView(user ? 'cabinet' : 'auth');
    if (user) { await loadDocs(); }
};

const authFailure = (err) => {
    const box = $('#auth-error');
    box.textContent = err.message;
    box.hidden = false;
};

const submitAuth = async (mode) => {
    const form = $('#auth-form');
    const name = form.name.value.trim();
    const password = form.password.value;
    try {
        const result = await api(`/api/${mode}`, { method: 'POST', body: { name, password } });
        token.set(result.token || '');
        form.reset();
        $('#auth-error').hidden = true;
        await refreshUser();
    } catch (err) {
        authFailure(err);
    }
};

// ---------------------------------------------------------------------------
// Cabinet

const loadDocs = async () => {
    const { docs } = await api('/api/docs');
    state.docs = docs;
    const list = $('#doc-list');
    list.textContent = '';
    $('#empty').hidden = docs.length > 0;
    const label = { pad: '富文本', sheet: '表格', kanban: '看板' };
    for (const doc of docs) {
        const li = document.createElement('li');
        li.dataset.id = doc.id;
        const kind = document.createElement('span');
        kind.className = 'kind';
        kind.textContent = label[doc.type] || doc.type;
        const title = document.createElement('span');
        title.textContent = doc.title;
        const when = document.createElement('span');
        when.className = 'when';
        when.textContent = new Date(doc.updatedAt).toLocaleString();
        li.append(kind, title, when);
        li.addEventListener('click', () => openDoc(doc.id));
        list.append(li);
    }
};

const createDoc = async (type) => {
    const titles = { pad: '新富文本文档', sheet: '新电子表格', kanban: '新看板' };
    const { doc } = await api('/api/docs', { method: 'POST', body: { type, title: titles[type] } });
    await loadDocs();
    openDoc(doc.id);
};

// ---------------------------------------------------------------------------
// Documents

const closeDoc = () => {
    if (state.stream) { state.stream.close(); state.stream = null; }
    state.doc = null;
};

const applyRemote = (doc) => {
    if (!state.doc || doc.id !== state.doc.id) { return; }
    state.doc = doc;
    $('#doc-title').value = doc.title;
    if (doc.type === 'pad') {
        if ($('#pad-body').innerHTML !== doc.content.html) { $('#pad-body').innerHTML = doc.content.html || ''; }
    }
    if (doc.type === 'sheet') { renderSheet(); }
    if (doc.type === 'kanban') { renderBoard(); }
};

const openDoc = async (id) => {
    const { doc } = await api(`/api/doc/${id}`);
    closeDoc();
    state.doc = doc;
    $('#doc-title').value = doc.title;
    setView(doc.type);
    if (doc.type === 'pad') { $('#pad-body').innerHTML = doc.content.html || ''; }
    if (doc.type === 'sheet') { renderSheet(); }
    if (doc.type === 'kanban') { renderBoard(); }
    subscribe(id);
    status('');
};

const subscribe = (id) => {
    // EventSource cannot send headers, so the token travels in the query string; the
    // server accepts either form.
    const stream = new EventSource(`/api/events?doc=${id}&t=${encodeURIComponent(token.get())}`);
    stream.addEventListener('doc', (event) => {
        const payload = JSON.parse(event.data);
        if (payload.origin === origin) { return; }
        applyRemote(payload.doc);
        status('已同步');
    });
    state.stream = stream;
};

let saveTimer = null;
const save = (immediate = false) => {
    if (!state.doc) { return; }
    clearTimeout(saveTimer);
    const run = async () => {
        const doc = state.doc;
        state.saving += 1;
        status('保存中…');
        try {
            const body = { title: $('#doc-title').value, content: doc.content, origin };
            const saved = await api(`/api/doc/${doc.id}`, { method: 'POST', body });
            state.doc = saved.doc;
            status('已保存');
            for (const entry of state.docs) {
                if (entry.id === saved.doc.id) { entry.updatedAt = saved.doc.updatedAt; entry.title = saved.doc.title; }
            }
        } catch (err) {
            status('保存失败：' + err.message);
        } finally {
            state.saving -= 1;
        }
    };
    if (immediate) { run(); } else { saveTimer = setTimeout(run, 400); }
};

$('#doc-title').addEventListener('input', () => save());

// ---------------------------------------------------------------------------
// Pad

const padBody = $('#pad-body');
padBody.addEventListener('input', () => {
    if (!state.doc) { return; }
    state.doc.content.html = padBody.innerHTML;
    save();
});

// The runtime this page runs in does not implement execCommand: both
// queryCommandSupported('bold') and execCommand('bold') answer false, so the buttons
// have to do the DOM work themselves. Everything below acts on the current selection
// inside the editor, which is what the person has highlighted when they click.
const selectionRange = () => {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) { return null; }
    const range = sel.getRangeAt(0);
    if (!padBody.contains(range.commonAncestorContainer)) { return null; }
    return range;
};

/** Wrap the selection in `tag`, or unwrap it when it already sits inside one. */
const toggleTag = (tag) => {
    const range = selectionRange();
    if (!range || range.collapsed) { return false; }

    const wrapper = document.createElement(tag);
    const existing = (node) => {
        for (let n = node; n && n !== padBody; n = n.parentNode) {
            if (n.nodeName.toLowerCase() === tag) { return n; }
        }
        return null;
    };

    // if the whole selection is already inside the tag, take it back out
    const outer = existing(range.commonAncestorContainer);
    if (outer) {
        const text = document.createTextNode(outer.textContent);
        outer.parentNode.replaceChild(text, outer);
        const after = document.createRange();
        after.selectNodeContents(text);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(after);
        return true;
    }

    // Surrounding works only for a selection inside one block. A selection that spans
    // blocks is wrapped per block instead, so the formatting stays a run of text rather
    // than one element swallowing the whole editor.
    const blockOf = (node) => {
        for (let n = node; n && n !== padBody; n = n.parentNode) {
            if (/^(DIV|P|LI|UL|OL)$/.test(n.nodeName)) { return n; }
        }
        return padBody;
    };

    const startBlock = blockOf(range.startContainer);
    const endBlock = blockOf(range.endContainer);

    if (startBlock === endBlock) {
        try {
            range.surroundContents(wrapper);
        } catch {
            wrapper.appendChild(range.extractContents());
            range.insertNode(wrapper);
        }
    } else {
        // walk the blocks the selection touches and wrap the part inside each
        const blocks = Array.from(padBody.querySelectorAll('div, p, li'))
            .filter((n) => range.intersectsNode(n) && !n.querySelector('div, p, li'));
        if (!blocks.length) { blocks.push(padBody); }
        for (const block of blocks) {
            const piece = document.createRange();
            piece.selectNodeContents(block);
            if (block === startBlock) { piece.setStart(range.startContainer, range.startOffset); }
            if (block === endBlock) { piece.setEnd(range.endContainer, range.endOffset); }
            if (piece.collapsed) { continue; }
            const bit = document.createElement(tag);
            try {
                piece.surroundContents(bit);
            } catch {
                bit.appendChild(piece.extractContents());
                piece.insertNode(bit);
            }
        }
    }

    const sel = window.getSelection();
    const restored = document.createRange();
    restored.selectNodeContents(wrapper);
    sel.removeAllRanges();
    sel.addRange(restored);
    return true;
};

/**
 * Put the selected blocks into a list, or take them out of one. With nothing selected
 * the caret's block is used, which is what a person expects from a list button.
 */
const toggleList = (tag) => {
    let range = selectionRange();
    if (!range) { return false; }

    const blocks = () => {
        const found = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (['UL', 'OL'].includes(child.tagName)) { found.push(child); continue; }
                if (/^(DIV|P|LI)$/.test(child.tagName) && child.contains(range.commonAncestorContainer)) {
                    walk(child);
                }
            }
            if (!found.length && /^(DIV|P|LI)$/.test(node.tagName) && node !== padBody) { found.push(node); }
        };
        walk(padBody);
        if (found.length) { return found; }
        // nothing structural: treat the caret's block, or the whole editor, as one block
        return [padBody];
    };

    const targets = blocks();
    const alreadyList = targets.length === 1 && ['UL', 'OL'].includes(targets[0].tagName);

    if (alreadyList) {
        const list = targets[0];
        const fragment = document.createDocumentFragment();
        for (const item of Array.from(list.children)) {
            const p = document.createElement('div');
            while (item.firstChild) { p.appendChild(item.firstChild); }
            fragment.appendChild(p);
        }
        list.parentNode.replaceChild(fragment, list);
    } else {
        const list = document.createElement(tag);
        for (const target of targets) {
            const item = document.createElement('li');
            if (target === padBody) {
                while (padBody.firstChild) { item.appendChild(padBody.firstChild); }
            } else {
                while (target.firstChild) { item.appendChild(target.firstChild); }
                target.parentNode.replaceChild(list, target);
            }
            list.appendChild(item);
        }
        if (targets[0] === padBody) { padBody.appendChild(list); }
    }

    const sel = window.getSelection();
    const caret = document.createRange();
    caret.selectNodeContents(padBody);
    caret.collapse(false);
    sel.removeAllRanges();
    sel.addRange(caret);
    return true;
};

const applyFormat = (command) => {
    switch (command) {
        case 'bold': return toggleTag('b');
        case 'italic': return toggleTag('i');
        case 'underline': return toggleTag('u');
        case 'insertUnorderedList': return toggleList('ul');
        case 'insertOrderedList': return toggleList('ol');
        default: return false;
    }
};

for (const btn of $$('.toolbar button')) {
    // mousedown, not click: the selection has to survive the press, and a click would
    // move focus and collapse it first.
    btn.addEventListener('mousedown', (event) => {
        event.preventDefault();
        applyFormat(btn.dataset.cmd);
        padBody.focus();
        if (state.doc) {
            state.doc.content.html = padBody.innerHTML;
            save();
        }
    });
}

// ---------------------------------------------------------------------------
// Sheet

const COLS = 8;
const ROWS = 12;
const colName = (index) => String.fromCharCode(65 + index);

const cellRaw = (row, col) => {
    const rows = state.doc.content.rows || [];
    return (rows[row] && rows[row][col]) || '';
};

const ensureSheetSize = () => {
    const content = state.doc.content;
    content.rows = content.rows || [];
    while (content.rows.length < ROWS) { content.rows.push([]); }
    for (const row of content.rows) {
        while (row.length < COLS) { row.push(''); }
    }
};

// A small spreadsheet evaluator: numbers, cell references, ranges, + - * / ( ), and
// SUM/AVG/MIN/MAX over a range. Anything it cannot parse shows as #error.
const tokenize = (source) => {
    const tokens = [];
    let index = 0;
    while (index < source.length) {
        const ch = source[index];
        if (ch === ' ') { index += 1; continue; }
        if ('+-*/'.includes(ch)) { tokens.push({ type: 'op', op: ch }); index += 1; continue; }
        if (ch === '(') { tokens.push({ type: 'open' }); index += 1; continue; }
        if (ch === ')') { tokens.push({ type: 'close' }); index += 1; continue; }
        const rest = source.slice(index);
        let match = /^(SUM|AVG|MIN|MAX)\(/i.exec(rest);
        if (match) { tokens.push({ type: 'func', name: match[1].toUpperCase() }); index += match[0].length; continue; }
        match = /^([A-Z])(\d{1,3}):([A-Z])(\d{1,3})\b/.exec(rest);
        if (match) {
            tokens.push({
                type: 'range',
                c1: match[1].charCodeAt(0) - 65, r1: Number(match[2]) - 1,
                c2: match[3].charCodeAt(0) - 65, r2: Number(match[4]) - 1,
            });
            index += match[0].length;
            continue;
        }
        match = /^([A-Z])(\d{1,3})/.exec(rest);
        if (match) {
            tokens.push({ type: 'ref', col: match[1].charCodeAt(0) - 65, row: Number(match[2]) - 1 });
            index += match[0].length;
            continue;
        }
        match = /^\d+(\.\d+)?/.exec(rest);
        if (match) { tokens.push({ type: 'num', value: Number(match[0]) }); index += match[0].length; continue; }
        throw new Error('unexpected character ' + ch);
    }
    return tokens;
};

const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

const evaluate = (raw, depth = 0) => {
    if (depth > 24) { return '#depth'; }
    if (typeof raw !== 'string' || !raw.startsWith('=')) { return null; }
    let tokens;
    try {
        tokens = tokenize(raw.slice(1));
    } catch {
        return '#error';
    }
    let index = 0;
    const peek = () => tokens[index];
    const take = () => tokens[index++];

    const parseExpr = () => {
        let left = parseTerm();
        for (;;) {
            const token = peek();
            if (!token || token.type !== 'op' || !'+-'.includes(token.op)) { return left; }
            take();
            const right = parseTerm();
            left = token.op === '+' ? left + right : left - right;
        }
    };

    const parseTerm = () => {
        let left = parseAtom();
        for (;;) {
            const token = peek();
            if (!token || token.type !== 'op' || !'*/'.includes(token.op)) { return left; }
            take();
            const right = parseAtom();
            left = token.op === '*' ? left * right : right === 0 ? Infinity : left / right;
        }
    };

    const rangeValues = (r1, c1, r2, c2) => {
        const values = [];
        for (let row = Math.min(r1, r2); row <= Math.max(r1, r2); row += 1) {
            for (let col = Math.min(c1, c2); col <= Math.max(c1, c2); col += 1) {
                values.push(number(cellValue(row, col, depth + 1)));
            }
        }
        return values;
    };

    const parseAtom = () => {
        const token = take();
        if (!token) { throw new Error('unexpected end'); }
        if (token.type === 'num') { return token.value; }
        if (token.type === 'ref') { return number(cellValue(token.row, token.col, depth + 1)); }
        if (token.type === 'range') { return rangeValues(token.r1, token.c1, token.r2, token.c2); }
        if (token.type === 'open') {
            const value = parseExpr();
            if (!peek() || peek().type !== 'close') { throw new Error('missing )'); }
            take();
            return value;
        }
        if (token.type === 'func') {
            const values = [];
            if (peek() && peek().type === 'range') {
                const range = take();
                values.push(...rangeValues(range.r1, range.c1, range.r2, range.c2));
            } else {
                values.push(parseExpr());
            }
            if (!peek() || peek().type !== 'close') { throw new Error('missing )'); }
            take();
            if (!values.length) { return 0; }
            const sum = values.reduce((a, b) => a + b, 0);
            if (token.name === 'SUM') { return sum; }
            if (token.name === 'AVG') { return sum / values.length; }
            if (token.name === 'MIN') { return Math.min(...values); }
            return Math.max(...values);
        }
        throw new Error('unexpected token');
    };

    try {
        const value = parseExpr();
        if (index !== tokens.length) { return '#error'; }
        if (!Number.isFinite(value)) { return '#error'; }
        return Number(value.toFixed(6));
    } catch {
        return '#error';
    }
};
const cellValue = (row, col, depth = 0) => {
    const raw = cellRaw(row, col);
    if (typeof raw !== 'string' || !raw.startsWith('=')) {
        const num = Number(raw);
        return raw !== '' && Number.isFinite(num) ? num : raw;
    }
    return evaluate(raw, depth);
};

const renderSheet = () => {
    ensureSheetSize();
    const table = $('#sheet-grid');
    table.textContent = '';
    const head = document.createElement('tr');
    head.append(document.createElement('th'));
    for (let col = 0; col < COLS; col += 1) {
        const th = document.createElement('th');
        th.textContent = colName(col);
        head.append(th);
    }
    table.append(head);

    for (let row = 0; row < ROWS; row += 1) {
        const tr = document.createElement('tr');
        const label = document.createElement('th');
        label.textContent = String(row + 1);
        tr.append(label);
        for (let col = 0; col < COLS; col += 1) {
            const td = document.createElement('td');
            const input = document.createElement('input');
            const raw = cellRaw(row, col);
            input.value = raw;
            if (raw.startsWith('=')) { input.classList.add('computed'); }
            input.addEventListener('focus', () => { input.value = cellRaw(row, col); });
            input.addEventListener('input', () => {
                const rows = state.doc.content.rows;
                rows[row][col] = input.value;
                save();
                refreshComputed();
            });
            input.addEventListener('blur', () => { input.value = cellRaw(row, col); refreshComputed(); });
            td.append(input);
            tr.append(td);
        }
        table.append(tr);
    }
    // Formulas are rendered as their text above, which is what you need while editing.
    // Recompute straight away so a reopened sheet shows the totals, not the formulas.
    refreshComputed();
};

let refreshTimer = null;
function refreshComputed() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        // The timer outlives a document switch, so the grid may be gone or a different
        // one by the time it fires. Nothing to recompute then.
        if (state.doc?.type !== 'sheet') { return; }
        const inputs = $$('#sheet-grid input');
        if (inputs.length < ROWS * COLS) { return; }
        let index = 0;
        for (let row = 0; row < ROWS; row += 1) {
            for (let col = 0; col < COLS; col += 1) {
                const input = inputs[index];
                index += 1;
                const raw = cellRaw(row, col);
                if (!raw.startsWith('=')) { continue; }
                const value = evaluate(raw);
                input.classList.add('computed');
                input.value = typeof value === 'number' ? String(value) : value;
            }
        }
    }, 120);
}

// ---------------------------------------------------------------------------
// Kanban

const renderBoard = () => {
    const board = $('#board');
    board.textContent = '';
    const columns = state.doc.content.columns || [];
    for (const column of columns) {
        const el = document.createElement('div');
        el.className = 'column';
        el.dataset.id = column.id;

        const title = document.createElement('h3');
        const input = document.createElement('input');
        input.value = column.title;
        input.addEventListener('input', () => { column.title = input.value; save(); });
        title.append(input);
        el.append(title);

        for (const card of column.cards) {
            el.append(cardElement(column, card));
        }

        const add = document.createElement('button');
        add.className = 'column-add';
        add.textContent = '+ 卡片';
        add.addEventListener('click', () => {
            column.cards.push({ id: Math.random().toString(36).slice(2, 10), text: '新卡片' });
            save();
            renderBoard();
        });
        el.append(add);

        el.addEventListener('dragover', (event) => { event.preventDefault(); el.classList.add('drag-over'); });
        el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
        el.addEventListener('drop', (event) => {
            event.preventDefault();
            el.classList.remove('drag-over');
            const cardId = event.dataTransfer.getData('text/plain');
            if (cardId) { moveCard(cardId, column.id); }
        });

        board.append(el);
    }
};

const cardElement = (column, card) => {
    const el = document.createElement('div');
    el.className = 'card';
    el.draggable = true;
    el.dataset.id = card.id;
    const input = document.createElement('input');
    input.value = card.text;
    input.addEventListener('input', () => { card.text = input.value; save(); });
    el.append(input);
    el.addEventListener('dragstart', (event) => {
        event.dataTransfer.setData('text/plain', card.id);
        event.dataTransfer.effectAllowed = 'move';
        el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => el.classList.remove('dragging'));
    void column;
    return el;
};

const moveCard = (cardId, toColumn) => {
    const columns = state.doc.content.columns;
    let found = null;
    for (const column of columns) {
        const index = column.cards.findIndex((card) => card.id === cardId);
        if (index >= 0) {
            found = column.cards.splice(index, 1)[0];
            break;
        }
    }
    if (!found) { return; }
    const target = columns.find((column) => column.id === toColumn);
    if (!target) { return; }
    target.cards.push(found);
    save(true);
    renderBoard();
    status('已保存');
};

$('#add-column').addEventListener('click', () => {
    if (!state.doc) { return; }
    state.doc.content.columns.push({ id: Math.random().toString(36).slice(2, 10), title: '新列', cards: [] });
    save(true);
    renderBoard();
});

// ---------------------------------------------------------------------------
// Wiring

$('#auth-form').addEventListener('submit', (event) => {
    event.preventDefault();
    submitAuth('login');
});
$('#register').addEventListener('click', () => submitAuth('register'));
$('#logout').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' });
    token.set('');
    closeDoc();
    state.docs = [];
    await refreshUser();
});
for (const btn of $$('#nav button')) {
    btn.addEventListener('click', () => {
        if (btn.dataset.view === 'cabinet') { setView('cabinet'); loadDocs(); return; }
        const last = state.docs.find((doc) => doc.type === btn.dataset.view);
        if (last) { openDoc(last.id); } else { createDoc(btn.dataset.view); }
    });
}
for (const btn of $$('[data-new]')) {
    btn.addEventListener('click', () => createDoc(btn.dataset.new));
}

window.addEventListener('beforeunload', () => { if (state.doc) { save(true); } });

setView('auth');
refreshUser().catch(() => setView('auth'));