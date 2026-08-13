require('dotenv').config({ path: __dirname + '/.env' });
const { Client, LocalAuth } = require('whatsapp-web.js');
const express = require('express');
const bodyParser = require('body-parser');
const session = require('express-session');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const qrcode = require('qrcode');
const winston = require('winston');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3009;
const TIMEZONE = process.env.TIMEZONE || 'Etc/UTC';
const LOG_PATH = process.env.LOG_PATH || path.join(__dirname, 'log');
const LOG_FILE_PATH = path.join(LOG_PATH, 'wa-web.log');
const LOG_MAX_SIZE = (process.env.LOG_MAX_SIZE || 5) * 1024 * 1024;
const LOG_MAX_FILES = process.env.LOG_MAX_FILES || 3;
const CONFIG_PATH = __dirname + '/config.json';
const SESSIONS_DATA_PATH = path.join(__dirname, 'sessions');

// winston's File transport doesn't create its directory for you — without this, a custom
// LOG_PATH that doesn't exist yet fails every single log write
fs.mkdirSync(LOG_PATH, { recursive: true });

// ---- Persisted, editable settings (each WhatsApp session now carries its own API key) ----
// Stored in config.json (not the source file) so it can be changed from the dashboard
// without editing code or restarting with new env vars. Add config.json to .gitignore.
function genApiKey() {
    return crypto.randomBytes(16).toString('hex');
}

function loadConfig() {
    let cfg;
    try {
        cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (err) {
        cfg = { sessions: [] };
    }

    if (!Array.isArray(cfg.sessions)) cfg.sessions = [];

    // migrate: configs from the single-global-key version had a top-level cfg.apiKey shared
    // by every session. Reuse it as a starting point for sessions that don't have their own yet,
    // so existing integrations keep working until you rotate each session's key individually.
    const legacyGlobalKey = cfg.apiKey;
    delete cfg.apiKey;
    cfg.sessions = cfg.sessions.map((s) => ({ ...s, apiKey: s.apiKey || legacyGlobalKey || genApiKey() }));

    // first run: create one default session so the dashboard has something to show immediately
    if (cfg.sessions.length === 0) {
        const id = genSessionId();
        const apiKey = genApiKey();
        cfg.sessions.push({ id, name: 'Default', apiKey });
        console.log(`Created a default session "${id}" with API key: ${apiKey}`);
    }

    saveConfig(cfg);
    return cfg;
}

function saveConfig(cfg) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function genSessionId() {
    return crypto.randomBytes(4).toString('hex'); // short, URL-safe, unique enough for this use case
}

let config = loadConfig();

// ---- Dashboard auth config ----
// Set these via environment variables in production, e.g.:
//   USERNAME=admin PASSWORD=$2a$... SESSION_SECRET=$(openssl rand -hex 32) node server.js
// Generate a bcrypt hash for your password once with:
//   node -e "console.log(require('bcryptjs').hashSync('yourPassword', 10))"
const USERNAME = process.env.USERNAME || 'admin';
const PASSWORD =
    process.env.PASSWORD ||
    // default password is "admin"
    '$2a$12$ozk3rAGBNwT1SJZLmfWj1.vpcf1SSJvN8Ym7bbGm1jxSIH0xbMB3C';
const SESSION_SECRET = process.env.SESSION_SECRET || 'please-change-this-session-secret';

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(bodyParser.json());
app.use(express.static(__dirname + '/public'));

const secure = process.env.SECURE === true ? `secure: true` : '';
const sessionMiddleware = session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        maxAge: 1000 * 60 * 60 * 8, // 8 hours
        secure
    },
});
app.use(sessionMiddleware);

// share the session with socket.io so only logged-in sockets receive live updates
io.engine.use(sessionMiddleware);

function requireAuth(req, res, next) {
    if (req.session && req.session.loggedIn) return next();
    return res.redirect('/login');
}

function requireAuthApi(req, res, next) {
    if (req.session && req.session.loggedIn) return next();
    return res.status(401).json({ success: false, messages: 'Not authenticated' });
}

// log messages to a file
const logger = winston.createLogger({
    format: winston.format.combine(
        winston.format.timestamp({
            format: () => {
                const date = new Date().toLocaleString('en-GB', {
                    timeZone: TIMEZONE,
                    hour12: false,
                });

                // yyyy-mm-dd hh:ii:ss
                const [day, month, yearAndTime] = date.split('/');
                const [year, time] = yearAndTime.split(', ');

                return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')} ${time}`;
            }
        }),
        winston.format.printf(({ timestamp, level, message }) => `[${timestamp}] ${level.toUpperCase()}: ${message}`)
    ),
    transports: [
        new winston.transports.File({ filename: LOG_FILE_PATH, maxsize: LOG_MAX_SIZE, maxFiles: LOG_MAX_FILES }) // 5MB max per file
    ]
});

const logs = (level, message) => {
    if (level == 'warn') {
        logger.warn(message);

    } else if (level == 'error') {
        logger.error(message);

    } else if (level == 'critical') {
        logger.critical(message);

    } else if (level == 'debug') {
        logger.debug(message);

    } else {
        logger.info(message);
    }
};

// ============================================================================
// Live log viewer
// ============================================================================
// Reads the last N lines for a page's initial load, and tails the file for new lines
// as they're appended so an open /logs page updates in real time via socket.io.
// NOTE: log entries may include phone numbers and message content — /logs is behind the
// same dashboard login as everything else, and stays that way intentionally.

function readLastLogLines(maxLines) {
    let content;
    try {
        content = fs.readFileSync(LOG_FILE_PATH, 'utf8');
    } catch (err) {
        return []; // no log file yet — nothing to show
    }
    const lines = content.split('\n').filter(Boolean);
    return lines.slice(-maxLines);
}

// tracks how far into the log file we've already read, so we only ever stream what's new
let logTailOffset = 0;
try {
    logTailOffset = fs.statSync(LOG_FILE_PATH).size; // start tailing from the current end
} catch (err) {
    logTailOffset = 0; // file doesn't exist yet
}

function tailNewLogLines() {
    let stats;
    try {
        stats = fs.statSync(LOG_FILE_PATH);
    } catch (err) {
        return; // file doesn't exist (yet) — nothing to tail
    }

    // winston rotates this file once it hits LOG_MAX_SIZE, which truncates/replaces it —
    // if the file is now smaller than where we last read up to, it was rotated: start over
    if (stats.size < logTailOffset) logTailOffset = 0;
    if (stats.size === logTailOffset) return; // nothing new since last check

    const stream = fs.createReadStream(LOG_FILE_PATH, {
        start: logTailOffset,
        end: stats.size - 1,
        encoding: 'utf8',
    });

    let chunk = '';
    stream.on('data', (data) => { chunk += data; });
    stream.on('error', (err) => {
        logs('warn', 'Log tailer read error: ' + err);
    });
    stream.on('end', () => {
        logTailOffset = stats.size;
        const newLines = chunk.split('\n').filter(Boolean);
        if (newLines.length) io.to('logs').emit('log-lines', newLines);
    });
}

// fs.watch is the low-latency option, but it's not 100% reliable on every platform/filesystem
// (e.g. some network/Docker-volume setups miss events), so a slow poll runs alongside it as
// a safety net — cheap, since tailNewLogLines() is a no-op whenever there's nothing new
try {
    fs.watch(LOG_PATH, () => tailNewLogLines());
} catch (err) {
    logs('warn', 'Could not watch log directory for live tailing: ' + err);
}
setInterval(tailNewLogLines, 5000);

// ============================================================================
// Multi-session WhatsApp client management
// ============================================================================
//
// Each entry in `sessions` looks like:
//   { id, name, apiKey, client, state, isRestarting, isRemoving, isLoggingOut, initPromise }
//
// IMPORTANT: whatsapp-web.js does not reliably let you call initialize() again on the
// SAME Client instance after logout()/disconnect — this is a known library quirk
// (see pedroslopez/whatsapp-web.js#292). The supported way to reconnect is to destroy
// the old instance and construct a brand new one, which is what restartSession() below does.
//
// ANOTHER IMPORTANT QUIRK: calling destroy() before initialize() has actually finished
// launching the underlying Chromium browser can fail silently and leave that browser
// process orphaned — running, still holding the WhatsApp Web session open, and still
// writing to (and recreating) its auth folder even after we've deleted our record of it.
// Every teardown path below waits on `entry.initPromise` first to avoid this race.
const sessions = new Map(); // sessionId -> entry

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildClient(sessionId) {
    return new Client({
        puppeteer: {
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                // Chromium uses /dev/shm for shared memory by default, which on many VPS/container
                // setups is capped much smaller (often 64MB) than a desktop machine. When it fills
                // up the renderer process can crash outright — which is what "Attempted to use
                // detached Frame" almost always actually is. This tells Chromium to use /tmp
                // instead, which is a much more common source of headroom on a small server.
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--disable-accelerated-2d-canvas',
                '--no-first-run',
                '--no-zygote',
            ]
        },
        authStrategy: new LocalAuth({
            dataPath: SESSIONS_DATA_PATH,
            clientId: sessionId, // gives each session its own auth folder: sessions/session-<id>
        })
    });
}

// A "detached Frame"/"Session closed"/"Target closed" error means the underlying Chromium
// page or the whole browser process died out from under the Client — usually a renderer
// crash (see --disable-dev-shm-usage above), sometimes WhatsApp Web reloading itself. The
// Client object doesn't reliably notice this on its own, so every call after it keeps
// failing the same way until something restarts the session — this lets us detect it from
// an error message and do that restart automatically instead of requiring a manual one.
function isBrokenPageError(err) {
    const msg = err && err.message ? err.message : String(err || '');
    return /detached Frame|Session closed|Target closed|Protocol error|Execution context was destroyed/i.test(msg);
}

function serializeSessions() {
    return Array.from(sessions.values()).map((entry) => ({
        id: entry.id,
        name: entry.name,
        apiKey: entry.apiKey,
        status: entry.state.status,
        qrDataUrl: entry.state.qrDataUrl,
        account: entry.state.account,
        // true while an add/remove/unlink is in flight for this session — the dashboard
        // uses this to disable that card's controls and show a working indicator
        busy: !!(entry.isRestarting || entry.isRemoving || entry.isLoggingOut || entry.isInit),
    }));
}

function broadcastSessions() {
    io.emit('sessions', serializeSessions());
}

function attachEvents(entry) {
    const { client, id } = entry;

    client.on('qr', async (qr) => {
        console.log(`[${entry.name}] Scan this QR code to log in (or open the web dashboard).`);
        logs('info', `[${id}] QR Code generated, waiting for scan...`);

        try {
            const qrDataUrl = await qrcode.toDataURL(qr);
            entry.state = { status: 'qr', qrDataUrl, account: null };
            entry.isInit = false;
            broadcastSessions();
        } catch (err) {
            logs('error', `[${id}] Failed to generate QR data URL: ` + err);
        }
    });

    client.on('ready', () => {
        console.log(`[${entry.name}] WhatsApp is ready!`);
        logs('info', `[${id}] WhatsApp is ready!`);

        const info = client.info;
        entry.state = {
            status: 'ready',
            qrDataUrl: null,
            account: info ? { pushname: info.pushname, wid: info.wid._serialized, platform: info.platform } : null,
        };
        entry.isInit = false;
        broadcastSessions();

        // catches an actual Chromium process crash/close as soon as it happens, rather than
        // only finding out the next time someone tries to send a message through it
        if (client.pupBrowser) {
            client.pupBrowser.once('disconnected', () => {
                logs('warn', `[${id}] Underlying Chromium browser process disconnected unexpectedly`);
                restartSession(id, 'chromium browser process disconnected');
            });
        }
    });

    client.on('authenticated', () => {
        console.log(`[${entry.name}] Authenticated successfully!`);
        logs('info', `[${id}] Authenticated successfully!`);
        entry.state = { ...entry.state, status: 'authenticated', qrDataUrl: null };
        entry.isInit = false;
        broadcastSessions();
    });

    client.on('auth_failure', (msg) => {
        console.error(`[${entry.name}] Authentication failed:`, msg);
        logs('error', `[${id}] Authentication failed: ` + msg);
        entry.state = { status: 'auth_failure', qrDataUrl: null, account: null };
        entry.isInit = false;
        broadcastSessions();
    });

    // fires both when we call logout() ourselves AND when the phone unlinks the device
    // remotely — either way, the only reliable path back to a working QR is a full restart
    client.on('disconnected', (reason) => {
        console.log(`[${entry.name}] Disconnected:`, reason);
        logs('warn', `[${id}] Disconnected: ` + reason);
        entry.isInit = false;
        restartSession(id, 'disconnected: ' + reason);
    });
}

// creates a brand-new session entry, wires up its events, and starts it connecting
function createSession(sessionId, name, apiKey) {
    const client = buildClient(sessionId);
    const entry = {
        id: sessionId,
        name,
        apiKey,
        client,
        state: { status: 'initializing', qrDataUrl: null, account: null },
        isRestarting: false,
        isRemoving: false,
        isLoggingOut: false,
        isInit: true,
        initPromise: null,
    };
    sessions.set(sessionId, entry);
    attachEvents(entry);
    // capture the promise (and swallow rejects here) so destroy paths can safely await it
    // later without needing their own try/catch around a promise they didn't create
    entry.initPromise = client.initialize().catch((err) => {
        logs('error', `[${sessionId}] initialize() failed: ` + err);
    });
    return entry;
}

// destroys a session's current client and swaps in a freshly constructed one, ready to
// show a new QR. Guarded against overlapping calls (e.g. our own logout() triggering a
// 'disconnected' event while we're already restarting).
async function restartSession(sessionId, reason) {
    const entry = sessions.get(sessionId);
    if (!entry || entry.isRestarting) return;
    entry.isRestarting = true;
    broadcastSessions(); // reflect "busy" immediately, before any slow awaits below

    try {
        logs('info', `[${sessionId}] Restarting (${reason})...`);
        entry.state = { status: 'initializing', qrDataUrl: null, account: null };
        broadcastSessions();

        // wait for the CURRENT browser to actually finish launching (or fail) before tearing
        // it down — destroying mid-launch is what leaves an orphaned Chromium process behind
        if (entry.initPromise) {
            await Promise.race([entry.initPromise, wait(30000)]);
        }

        try {
            await entry.client.destroy();
        } catch (err) {
            // the old client may already be in a broken/half-torn-down state — safe to ignore
            logs('warn', `[${sessionId}] Error destroying previous client (ignored): ` + err);
        }

        entry.client = buildClient(sessionId);
        attachEvents(entry);
        entry.initPromise = entry.client.initialize().catch((err) => {
            logs('error', `[${sessionId}] initialize() failed: ` + err);
        });
        await entry.initPromise;
    } catch (err) {
        logs('error', `[${sessionId}] Failed to restart: ` + err);
    } finally {
        entry.isRestarting = false;
        broadcastSessions();
    }
}

// fully removes a session: logs it out, destroys the client, deletes its auth folder,
// and drops it from config.json. Assumes the caller has already set entry.isRemoving
// and broadcast that busy state (see the DELETE route below).
async function removeSession(sessionId) {
    const entry = sessions.get(sessionId);
    if (!entry) return;

    try {
        // wait for the browser to actually finish launching (or fail) before tearing it down —
        // destroying mid-launch is what leaves an orphaned Chromium process behind that keeps
        // regenerating a QR code and recreating the auth folder even after we've deleted it
        if (entry.initPromise) {
            await Promise.race([entry.initPromise, wait(30000)]);
        }

        try {
            await entry.client.logout();
        } catch (err) {
            // not authenticated yet (e.g. still on QR) — nothing to log out of, that's fine
        }
        try {
            await entry.client.destroy();
        } catch (err) {
            logs('warn', `[${sessionId}] Error destroying client during removal (ignored): ` + err);
        }
    } finally {
        sessions.delete(sessionId);
        config.sessions = config.sessions.filter((s) => s.id !== sessionId);
        saveConfig(config);

        const authDir = path.join(SESSIONS_DATA_PATH, `session-${sessionId}`);
        fs.rm(authDir, { recursive: true, force: true }, (err) => {
            if (err) logs('warn', `[${sessionId}] Could not remove auth folder: ` + err);
        });

        broadcastSessions();
    }
}

// start every configured session on boot
config.sessions.forEach((s) => createSession(s.id, s.name, s.apiKey));

// ---- Auth routes ----

app.get('/login', (req, res) => {
    if (req.session && req.session.loggedIn) return res.redirect('/dashboard');
    res.sendFile(__dirname + '/public/login.html');
});

app.post('/login', express.urlencoded({ extended: true }), async (req, res) => {
    const { username, password } = req.body;

    const validUser = username === USERNAME;
    const validPass = password ? await bcrypt.compare(password, PASSWORD) : false;

    if (validUser && validPass) {
        req.session.loggedIn = true;
        req.session.username = username;
        logs('info', `Dashboard login success for user "${username}"`);
        return res.redirect('/dashboard');
    }

    logs('warn', `Dashboard login failed for user "${username || 'unknown'}"`);
    res.redirect('/login?error=1');
});

app.post('/logout', (req, res) => {
    req.session.destroy(() => res.redirect('/login'));
});

// ---- Dashboard (protected) ----

app.get('/dashboard', requireAuth, (req, res) => {
    res.sendFile(__dirname + '/public/dashboard.html');
});

app.get('/logs', requireAuth, (req, res) => {
    res.sendFile(__dirname + '/public/logs.html');
});

// initial page load: return the last N lines (default 300) so the page has content
// immediately, before any live tail updates arrive over the socket
app.get('/api/logs', requireAuthApi, (req, res) => {
    const requested = parseInt(req.query.lines, 10);
    const maxLines = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 5000) : 300;
    res.json({ success: true, lines: readLastLogLines(maxLines) });
});

// download the raw active log file (rotated/archived files stay on disk in LOG_PATH but
// aren't served here — grab those directly from the server if you need older history)
app.get('/api/logs/download', requireAuthApi, (req, res) => {
    res.download(LOG_FILE_PATH, 'wa-web.log', (err) => {
        if (err && !res.headersSent) {
            res.status(404).json({ success: false, messages: 'No log file yet.' });
        }
    });
});

app.get('/', (req, res) => res.redirect('/dashboard'));

// ---- Editable settings: API key (protected, dashboard-only) ----

// (Global API key settings removed — each session now has its own key, managed via
// /api/sessions/:id/api-key below.)

// ---- Session management (protected, dashboard-only) ----

app.get('/api/sessions', requireAuthApi, (req, res) => {
    res.json({ success: true, sessions: serializeSessions() });
});

app.post('/api/sessions', requireAuthApi, (req, res) => {
    const name = (req.body && typeof req.body.name === 'string' && req.body.name.trim()) || 'New session';

    if (sessions.size >= 20) {
        // sanity ceiling — each session runs its own headless Chromium instance,
        // so this is really about protecting server RAM, not an arbitrary limit
        return res.status(400).json({ success: false, messages: 'Too many sessions already running on this server.' });
    }

    const id = genSessionId();
    const apiKey = genApiKey();
    config.sessions.push({ id, name, apiKey });
    saveConfig(config);
    createSession(id, name, apiKey);

    logs('info', `Session "${id}" ("${name}") created via dashboard by "${req.session.username}"`);
    res.json({ success: true, session: { id, name, apiKey, status: 'initializing', qrDataUrl: null, account: null } });
});

app.post('/api/sessions/:id/rename', requireAuthApi, (req, res) => {
    const entry = sessions.get(req.params.id);
    const name = req.body && typeof req.body.name === 'string' && req.body.name.trim();

    if (!entry) return res.status(404).json({ success: false, messages: 'Unknown session id' });
    if (entry.isRemoving) return res.status(409).json({ success: false, messages: 'Session is being removed.' });
    if (!name) return res.status(400).json({ success: false, messages: 'Name cannot be empty' });

    entry.name = name;
    const cfgEntry = config.sessions.find((s) => s.id === req.params.id);
    if (cfgEntry) cfgEntry.name = name;
    saveConfig(config);
    broadcastSessions();

    res.json({ success: true });
});

app.get('/api/sessions/:id/api-key', requireAuthApi, (req, res) => {
    const entry = sessions.get(req.params.id);
    if (!entry) return res.status(404).json({ success: false, messages: 'Unknown session id' });
    res.json({ success: true, apiKey: entry.apiKey });
});

app.post('/api/sessions/:id/api-key', requireAuthApi, (req, res) => {
    const entry = sessions.get(req.params.id);
    if (!entry) return res.status(404).json({ success: false, messages: 'Unknown session id' });
    if (entry.isRemoving) return res.status(409).json({ success: false, messages: 'Session is being removed.' });

    const { apiKey: newKey } = req.body;
    if (typeof newKey !== 'string' || newKey.trim().length < 8) {
        return res.status(400).json({ success: false, messages: 'API key must be at least 8 characters.' });
    }

    entry.apiKey = newKey.trim();
    const cfgEntry = config.sessions.find((s) => s.id === req.params.id);
    if (cfgEntry) cfgEntry.apiKey = entry.apiKey;
    saveConfig(config);
    broadcastSessions();

    logs('info', `[${req.params.id}] API key updated via dashboard by "${req.session.username}"`);
    res.json({ success: true, apiKey: entry.apiKey });
});

app.post('/api/sessions/:id/api-key/regenerate', requireAuthApi, (req, res) => {
    const entry = sessions.get(req.params.id);
    if (!entry) return res.status(404).json({ success: false, messages: 'Unknown session id' });
    if (entry.isRemoving) return res.status(409).json({ success: false, messages: 'Session is being removed.' });

    entry.apiKey = genApiKey();
    const cfgEntry = config.sessions.find((s) => s.id === req.params.id);
    if (cfgEntry) cfgEntry.apiKey = entry.apiKey;
    saveConfig(config);
    broadcastSessions();

    logs('info', `[${req.params.id}] API key regenerated via dashboard by "${req.session.username}"`);
    res.json({ success: true, apiKey: entry.apiKey });
});

app.post('/api/sessions/:id/logout', requireAuthApi, async (req, res) => {
    const entry = sessions.get(req.params.id);
    if (!entry) return res.status(404).json({ success: false, messages: 'Unknown session id' });
    if (entry.isRemoving || entry.isRestarting || entry.isLoggingOut) {
        return res.status(409).json({ success: false, messages: 'Session is already busy, try again in a moment.' });
    }

    entry.isLoggingOut = true;
    broadcastSessions(); // let the dashboard disable this card's controls right away
    res.json({ success: true }); // respond immediately; logout + restart continue in the background

    try {
        await entry.client.logout();
        logs('info', `[${req.params.id}] Logged out via dashboard by "${req.session.username}"`);
    } catch (err) {
        logs('error', `[${req.params.id}] Error logging out: ` + err);
    }
    entry.isLoggingOut = false;
    // logout() alone doesn't reliably bring back a scannable QR on the same instance —
    // restartSession() rebuilds the client so a fresh QR shows up on the dashboard
    restartSession(req.params.id, 'manual logout via dashboard');
});

app.delete('/api/sessions/:id', requireAuthApi, async (req, res) => {
    const entry = sessions.get(req.params.id);
    if (!entry) return res.status(404).json({ success: false, messages: 'Unknown session id' });
    if (entry.isRemoving) return res.status(409).json({ success: false, messages: 'Already being removed.' });

    entry.isRemoving = true;
    broadcastSessions(); // let the dashboard disable this card's controls right away
    res.json({ success: true }); // respond immediately; teardown continues in the background

    await removeSession(req.params.id);
    logs('info', `[${req.params.id}] Session removed via dashboard by "${req.session.username}"`);
});

// only let sockets from an authenticated browser session receive live updates
io.use((socket, next) => {
    const session = socket.request.session;
    if (session && session.loggedIn) return next();
    next(new Error('unauthorized'));
});

io.on('connection', (socket) => {
    // send current state immediately on connect
    socket.emit('sessions', serializeSessions());

    // logs are only pushed to sockets that explicitly opted in (i.e. have /logs open),
    // so a dashboard-only tab never receives log traffic it doesn't need
    socket.on('subscribe-logs', () => socket.join('logs'));
    socket.on('unsubscribe-logs', () => socket.leave('logs'));
});

// ============================================================================
// Notification API — now scoped per session
// ============================================================================
// BREAKING CHANGE from the single-session version: /send and /info are now
// /api/sessions/:id/send and /api/sessions/:id/info. Get each session's id from the
// dashboard (shown under its name) or from GET /api/sessions.

// send a message via a specific session
app.post('/api/sessions/:id/send', async (req, res) => {
    try {
        const entry = sessions.get(req.params.id);
        if (!entry) {
            return res.status(404).json({ success: false, messages: 'Unknown session id' });
        }

        if (!entry.client.info) {
            logs('error', `[${req.params.id}] Client is not ready or no session available`);
            return res.status(500).json({ success: false, messages: 'Client is not ready or no session available' });
        }

        const apiReq = req.headers['x-api-key'];
        if (apiReq == entry.apiKey) {
            const { numbers, message } = req.body;

            // input validation
            if (!message) {
                logs('error', `[${req.params.id}] Missing message`);
                return res.status(400).json({ success: false, messages: 'Missing message' });
            }

            let results = [];
            if (!Array.isArray(numbers)) {
                const formattedNumber = `${numbers}@c.us`;
                const isRegistered = await entry.client.isRegisteredUser(formattedNumber);

                // check number registration
                if (!isRegistered) {
                    results.push({ numbers, status: 'failed', messages: 'Number is not registered on WhatsApp' });
                    logs('warn', `[${req.params.id}] ${numbers} is not registered on WhatsApp`);

                } else {
                    await entry.client.sendMessage(formattedNumber, message);
                    results.push({ numbers, status: 'success' });
                    logs('info', `[${req.params.id}] Successfully sent message to ${numbers}: "${message}"`);
                }

            } else if (Array.isArray(numbers) && numbers.length > 0) {
                for (const number of numbers) {
                    const formattedNumber = `${number}@c.us`;
                    const isRegistered = await entry.client.isRegisteredUser(formattedNumber);

                    // check number registration
                    if (!isRegistered) {
                        results.push({ number, status: 'failed', messages: 'Number is not registered on WhatsApp' });
                        logs('warn', `[${req.params.id}] ${number} is not registered on WhatsApp`);

                    } else {
                        await entry.client.sendMessage(formattedNumber, message);
                        results.push({ number, status: 'success' });
                        logs('info', `[${req.params.id}] Successfully sent message to ${number}: "${message}"`);
                    }
                }

            } else {
                logs('error', `[${req.params.id}] Missing numbers`);
                return res.status(400).json({ success: false, messages: 'Missing numbers' });
            }

            res.json({ success: true, messages: results });

        } else {
            logs('warn', `[${req.params.id}] API key is not valid`);
            res.status(400).json({ success: false, messages: 'API key is not valid' });
        }

    } catch (error) {
        logs('error', `[${req.params.id}] Error sending message: ` + error);

        if (isBrokenPageError(error)) {
            // the underlying Chromium page/browser died — recover automatically so the
            // NEXT request works without needing a manual restart
            logs('warn', `[${req.params.id}] Detected a broken browser page, restarting session automatically`);
            restartSession(req.params.id, 'recovering from broken page error on /send');
            return res.status(503).json({
                success: false,
                messages: 'WhatsApp session hit an internal error and is automatically reconnecting. Please retry in a few seconds.',
            });
        }

        res.status(500).json({ success: false, messages: error.toString() });
    }
});

// check a specific session's account info
app.post('/api/sessions/:id/info', async (req, res) => {
    try {
        const entry = sessions.get(req.params.id);
        if (!entry) {
            return res.status(404).json({ success: false, messages: 'Unknown session id' });
        }

        const apiReq = req.headers['x-api-key'];
        let result;

        if (apiReq == entry.apiKey) {
            const info = entry.client.info;
            result = info
                ? { pushname: info.pushname, wid: info.wid._serialized, platform: info.platform }
                : null;

            logs('info', `[${req.params.id}] ` + JSON.stringify(result, null, 2));

        } else {
            result = 'API key is not valid';
            logs('warn', `[${req.params.id}] ` + result);
        }

        res.json({ success: true, messages: result });

    } catch (error) {
        logs('error', `[${req.params.id}] Error checking info: ` + error);

        if (isBrokenPageError(error)) {
            logs('warn', `[${req.params.id}] Detected a broken browser page, restarting session automatically`);
            restartSession(req.params.id, 'recovering from broken page error on /info');
            return res.status(503).json({
                success: false,
                messages: 'WhatsApp session hit an internal error and is automatically reconnecting. Please retry in a few seconds.',
            });
        }

        res.json({ success: false, messages: 'Error checking info: ' + error });
    }
});

// convenience: given an x-api-key header, tells a script which session that key
// belongs to — handy so an integration doesn't need to hardcode a session id, and it
// only ever reveals the one session that key is scoped to (not the full session list)
app.get('/api/sessions/whoami', (req, res) => {
    const apiReq = req.headers['x-api-key'];
    const entry = Array.from(sessions.values()).find((e) => e.apiKey === apiReq);

    if (!entry) {
        return res.status(400).json({ success: false, messages: 'API key is not valid' });
    }

    res.json({ success: true, session: { id: entry.id, name: entry.name, status: entry.state.status } });
});

server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Dashboard: http://localhost:${PORT}/dashboard (login required)`);
    logs('info', `Server running on http://localhost:${PORT}`);
});