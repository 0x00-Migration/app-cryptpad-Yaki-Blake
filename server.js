// CryptPad on Dopame OS: collaborative documents served by the app's own backend.
//
// The acde platform runs this file as the app backend (bun when present, otherwise
// node >= 22). `listen()` is redirected to a unix socket by the platform preload, so the
// page reaches everything here through same-origin fetches.
//
// Everything the app stores lives under ACDE_APP_DATA so it survives restarts and rolls
// back with the app's data directory.

import { createServer } from 'node:http';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = process.env.ACDE_APP_DATA || join(process.cwd(), 'data');
const DOCS_DIR = join(DATA_DIR, 'docs');
const USERS_FILE = join(DATA_DIR, 'users.json');
const SESSIONS_FILE = join(DATA_DIR, 'sessions.json');
const PORT = Number(process.env.PORT || 3000);

const TYPES = new Set(['pad', 'sheet', 'kanban', 'drive']);

mkdirSync(DOCS_DIR, { recursive: true, mode: 0o700 });

const readJson = (path, fallback) => {
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return fallback;
    }
};
const writeJson = (path, value) => {
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
};

let users = readJson(USERS_FILE, {});
let sessions = readJson(SESSIONS_FILE, {});

const saveUsers = () => writeJson(USERS_FILE, users);
const saveSessions = () => writeJson(SESSIONS_FILE, sessions);

const hash = (password, salt) => scryptSync(password, salt, 32).toString('hex');
const newId = (bytes = 16) => randomBytes(bytes).toString('hex');

const publicUser = (name) => ({ name });

const getUser = (name) => users[name];

const sessionUser = (req) => {
    // The page keeps its token in localStorage and sends it back as a header: the
    // platform's page runtime does not persist Set-Cookie from the app's own backend.
    // EventSource cannot set headers, so `?t=` is accepted for the event stream.
    const header = req.headers.authorization || '';
    const bearer = /^Bearer\s+(.+)$/i.exec(header);
    let token = bearer ? bearer[1] : req.headers['x-cp-token'];
    if (!token) {
        try {
            token = new URL(req.url, 'http://acde.local').searchParams.get('t');
        } catch {
            token = null;
        }
    }
    if (!token) { return null; }
    const entry = sessions[token];
    if (!entry) { return null; }
    if (!getUser(entry.user)) { return null; }
    return entry.user;
};

const send = (res, status, body, headers = {}) => {
    const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
        'content-type': headers['content-type'] || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...headers,
    });
    res.end(payload);
};

const readBody = (req, limit = 4 * 1024 * 1024) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
            reject(new Error('payload too large'));
            req.destroy();
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', () => {
        if (!chunks.length) { return void resolve({}); }
        try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
            reject(err);
        }
    });
    req.on('error', reject);
});

// ---------------------------------------------------------------------------
// Documents

const docPath = (id) => join(DOCS_DIR, `${id}.json`);

const loadDoc = (id) => {
    if (!/^[a-z0-9]{16,32}$/.test(id)) { return null; }
    return readJson(docPath(id), null);
};

const saveDoc = (doc) => {
    doc.updatedAt = Date.now();
    writeJson(docPath(doc.id), doc);
    return doc;
};

const listDocs = (user) => {
    const out = [];
    for (const name of readdirSync(DOCS_DIR)) {
        if (!name.endsWith('.json')) { continue; }
        const doc = readJson(join(DOCS_DIR, name), null);
        if (!doc || doc.owner !== user) { continue; }
        out.push({ id: doc.id, type: doc.type, title: doc.title, updatedAt: doc.updatedAt });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
};

// ---------------------------------------------------------------------------
// Live updates (server-sent events)
//
// Editing happens in the page, so the server only has to fan a saved document out to
// the other windows that have it open. Each connection is one document subscription.

const streams = new Map(); // docId -> Set<res>

const subscribe = (docId, res) => {
    if (!streams.has(docId)) { streams.set(docId, new Set()); }
    streams.get(docId).add(res);
    res.on('close', () => {
        const set = streams.get(docId);
        if (!set) { return; }
        set.delete(res);
        if (!set.size) { streams.delete(docId); }
    });
};

const broadcast = (docId, origin, doc) => {
    const set = streams.get(docId);
    if (!set) { return; }
    const frame = `event: doc\ndata: ${JSON.stringify({ origin, doc })}\n\n`;
    for (const res of set) {
        try {
            res.write(frame);
        } catch {
            set.delete(res);
        }
    }
};

// ---------------------------------------------------------------------------
// Routing

const withUser = (req, res, handler) => {
    const user = sessionUser(req);
    if (!user) { return void send(res, 401, { error: 'not signed in' }); }
    handler(user);
};

const routes = async (req, res) => {
    const url = new URL(req.url, 'http://acde.local');
    const path = url.pathname;

    // Everything outside /api/ is a static page; the other request listener serves those.
    if (!path.startsWith('/api/')) { return; }

    if (path === '/api/health') {
        return void send(res, 200, { ok: true, phase: 'ready' });
    }

    if (path === '/api/me' && req.method === 'GET') {
        const user = sessionUser(req);
        return void send(res, 200, user ? { user: publicUser(user) } : { user: null });
    }

    if (path === '/api/register' && req.method === 'POST') {
        const { name, password } = await readBody(req);
        if (typeof name !== 'string' || typeof password !== 'string') {
            return void send(res, 400, { error: 'name and password are required' });
        }
        const user = name.trim().toLowerCase();
        if (user.length < 3 || user.length > 32) {
            return void send(res, 400, { error: 'user name must be 3-32 characters' });
        }
        if (password.length < 6) {
            return void send(res, 400, { error: 'password must be at least 6 characters' });
        }
        if (users[user]) { return void send(res, 409, { error: 'this user name is taken' }); }
        const salt = newId(16);
        users[user] = { salt, password: hash(password, salt), createdAt: Date.now() };
        saveUsers();
        const token = newId(24);
        sessions[token] = { user, createdAt: Date.now() };
        saveSessions();
        return void send(res, 200, { user: publicUser(user), token });
    }

    if (path === '/api/login' && req.method === 'POST') {
        const { name, password } = await readBody(req);
        const user = typeof name === 'string' ? name.trim().toLowerCase() : '';
        const record = users[user];
        if (!record || typeof password !== 'string') {
            return void send(res, 401, { error: 'wrong user name or password' });
        }
        const expected = Buffer.from(record.password, 'hex');
        const actual = Buffer.from(hash(password, record.salt), 'hex');
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
            return void send(res, 401, { error: 'wrong user name or password' });
        }
        const token = newId(24);
        sessions[token] = { user, createdAt: Date.now() };
        saveSessions();
        return void send(res, 200, { user: publicUser(user), token });
    }

    if (path === '/api/logout' && req.method === 'POST') {
        const token = req.headers['x-cp-token'];
        if (token && sessions[token]) {
            delete sessions[token];
            saveSessions();
        }
        return void send(res, 200, { ok: true });
    }

    if (path === '/api/docs' && req.method === 'GET') {
        return void withUser(req, res, (user) => send(res, 200, { docs: listDocs(user) }));
    }

    if (path === '/api/docs' && req.method === 'POST') {
        return void withUser(req, res, async (user) => {
            const { type, title } = await readBody(req);
            if (!TYPES.has(type)) { return void send(res, 400, { error: 'unknown document type' }); }
            const doc = saveDoc({
                id: newId(8),
                type,
                title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : 'Untitled',
                owner: user,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                content: type === 'sheet'
                    ? { rows: [['', '', ''], ['', '', ''], ['', '', '']] }
                    : type === 'kanban'
                        ? { columns: [{ id: newId(4), title: 'To do', cards: [] }, { id: newId(4), title: 'Done', cards: [] }] }
                        : { html: '' },
            });
            send(res, 200, { doc });
        });
    }

    const docMatch = /^\/api\/doc\/([a-z0-9]{16,32})$/.exec(path);
    if (docMatch) {
        const id = docMatch[1];
        const doc = loadDoc(id);
        if (!doc) { return void send(res, 404, { error: 'no such document' }); }
        return void withUser(req, res, async (user) => {
            if (doc.owner !== user) { return void send(res, 403, { error: 'not your document' }); }

            if (req.method === 'GET') { return void send(res, 200, { doc }); }

            if (req.method === 'DELETE') {
                rmSync(docPath(id), { force: true });
                return void send(res, 200, { ok: true });
            }

            if (req.method === 'POST') {
                const body = await readBody(req);
                if (typeof body.title === 'string') { doc.title = body.title.trim().slice(0, 120) || doc.title; }
                if (body.content && typeof body.content === 'object') { doc.content = body.content; }
                saveDoc(doc);
                broadcast(id, body.origin || null, doc);
                return void send(res, 200, { doc });
            }

            send(res, 405, { error: 'method not allowed' });
        });
    }

    if (path === '/api/events' && req.method === 'GET') {
        return void withUser(req, res, (user) => {
            const docId = url.searchParams.get('doc') || '';
            const doc = loadDoc(docId);
            if (!doc || doc.owner !== user) { return void send(res, 404, { error: 'no such document' }); }
            res.writeHead(200, {
                'content-type': 'text/event-stream',
                'cache-control': 'no-store',
                connection: 'keep-alive',
                'x-accel-buffering': 'no',
            });
            res.write(`retry: 1000\n\n`);
            subscribe(docId, res);
        });
    }

    send(res, 404, { error: 'not found' });
};

const server = createServer((req, res) => {
    Promise.resolve(routes(req, res)).catch((err) => {
        console.error('[cryptpad] request failed:', err && err.message);
        if (!res.headersSent) { send(res, 500, { error: 'internal error' }); }
    });
});

// Static files travel in the runtime archive next to this file; the platform does not
// serve them for us because `entry` is "/" (the app renders its own pages).
// `import.meta.dir` is Bun-only; Node has `import.meta.dirname` from 20.11 and only
// `fileURLToPath` before that. Take whichever the runtime offers.
const HERE = import.meta.dir
    || import.meta.dirname
    || dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = join(HERE, 'static');
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
};

const serveStatic = (req, res) => {
    const url = new URL(req.url, 'http://acde.local');
    const name = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
    // One flat directory, so a name never contains a separator: that keeps `join` honest.
    if (!/^[a-zA-Z0-9._-]+$/.test(name)) { return false; }
    const file = join(STATIC_DIR, name);
    if (!existsSync(file)) { return false; }
    const ext = name.slice(name.lastIndexOf('.'));
    res.writeHead(200, {
        'content-type': MIME[ext] || 'application/octet-stream',
        'cache-control': 'no-store',
    });
    res.end(readFileSync(file));
    return true;
};

server.on('request', (req, res) => {
    if (req.url.startsWith('/api/')) { return; }
    if (res.writableEnded) { return; }
    if (!serveStatic(req, res) && !res.headersSent) { send(res, 404, { error: 'not found', url: req.url }); }
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`[cryptpad] listening on ${PORT}, data in ${DATA_DIR}`);
});

const shutdown = () => {
    for (const set of streams.values()) {
        for (const res of set) { try { res.end(); } catch { /* ignore */ } }
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

export default { server };