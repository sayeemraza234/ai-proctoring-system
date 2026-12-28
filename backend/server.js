const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// Load environment variables with fallback from local directory and parent root
require('dotenv').config({ path: path.resolve(__dirname, '.env') });
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config();

const express = require('express');
const http = require('http');
const { spawn } = require('child_process');
const { Server } = require('socket.io');
const cors = require('cors');
const mongoose = require('mongoose');
const { User, Question, Interview, Log, Chat } = require('./models');
const { startMongoDB } = require('./mongoStart');
const { generateSmartQuestions } = require('./questionGenerator');
const { generateSmartEvaluation } = require('./evaluationGenerator');

const app = express();
const server = http.createServer(app);

const ALLOWED_ORIGIN_LIST = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map(o => o.trim()).filter(Boolean)
    : null;
const isProduction = process.env.NODE_ENV === 'production';

// Never allow wildcard CORS with credentials; only enable credentials for explicit allowlists.
const corsOptions = ALLOWED_ORIGIN_LIST && ALLOWED_ORIGIN_LIST.length > 0
    ? {
        origin(origin, callback) {
            if (!origin || ALLOWED_ORIGIN_LIST.includes(origin)) return callback(null, true);
            return callback(null, false);
        },
        credentials: true
    }
    : { origin: '*', credentials: false };

app.disable('x-powered-by');

// Strict security response headers
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (isProduction || req.secure || req.headers['x-forwarded-proto'] === 'https') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

app.use(cors(corsOptions));
app.use(express.json({ limit: '10mb' }));

// Strip NoSQL operator keys ($) and prototype-pollution keys (__proto__, constructor, prototype)
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function sanitizeInput(value, depth = 0) {
    if (depth > 12 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            value[i] = sanitizeInput(value[i], depth + 1);
        }
        return value;
    }
    for (const key of Object.keys(value)) {
        if (key.startsWith('$') || FORBIDDEN_KEYS.has(key)) {
            delete value[key];
            continue;
        }
        value[key] = sanitizeInput(value[key], depth + 1);
    }
    return value;
}

app.use((req, res, next) => {
    if (req.body && typeof req.body === 'object') sanitizeInput(req.body);
    if (req.query && typeof req.query === 'object') sanitizeInput(req.query);
    if (req.params && typeof req.params === 'object') sanitizeInput(req.params);
    next();
});

// Lightweight dependency-free in-memory rate limiter
function createRateLimiter({ windowMs, max, keyPrefix = 'api' }) {
    const hits = new Map();
    const cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of hits.entries()) {
            if (now >= entry.resetAt) hits.delete(key);
        }
    }, Math.max(windowMs, 60_000));
    if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

    return (req, res, next) => {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const bucketKey = `${keyPrefix}:${ip}`;
        const now = Date.now();
        let entry = hits.get(bucketKey);
        if (!entry || now >= entry.resetAt) {
            entry = { count: 0, resetAt: now + windowMs };
            hits.set(bucketKey, entry);
        }
        entry.count += 1;
        if (entry.count > max) {
            const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
            res.setHeader('Retry-After', String(retryAfterSec));
            return res.status(429).json({
                error: 'Too many requests. Please wait a moment and try again.'
            });
        }
        next();
    };
}

const rateLimitAuthMax = Math.max(1, Number(process.env.RATE_LIMIT_AUTH_MAX) || 20);
const rateLimitAiMax = Math.max(1, Number(process.env.RATE_LIMIT_AI_MAX) || 60);
const rateLimitApiMax = Math.max(1, Number(process.env.RATE_LIMIT_API_MAX) || 300);

const authRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: rateLimitAuthMax, keyPrefix: 'auth' });
const aiRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: rateLimitAiMax, keyPrefix: 'ai' });
const generalRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: rateLimitApiMax, keyPrefix: 'api' });

app.use('/api', generalRateLimiter);

// ─── Signed Session Token (HMAC-SHA256 JWT, zero extra deps) ─────────────────
let runtimeJwtSecret = null;
const revokedTokens = new Map(); // jti -> expMs

function getJwtSecret() {
    const envSecret = configuredSecret('JWT_SECRET');
    if (envSecret && envSecret.length >= 16) return envSecret;
    if (process.env.NODE_ENV === 'production') {
        throw new Error('JWT_SECRET (at least 16 characters) must be set in production.');
    }
    if (!runtimeJwtSecret) {
        runtimeJwtSecret = crypto.randomBytes(32).toString('hex');
        if (process.env.NODE_ENV !== 'test') {
            console.warn('⚠️  JWT_SECRET is not set; using an ephemeral CSPRNG secret for this session.');
        }
    }
    return runtimeJwtSecret;
}

function base64UrlEncode(input) {
    return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input) {
    return Buffer.from(input, 'base64url').toString('utf8');
}

function signToken(user, ttlSeconds = 24 * 60 * 60) {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = base64UrlEncode(JSON.stringify({
        sub: String(user._id || user.id),
        username: user.username,
        role: user.role,
        jti: crypto.randomUUID(),
        iat: nowSec,
        exp: nowSec + ttlSeconds
    }));
    const signingInput = `${header}.${payload}`;
    const sig = crypto.createHmac('sha256', getJwtSecret()).update(signingInput).digest('base64url');
    return `${signingInput}.${sig}`;
}

function pruneRevokedTokens() {
    const now = Date.now();
    for (const [jti, expMs] of revokedTokens.entries()) {
        if (now >= expMs) revokedTokens.delete(jti);
    }
}

function verifyToken(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    if (!headerB64 || !payloadB64 || !sigB64) return null;
    try {
        const header = JSON.parse(base64UrlDecode(headerB64));
        if (header?.alg !== 'HS256') return null;
        const expectedSig = crypto
            .createHmac('sha256', getJwtSecret())
            .update(`${headerB64}.${payloadB64}`)
            .digest();
        const actualSig = Buffer.from(sigB64, 'base64url');
        if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
            return null;
        }
        const payload = JSON.parse(base64UrlDecode(payloadB64));
        if (!payload?.sub || !payload?.exp || typeof payload.exp !== 'number') return null;
        if (Math.floor(Date.now() / 1000) >= payload.exp) return null;
        if (payload.jti && revokedTokens.has(payload.jti)) return null;
        return payload;
    } catch {
        return null;
    }
}

function revokeToken(token) {
    const payload = verifyToken(token);
    if (!payload?.jti) return false;
    pruneRevokedTokens();
    revokedTokens.set(payload.jti, payload.exp * 1000);
    return true;
}

function extractBearerToken(headerValue) {
    if (typeof headerValue !== 'string') return null;
    const match = headerValue.match(/^Bearer\s+(\S+)$/i);
    return match ? match[1] : null;
}

function attachAuth(req, res, next) {
    const rawHeader = req.headers.authorization;
    if (rawHeader === undefined) {
        req.auth = null;
        return next();
    }
    const token = extractBearerToken(rawHeader);
    if (!token) {
        return res.status(401).json({ error: 'Authentication required. Please sign in again.' });
    }
    const payload = verifyToken(token);
    if (!payload) {
        return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }
    req.auth = payload;
    next();
}

function requireAuth(req, res, next) {
    if (!req.auth) {
        return res.status(401).json({ error: 'Authentication required. Please sign in again.' });
    }
    next();
}

function requireRole(...roles) {
    return (req, res, next) => {
        if (!req.auth) {
            return res.status(401).json({ error: 'Authentication required. Please sign in again.' });
        }
        if (!roles.includes(req.auth.role)) {
            return res.status(403).json({ error: 'You do not have permission to perform this action.' });
        }
        next();
    };
}

function publicErrorMessage(err, fallback = 'Something went wrong. Please try again.') {
    if (!err) return fallback;
    if (err.code === 11000) return 'That username is already in use.';
    if (err.name === 'ValidationError') return 'Please check the submitted details and try again.';
    if (err.name === 'CastError') return 'The requested item could not be found.';
    return fallback;
}

const ENFORCE_AUTH = String(process.env.ENFORCE_AUTH || '').trim().toLowerCase() === 'true';

app.use('/api', attachAuth);

const PORT = process.env.PORT || 5000;

const INTERVIEW_STATUSES = ['scheduled', 'active', 'completed', 'cancelled', 'no_show', 'terminated'];
const INTERVIEW_DECISIONS = ['pending', 'hire', 'reject', 'hold', ''];
const JOB_LEVELS = ['intern', 'junior', 'mid', 'senior', 'lead', 'principal'];
const QUESTION_TYPES = ['coding', 'mcq', 'behavioral', 'system_design'];
const QUESTION_DIFFICULTIES = ['easy', 'medium', 'hard'];
const LOG_SEVERITIES = ['low', 'medium', 'high'];

// ─── Password Hashing Utilities (scrypt with legacy plaintext compatibility) ──
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `scrypt:${salt}:${derived}`;
}

function verifyPassword(inputPassword, storedPassword) {
    if (typeof inputPassword !== 'string' || typeof storedPassword !== 'string') return false;
    if (storedPassword.startsWith('scrypt:')) {
        const parts = storedPassword.split(':');
        if (parts.length !== 3) return false;
        const [, salt, keyHex] = parts;
        const expected = Buffer.from(keyHex, 'hex');
        if (expected.length === 0) return false;
        const actual = crypto.scryptSync(inputPassword, salt, expected.length);
        return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
    const a = Buffer.from(inputPassword, 'utf8');
    const b = Buffer.from(storedPassword, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

// ─── Secret Management & Masking Utilities ────────────────────────────────────
function configuredSecret(name) {
    const value = process.env[name];
    if (
        !value ||
        !value.trim() ||
        value.includes('<') ||
        value === 'your-api-key-here' ||
        value === 'your_gemini_api_key_here' ||
        value === 'your_api_key_here' ||
        value === 'your_judge0_api_key_here'
    ) {
        return null;
    }
    return value.trim();
}

/**
 * Retrieves the Google Gemini API key checking standard environment variable aliases.
 */
function getGeminiKey() {
    return (
        configuredSecret('GEMINI_API_KEY') ||
        configuredSecret('GOOGLE_GEMINI_API_KEY') ||
        configuredSecret('GOOGLE_API_KEY')
    );
}

/**
 * Returns a masked representation of sensitive keys for logs or safe UI reporting.
 * e.g., "AIzaSy...ABCD" (only prefix and last 4 characters visible).
 */
function maskSecret(key) {
    if (!key || typeof key !== 'string') return null;
    const clean = key.trim();
    if (clean.length <= 8) return '••••••••';
    return `${clean.substring(0, 6)}...${clean.slice(-4)}`;
}

/**
 * Sanitizes errors and logs so raw secrets are never leaked in stack traces or responses.
 */
function sanitizeError(msg, secret) {
    if (!msg || typeof msg !== 'string') return 'An error occurred';
    if (secret && typeof secret === 'string' && secret.length > 4) {
        const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return msg.replace(new RegExp(escaped, 'g'), '[REDACTED_API_KEY]');
    }
    return msg;
}

function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isValidObjectId(id) {
    return typeof id === 'string' || id instanceof mongoose.Types.ObjectId
        ? mongoose.Types.ObjectId.isValid(id)
        : false;
}

function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function clampPenalty(value, fallback = 5) {
    return clampNumber(value, 0, 100, fallback);
}

function safeJsonStringify(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    return JSON.stringify(value);
}

async function applyTrustPenalty(interviewId, penalty) {
    const safePenalty = clampPenalty(penalty, 0);
    return Interview.findByIdAndUpdate(
        interviewId,
        [
            {
                $set: {
                    trustScore: {
                        $max: [
                            0,
                            {
                                $min: [
                                    100,
                                    { $subtract: [{ $ifNull: ['$trustScore', 100] }, safePenalty] }
                                ]
                            }
                        ]
                    }
                }
            }
        ],
        { returnDocument: 'after', updatePipeline: true }
    );
}

// ─── MongoDB Connection (start server only when executed directly) ───────────
let dbReady = false;
function bootstrap() {
    return startMongoDB()
        .then(async (uri) => {
            dbReady = true;
            console.log('✅ MongoDB ready at:', uri);
            try { await cleanupLegacyDemoData(); } catch (e) { console.warn('Cleanup note:', e.message); }
            startListening();
        })
        .catch(err => {
            console.error('Could not start MongoDB:', err.message);
            process.exit(1);
        });
}

// ─── Real-World Cleanup of Legacy Demo Data ──────────────────────────────────
async function cleanupLegacyDemoData() {
    try {
        const demoUsers = await User.find({ username: { $in: ['interviewer1', 'candidate1'] } });
        if (demoUsers.length > 0) {
            const demoIds = demoUsers.map(u => u._id);
            const demoInterviews = await Interview.find({
                $or: [{ candidateId: { $in: demoIds } }, { interviewerId: { $in: demoIds } }]
            });
            const intIds = demoInterviews.map(i => i._id);

            await Log.deleteMany({ interviewId: { $in: intIds } });
            await Chat.deleteMany({ interviewId: { $in: intIds } });
            await Interview.deleteMany({ _id: { $in: intIds } });
            await User.deleteMany({ _id: { $in: demoIds } });
            console.log('🧹 Purged legacy demo accounts and records from database.');
        }
    } catch (err) {
        console.warn('⚠️  Could not clean legacy demo data:', err.message);
    }
}

// ─── WebSocket Setup ──────────────────────────────────────────────────────────
const io = new Server(server, {
    cors: { origin: corsOptions.origin, methods: ['GET', 'POST'], credentials: corsOptions.credentials }
});

function verifySocketAuth(socket, next) {
    const rawToken = socket.handshake?.auth?.token || extractBearerToken(socket.handshake?.headers?.authorization);
    if (!rawToken) {
        if (ENFORCE_AUTH) return next(new Error('Authentication required'));
        socket.data.auth = null;
        return next();
    }
    const payload = verifyToken(rawToken);
    if (!payload) return next(new Error('Session expired'));
    socket.data.auth = payload;
    next();
}

io.of('/signaling').use(verifySocketAuth);
io.of('/proctor').use(verifySocketAuth);
io.of('/chat').use(verifySocketAuth);

// ─── REST Routes ──────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.json({ status: 'ok', service: 'ProctorAI', version: '2.0.0' }));
app.get('/api/health', (req, res) => res.json({
    status: 'ok',
    service: 'ProctorAI',
    version: '2.0.0',
    dbReady: dbReady || mongoose.connection.readyState === 1
}));

// ── Auth ─────────────────────────────────────────────────────────────────────

app.post('/api/login', authRateLimiter, async (req, res) => {
    try {
        const { username, password } = req.body || {};
        if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
            return res.status(400).json({ error: 'Username and password are required.' });
        }
        const trimmedUsername = username.trim();
        const user = await User.findOne({ username: trimmedUsername });
        if (!user || !verifyPassword(password, user.password)) {
            return res.status(401).json({ error: 'Invalid username or password.' });
        }

        const interview = await Interview.findOne({
            candidateId: user._id,
            status: { $in: ['active', 'scheduled'] }
        }).populate('questions');

        const token = signToken(user);

        res.json({
            id: user._id, _id: user._id,
            username: user.username, role: user.role,
            fullname: user.fullname, email: user.email,
            company: user.company, job_title: user.jobTitle,
            jobTitle: user.jobTitle, department: user.department,
            interview_id: interview ? interview._id : null,
            interviewId: interview ? interview._id : null,
            jobRole: interview?.jobRole || '',
            questions: interview?.questions || [],
            token
        });
    } catch (err) {
        console.error('[LOGIN] Error:', sanitizeError(err?.message, getGeminiKey()));
        res.status(500).json({ error: publicErrorMessage(err, 'Unable to sign in right now. Please try again.') });
    }
});

app.post('/api/logout', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (token) revokeToken(token);
    res.json({ success: true });
});

app.get('/api/me', requireAuth, async (req, res) => {
    try {
        if (!isValidObjectId(req.auth.sub)) {
            return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
        }
        const user = await User.findById(req.auth.sub).select('-password');
        if (!user) {
            return res.status(401).json({ error: 'Account not found. Please sign in again.' });
        }
        const interview = await Interview.findOne({
            candidateId: user._id,
            status: { $in: ['active', 'scheduled'] }
        }).populate('questions');

        res.json({
            id: user._id, _id: user._id,
            username: user.username, role: user.role,
            fullname: user.fullname, email: user.email,
            company: user.company, job_title: user.jobTitle,
            jobTitle: user.jobTitle, department: user.department,
            interview_id: interview ? interview._id : null,
            interviewId: interview ? interview._id : null,
            jobRole: interview?.jobRole || '',
            questions: interview?.questions || []
        });
    } catch (err) {
        console.error('[AUTH-ME] Error:', sanitizeError(err?.message, getGeminiKey()));
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// ── Candidates ───────────────────────────────────────────────────────────────

app.post('/api/candidates', authRateLimiter, async (req, res) => {
    try {
        const { username, password, fullname, email, phone, jobRole, jobLevel, department, duration } = req.body || {};
        if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || password.length < 6) {
            return res.status(400).json({ error: 'Username and a password of at least 6 characters are required.' });
        }
        const cleanUsername = username.trim();
        const existing = await User.findOne({ username: cleanUsername });
        if (existing) return res.status(400).json({ error: 'Username already exists.' });

        const safeJobLevel = jobLevel && JOB_LEVELS.includes(jobLevel) ? jobLevel : 'mid';
        const safeDuration = clampNumber(duration, 1, 480, 90);

        const user = await User.create({
            username: cleanUsername,
            password: hashPassword(password),
            role: 'candidate',
            fullname: typeof fullname === 'string' && fullname.trim() ? fullname.trim() : cleanUsername,
            email: typeof email === 'string' ? email.trim() : '',
            phone: typeof phone === 'string' ? phone.trim() : ''
        });

        const interview = await Interview.create({
            candidateId: user._id,
            jobRole: typeof jobRole === 'string' && jobRole.trim() ? jobRole.trim() : 'Software Engineer',
            jobLevel: safeJobLevel,
            department: typeof department === 'string' ? department.trim() : 'Engineering',
            status: 'active',
            trustScore: 100,
            questions: [],
            scheduledAt: new Date(),
            duration: safeDuration
        });

        res.status(201).json({
            id: user._id, _id: user._id,
            username: user.username, role: 'candidate',
            fullname: user.fullname,
            email: user.email,
            jobRole: interview.jobRole,
            interview_id: interview._id,
            interviewId: interview._id,
            questions: []
        });
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(400).json({ error: 'Username already exists.' });
        }
        if (err?.name === 'ValidationError') {
            return res.status(400).json({ error: publicErrorMessage(err) });
        }
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

app.get('/api/candidates', async (req, res) => {
    try {
        const candidates = await User.find({ role: 'candidate' }).select('-password');
        const candidateIds = candidates.map(c => c._id);
        const interviews = await Interview.find({ candidateId: { $in: candidateIds } }).sort({ date: -1 });
        const latestByCandidate = new Map();
        for (const iv of interviews) {
            const key = String(iv.candidateId);
            if (!latestByCandidate.has(key)) latestByCandidate.set(key, iv);
        }
        const results = candidates.map(c => {
            const interview = latestByCandidate.get(String(c._id)) || null;
            return {
                candidate_id: c._id,
                candidate_name: c.username,
                fullname: c.fullname,
                email: c.email,
                phone: c.phone,
                tags: c.tags,
                interview_id: interview ? interview._id : null,
                status: interview ? interview.status : 'scheduled',
                trust_score: interview ? interview.trustScore : 100,
                job_role: interview ? interview.jobRole : '',
                decision: interview ? interview.decision : 'pending',
                date: interview ? interview.date : c.createdAt
            };
        });
        res.json(results);
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

app.get('/api/candidates/:id', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid candidate id' });
        const user = await User.findById(req.params.id).select('-password');
        if (!user) return res.status(404).json({ error: 'Not found' });
        const interviews = await Interview.find({ candidateId: user._id }).sort({ date: -1 });
        const logs = await Log.find({ interviewId: { $in: interviews.map(i => i._id) } }).sort({ timestamp: -1 }).limit(50);
        res.json({ user, interviews, logs });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

app.put('/api/candidates/:id', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid candidate id' });
        const { username, fullname, email, phone, tags, status, trust_score, decision, interviewerNotes, interviewerRating } = req.body || {};
        const existingUser = await User.findById(req.params.id).select('_id');
        if (!existingUser) return res.status(404).json({ error: 'Candidate not found' });

        if (username !== undefined && (typeof username !== 'string' || !username.trim())) {
            return res.status(400).json({ error: 'Username must be a non-empty string.' });
        }
        if (status !== undefined && !INTERVIEW_STATUSES.includes(status)) {
            return res.status(400).json({ error: `Invalid status. Allowed: ${INTERVIEW_STATUSES.join(', ')}` });
        }
        if (decision !== undefined && !INTERVIEW_DECISIONS.includes(decision)) {
            return res.status(400).json({ error: `Invalid decision. Allowed: ${INTERVIEW_DECISIONS.filter(Boolean).join(', ')}` });
        }
        let parsedTrustScore;
        if (trust_score !== undefined) {
            const n = Number(trust_score);
            if (!Number.isFinite(n)) {
                return res.status(400).json({ error: 'trust_score must be a finite number.' });
            }
            parsedTrustScore = Math.min(100, Math.max(0, n));
        }
        let parsedRating;
        if (interviewerRating !== undefined) {
            if (interviewerRating === null || interviewerRating === '') {
                parsedRating = null;
            } else {
                const r = Number(interviewerRating);
                if (!Number.isFinite(r) || r < 1 || r > 5) {
                    return res.status(400).json({ error: 'interviewerRating must be between 1 and 5.' });
                }
                parsedRating = r;
            }
        }

        const userUpdate = {};
        if (username !== undefined) userUpdate.username = username.trim();
        if (fullname !== undefined) userUpdate.fullname = typeof fullname === 'string' ? fullname : String(fullname);
        if (email !== undefined) userUpdate.email = typeof email === 'string' ? email : String(email);
        if (phone !== undefined) userUpdate.phone = typeof phone === 'string' ? phone : String(phone);
        if (tags !== undefined) userUpdate.tags = Array.isArray(tags) ? tags.map(String) : [];

        if (Object.keys(userUpdate).length > 0) {
            await User.findByIdAndUpdate(req.params.id, userUpdate, { runValidators: true });
        }

        const interviewUpdate = {};
        if (status !== undefined) interviewUpdate.status = status;
        if (parsedTrustScore !== undefined) interviewUpdate.trustScore = parsedTrustScore;
        if (decision !== undefined) interviewUpdate.decision = decision;
        if (interviewerNotes !== undefined) interviewUpdate.interviewerNotes = String(interviewerNotes ?? '');
        if (parsedRating !== undefined) interviewUpdate.interviewerRating = parsedRating;

        if (Object.keys(interviewUpdate).length > 0) {
            await Interview.findOneAndUpdate(
                { candidateId: req.params.id },
                interviewUpdate,
                { sort: { date: -1 }, runValidators: true }
            );
        }
        res.json({ success: true });
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(400).json({ error: 'Username already exists.' });
        }
        if (err?.name === 'ValidationError') {
            return res.status(400).json({ error: publicErrorMessage(err) });
        }
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

app.delete('/api/candidates/:id', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid candidate id' });
        const existingUser = await User.findById(req.params.id).select('_id');
        if (!existingUser) return res.status(404).json({ error: 'Candidate not found' });
        const interviews = await Interview.find({ candidateId: req.params.id });
        for (const interview of interviews) {
            await Log.deleteMany({ interviewId: interview._id });
            await Chat.deleteMany({ interviewId: interview._id });
            roomAnomalyHistory.delete(String(interview._id));
        }
        await Interview.deleteMany({ candidateId: req.params.id });
        await User.findByIdAndDelete(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// ── Interviewers ─────────────────────────────────────────────────────────────

app.post('/api/interviewers', authRateLimiter, async (req, res) => {
    try {
        const { username, password, fullname, email, company, job_title, department, phone, linkedIn } = req.body || {};
        if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || password.length < 6) {
            return res.status(400).json({ error: 'Username and a password of at least 6 characters are required.' });
        }
        const cleanUsername = username.trim();
        const existing = await User.findOne({ username: cleanUsername }).select('_id');
        if (existing) return res.status(400).json({ error: 'Username already exists.' });

        const user = await User.create({
            username: cleanUsername,
            password: hashPassword(password),
            role: 'interviewer',
            fullname: typeof fullname === 'string' ? fullname : '',
            email: typeof email === 'string' ? email : '',
            company: typeof company === 'string' ? company : '',
            jobTitle: typeof job_title === 'string' ? job_title : '',
            department: typeof department === 'string' ? department : '',
            phone: typeof phone === 'string' ? phone : '',
            linkedIn: typeof linkedIn === 'string' ? linkedIn : ''
        });
        const token = signToken(user);
        res.status(201).json({
            id: user._id,
            _id: user._id,
            username: user.username,
            role: 'interviewer',
            fullname: user.fullname,
            email: user.email,
            company: user.company,
            job_title: user.jobTitle,
            token
        });
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(400).json({ error: 'Username already exists.' });
        }
        if (err?.name === 'ValidationError') {
            return res.status(400).json({ error: publicErrorMessage(err) });
        }
        console.error('[INTERVIEWERS] Create error:', sanitizeError(err?.message, getGeminiKey()));
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// ── Interviews ───────────────────────────────────────────────────────────────

app.get('/api/interviews/active', async (req, res) => {
    try {
        const interviews = await Interview.find({ status: { $in: ['active', 'scheduled'] } })
            .populate('candidateId', 'username fullname email')
            .populate('interviewerId', 'username fullname');
        const results = interviews
            .filter(i => i.candidateId)
            .map(i => ({
                id: i._id,
                candidate_id: i.candidateId._id,
                candidate_name: i.candidateId.username,
                candidate_fullname: i.candidateId.fullname,
                trust_score: i.trustScore,
                status: i.status,
                job_role: i.jobRole,
                job_level: i.jobLevel,
                scheduled_at: i.scheduledAt,
                duration: i.duration,
                interviewer_name: i.interviewerId?.fullname || ''
            }));
        res.json(results);
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Create/Schedule a new interview
app.post('/api/interviews', async (req, res) => {
    try {
        const {
            candidateId, interviewerId, jobRole, jobLevel, department, company,
            scheduledAt, duration, questionIds, notes
        } = req.body || {};

        if (!isValidObjectId(candidateId)) {
            return res.status(400).json({ error: 'A valid candidateId is required.' });
        }
        if (interviewerId !== undefined && interviewerId !== null && interviewerId !== '' && !isValidObjectId(interviewerId)) {
            return res.status(400).json({ error: 'Invalid interviewerId.' });
        }
        if (jobLevel !== undefined && !JOB_LEVELS.includes(jobLevel)) {
            return res.status(400).json({ error: `Invalid jobLevel. Allowed: ${JOB_LEVELS.join(', ')}` });
        }
        let parsedScheduledAt = new Date();
        if (scheduledAt) {
            parsedScheduledAt = new Date(scheduledAt);
            if (Number.isNaN(parsedScheduledAt.getTime())) {
                return res.status(400).json({ error: 'Invalid scheduledAt date.' });
            }
        }
        const safeDuration = duration !== undefined ? Number(duration) : 90;
        if (!Number.isFinite(safeDuration) || safeDuration <= 0) {
            return res.status(400).json({ error: 'duration must be a positive number of minutes.' });
        }
        const safeQuestionIds = Array.isArray(questionIds) ? questionIds : [];
        if (safeQuestionIds.some(id => !isValidObjectId(id))) {
            return res.status(400).json({ error: 'All questionIds must be valid ObjectIds.' });
        }

        // Check candidate exists
        const candidate = await User.findById(candidateId);
        if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

        // Move any previous active interviews for this candidate back to scheduled
        await Interview.updateMany(
            { candidateId, status: 'active' },
            { status: 'scheduled' }
        );

        const interview = await Interview.create({
            candidateId,
            interviewerId: interviewerId || null,
            jobRole: jobRole || 'Software Engineer',
            jobLevel: jobLevel || 'mid',
            department: department || '',
            company: company || '',
            scheduledAt: parsedScheduledAt,
            duration: safeDuration,
            status: 'scheduled',
            trustScore: 100,
            questions: safeQuestionIds,
            interviewerNotes: notes || ''
        });

        res.status(201).json(interview);
    } catch (err) {
        if (err?.name === 'ValidationError' || err?.name === 'CastError') {
            return res.status(400).json({ error: publicErrorMessage(err) });
        }
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Activate an interview (move from scheduled to active)
app.post('/api/interviews/:id/activate', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const interview = await Interview.findByIdAndUpdate(
            req.params.id,
            { status: 'active', startTime: new Date() },
            { returnDocument: 'after' }
        );
        if (!interview) return res.status(404).json({ error: 'Interview not found' });
        res.json(interview);
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// End interview
// Terminate an interview directly from interviewer side
app.post('/api/interviews/:id/terminate', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const { reason, decision } = req.body || {};
        const safeDecision = decision && INTERVIEW_DECISIONS.includes(decision) ? decision : 'reject';
        if (decision !== undefined && !INTERVIEW_DECISIONS.includes(decision)) {
            return res.status(400).json({ error: `Invalid decision. Allowed: ${INTERVIEW_DECISIONS.filter(Boolean).join(', ')}` });
        }
        const safeReason = reason ? String(reason) : '';
        const now = new Date();
        const interview = await Interview.findById(req.params.id);
        if (!interview) return res.status(404).json({ error: 'Interview not found' });

        const dur = interview.startTime ? Math.max(0, Math.floor((now - interview.startTime) / 1000)) : 0;
        const noteAddition = safeReason ? `\n[Terminated by Interviewer: ${safeReason}]` : '\n[Terminated by Interviewer]';

        const updated = await Interview.findByIdAndUpdate(req.params.id, {
            status: 'terminated',
            decision: safeDecision,
            endTime: now,
            actualDuration: dur,
            interviewerNotes: (interview.interviewerNotes || '') + noteAddition
        }, { returnDocument: 'after', runValidators: true });

        roomAnomalyHistory.delete(String(req.params.id));

        // Broadcast to candidate's terminal and dashboard
        proctorNamespace.to(String(req.params.id)).emit('interview_terminated', {
            roomId: String(req.params.id),
            reason: safeReason || 'Session terminated by interviewer.',
            decision: safeDecision,
            timestamp: now
        });

        console.log(`[PROCTOR] Interview ${req.params.id} terminated by interviewer. Reason: ${safeReason}`);
        res.json({ success: true, interview: updated });
    } catch (err) {
        console.error('[TERMINATE] Error:', err.message);
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

app.post('/api/interviews/:id/end', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const { codeAnswers, mcqAnswers } = req.body || {};
        const now = new Date();
        const interview = await Interview.findById(req.params.id);
        if (!interview) return res.status(404).json({ error: 'Not found' });

        // Preserve 'terminated' status so a late auto-submit doesn't overwrite a termination verdict
        if (interview.status === 'terminated') {
            await Interview.findByIdAndUpdate(req.params.id, {
                codeSubmissions: safeJsonStringify(codeAnswers) ?? interview.codeSubmissions,
                mcqAnswers: safeJsonStringify(mcqAnswers) ?? interview.mcqAnswers
            });
            return res.json({ success: true, status: 'terminated' });
        }

        const dur = interview.startTime ? Math.max(0, Math.floor((now - interview.startTime) / 1000)) : 0;
        await Interview.findByIdAndUpdate(req.params.id, {
            status: 'completed',
            codeSubmissions: safeJsonStringify(codeAnswers),
            mcqAnswers: safeJsonStringify(mcqAnswers),
            endTime: now,
            actualDuration: dur
        });
        roomAnomalyHistory.delete(String(req.params.id));
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Ask or assign a question to an interview session
const handleAssignQuestionToInterview = async (req, res) => {
    try {
        const { questionId, title, description, type, difficulty, topic, starterCode, options, testCases } = req.body || {};
        if (!isValidObjectId(req.params.id)) {
            return res.status(400).json({ error: 'Invalid interview id.' });
        }
        const interview = await Interview.findById(req.params.id);
        if (!interview) return res.status(404).json({ error: 'Interview not found' });

        let question = null;
        if (questionId && isValidObjectId(questionId)) {
            question = await Question.findById(questionId);
        }

        if (!question) {
            if (typeof title !== 'string' || !title.trim() || typeof description !== 'string' || !description.trim()) {
                return res.status(400).json({ error: 'A question title and description are required.' });
            }
            const safeType = type && QUESTION_TYPES.includes(type) ? type : 'coding';
            const safeDifficulty = difficulty && QUESTION_DIFFICULTIES.includes(difficulty) ? difficulty : 'medium';
            question = await Question.create({
                title: title.trim(),
                description: description.trim(),
                type: safeType,
                difficulty: safeDifficulty,
                topic: typeof topic === 'string' && topic.trim() ? topic.trim() : 'General',
                starterCode: typeof starterCode === 'string' ? starterCode : (safeType === 'coding' ? '// Write your code solution here\n' : ''),
                options: Array.isArray(options) ? options : [],
                testCases: Array.isArray(testCases) ? testCases : [],
                createdBy: interview.interviewerId
            });
        }

        // Add to interview questions list if not already present
        if (!interview.questions.some(q => String(q) === String(question._id))) {
            interview.questions.push(question._id);
            await interview.save();
        }

        // Notify connected candidate immediately over WebSocket proctor namespace
        proctorNamespace.to(String(interview._id)).emit('question_assigned', question);
        console.log(`[PROCTOR] Question "${question.title}" assigned to interview ${interview._id}`);

        res.json({ success: true, question });
    } catch (err) {
        if (err?.name === 'ValidationError') {
            return res.status(400).json({ error: publicErrorMessage(err) });
        }
        res.status(500).json({ error: publicErrorMessage(err) });
    }
};

app.post('/api/interviews/:id/ask-question', handleAssignQuestionToInterview);
app.post('/api/interviews/:id/assign-question', handleAssignQuestionToInterview);

// Update interviewer notes / rating / decision
app.patch('/api/interviews/:id/notes', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const { interviewerNotes, interviewerRating, decision } = req.body || {};
        if (decision !== undefined && !INTERVIEW_DECISIONS.includes(decision)) {
            return res.status(400).json({ error: `Invalid decision. Allowed: ${INTERVIEW_DECISIONS.filter(Boolean).join(', ')}` });
        }
        const update = {};
        if (interviewerNotes !== undefined) update.interviewerNotes = String(interviewerNotes ?? '');
        if (interviewerRating !== undefined) {
            if (interviewerRating === null || interviewerRating === '') {
                update.interviewerRating = null;
            } else {
                const r = Number(interviewerRating);
                if (!Number.isFinite(r) || r < 1 || r > 5) {
                    return res.status(400).json({ error: 'interviewerRating must be between 1 and 5.' });
                }
                update.interviewerRating = r;
            }
        }
        if (decision !== undefined) update.decision = decision;

        const updated = await Interview.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after', runValidators: true });
        if (!updated) return res.status(404).json({ error: 'Interview not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Save AI evaluation results
app.patch('/api/interviews/:id/ai-eval', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const { aiEvaluation, aiOverallScore, aiSummary } = req.body || {};
        const update = {};
        if (aiEvaluation !== undefined) update.aiEvaluation = safeJsonStringify(aiEvaluation);
        if (aiOverallScore !== undefined) {
            update.aiOverallScore = aiOverallScore === null ? null : clampNumber(aiOverallScore, 0, 100, null);
        }
        if (aiSummary !== undefined) update.aiSummary = String(aiSummary ?? '');
        const updated = await Interview.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after', runValidators: true });
        if (!updated) return res.status(404).json({ error: 'Interview not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Get logs for an interview
app.get('/api/interviews/:id/logs', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const logs = await Log.find({ interviewId: req.params.id }).sort({ timestamp: -1 }).limit(100);
        res.json(logs.map(l => ({
            id: l._id, interview_id: l.interviewId,
            timestamp: l.timestamp, event: l.anomalyType,
            severity: l.severity, confidence: l.confidence, details: l.details
        })));
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Get all recent incidents across interviews for live monitoring audit drawer
app.get('/api/incidents', async (req, res) => {
    try {
        const logs = await Log.find().sort({ timestamp: -1 }).limit(60);
        res.json(logs.map(l => ({
            id: l._id,
            interviewId: String(l.interviewId),
            roomId: String(l.interviewId),
            candidateId: String(l.interviewId),
            timestamp: l.timestamp,
            event: l.anomalyType,
            severity: l.severity,
            confidence: l.confidence,
            details: l.details
        })));
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Get interview details with questions
app.get('/api/interviews/:id', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const interview = await Interview.findById(req.params.id)
            .populate('candidateId', 'username fullname email')
            .populate('interviewerId', 'username fullname company')
            .populate('questions');
        if (!interview) return res.status(404).json({ error: 'Not found' });
        res.json(interview);
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Post warning to candidate
app.post('/api/interviews/:id/warning', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const { message, warningType } = req.body || {};
        const interview = await Interview.findById(req.params.id);
        if (!interview) return res.status(404).json({ error: 'Interview not found' });

        const log = await Log.create({
            interviewId: interview._id,
            anomalyType: warningType || 'PROCTOR_WARNING',
            severity: 'medium',
            confidence: 1.0,
            details: message || 'Warning issued by proctor'
        });

        const alertData = {
            roomId: String(interview._id),
            event: warningType || 'PROCTOR_WARNING',
            severity: 'medium',
            details: message || 'Proctor warning issued',
            message: message || 'Proctor warning issued',
            timestamp: log.timestamp,
            logId: log._id,
            candidateId: interview.candidateId
        };

        proctorNamespace.to(String(interview._id)).emit('candidate_warning', alertData);
        proctorNamespace.to(String(interview._id)).emit('proctor_alert', alertData);
        proctorNamespace.emit('global_proctor_alert', alertData);

        res.json({ success: true, log });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Flag incident manually
app.post('/api/interviews/:id/incident', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const { tag, severity = 'medium', details, penalty = 5 } = req.body || {};
        const safePenalty = clampPenalty(penalty, 5);
        const safeTag = typeof tag === 'string' && tag.trim() ? tag.trim() : 'MANUAL_FLAG';
        const safeSeverity = LOG_SEVERITIES.includes(severity) ? severity : 'medium';
        const safeDetails = typeof details === 'string' && details.trim() ? details.trim() : null;
        const interview = await Interview.findById(req.params.id);
        if (!interview) return res.status(404).json({ error: 'Interview not found' });

        const log = await Log.create({
            interviewId: interview._id,
            anomalyType: safeTag,
            severity: safeSeverity,
            confidence: 1.0,
            details: safeDetails || `Manual incident flag: ${safeTag}`
        });

        const updatedInterview = await applyTrustPenalty(interview._id, safePenalty);
        const updatedScore = updatedInterview ? updatedInterview.trustScore : Math.max(0, (interview.trustScore ?? 100) - safePenalty);

        const alertData = {
            roomId: String(interview._id),
            event: safeTag,
            severity: log.severity,
            confidence: 1.0,
            details: safeDetails || `Flagged: ${safeTag}`,
            timestamp: log.timestamp,
            logId: log._id,
            penalty: safePenalty,
            candidateId: interview.candidateId,
            trustScore: updatedScore
        };

        proctorNamespace.to(String(interview._id)).emit('proctor_alert', alertData);
        proctorNamespace.to(String(interview._id)).emit('score_update', {
            roomId: String(interview._id),
            score: updatedScore
        });
        proctorNamespace.emit('global_proctor_alert', alertData);

        res.json({ success: true, log, updatedScore });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// ── Question Bank ────────────────────────────────────────────────────────────

app.get('/api/questions', async (req, res) => {
    try {
        const { type, difficulty, topic, search } = req.query;
        const filter = {};
        if (type) filter.type = type;
        if (difficulty) filter.difficulty = difficulty;
        if (topic) filter.topic = new RegExp(escapeRegex(topic), 'i');
        if (search) {
            const safeSearch = new RegExp(escapeRegex(search), 'i');
            filter.$or = [
                { title: safeSearch },
                { description: safeSearch },
                { tags: { $in: [safeSearch] } }
            ];
        }
        const questions = await Question.find(filter).sort({ createdAt: -1 });
        res.json(questions);
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

function pickQuestionFields(body = {}, { requireCore = false } = {}) {
    const { title, description, type, difficulty, topic, language, starterCode, solutionCode, testCases, options, timeLimit, tags, company, createdBy } = body || {};
    const fields = {};
    if (title !== undefined) fields.title = typeof title === 'string' ? title.trim() : '';
    if (description !== undefined) fields.description = typeof description === 'string' ? description.trim() : '';
    if (type !== undefined) fields.type = type;
    if (difficulty !== undefined) fields.difficulty = difficulty;
    if (topic !== undefined) fields.topic = typeof topic === 'string' ? topic.trim() : 'General';
    if (language !== undefined) fields.language = typeof language === 'string' ? language.trim() : 'javascript';
    if (starterCode !== undefined) fields.starterCode = typeof starterCode === 'string' ? starterCode : '';
    if (solutionCode !== undefined) fields.solutionCode = typeof solutionCode === 'string' ? solutionCode : '';
    if (testCases !== undefined && Array.isArray(testCases)) fields.testCases = testCases;
    if (options !== undefined && Array.isArray(options)) fields.options = options;
    if (timeLimit !== undefined) fields.timeLimit = clampNumber(timeLimit, 1, 240, 30);
    if (tags !== undefined && Array.isArray(tags)) fields.tags = tags.map(String);
    if (company !== undefined) fields.company = typeof company === 'string' ? company.trim() : '';
    if (createdBy !== undefined && isValidObjectId(createdBy)) fields.createdBy = createdBy;
    if (requireCore && (!fields.title || !fields.description)) {
        return { error: 'Question title and description are required.' };
    }
    if (fields.type !== undefined && !QUESTION_TYPES.includes(fields.type)) {
        return { error: `Invalid question type. Allowed: ${QUESTION_TYPES.join(', ')}` };
    }
    if (fields.difficulty !== undefined && !QUESTION_DIFFICULTIES.includes(fields.difficulty)) {
        return { error: `Invalid difficulty. Allowed: ${QUESTION_DIFFICULTIES.join(', ')}` };
    }
    return { fields };
}

app.post('/api/questions', async (req, res) => {
    try {
        const { fields, error } = pickQuestionFields(req.body, { requireCore: true });
        if (error) return res.status(400).json({ error });
        const q = await Question.create(fields);
        res.status(201).json(q);
    } catch (err) {
        if (err?.name === 'ValidationError' || err?.name === 'CastError') {
            return res.status(400).json({ error: publicErrorMessage(err) });
        }
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

app.put('/api/questions/:id', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid question id' });
        const { fields, error } = pickQuestionFields(req.body, { requireCore: false });
        if (error) return res.status(400).json({ error });
        if (fields.title !== undefined && !fields.title) return res.status(400).json({ error: 'Question title cannot be empty.' });
        if (fields.description !== undefined && !fields.description) return res.status(400).json({ error: 'Question description cannot be empty.' });
        const q = await Question.findByIdAndUpdate(req.params.id, fields, { returnDocument: 'after', runValidators: true });
        if (!q) return res.status(404).json({ error: 'Question not found' });
        res.json(q);
    } catch (err) {
        if (err?.name === 'ValidationError' || err?.name === 'CastError') {
            return res.status(400).json({ error: publicErrorMessage(err) });
        }
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

app.delete('/api/questions/:id', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid question id' });
        const q = await Question.findByIdAndDelete(req.params.id);
        if (!q) return res.status(404).json({ error: 'Question not found' });
        await Interview.updateMany({ questions: req.params.id }, { $pull: { questions: req.params.id } });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// Assign questions to an interview
app.post('/api/interviews/:id/questions', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const { questionIds } = req.body || {};
        if (!Array.isArray(questionIds) || questionIds.some(id => !isValidObjectId(id))) {
            return res.status(400).json({ error: 'questionIds must be an array of valid ObjectIds.' });
        }
        const updated = await Interview.findByIdAndUpdate(req.params.id, { questions: questionIds }, { returnDocument: 'after' });
        if (!updated) return res.status(404).json({ error: 'Interview not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// ── Chat ─────────────────────────────────────────────────────────────────────

app.get('/api/interviews/:id/chat', async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid interview id' });
        const messages = await Chat.find({ interviewId: req.params.id })
            .populate('senderId', 'username fullname role')
            .sort({ timestamp: 1 });
        res.json(messages);
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// ── Reports ──────────────────────────────────────────────────────────────────

app.get('/api/reports', async (req, res) => {
    try {
        const interviews = await Interview.find({})
            .populate('candidateId', 'username fullname email')
            .populate('interviewerId', 'username fullname')
            .populate('questions')
            .sort({ date: -1 });
        const validInterviews = interviews.filter(i => i.candidateId);
        const interviewIds = validInterviews.map(i => i._id);
        const logCounts = interviewIds.length > 0
            ? await Log.aggregate([
                { $match: { interviewId: { $in: interviewIds } } },
                { $group: { _id: '$interviewId', count: { $sum: 1 } } }
            ])
            : [];
        const countMap = new Map(logCounts.map(row => [String(row._id), row.count]));

        const results = validInterviews.map(i => ({
            interviewId: i._id,
            candidateId: i.candidateId._id,
            name: i.candidateId.username,
            fullname: i.candidateId.fullname,
            email: i.candidateId.email,
            interviewerName: i.interviewerId?.fullname || 'Unknown',
            trustScore: i.trustScore,
            aiOverallScore: i.aiOverallScore,
            aiSummary: i.aiSummary,
            aiEvaluation: i.aiEvaluation,
            codeSubmissions: i.codeSubmissions,
            questions: i.questions,
            anomalies: countMap.get(String(i._id)) || 0,
            status: i.status,
            decision: i.decision,
            interviewerRating: i.interviewerRating,
            interviewerNotes: i.interviewerNotes,
            jobRole: i.jobRole,
            jobLevel: i.jobLevel,
            date: i.date,
            scheduledAt: i.scheduledAt,
            duration: i.duration,
            actualDuration: i.actualDuration
        }));
        res.json(results);
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// ── Analytics ────────────────────────────────────────────────────────────────

app.get('/api/analytics/stats', async (req, res) => {
    try {
        const totalCandidates = await User.countDocuments({ role: 'candidate' });
        const totalInterviewers = await User.countDocuments({ role: 'interviewer' });
        const activeSessions = await Interview.countDocuments({ status: 'active' });
        const scheduledSessions = await Interview.countDocuments({ status: 'scheduled' });
        const completedSessions = await Interview.countDocuments({ status: 'completed' });
        const totalLogs = await Log.countDocuments();
        const highSeverityLogs = await Log.countDocuments({ severity: 'high' });
        const hireCount = await Interview.countDocuments({ decision: 'hire' });
        const rejectCount = await Interview.countDocuments({ decision: 'reject' });

        const anomalyBreakdown = await Log.aggregate([
            { $group: { _id: '$anomalyType', count: { $sum: 1 } } },
            { $sort: { count: -1 } }
        ]);

        const avgTrustResult = await Interview.aggregate([
            { $group: { _id: null, avg: { $avg: '$trustScore' } } }
        ]);
        const avgTrustScore = avgTrustResult.length > 0 ? Math.round(avgTrustResult[0].avg) : 100;

        // Interview trend over last 7 days
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const trend = await Interview.aggregate([
            { $match: { date: { $gte: sevenDaysAgo } } },
            { $group: { _id: { $dateToString: { format: '%m/%d', date: '$date' } }, count: { $sum: 1 } } },
            { $sort: { _id: 1 } }
        ]);

        res.json({
            totalCandidates, totalInterviewers, activeSessions, scheduledSessions,
            completedSessions, totalLogs, highSeverityLogs, anomalyBreakdown, avgTrustScore,
            hireCount, rejectCount, trend
        });
    } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err) });
    }
});

// ── Code Execution Proxy (Judge0) ────────────────────────────────────────────

app.post('/api/run-code', aiRateLimiter, async (req, res) => {
    try {
        const { code, language, stdin } = req.body || {};
        if (typeof code !== 'string' || !code.trim()) {
            return res.status(400).json({ error: 'Code is required.' });
        }
        const JUDGE0_KEY = configuredSecret('JUDGE0_API_KEY');

        // Language ID mapping (Judge0 CE)
        const langMap = {
            'javascript': 63,
            'python': 71,
            'java': 62,
            'cpp': 54,
            'c': 50,
            'go': 60,
            'ruby': 72,
            'rust': 73,
            'typescript': 74,
            'csharp': 51
        };

        const normalizedLang = String(language || 'javascript').trim().toLowerCase();
        const languageId = langMap[normalizedLang] || 63;

        if (!JUDGE0_KEY) {
            const GEMINI_KEY = getGeminiKey();
            if (GEMINI_KEY) {
                try {
                    const prompt = `You are a virtual code compiler, interpreter, and execution sandbox.
Your task is to run the following code in the specified language, using the provided standard input (stdin) if applicable.
Compile/interpret the code and compute the exact standard output (stdout) and standard error (stderr) that would be produced by a real runtime environment.

Requirements:
1. If the code contains syntax errors, compilation errors, or runtime errors, set "stderr" to the error details and set "status" to {"id": 11, "description": "Runtime Error"} or {"id": 6, "description": "Compilation Error"}.
2. Otherwise, capture all standard output in the "stdout" field and set "status" to {"id": 3, "description": "Accepted"}.
3. The response MUST be a single valid JSON object matching the exact structure below. Do not output any other text, markdown formatting (such as \`\`\`json), or explanations.

Response Structure:
{
  "status": {
    "id": 3,
    "description": "Accepted"
  },
  "stdout": "the output here",
  "stderr": null,
  "time": "0.120",
  "memory": 2048
}

Language: ${normalizedLang}
Stdin: ${stdin || ''}
Code:
${code}`;

                    const geminiRes = await fetch(
                        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_KEY}`,
                        {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                contents: [{ parts: [{ text: prompt }] }],
                                generationConfig: { responseMimeType: 'application/json' }
                            }),
                            signal: AbortSignal.timeout(15000)
                        }
                    );

                    if (geminiRes.ok) {
                        const geminiData = await geminiRes.json().catch(() => ({}));
                        const text = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
                        if (text) {
                            const parsed = JSON.parse(cleanJsonText(text));
                            if (parsed && typeof parsed === 'object') {
                                return res.json(parsed);
                            }
                        }
                    }
                } catch (geminiErr) {
                    console.error('Gemini code execution simulation failed:', sanitizeError(geminiErr?.message || String(geminiErr), GEMINI_KEY));
                }
            }

            // Service unavailable — return calm, generic user message without env/provider details
            return res.status(503).json({
                error: 'Code execution service is currently unavailable. Please try again later.'
            });
        }

        const submitRes = await fetch('https://judge0-ce.p.rapidapi.com/submissions?base64_encoded=false&wait=true', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-RapidAPI-Host': 'judge0-ce.p.rapidapi.com',
                'X-RapidAPI-Key': JUDGE0_KEY
            },
            body: JSON.stringify({
                source_code: code,
                language_id: languageId,
                stdin: stdin || '',
                cpu_time_limit: 5,
                memory_limit: 128000
            }),
            signal: AbortSignal.timeout(15000)
        });

        const result = await submitRes.json().catch(() => ({}));
        if (!submitRes.ok) {
            console.warn('[RUN-CODE] Upstream error:', sanitizeError(result?.message || 'Execution failed', JUDGE0_KEY));
            return res.status(submitRes.status >= 500 ? 503 : 400).json({
                error: 'Unable to execute code right now. Please try again.'
            });
        }
        res.json(result);
    } catch (err) {
        console.error('[RUN-CODE] Error:', sanitizeError(err?.message, configuredSecret('JUDGE0_API_KEY')));
        res.status(500).json({ error: 'Unable to execute code right now. Please try again.' });
    }
});

// ── AI Evaluation (Hybrid: Gemini 2.5 Flash if key present, Smart Synthesis Engine fallback) ──

app.post('/api/ai/evaluate', aiRateLimiter, async (req, res) => {
    try {
        const { interviewId, submissions = [], questions = [] } = req.body || {};
        const GEMINI_KEY = getGeminiKey();
        const safeQuestions = Array.isArray(questions) ? questions : [];
        const safeSubmissions = Array.isArray(submissions) || (submissions && typeof submissions === 'object') ? submissions : [];

        let interview = null;
        let candidateName = 'Candidate';
        let jobRole = 'Software Engineer';
        let trustScore = 100;

        if (interviewId && isValidObjectId(interviewId)) {
            try {
                interview = await Interview.findById(interviewId).populate('candidateId', 'username fullname');
                if (interview) {
                    candidateName = interview.candidateId?.fullname || interview.candidateId?.username || 'Candidate';
                    jobRole = interview.jobRole || 'Software Engineer';
                    trustScore = interview.trustScore !== undefined ? interview.trustScore : 100;
                }
            } catch {}
        }

        let evaluation = null;

        // 1. If Gemini key is configured, attempt live Google Gemini LLM evaluation
        if (GEMINI_KEY) {
            try {
                const prompt = `You are an expert technical interviewer evaluating a software engineering candidate. 
Evaluate the following code submissions objectively and return a JSON response.

Candidate: ${candidateName}
Role: ${jobRole}
Session Integrity Score: ${trustScore}%

Questions and Submissions:
${safeQuestions.map((q, i) => `
Question ${i+1}: ${q?.title || `Question ${i+1}`} (${q?.difficulty || 'medium'}, ${q?.topic || 'General'})
Description: ${q?.description || ''}
Candidate's Answer: 
\`\`\`
${Array.isArray(safeSubmissions) ? (safeSubmissions[i] || '(No answer provided)') : (safeSubmissions[q?._id || q?.id || i] || '(No answer provided)')}
\`\`\`
`).join('\n---\n')}

Return a JSON object with this exact structure:
{
  "perQuestion": [
    {
      "questionTitle": "...",
      "correctness": 0-10,
      "efficiency": 0-10,
      "codeQuality": 0-10,
      "feedback": "Brief specific feedback",
      "aiDetected": false,
      "strengths": ["..."],
      "improvements": ["..."]
    }
  ],
  "overallScore": 0-100,
  "technicalLevel": "junior|mid|senior|principal",
  "summary": "2-3 sentence overall assessment",
  "recommendation": "hire|consider|reject",
  "strengthAreas": ["..."],
  "weaknessAreas": ["..."]
}`;

                const geminiRes = await fetch(
                    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_KEY}`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            contents: [{ parts: [{ text: prompt }] }],
                            generationConfig: { responseMimeType: 'application/json' }
                        }),
                        signal: AbortSignal.timeout(20000)
                    }
                );

                const geminiData = await geminiRes.json().catch(() => ({}));
                if (geminiRes.ok) {
                    const text = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (text) {
                        const parsed = JSON.parse(cleanJsonText(text));
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                            evaluation = parsed;
                            evaluation.source = 'gemini';
                        }
                    }
                } else {
                    console.warn('[AI-EVALUATE] Gemini API error, activating Smart Evaluation Engine fallback:', sanitizeError(geminiData.error?.message, GEMINI_KEY));
                }
            } catch (geminiErr) {
                console.warn('[AI-EVALUATE] Gemini request failed, activating Smart Evaluation Engine fallback:', sanitizeError(geminiErr?.message, GEMINI_KEY));
            }
        }

        // 2. Fallback to Smart Technical & Proctoring Evaluation Engine (Zero setup / Instant)
        if (!evaluation) {
            evaluation = generateSmartEvaluation({
                interviewId,
                submissions: safeSubmissions,
                questions: safeQuestions,
                candidateName,
                jobRole,
                trustScore
            });
        }

        // Save evaluation to DB (only when interviewId is a valid ObjectId)
        if (interviewId && isValidObjectId(interviewId)) {
            await Interview.findByIdAndUpdate(interviewId, {
                aiEvaluation: JSON.stringify(evaluation.perQuestion),
                aiOverallScore: evaluation.overallScore,
                aiSummary: evaluation.summary
            });
        }

        res.json({ success: true, source: evaluation.source || 'smart_synthesis_engine', evaluation });
    } catch (err) {
        const sanitized = sanitizeError(err?.message, getGeminiKey());
        console.error('[AI-EVALUATE] Error:', sanitized);
        res.status(500).json({ error: 'Unable to complete the evaluation right now. Please try again.' });
    }
});

// AI Question Generator (Hybrid: live AI if configured, built-in standard engine fallback)
app.post('/api/ai/generate-questions', aiRateLimiter, async (req, res) => {
    const { jobRole = 'Software Engineer', jobLevel = 'senior', topics = ['Algorithms', 'System Design'], count = 3 } = req.body || {};
    const safeCount = Math.floor(clampNumber(count, 1, 10, 3));
    const GEMINI_KEY = getGeminiKey();

    // 1. If Gemini key is configured, attempt live Google Gemini generation
    if (GEMINI_KEY) {
        try {
            const prompt = `Generate ${safeCount} technical interview questions for a ${jobLevel}-level ${jobRole} position.
Focus topics: ${Array.isArray(topics) ? topics.join(', ') : topics}.

Return a JSON array where each item has:
{
  "title": "Question title",
  "description": "Full question description with constraints",
  "type": "coding|mcq|system_design|behavioral",
  "difficulty": "easy|medium|hard",
  "topic": "Topic name",
  "starterCode": "// starter code if coding question",
  "tags": ["tag1", "tag2"]
}`;

            const geminiRes = await fetch(
                `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_KEY}`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: { responseMimeType: 'application/json' }
                    }),
                    signal: AbortSignal.timeout(20000)
                }
            );

            const geminiData = await geminiRes.json().catch(() => ({}));
            if (geminiRes.ok) {
                const text = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
                if (text) {
                    const questions = JSON.parse(cleanJsonText(text));
                    if (Array.isArray(questions)) {
                        return res.json({ success: true, source: 'gemini', questions });
                    }
                }
            } else {
                console.warn('[AI-GENERATE] Gemini API returned error, activating Smart Question Engine fallback:', sanitizeError(geminiData.error?.message, GEMINI_KEY));
            }
        } catch (err) {
            console.warn('[AI-GENERATE] Gemini request failed, activating Smart Question Engine fallback:', sanitizeError(err.message, GEMINI_KEY));
        }
    }

    // 2. Built-in Smart Synthesis Generator (Zero setup / Instant fallback)
    try {
        const questions = generateSmartQuestions({ jobRole, jobLevel, topics, count: safeCount });
        return res.json({
            success: true,
            source: 'smart_synthesis_engine',
            questions
        });
    } catch (genErr) {
        console.error('[AI-GENERATE] Question generation error:', genErr);
        res.status(500).json({ success: false, error: 'Failed to generate questions' });
    }
});

// AI Interview Co-Pilot (get follow-up questions)
app.post('/api/ai/suggest-followup', aiRateLimiter, async (req, res) => {
    try {
        const { question = 'Technical coding problem', candidateAnswer = '', jobRole = 'Software Engineer' } = req.body || {};
        const GEMINI_KEY = getGeminiKey();

        // 1. If Gemini key is available, query Gemini
        if (GEMINI_KEY) {
            try {
                const prompt = `You are an expert technical interviewer. The candidate is applying for ${jobRole || 'Software Engineer'}.

Original Question: "${question}"
Candidate's Answer: "${candidateAnswer}"

Based on their answer, suggest 3 sharp follow-up questions to probe deeper. Return JSON array of strings.`;

                const geminiRes = await fetch(
                    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_KEY}`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            contents: [{ parts: [{ text: prompt }] }],
                            generationConfig: { responseMimeType: 'application/json' }
                        }),
                        signal: AbortSignal.timeout(20000)
                    }
                );

                const geminiData = await geminiRes.json().catch(() => ({}));
                if (geminiRes.ok) {
                    const text = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (text) {
                        const suggestions = JSON.parse(cleanJsonText(text));
                        if (Array.isArray(suggestions)) {
                            return res.json({ success: true, source: 'gemini', suggestions });
                        }
                    }
                }
            } catch (gemErr) {
                console.warn('[AI-FOLLOWUP] Gemini error, using smart synthesis fallback:', sanitizeError(gemErr?.message, GEMINI_KEY));
            }
        }

        // 2. Smart Synthesis Follow-up Generator (Zero setup / Instant)
        const role = String(jobRole).toLowerCase();
        const baseSuggestions = [
            `Can you walk through your edge-case handling if the input scale increases to 10^7 elements?`,
            `What is the theoretical Big-O time and space complexity of your current implementation, and could we trade memory to make it faster?`,
            `How would you test this function in a CI/CD pipeline, and what mock fixtures or boundary inputs would you check?`
        ];

        if (role.includes('frontend') || role.includes('react')) {
            baseSuggestions[1] = `How would you prevent unnecessary component re-renders or memoize this computation in React?`;
        } else if (role.includes('backend') || role.includes('system')) {
            baseSuggestions[1] = `How would you architect concurrency control or database transactions if multiple users execute this simultaneously?`;
        }

        res.json({
            success: true,
            source: 'smart_synthesis_engine',
            suggestions: baseSuggestions
        });
    } catch (err) {
        console.error('[AI-FOLLOWUP] Error:', err);
        res.status(500).json({ error: 'Failed to generate follow-up suggestions' });
    }
});

// ── Gemini Secure Server-Side Proxy & Status Routes ──────────────────────────

// Status route: returns clean public availability status with no key fragments or internal details
const handleAiStatus = (req, res) => {
    const key = getGeminiKey();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
        aiEnabled: Boolean(key),
        mode: key ? 'live' : 'standard'
    });
};
app.get('/api/ai/status', handleAiStatus);
app.get('/api/gemini/status', handleAiStatus);

// Authenticated server-side proxy: executes AI requests without exposing credentials or internals
const handleGeminiProxy = async (req, res) => {
    const GEMINI_KEY = getGeminiKey();
    if (!GEMINI_KEY) {
        return res.status(503).json({
            success: false,
            error: 'AI assistant service is currently unavailable.'
        });
    }

    try {
        const {
            model = 'gemini-2.5-flash',
            contents,
            prompt,
            generationConfig,
            systemInstruction
        } = req.body || {};

        let payloadContents = contents;
        if (!payloadContents && typeof prompt === 'string' && prompt.trim()) {
            payloadContents = [{ parts: [{ text: prompt }] }];
        }

        if (!payloadContents || !Array.isArray(payloadContents) || payloadContents.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Please provide a valid prompt to continue.'
            });
        }

        const safeModel = String(model).replace(/[^a-zA-Z0-9._-]/g, '') || 'gemini-2.5-flash';
        const requestPayload = { contents: payloadContents };

        if (generationConfig && typeof generationConfig === 'object') {
            requestPayload.generationConfig = generationConfig;
        }
        if (systemInstruction) {
            requestPayload.systemInstruction = typeof systemInstruction === 'string'
                ? { parts: [{ text: systemInstruction }] }
                : systemInstruction;
        }

        const geminiRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${safeModel}:generateContent?key=${GEMINI_KEY}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestPayload),
                signal: AbortSignal.timeout(20000)
            }
        );

        const geminiData = await geminiRes.json().catch(() => ({}));
        if (!geminiRes.ok) {
            const rawMsg = geminiData.error?.message || 'AI proxy request failed';
            console.warn('[AI-PROXY] Upstream error:', sanitizeError(rawMsg, GEMINI_KEY));
            return res.status(502).json({ success: false, error: 'Unable to complete the request right now. Please try again.' });
        }

        const candidateText = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '';
        res.json({
            success: true,
            text: candidateText
        });
    } catch (err) {
        const sanitized = sanitizeError(err?.message, GEMINI_KEY);
        console.error('[AI-PROXY] Error:', sanitized);
        res.status(500).json({ success: false, error: 'Unable to complete the request right now. Please try again.' });
    }
};

app.post('/api/ai/proxy', aiRateLimiter, requireAuth, handleGeminiProxy);
app.post('/api/gemini', aiRateLimiter, requireAuth, handleGeminiProxy);

// ─── WebSocket Namespaces ─────────────────────────────────────────────────────

// Signaling for WebRTC
const signalingNamespace = io.of('/signaling');
signalingNamespace.on('connection', (socket) => {
    console.log('[SIGNAL] Connected:', socket.id);
    socket.on('join_room', (roomId) => {
        const normalizedRoomId = String(roomId || '').trim();
        if (!normalizedRoomId) return;
        const room = signalingNamespace.adapter.rooms.get(normalizedRoomId);
        const hasPeer = Boolean(room && room.size > 0);
        socket.join(normalizedRoomId);
        if (hasPeer) socket.emit('peer_present');
        socket.to(normalizedRoomId).emit('user_joined', socket.id);
        console.log(`[SIGNAL] ${socket.id} joined room ${normalizedRoomId}`);
    });
    socket.on('offer', (data) => {
        if (!data?.roomId) return;
        socket.to(String(data.roomId)).emit('offer', data);
    });
    socket.on('answer', (data) => {
        if (!data?.roomId) return;
        socket.to(String(data.roomId)).emit('answer', data);
    });
    socket.on('ice_candidate', (data) => {
        if (!data?.roomId) return;
        socket.to(String(data.roomId)).emit('ice_candidate', data);
    });
    // Fail-safe video relay over Socket.IO (for networks where UDP WebRTC is restricted)
    const handleRelayFrame = (data) => {
        if (data?.roomId) {
            socket.to(String(data.roomId)).emit('remote_frame', data);
        }
    };
    socket.on('relay_frame', handleRelayFrame);
    socket.on('video_frame', handleRelayFrame);
    socket.on('call_action', (data) => {
        if (data && data.roomId) {
            socket.to(String(data.roomId)).emit('call_action', data);
        }
    });
    socket.on('interviewer_started', (data) => {
        const roomId = String(data?.roomId || '').trim();
        if (!roomId) return;
        socket.to(roomId).emit('interviewer_started', data);
        proctorNamespace.to(roomId).emit('interviewer_started', {
            roomId,
            interviewerName: data.interviewerName || 'The interviewer'
        });
    });
    socket.on('disconnecting', () => {
        for (const room of socket.rooms) {
            if (room !== socket.id) {
                socket.to(room).emit('user_left', socket.id);
            }
        }
    });
    socket.on('disconnect', () => console.log('[SIGNAL] Disconnected:', socket.id));
});

// Proctoring events
const proctorNamespace = io.of('/proctor');
proctorNamespace.on('connection', (socket) => {
    console.log('[PROCTOR] Connected:', socket.id);

    socket.on('join_room', (roomId) => {
        const normalizedRoomId = String(roomId || '').trim();
        if (!normalizedRoomId) return;
        socket.join(normalizedRoomId);
        console.log(`[PROCTOR] ${socket.id} joined room ${normalizedRoomId}`);
    });

    socket.on('interviewer_started', (data) => {
        const roomId = String(data?.roomId || '').trim();
        if (!roomId) return;
        proctorNamespace.to(roomId).emit('interviewer_started', {
            roomId,
            interviewerName: data.interviewerName || 'The interviewer'
        });
    });

    socket.on('terminate_interview', async (data) => {
        try {
            const { roomId, reason, decision } = data || {};
            if (!roomId || !isValidObjectId(roomId)) return;
            const safeDecision = decision && INTERVIEW_DECISIONS.includes(decision) ? decision : 'reject';
            const safeReason = reason ? String(reason) : '';
            const now = new Date();
            const interview = await Interview.findById(roomId);
            if (!interview) return;

            const dur = interview.startTime ? Math.max(0, Math.floor((now - interview.startTime) / 1000)) : 0;
            const noteAddition = safeReason ? `\n[Terminated by Interviewer: ${safeReason}]` : '\n[Terminated by Interviewer]';

            await Interview.findByIdAndUpdate(roomId, {
                status: 'terminated',
                decision: safeDecision,
                endTime: now,
                actualDuration: dur,
                interviewerNotes: (interview.interviewerNotes || '') + noteAddition
            }, { runValidators: true });

            roomAnomalyHistory.delete(String(roomId));

            // Broadcast to all participants in the room
            proctorNamespace.to(String(roomId)).emit('interview_terminated', {
                roomId: String(roomId),
                reason: safeReason || 'Session terminated by interviewer.',
                decision: safeDecision,
                timestamp: now
            });
            console.log(`[SOCKET-PROCTOR] Interview ${roomId} terminated by interviewer.`);
        } catch (err) {
            console.error('[SOCKET-PROCTOR] Error in terminate_interview:', err.message);
        }
    });

    socket.on('assign_question', (data) => {
        const roomId = String(data?.roomId || '').trim();
        if (!roomId || !data?.question) return;
        socket.to(roomId).emit('question_assigned', data.question);
        console.log(`[PROCTOR] Question assigned in room ${roomId}: ${data.question.title || 'Untitled'}`);
    });

    socket.on('answer_update', (data) => {
        const roomId = String(data?.roomId || '').trim();
        if (!roomId || data.questionId === undefined || data.questionId === null || data.questionId === '') return;
        socket.to(roomId).emit('answer_updated', {
            questionId: String(data.questionId),
            questionIndex: Number.isInteger(data.questionIndex) ? data.questionIndex : null,
            answer: typeof data.answer === 'string' ? data.answer : '',
            answerType: data.answerType || 'code',
            updatedAt: new Date().toISOString()
        });
    });

    socket.on('anomaly_alert', async (data) => {
        try {
            if (!data?.roomId || !isValidObjectId(data.roomId)) return;
            const roomId = String(data.roomId);
            const interview = await Interview.findById(roomId);
            if (!interview) return;

            const safeSeverity = LOG_SEVERITIES.includes(data.severity) ? data.severity : 'medium';
            const safeConfidence = clampNumber(data.confidence, 0, 1, 1.0);
            const safeEvent = typeof data.event === 'string' && data.event.trim() ? data.event.trim() : 'ANOMALY';
            const safeDetails = typeof data.details === 'string' ? data.details : '';

            const newLog = await Log.create({
                interviewId: interview._id,
                anomalyType: safeEvent,
                severity: safeSeverity,
                confidence: safeConfidence,
                details: safeDetails
            });

            const penalty = safeSeverity === 'high' ? 10 : safeSeverity === 'medium' ? 5 : 1;
            const updatedInterview = await applyTrustPenalty(interview._id, penalty);
            const updatedScore = updatedInterview ? updatedInterview.trustScore : Math.max(0, (interview.trustScore ?? 100) - penalty);

            const alertPayload = {
                ...data,
                roomId,
                event: safeEvent,
                severity: safeSeverity,
                confidence: safeConfidence,
                details: safeDetails,
                logId: newLog._id,
                timestamp: newLog.timestamp,
                trustScore: updatedScore
            };

            // Broadcast alert to room
            socket.to(roomId).emit('proctor_alert', alertPayload);

            // Broadcast score update to entire room
            proctorNamespace.to(roomId).emit('score_update', {
                roomId,
                score: updatedScore
            });

            // Global alert for interviewer monitoring feed
            proctorNamespace.emit('global_proctor_alert', {
                ...alertPayload,
                candidateId: interview.candidateId
            });

            console.log(`[PROCTOR] Anomaly: ${safeEvent} (${safeSeverity}) — Trust: ${updatedScore}`);
        } catch (err) {
            console.error('[PROCTOR] Error processing anomaly:', err.message);
        }
    });

    socket.on('send_warning', async (data) => {
        try {
            const { roomId, message, warningType } = data || {};
            if (!roomId || !isValidObjectId(roomId)) return;
            const interview = await Interview.findById(roomId);
            if (!interview) return;

            const safeMessage = typeof message === 'string' && message.trim() ? message.trim() : 'Warning issued by proctor';
            const newLog = await Log.create({
                interviewId: interview._id,
                anomalyType: typeof warningType === 'string' && warningType.trim() ? warningType.trim() : 'PROCTOR_WARNING',
                severity: 'medium',
                confidence: 1.0,
                details: safeMessage
            });

            const alertData = {
                roomId: String(roomId),
                event: newLog.anomalyType,
                severity: 'medium',
                details: safeMessage,
                message: safeMessage,
                timestamp: newLog.timestamp,
                logId: newLog._id,
                candidateId: interview.candidateId
            };

            proctorNamespace.to(String(roomId)).emit('candidate_warning', alertData);
            proctorNamespace.to(String(roomId)).emit('proctor_alert', alertData);
            proctorNamespace.emit('global_proctor_alert', alertData);
            console.log(`[PROCTOR] Warning sent to room ${roomId}: ${safeMessage}`);
        } catch (err) {
            console.error('[PROCTOR] Error in send_warning:', err.message);
        }
    });

    socket.on('flag_incident', async (data) => {
        try {
            const { roomId, tag, severity = 'medium', details, penalty = 5 } = data || {};
            if (!roomId || !isValidObjectId(roomId)) return;
            const interview = await Interview.findById(roomId);
            if (!interview) return;

            const safeSeverity = LOG_SEVERITIES.includes(severity) ? severity : 'medium';
            const safePenalty = clampPenalty(penalty, 5);
            const safeTag = typeof tag === 'string' && tag.trim() ? tag.trim() : 'MANUAL_FLAG';
            const safeDetails = typeof details === 'string' && details.trim() ? details.trim() : `Manual incident flag: ${safeTag}`;

            const newLog = await Log.create({
                interviewId: interview._id,
                anomalyType: safeTag,
                severity: safeSeverity,
                confidence: 1.0,
                details: safeDetails
            });

            const updatedInterview = await applyTrustPenalty(interview._id, safePenalty);
            const updatedScore = updatedInterview ? updatedInterview.trustScore : Math.max(0, (interview.trustScore ?? 100) - safePenalty);

            const alertData = {
                roomId: String(roomId),
                event: safeTag,
                severity: safeSeverity,
                details: safeDetails,
                timestamp: newLog.timestamp,
                logId: newLog._id,
                penalty: safePenalty,
                candidateId: interview.candidateId,
                trustScore: updatedScore
            };

            proctorNamespace.to(String(roomId)).emit('proctor_alert', alertData);
            proctorNamespace.to(String(roomId)).emit('score_update', {
                roomId: String(roomId),
                score: updatedScore
            });
            proctorNamespace.emit('global_proctor_alert', alertData);
            console.log(`[PROCTOR] Incident flagged in room ${roomId}: ${safeTag} (-${safePenalty})`);
        } catch (err) {
            console.error('[PROCTOR] Error in flag_incident:', err.message);
        }
    });

    socket.on('disconnect', () => console.log('[PROCTOR] Disconnected:', socket.id));
});

// Chat namespace
const chatNamespace = io.of('/chat');
chatNamespace.on('connection', (socket) => {
    socket.on('join_room', (roomId) => {
        const normalizedRoomId = String(roomId || '').trim();
        if (!normalizedRoomId) return;
        socket.join(normalizedRoomId);
    });

    socket.on('send_message', async (data) => {
        try {
            const { interviewId, senderId, senderRole, senderName, message } = data || {};
            if (!isValidObjectId(interviewId) || !isValidObjectId(senderId)) return;
            if (!['candidate', 'interviewer'].includes(senderRole)) return;
            if (typeof message !== 'string' || !message.trim()) return;

            const trimmedMessage = message.trim();
            const msg = await Chat.create({
                interviewId,
                senderId,
                senderRole,
                message: trimmedMessage
            });
            chatNamespace.to(String(interviewId)).emit('new_message', {
                id: msg._id,
                senderRole,
                senderName: typeof senderName === 'string' ? senderName : senderRole,
                message: trimmedMessage,
                timestamp: msg.timestamp
            });
        } catch (err) {
            console.error('[CHAT] Error:', err.message);
        }
    });

    socket.on('disconnect', () => {});
});

// ─── Electron Client On-Demand Launch & Candidate Session ─────────────────────
let latestActiveTerminalSession = null;

function cleanJsonText(rawText) {
    if (!rawText) return '{}';
    let cleaned = rawText.trim();
    if (cleaned.startsWith('```json')) {
        cleaned = cleaned.replace(/^```json\s*/, '').replace(/\s*```$/, '');
    } else if (cleaned.startsWith('```')) {
        cleaned = cleaned.replace(/^```\s*/, '').replace(/\s*```$/, '');
    }
    return cleaned.trim();
}

app.post('/api/launch-electron', async (req, res) => {
    try {
        const { username, role, interviewId } = req.body || {};
        if (typeof username !== 'string' || !username.trim()) {
            return res.status(400).json({ error: 'Username is required' });
        }
        const safeUser = username.trim().replace(/[^a-zA-Z0-9._@-]/g, '');
        if (!safeUser) {
            return res.status(400).json({ error: 'Username contains no valid characters.' });
        }

        const user = await User.findOne({ username: username.trim() });
        const userRole = role || user?.role || 'candidate';
        let finalInterviewId = interviewId && isValidObjectId(interviewId) ? String(interviewId) : null;

        // If candidate and no interviewId supplied, check database or auto-provision
        if (userRole === 'candidate' && !finalInterviewId) {
            if (user) {
                const existingInt = await Interview.findOne({ candidateId: user._id, status: { $ne: 'cancelled' } }).sort({ date: -1 });
                if (existingInt) {
                    finalInterviewId = String(existingInt._id);
                } else {
                    const newInt = await Interview.create({
                        candidateId: user._id,
                        jobRole: user.jobTitle || 'Software Engineer',
                        status: 'scheduled',
                        questions: [],
                        trustScore: 100
                    });
                    finalInterviewId = String(newInt._id);
                    console.log(`[LAUNCH] Auto-created interview ${finalInterviewId} for candidate ${safeUser}`);
                }
            }
        }

        latestActiveTerminalSession = {
            username: username.trim(),
            role: ['candidate', 'interviewer', 'admin'].includes(userRole) ? userRole : 'candidate',
            interviewId: finalInterviewId || null,
            fullname: user?.fullname || username.trim(),
            timestamp: Date.now()
        };

        const electronDir = path.join(__dirname, '..', 'electron-client');
        const electronExe = path.join(electronDir, 'node_modules', 'electron', 'dist', 'electron.exe');
        console.log(`[LAUNCH] Spawning Electron terminal for "${safeUser}" (role: ${latestActiveTerminalSession.role}, interview: ${finalInterviewId || 'none'})...`);

        let child;
        const safeRole = latestActiveTerminalSession.role;
        const safeInterviewId = finalInterviewId ? String(finalInterviewId).replace(/[^a-zA-Z0-9_-]/g, '') : '';
        if (fs.existsSync(electronExe)) {
            // Direct launch of Electron binary — fast, reliable, bypasses shell escaping
            child = spawn(electronExe, ['.', `--user=${safeUser}`, `--role=${safeRole}`, `--interview=${safeInterviewId}`], {
                cwd: electronDir,
                detached: true,
                stdio: 'ignore'
            });
        } else {
            // Safe fallback without cmd.exe string interpolation
            const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
            child = spawn(npmCmd, ['start', '--', `--user=${safeUser}`, `--role=${safeRole}`, `--interview=${safeInterviewId}`], {
                cwd: electronDir,
                detached: true,
                stdio: 'ignore'
            });
        }
        child.on('error', (spawnErr) => {
            console.error('[LAUNCH] Child process spawn error:', spawnErr.message);
        });
        child.unref();

        res.json({
            success: true,
            message: 'Electron terminal launched successfully',
            session: latestActiveTerminalSession
        });
    } catch (err) {
        console.error('[LAUNCH] Error launching electron:', err);
        res.status(500).json({ error: 'Unable to launch the candidate terminal right now. Please try again.' });
    }
});

app.get('/api/auth/terminal-session', (req, res) => {
    if (!latestActiveTerminalSession) {
        return res.json({ active: false });
    }
    if (Date.now() - latestActiveTerminalSession.timestamp > 900000) {
        latestActiveTerminalSession = null;
        return res.json({ active: false });
    }
    res.json({ active: true, session: latestActiveTerminalSession });
});

app.get('/api/candidate/active-session', (req, res) => {
    if (!latestActiveTerminalSession) {
        return res.json({ active: false });
    }
    if (Date.now() - latestActiveTerminalSession.timestamp > 900000) {
        latestActiveTerminalSession = null;
        return res.json({ active: false });
    }
    res.json({ active: true, session: latestActiveTerminalSession });
});

// ─── Real-Time AI Proctor Frame Analysis (Gemini Multimodal Vision — Accuracy-Optimized) ──

// Temporal smoothing state: track consecutive anomaly counts per room
const roomAnomalyHistory = new Map(); // roomId → { lastAnomalyType, consecutiveCount, lastAlertTime }

const ROOM_HISTORY_TTL_MS = 60 * 60 * 1000;
function getRoomHistory(roomId) {
    const now = Date.now();
    if (roomAnomalyHistory.size > 500) {
        for (const [k, v] of roomAnomalyHistory.entries()) {
            if (now - (v.lastSeen || 0) > ROOM_HISTORY_TTL_MS) roomAnomalyHistory.delete(k);
        }
    }
    if (!roomAnomalyHistory.has(roomId)) {
        roomAnomalyHistory.set(roomId, {
            lastAnomalyType: null,
            consecutiveCount: 0,
            lastAlertTime: 0,
            lastNormalCount: 0,
            lastSeen: now
        });
    }
    const entry = roomAnomalyHistory.get(roomId);
    entry.lastSeen = now;
    return entry;
}

// Minimum consecutive anomaly frames before triggering an alert
const CONSECUTIVE_THRESHOLD = 2;
// Minimum confidence to act on a result
const CONFIDENCE_THRESHOLD = 0.80;
// Cooldown between alerts of the same type (ms)
const ALERT_COOLDOWN_MS = 25000;

app.post('/api/proctor/analyze-frame', aiRateLimiter, async (req, res) => {
    try {
        const { image, roomId } = req.body || {};
        if (typeof image !== 'string' || !image.trim()) {
            return res.status(400).json({ error: 'Image data is required' });
        }

        const GEMINI_KEY = getGeminiKey();
        if (!GEMINI_KEY) {
            return res.json({
                hasGemini: false,
                analyzed: false,
                message: 'Automated visual monitoring is unavailable right now.'
            });
        }

        const base64Data = image.replace(/^data:image\/\w+;base64,/, '');

        // ── PHASE 1: Fast analysis with lightweight model ──────────────────
        const analysisPrompt = `You are an expert, highly accurate AI exam proctor analyzing a candidate's webcam feed during an online exam.

REAL-WORLD CONTEXT:
The candidate is sitting at a computer solving problems. Natural behaviors such as blinking, glancing at the keyboard while typing, reading across different areas of the monitor, slight head tilts, adjusting spectacles, touching face/chin, or shifting posture in their chair are 100% NORMAL and MUST NEVER BE FLAGGED.

Analyze this frame with high precision:
1. faceCount (integer): Number of distinct real human faces clearly visible. Count ONLY real people physically present. Shadows, monitor reflections, glasses reflections, or wall posters do NOT count. Normal single candidate = 1.
2. faceDetected (boolean): true if the candidate is present in front of the camera (even if slightly off-center or tilted). Only set false if the candidate has completely walked away or left the desk empty.
3. lookingAway (boolean): true ONLY if the candidate's head is turned severely away from the computer (more than ~65-70 degrees, clearly looking backwards, sideways, or talking to someone off-camera). Looking down at keys, writing on a scratchpad, or reading the screen is NORMAL (lookingAway: false).
4. guestDetected (boolean): true ONLY if a second distinct person is clearly standing or sitting beside the candidate aiding them.
5. suspiciousObjects (array of strings): List ONLY clearly visible unauthorized cheat devices actively in use: "mobile_phone" (holding/looking at phone), "earphones" (earbuds in ear), "cheat_sheets" (unauthorized paper notes being read). Empty array [] if clean. Pens, water bottles, spectacles, mouse, headphones if required are clean.
6. motionAnomaly (boolean): true ONLY for wild, erratic, or suspicious dodging behavior. Normal movements are false.
7. lightingCondition: "normal" (clear/visible), "dark" (dim room, face still visible), or "obstructed" (camera lens physically taped, covered, or pitch black).

Respond with valid JSON:
{
  "faceCount": 1,
  "faceDetected": true,
  "lookingAway": false,
  "guestDetected": false,
  "suspiciousObjects": [],
  "motionAnomaly": false,
  "lightingCondition": "normal",
  "confidence": 0.95
}

Be conservative, accurate, and fair. Prioritize high accuracy and avoid false alarms.`;

        // Use gemini-2.0-flash for fast initial screening
        const fastModel = 'gemini-2.5-flash';
        const geminiRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${fastModel}:generateContent?key=${GEMINI_KEY}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{
                        parts: [
                            { text: analysisPrompt },
                            { inline_data: { mime_type: 'image/jpeg', data: base64Data } }
                        ]
                    }],
                    generationConfig: {
                        response_mime_type: "application/json",
                        temperature: 0.05
                    }
                }),
                signal: AbortSignal.timeout(15000)
            }
        );

        if (!geminiRes.ok) {
            const errData = await geminiRes.json().catch(() => ({}));
            throw new Error(sanitizeError(errData.error?.message || 'Gemini vision request failed', GEMINI_KEY));
        }

        const data = await geminiRes.json();
        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawText) {
            return res.json({
                success: true, hasGemini: true, analyzed: false,
                result: { alert: null, severity: null, penalty: 0, eventCode: null, skipped: 'empty_response' }
            });
        }
        const cleaned = cleanJsonText(rawText);
        const result = JSON.parse(cleaned);

        // ── Confidence gating: ignore low-confidence results ──────────────
        const parsedConf = Number(result.confidence);
        const confidence = Number.isFinite(parsedConf) ? Math.min(1, Math.max(0, parsedConf)) : 0.5;
        if (confidence < CONFIDENCE_THRESHOLD) {
            return res.json({
                success: true, hasGemini: true, analyzed: true,
                result: { ...result, alert: null, severity: null, penalty: 0, eventCode: null, skipped: 'low_confidence' }
            });
        }

        // ── Determine if there's a violation ──────────────────────────────
        let eventCode = null;
        let alert = null;
        let severity = null;
        let penalty = 0;

        const suspiciousObjects = Array.isArray(result.suspiciousObjects) ? result.suspiciousObjects : [];
        if (result.lightingCondition === 'obstructed') {
            eventCode = 'camera_obstructed'; alert = 'Camera appears obstructed or covered'; severity = 'high'; penalty = 10;
        } else if (result.faceCount === 0 || result.faceDetected === false) {
            eventCode = 'no_face'; alert = 'Face not detected — candidate may be away from camera'; severity = 'high'; penalty = 10;
        } else if (result.faceCount > 1 || result.guestDetected === true) {
            eventCode = 'multiple_faces'; alert = 'Additional person may be present in frame'; severity = 'high'; penalty = 10;
        } else if (suspiciousObjects.length > 0) {
            eventCode = 'suspicious_material'; alert = 'Possible unauthorized material: ' + suspiciousObjects.join(', '); severity = 'high'; penalty = 10;
        } else if (result.lookingAway === true) {
            eventCode = 'off_screen_gaze'; alert = 'Candidate looking significantly away from screen'; severity = 'medium'; penalty = 5;
        } else if (result.motionAnomaly === true) {
            eventCode = 'abnormal_movement'; alert = 'Unusual movement pattern detected'; severity = 'medium'; penalty = 5;
        }

        // ── Temporal smoothing: require consecutive frames ────────────────
        const history = getRoomHistory(roomId || 'default');
        const now = Date.now();

        if (eventCode) {
            // Same anomaly as last frame? Increment counter
            if (history.lastAnomalyType === eventCode) {
                history.consecutiveCount++;
            } else {
                // Different anomaly or first occurrence — reset
                history.lastAnomalyType = eventCode;
                history.consecutiveCount = 1;
            }
            history.lastNormalCount = 0;

            // Only alert if we've seen this anomaly for CONSECUTIVE_THRESHOLD frames in a row
            if (history.consecutiveCount < CONSECUTIVE_THRESHOLD) {
                // Not enough consecutive detections — suppress alert
                result.alert = null;
                result.severity = null;
                result.penalty = 0;
                result.eventCode = null;
                result.suppressed = `Waiting for ${CONSECUTIVE_THRESHOLD - history.consecutiveCount} more confirmations`;

                return res.json({ success: true, hasGemini: true, analyzed: true, result });
            }

            // Check cooldown — don't spam the same alert type
            if (now - history.lastAlertTime < ALERT_COOLDOWN_MS) {
                result.alert = null;
                result.severity = null;
                result.penalty = 0;
                result.eventCode = null;
                result.suppressed = 'Alert cooldown active';

                return res.json({ success: true, hasGemini: true, analyzed: true, result });
            }

            // ── PHASE 2: For high-severity alerts, verify with a more accurate model ──
            let verified = true;
            if (severity === 'high') {
                try {
                    const verifyModel = 'gemini-2.5-flash';
                    const verifyPrompt = `You are verifying a potential exam proctoring violation flagged by an initial AI scan.

The initial scan detected: "${alert}"
Event: ${eventCode}, Confidence: ${confidence}

Please re-analyze this webcam frame carefully. The candidate is taking an online exam at their desk.

Answer these specific questions:
1. How many distinct real human faces are clearly visible? (Do NOT count reflections, posters, or shadows)
2. Is the candidate's face visible and looking generally toward their screen?
3. Are there any clearly unauthorized items actively being used (phone in hand, earbuds in ears, notes being read)?

Based on your analysis, is this violation CONFIRMED or is it a FALSE POSITIVE?

Respond with JSON:
{
  "confirmed": true/false,
  "actualFaceCount": number,
  "reasoning": "Brief explanation",
  "confidence": 0.0-1.0
}`;

                    const verifyRes = await fetch(
                        `https://generativelanguage.googleapis.com/v1beta/models/${verifyModel}:generateContent?key=${GEMINI_KEY}`,
                        {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                contents: [{
                                    parts: [
                                        { text: verifyPrompt },
                                        { inline_data: { mime_type: 'image/jpeg', data: base64Data } }
                                    ]
                                }],
                                generationConfig: {
                                    response_mime_type: "application/json",
                                    temperature: 0.05
                                }
                            }),
                            signal: AbortSignal.timeout(15000)
                        }
                    );

                    if (verifyRes.ok) {
                        const verifyData = await verifyRes.json();
                        const verifyText = verifyData.candidates?.[0]?.content?.parts?.[0]?.text;
                        if (verifyText) {
                            const verifyResult = JSON.parse(cleanJsonText(verifyText));
                            const parsedVerifyConf = Number(verifyResult.confidence);
                            const verifyConf = Number.isFinite(parsedVerifyConf) ? parsedVerifyConf : 0;
                            if (verifyResult.confirmed === false || verifyConf < 0.70) {
                                verified = false;
                                console.log(`[PROCTOR-AI] High-severity alert "${eventCode}" was NOT confirmed by verification model. Suppressing.`);
                            } else {
                                console.log(`[PROCTOR-AI] High-severity alert "${eventCode}" CONFIRMED by verification model.`);
                            }
                        }
                    }
                } catch (verifyErr) {
                    // Verification failed — proceed with caution, still allow the alert
                    console.warn('[PROCTOR-AI] Verification model call failed:', sanitizeError(verifyErr.message, GEMINI_KEY));
                }
            }

            if (!verified) {
                // Verification model says false positive — suppress
                history.consecutiveCount = 0;
                history.lastAnomalyType = null;
                result.alert = null;
                result.severity = null;
                result.penalty = 0;
                result.eventCode = null;
                result.suppressed = 'Verification model rejected — false positive';

                return res.json({ success: true, hasGemini: true, analyzed: true, result });
            }

            // ── CONFIRMED ALERT — broadcast to room ──────────────────────
            history.lastAlertTime = now;

            result.alert = alert;
            result.severity = severity;
            result.penalty = penalty;
            result.eventCode = eventCode;

            if (roomId && isValidObjectId(roomId)) {
                const interviewExists = await Interview.findById(roomId).select('_id candidateId');
                if (interviewExists) {
                    const detailsText = `AI Proctor: ${alert}.${suspiciousObjects.length ? ' Items: ' + suspiciousObjects.join(', ') : ''}`;
                    const newLog = await Log.create({
                        interviewId: roomId,
                        anomalyType: eventCode,
                        severity: severity,
                        confidence: confidence,
                        details: detailsText.trim()
                    });

                    // Apply penalty to trust score atomically clamped to [0, 100]
                    const updated = await applyTrustPenalty(roomId, penalty);

                    proctorNamespace.to(String(roomId)).emit('proctor_alert', {
                        roomId: String(roomId),
                        event: eventCode,
                        severity: severity,
                        confidence: confidence,
                        logId: newLog._id,
                        details: newLog.details,
                        timestamp: newLog.timestamp,
                        source: 'gemini_ai'
                    });

                    if (updated) {
                        proctorNamespace.to(String(roomId)).emit('score_update', {
                            roomId: String(roomId),
                            score: Math.max(0, updated.trustScore)
                        });
                    }
                }
            }
        } else {
            // Normal frame — reset anomaly tracking
            history.lastNormalCount++;
            if (history.lastNormalCount >= 2) {
                history.lastAnomalyType = null;
                history.consecutiveCount = 0;
            }
            result.alert = null;
            result.severity = null;
            result.penalty = 0;
            result.eventCode = null;
        }

        res.json({ success: true, hasGemini: true, analyzed: true, result });
    } catch (err) {
        const sanitized = sanitizeError(err?.message, getGeminiKey());
        console.error('[PROCTOR-FRAME] Error:', sanitized);
        res.status(500).json({ error: 'Unable to analyze frame right now.' });
    }
});

// ─── Global Error Handler (malformed JSON, payload too large, etc.) ──────────
app.use((err, req, res, next) => {
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
        return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    if (err?.type === 'entity.too.large') {
        return res.status(413).json({ error: 'Payload too large' });
    }
    console.error('[SERVER] Unhandled error:', sanitizeError(err?.message || String(err), getGeminiKey()));
    res.status(err?.status || 500).json({ error: 'Internal server error' });
});

// ─── Start Server ─────────────────────────────────────────────────────────────
function startListening() {
    server.listen(PORT, () => {
        const geminiKey = getGeminiKey();
        console.log(`🚀 ProctorAI Backend v2.0 running on port ${PORT}`);
        console.log(`   API: http://localhost:${PORT}`);
        console.log(`   AI Mode: ${geminiKey ? 'Live' : 'Standard'}`);
    });
}

if (require.main === module) {
    bootstrap();
}

module.exports = {
    app,
    server,
    io,
    bootstrap,
    helpers: {
        clampNumber,
        clampPenalty,
        applyTrustPenalty,
        getGeminiKey,
        maskSecret,
        sanitizeError,
        sanitizeInput,
        publicErrorMessage,
        signToken,
        verifyToken,
        revokeToken,
        cleanJsonText,
        hashPassword,
        verifyPassword,
        isValidObjectId,
        escapeRegex,
        roomAnomalyHistory,
        cleanupLegacyDemoData
    }
};
