'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { io: createClient } = require(path.resolve(__dirname, '../../interviewer-dashboard/node_modules/socket.io-client'));

// Ensure tests never pick up a real external Gemini or Judge0 key from backend/.env
const ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_GEMINI_API_KEY', 'GOOGLE_API_KEY', 'JUDGE0_API_KEY', 'JWT_SECRET'];
const savedEnv = {};
process.env.JWT_SECRET = 'test-only-hmac-secret-at-least-32-chars!!';
process.env.RATE_LIMIT_AUTH_MAX = '15';

const { app, server, io, helpers } = require('../server');
const { User, Question, Interview, Log, Chat } = require('../models');
const { generateSmartEvaluation, analyzeCodeSnippet } = require('../evaluationGenerator');
const { generateSmartQuestions, QUESTION_CATALOG } = require('../questionGenerator');

let mongod;
let baseUrl;
const originalFetch = global.fetch;

function clearApiKeys() {
    for (const key of ENV_KEYS) {
        process.env[key] = '';
    }
}

async function req(method, urlPath, body, headers = {}) {
    const opts = {
        method,
        headers: { ...headers }
    };
    if (body !== undefined) {
        if (typeof body === 'string') {
            opts.body = body;
            if (!opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
        } else {
            opts.body = JSON.stringify(body);
            opts.headers['Content-Type'] = 'application/json';
        }
    }
    const res = await originalFetch(`${baseUrl}${urlPath}`, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, ok: res.ok, json, text };
}

function connectSocket(namespace, url) {
    return new Promise((resolve, reject) => {
        const socket = createClient(`${url}${namespace}`, {
            transports: ['websocket'],
            forceNew: true,
            timeout: 5000
        });
        const onConnect = () => {
            socket.off('connect_error', onError);
            resolve(socket);
        };
        const onError = (err) => {
            socket.off('connect', onConnect);
            socket.close();
            reject(err);
        };
        socket.once('connect', onConnect);
        socket.once('connect_error', onError);
    });
}

function waitForEvent(socket, event, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.off(event, handler);
            reject(new Error(`Timed out waiting for socket event "${event}"`));
        }, timeoutMs);
        const handler = (data) => {
            clearTimeout(timer);
            resolve(data);
        };
        socket.once(event, handler);
    });
}

function delay(ms) {
    return new Promise(r => setTimeout(r, ms));
}

describe('ProctorAI Backend Integration & Unit Tests', () => {
    before(async () => {
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
            process.env[key] = '';
        }

        mongod = await MongoMemoryServer.create({
            instance: { dbName: 'proctorai_test' }
        });
        await mongoose.connect(mongod.getUri());

        await new Promise((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    beforeEach(async () => {
        clearApiKeys();
        global.fetch = originalFetch;
        helpers.roomAnomalyHistory.clear();
        await Promise.all([
            User.deleteMany({}),
            Question.deleteMany({}),
            Interview.deleteMany({}),
            Log.deleteMany({}),
            Chat.deleteMany({})
        ]);
    });

    after(async () => {
        global.fetch = originalFetch;
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
        await new Promise((resolve) => io.close(() => resolve()));
        if (server.listening) {
            await new Promise((resolve) => server.close(() => resolve()));
        }
        await mongoose.disconnect();
        if (mongod) await mongod.stop();
    });

    // ── Helper Unit Tests ────────────────────────────────────────────────────
    describe('Server helpers & generators', () => {
        it('masks, sanitizes, hashes passwords, and cleans fenced JSON', () => {
            assert.equal(helpers.maskSecret(null), null);
            assert.equal(helpers.maskSecret('short'), '••••••••');
            assert.equal(helpers.maskSecret('AIzaSy1234567890ABCD'), 'AIzaSy...ABCD');
            assert.equal(helpers.sanitizeError('bad key AIzaSySECRET', 'AIzaSySECRET'), 'bad key [REDACTED_API_KEY]');
            assert.equal(helpers.cleanJsonText('```json\n{"ok":true}\n```'), '{"ok":true}');
            assert.equal(helpers.clampPenalty(-5, 5), 0);
            assert.equal(helpers.clampPenalty(150, 5), 100);
            assert.equal(helpers.clampPenalty('not-a-num', 7), 7);

            const hashed = helpers.hashPassword('s3cr3tPass!');
            assert.ok(hashed.startsWith('scrypt:'));
            assert.equal(helpers.verifyPassword('s3cr3tPass!', hashed), true);
            assert.equal(helpers.verifyPassword('wrongPass', hashed), false);
            // Legacy plaintext compatibility
            assert.equal(helpers.verifyPassword('legacy123', 'legacy123'), true);
            assert.equal(helpers.verifyPassword('legacy124', 'legacy123'), false);
        });

        it('evaluationGenerator preserves trustScore=0, detects nested loops, handles object-map submissions', () => {
            const nested = `
function pairs(arr) {
  let count = 0;
  for (let i = 0; i < arr.length; i++) {
    for (let j = i + 1; j < arr.length; j++) {
      count++;
    }
  }
  return count;
}`;
            const hashOpt = `
function twoSum(nums, target) {
  const map = new Map();
  for (let i = 0; i < nums.length; i++) {
    if (map.has(target - nums[i])) return [map.get(target - nums[i]), i];
    map.set(nums[i], i);
  }
  return [];
}`;
            const nestedRes = analyzeCodeSnippet(nested, 'Pairs');
            const hashRes = analyzeCodeSnippet(hashOpt, 'Two Sum');
            assert.ok(hashRes.efficiency > nestedRes.efficiency, 'Hash map loop should score higher efficiency than nested loop');

            const zeroTrustEval = generateSmartEvaluation({
                trustScore: 0,
                questions: [{ _id: 'q1', title: 'Q1' }, { _id: 'q2', title: 'Q2' }],
                submissions: { q1: hashOpt },
                proctoringLogs: [{ severity: 'high' }, { severity: 'high' }]
            });
            assert.match(zeroTrustEval.summary, /0% trust rating/);
            assert.match(zeroTrustEval.summary, /2 high-severity events/);
            assert.equal(zeroTrustEval.recommendation, 'reject');
            assert.equal(zeroTrustEval.perQuestion.length, 2);

            const nullTrustEval = generateSmartEvaluation({ trustScore: null, questions: [], submissions: [] });
            assert.match(nullTrustEval.summary, /100%/);
        });

        it('questionGenerator handles invalid count, empty topics, and non-string role safely', () => {
            const q1 = generateSmartQuestions({ jobRole: null, jobLevel: 'senior', topics: ['', '   '], count: 'abc' });
            assert.equal(q1.length, 3);
            const q2 = generateSmartQuestions({ jobRole: 'Backend Engineer', topics: 'redis', count: 999 });
            assert.equal(q2.length, QUESTION_CATALOG.length);
            assert.equal(q2[0].title.includes('Rate Limiter'), true);
        });
    });

    // ── Health & Status ──────────────────────────────────────────────────────
    describe('Health & AI status endpoints', () => {
        it('returns service health, strict security headers, and clean non-secret AI status', async () => {
            const rawRoot = await originalFetch(`${baseUrl}/`);
            assert.equal(rawRoot.status, 200);
            assert.equal(rawRoot.headers.get('x-powered-by'), null);
            assert.equal(rawRoot.headers.get('x-content-type-options'), 'nosniff');
            assert.equal(rawRoot.headers.get('x-frame-options'), 'DENY');
            assert.equal(rawRoot.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
            assert.ok(rawRoot.headers.get('permissions-policy'));
            const rootJson = await rawRoot.json();
            assert.equal(rootJson.status, 'ok');

            const health = await req('GET', '/api/health');
            assert.equal(health.status, 200);
            assert.equal(health.json.dbReady, true);

            const aiStatus = await req('GET', '/api/ai/status');
            assert.equal(aiStatus.status, 200);
            assert.deepEqual(aiStatus.json, { aiEnabled: false, mode: 'standard' });
            assert.equal(aiStatus.json.maskedKey, undefined);

            process.env.GEMINI_API_KEY = 'AIzaSyTESTKEY1234567890WXYZ';
            const gemStatus = await req('GET', '/api/gemini/status');
            assert.equal(gemStatus.status, 200);
            assert.deepEqual(gemStatus.json, { aiEnabled: true, mode: 'live' });
            assert.doesNotMatch(gemStatus.text, /AIzaSy|WXYZ|gemini-2\.5|Render|Vercel|GEMINI_API_KEY/i);
        });

        it('returns 400 on malformed JSON payload', async () => {
            const res = await req('POST', '/api/login', '{bad json');
            assert.equal(res.status, 400);
            assert.match(res.json.error, /Invalid JSON/i);
        });
    });

    // ── Auth, Candidates, Interviewers ───────────────────────────────────────
    describe('Auth & User CRUD', () => {
        it('creates candidate with hashed password, accepts optional jobRole, logs in, and blocks injection', async () => {
            const badPass = await req('POST', '/api/candidates', { username: 'alice', password: '123' });
            assert.equal(badPass.status, 400);

            const created = await req('POST', '/api/candidates', {
                username: '  alice  ',
                password: 'password123',
                fullname: 'Alice Smith',
                email: 'alice@example.com',
                jobRole: 'Backend Engineer',
                jobLevel: 'senior'
            });
            assert.equal(created.status, 201);
            assert.equal(created.json.username, 'alice');
            assert.equal(created.json.jobRole, 'Backend Engineer');
            assert.ok(created.json.interview_id);

            // Password must be hashed in DB
            const dbUser = await User.findById(created.json._id);
            assert.ok(dbUser.password.startsWith('scrypt:'));

            // Duplicate username rejected
            const dup = await req('POST', '/api/candidates', { username: 'alice', password: 'password123' });
            assert.equal(dup.status, 400);

            // NoSQL operator injection rejected
            const inject = await req('POST', '/api/login', {
                username: { $ne: null },
                password: { $ne: null }
            });
            assert.equal(inject.status, 400);

            // Wrong password rejected
            const wrong = await req('POST', '/api/login', { username: 'alice', password: 'wrongpassword' });
            assert.equal(wrong.status, 401);

            // Valid login succeeds, returns signed JWT token + active interview, and never leaks password
            const login = await req('POST', '/api/login', { username: 'alice', password: 'password123' });
            assert.equal(login.status, 200);
            assert.equal(String(login.json.interview_id), String(created.json.interview_id));
            assert.equal(login.json.password, undefined);
            assert.ok(typeof login.json.token === 'string' && login.json.token.split('.').length === 3);

            // /api/me verifies Bearer token, blocks missing/tampered, and revokes on /api/logout
            assert.equal((await req('GET', '/api/me')).status, 401);
            assert.equal((await req('GET', '/api/me', undefined, { Authorization: 'Bearer invalid.jwt.token' })).status, 401);
            const me = await req('GET', '/api/me', undefined, { Authorization: `Bearer ${login.json.token}` });
            assert.equal(me.status, 200);
            assert.equal(me.json.username, 'alice');
            assert.equal(me.json.password, undefined);
            const logout = await req('POST', '/api/logout', {}, { Authorization: `Bearer ${login.json.token}` });
            assert.equal(logout.status, 200);
            assert.equal((await req('GET', '/api/me', undefined, { Authorization: `Bearer ${login.json.token}` })).status, 401);

            // Update candidate: clear email, reject NaN trust_score and invalid rating
            const badTrust = await req('PUT', `/api/candidates/${created.json._id}`, { trust_score: 'abc' });
            assert.equal(badTrust.status, 400);
            const badRating = await req('PUT', `/api/candidates/${created.json._id}`, { interviewerRating: 9 });
            assert.equal(badRating.status, 400);
            const updated = await req('PUT', `/api/candidates/${created.json._id}`, {
                email: '',
                trust_score: 0,
                interviewerRating: 4,
                decision: 'hold'
            });
            assert.equal(updated.status, 200);

            const detail = await req('GET', `/api/candidates/${created.json._id}`);
            assert.equal(detail.status, 200);
            assert.equal(detail.json.user.email, '');
            assert.equal(detail.json.user.password, undefined);
            assert.equal(detail.json.interviews[0].trustScore, 0);
            assert.equal(detail.json.interviews[0].interviewerRating, 4);

            // List candidates works
            const list = await req('GET', '/api/candidates');
            assert.equal(list.status, 200);
            assert.equal(list.json.length, 1);
            assert.equal(list.json[0].trust_score, 0);

            // Delete cascades interviews, logs, chats
            await Log.create({ interviewId: created.json.interview_id, anomalyType: 'tab_switch', severity: 'low' });
            const del = await req('DELETE', `/api/candidates/${created.json._id}`);
            assert.equal(del.status, 200);
            assert.equal(await Interview.countDocuments({}), 0);
            assert.equal(await Log.countDocuments({}), 0);
            assert.equal(await User.countDocuments({}), 0);

            // Invalid / missing IDs return 400 / 404
            assert.equal((await req('GET', '/api/candidates/not-an-id')).status, 400);
            assert.equal((await req('DELETE', `/api/candidates/${new mongoose.Types.ObjectId()}`)).status, 404);
        });

        it('creates interviewer and handles duplicate username', async () => {
            const res = await req('POST', '/api/interviewers', {
                username: 'bob_int',
                password: 'strongpassword',
                fullname: 'Bob Jones',
                company: 'Acme'
            });
            assert.equal(res.status, 201);
            assert.equal(res.json.role, 'interviewer');

            const dup = await req('POST', '/api/interviewers', {
                username: 'bob_int',
                password: 'strongpassword'
            });
            assert.equal(dup.status, 400);
        });
    });

    // ── Interview Lifecycle, Violations & Trust Score ────────────────────────
    describe('Interviews, violations, trust score clamping & reports', () => {
        it('validates interview creation, transitions, termination protection, and penalties', async () => {
            const cand = await req('POST', '/api/candidates', { username: 'carol', password: 'password123' });
            const candidateId = cand.json._id;

            // Validation errors
            assert.equal((await req('POST', '/api/interviews', { candidateId: 'bad' })).status, 400);
            assert.equal((await req('POST', '/api/interviews', { candidateId, jobLevel: 'wizard' })).status, 400);
            assert.equal((await req('POST', '/api/interviews', { candidateId, scheduledAt: 'not-a-date' })).status, 400);
            assert.equal((await req('POST', '/api/interviews', { candidateId, duration: -10 })).status, 400);

            const scheduled = await req('POST', '/api/interviews', {
                candidateId,
                jobRole: 'Full Stack Engineer',
                jobLevel: 'senior',
                duration: 60
            });
            assert.equal(scheduled.status, 201);
            const interviewId = scheduled.json._id;
            assert.equal(scheduled.json.status, 'scheduled');

            // Activate
            const activated = await req('POST', `/api/interviews/${interviewId}/activate`);
            assert.equal(activated.status, 200);
            assert.equal(activated.json.status, 'active');

            // Assign inline question
            const assigned = await req('POST', `/api/interviews/${interviewId}/assign-question`, {
                title: 'Two Sum',
                description: 'Find two indices summing to target',
                type: 'coding',
                difficulty: 'easy'
            });
            assert.equal(assigned.status, 200);
            assert.equal(assigned.json.question.title, 'Two Sum');

            // Notes validation & update
            assert.equal((await req('PATCH', `/api/interviews/${interviewId}/notes`, { decision: 'maybe' })).status, 400);
            assert.equal((await req('PATCH', `/api/interviews/${interviewId}/notes`, { interviewerRating: 0 })).status, 400);
            const notesOk = await req('PATCH', `/api/interviews/${interviewId}/notes`, {
                interviewerNotes: 'Strong communication',
                interviewerRating: 5,
                decision: 'hire'
            });
            assert.equal(notesOk.status, 200);

            // Incident penalties clamp properly (including concurrent requests)
            const [inc1, inc2, inc3] = await Promise.all([
                req('POST', `/api/interviews/${interviewId}/incident`, { tag: 'phone', severity: 'high', penalty: 40 }),
                req('POST', `/api/interviews/${interviewId}/incident`, { tag: 'gaze', severity: 'medium', penalty: 40 }),
                req('POST', `/api/interviews/${interviewId}/incident`, { tag: 'extra', severity: 'high', penalty: 50 })
            ]);
            assert.equal(inc1.status, 200);
            assert.equal(inc2.status, 200);
            assert.equal(inc3.status, 200);
            const afterPenalties = await req('GET', `/api/interviews/${interviewId}`);
            assert.equal(afterPenalties.json.trustScore, 0, 'Trust score must clamp atomically at 0');

            // Warning creates a log entry
            const warn = await req('POST', `/api/interviews/${interviewId}/warning`, { message: 'Please stay centered' });
            assert.equal(warn.status, 200);

            // Omitted tag/details on manual incident defaults safely (no "undefined")
            const unnamedInc = await req('POST', `/api/interviews/${interviewId}/incident`, { severity: 'low', penalty: 0 });
            assert.equal(unnamedInc.status, 200);
            assert.equal(unnamedInc.json.log.anomalyType, 'MANUAL_FLAG');
            assert.equal(unnamedInc.json.log.details, 'Manual incident flag: MANUAL_FLAG');

            // Logs, incidents, reports & analytics
            const logs = await req('GET', `/api/interviews/${interviewId}/logs`);
            assert.equal(logs.status, 200);
            assert.equal(logs.json.length, 5);

            const incidents = await req('GET', '/api/incidents');
            assert.equal(incidents.status, 200);
            assert.equal(incidents.json.length, 5);

            const reports = await req('GET', '/api/reports');
            assert.equal(reports.status, 200);
            const rep = reports.json.find(r => String(r.interviewId) === String(interviewId));
            assert.ok(rep);
            assert.equal(rep.anomalies, 5);
            assert.equal(rep.trustScore, 0);

            const stats = await req('GET', '/api/analytics/stats');
            assert.equal(stats.status, 200);
            assert.equal(stats.json.totalLogs, 5);
            assert.equal(stats.json.highSeverityLogs, 2);

            // Terminate then attempt /end — terminated status must be preserved!
            const term = await req('POST', `/api/interviews/${interviewId}/terminate`, {
                reason: 'Confirmed phone usage',
                decision: 'reject'
            });
            assert.equal(term.status, 200);
            assert.equal(term.json.interview.status, 'terminated');

            const lateEnd = await req('POST', `/api/interviews/${interviewId}/end`, {
                codeAnswers: { q1: 'console.log(1)' },
                mcqAnswers: {}
            });
            assert.equal(lateEnd.status, 200);
            assert.equal(lateEnd.json.status, 'terminated');

            const finalIv = await req('GET', `/api/interviews/${interviewId}`);
            assert.equal(finalIv.json.status, 'terminated');
            assert.equal(finalIv.json.decision, 'reject');
            assert.equal(finalIv.json.codeSubmissions, JSON.stringify({ q1: 'console.log(1)' }));
        });
    });

    // ── Question Bank CRUD ───────────────────────────────────────────────────
    describe('Question bank CRUD & regex-safe search', () => {
        it('supports create, search with special regex chars, update, assign, and cascading delete', async () => {
            const badQ = await req('POST', '/api/questions', { type: 'invalid' });
            assert.equal(badQ.status, 400);

            const created = await req('POST', '/api/questions', {
                title: 'Binary Search (O(log n))',
                description: 'Find target index in sorted array',
                type: 'coding',
                difficulty: 'easy',
                topic: 'Arrays',
                tags: ['search', 'arrays']
            });
            assert.equal(created.status, 201);
            const qId = created.json._id;

            const search = await req('GET', '/api/questions?search=(O(log');
            assert.equal(search.status, 200);
            assert.equal(search.json.length, 1);

            const updated = await req('PUT', `/api/questions/${qId}`, { difficulty: 'medium' });
            assert.equal(updated.status, 200);
            assert.equal(updated.json.difficulty, 'medium');

            const cand = await req('POST', '/api/candidates', { username: 'dave', password: 'password123' });
            const badAssign = await req('POST', `/api/interviews/${cand.json.interview_id}/questions`, { questionIds: ['not-valid'] });
            assert.equal(badAssign.status, 400);
            const assign = await req('POST', `/api/interviews/${cand.json.interview_id}/questions`, { questionIds: [qId] });
            assert.equal(assign.status, 200);

            const del = await req('DELETE', `/api/questions/${qId}`);
            assert.equal(del.status, 200);
            const iv = await req('GET', `/api/interviews/${cand.json.interview_id}`);
            assert.equal(iv.json.questions.length, 0);
        });
    });

    // ── AI Endpoints & Proctor Frame Analysis ────────────────────────────────
    describe('AI endpoints (offline fallback + mocked Gemini)', () => {
        it('handles evaluate, generate-questions, suggest-followup, proxy, and run-code', async () => {
            // Invalid interviewId should not 500
            const evalRes = await req('POST', '/api/ai/evaluate', {
                interviewId: 'not-an-objectid',
                questions: [{ title: 'Two Sum' }],
                submissions: ['function twoSum(a){ return a; }']
            });
            assert.equal(evalRes.status, 200);
            assert.equal(evalRes.json.source, 'smart_synthesis_engine');

            const genRes = await req('POST', '/api/ai/generate-questions', {
                jobRole: 'Backend Engineer',
                jobLevel: 'senior',
                topics: ['redis', ''],
                count: 2
            });
            assert.equal(genRes.status, 200);
            assert.equal(genRes.json.source, 'smart_synthesis_engine');
            assert.equal(genRes.json.questions.length, 2);

            const fuRes = await req('POST', '/api/ai/suggest-followup', {
                jobRole: 'Frontend React Engineer',
                question: 'Explain hooks',
                candidateAnswer: 'useEffect runs after render'
            });
            assert.equal(fuRes.status, 200);
            assert.equal(fuRes.json.suggestions.length, 3);
            assert.match(fuRes.json.suggestions[1], /re-renders/i);

            const proxyUnauth = await req('POST', '/api/ai/proxy', { prompt: 'hello' });
            assert.equal(proxyUnauth.status, 401);

            const authUser = await req('POST', '/api/interviewers', { username: 'ai_tester', password: 'password123' });
            assert.equal(authUser.status, 201);
            const authHeaders = { Authorization: `Bearer ${authUser.json.token}` };

            const proxyNoKey = await req('POST', '/api/ai/proxy', { prompt: 'hello' }, authHeaders);
            assert.equal(proxyNoKey.status, 503);
            assert.doesNotMatch(proxyNoKey.text, /GEMINI_API_KEY|Render|Vercel|\.env/i);

            const runMissing = await req('POST', '/api/run-code', { language: 'javascript' });
            assert.equal(runMissing.status, 400);
            const runNoKey = await req('POST', '/api/run-code', { code: 'console.log(1)', language: 'javascript' });
            assert.equal(runNoKey.status, 503);
            assert.doesNotMatch(runNoKey.text, /JUDGE0_API_KEY|\.env/i);

            // Mock Gemini returning fenced JSON
            process.env.GEMINI_API_KEY = 'AIzaSyMOCKKEY1234567890';
            global.fetch = async () => ({
                ok: true,
                json: async () => ({
                    candidates: [{
                        content: {
                            parts: [{ text: '```json\n[{"title":"Mock Q","type":"coding","difficulty":"easy"}]\n```' }]
                        }
                    }]
                })
            });
            const genMock = await req('POST', '/api/ai/generate-questions', { count: 1 });
            assert.equal(genMock.status, 200);
            assert.equal(genMock.json.source, 'gemini');
            assert.equal(genMock.json.questions[0].title, 'Mock Q');

            // Invalid body on proxy with key configured -> 400
            const proxyBad = await req('POST', '/api/ai/proxy', { prompt: '   ' }, authHeaders);
            assert.equal(proxyBad.status, 400);
        });

        it('applies confidence gating (including 0), temporal smoothing, and verification in analyze-frame', async () => {
            const missingImg = await req('POST', '/api/proctor/analyze-frame', {});
            assert.equal(missingImg.status, 400);

            const noKey = await req('POST', '/api/proctor/analyze-frame', { image: 'data:image/jpeg;base64,abc' });
            assert.equal(noKey.status, 200);
            assert.equal(noKey.json.hasGemini, false);
            assert.doesNotMatch(noKey.text, /GEMINI_API_KEY|Render|Vercel|\.env/i);

            const cand = await req('POST', '/api/candidates', { username: 'eve', password: 'password123' });
            const roomId = cand.json.interview_id;

            process.env.GEMINI_API_KEY = 'AIzaSyMOCKKEY1234567890';

            // confidence: 0 must be gated out (not defaulted to 0.5)
            global.fetch = async () => ({
                ok: true,
                json: async () => ({
                    candidates: [{
                        content: {
                            parts: [{
                                text: JSON.stringify({
                                    faceCount: 0,
                                    faceDetected: false,
                                    confidence: 0
                                })
                            }]
                        }
                    }]
                })
            });
            const lowConf = await req('POST', '/api/proctor/analyze-frame', { image: 'abc', roomId });
            assert.equal(lowConf.json.result.skipped, 'low_confidence');

            // High-confidence anomaly: frame 1 suppressed, frame 2 verified & persisted
            let callCount = 0;
            global.fetch = async () => {
                callCount++;
                const isVerifyCall = callCount === 3;
                const payload = isVerifyCall
                    ? { confirmed: true, actualFaceCount: 0, confidence: 0.92 }
                    : { faceCount: 0, faceDetected: false, lightingCondition: 'normal', suspiciousObjects: [], confidence: 0.95 };
                return {
                    ok: true,
                    json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] })
                };
            };

            const f1 = await req('POST', '/api/proctor/analyze-frame', { image: 'abc', roomId });
            assert.equal(f1.json.result.eventCode, null);
            assert.match(f1.json.result.suppressed, /confirmations/i);

            const f2 = await req('POST', '/api/proctor/analyze-frame', { image: 'abc', roomId });
            assert.equal(f2.json.result.eventCode, 'no_face');
            assert.equal(f2.json.result.penalty, 10);

            const iv = await req('GET', `/api/interviews/${roomId}`);
            assert.equal(iv.json.trustScore, 90);
            assert.equal(await Log.countDocuments({ interviewId: roomId }), 1);

            // Immediate 3rd frame suppressed by cooldown
            const f3 = await req('POST', '/api/proctor/analyze-frame', { image: 'abc', roomId });
            assert.equal(f3.json.result.eventCode, null);
            assert.match(f3.json.result.suppressed, /cooldown/i);
        });
    });

    // ── Socket.IO Real-Time Integration ──────────────────────────────────────
    describe('Socket.IO namespaces (/proctor, /signaling, /chat)', () => {
        it('relays proctoring events, updates trust score, handles warnings, chat, and WebRTC signaling', async () => {
            const cand = await req('POST', '/api/candidates', { username: 'frank', password: 'password123' });
            const roomId = String(cand.json.interview_id);
            const candId = String(cand.json._id);

            const intSig = await connectSocket('/signaling', baseUrl);
            const candSig = await connectSocket('/signaling', baseUrl);
            const intProc = await connectSocket('/proctor', baseUrl);
            const candProc = await connectSocket('/proctor', baseUrl);
            const intChat = await connectSocket('/chat', baseUrl);
            const candChat = await connectSocket('/chat', baseUrl);

            try {
                // Signaling room join, peer_present, user_joined
                const joinedPromise = waitForEvent(intSig, 'user_joined');
                intSig.emit('join_room', roomId);
                await delay(50);
                const peerPresentPromise = waitForEvent(candSig, 'peer_present');
                candSig.emit('join_room', roomId);
                await Promise.all([joinedPromise, peerPresentPromise]);

                // Offer/Answer/ICE/Relay frame
                const offerP = waitForEvent(candSig, 'offer');
                intSig.emit('offer', { roomId, signal: { type: 'offer', sdp: 'fake' } });
                assert.equal((await offerP).signal.type, 'offer');

                const frameP = waitForEvent(intSig, 'remote_frame');
                candSig.emit('relay_frame', { roomId, image: 'data:image/jpeg;base64,xyz' });
                assert.equal((await frameP).image, 'data:image/jpeg;base64,xyz');

                // Proctor room join
                intProc.emit('join_room', roomId);
                candProc.emit('join_room', roomId);
                await delay(50);

                // Answer update relay
                const ansP = waitForEvent(intProc, 'answer_updated');
                candProc.emit('answer_update', { roomId, questionId: 'q1', questionIndex: 0, answer: 'let x = 1;', answerType: 'code' });
                const ans = await ansP;
                assert.equal(ans.answer, 'let x = 1;');

                // Anomaly alert updates DB & broadcasts
                const alertP = waitForEvent(intProc, 'proctor_alert');
                const scoreP = waitForEvent(candProc, 'score_update');
                candProc.emit('anomaly_alert', { roomId, event: 'tab_switch', severity: 'high', confidence: 0.9, details: 'Switched tab' });
                const [alertEvt, scoreEvt] = await Promise.all([alertP, scoreP]);
                assert.equal(alertEvt.event, 'tab_switch');
                assert.equal(scoreEvt.score, 90);

                // Warning relay (and invalid roomId safely ignored)
                intProc.emit('send_warning', { roomId: 'invalid-id', message: 'should ignore' });
                const warnP = waitForEvent(candProc, 'candidate_warning');
                intProc.emit('send_warning', { roomId, message: 'Look at screen' });
                assert.equal((await warnP).message, 'Look at screen');

                // Chat relay & DB persistence
                intChat.emit('join_room', roomId);
                candChat.emit('join_room', roomId);
                await delay(50);
                // Invalid message ignored
                candChat.emit('send_message', { interviewId: 'bad', senderId: candId, senderRole: 'candidate', message: 'nope' });
                const msgP = waitForEvent(intChat, 'new_message');
                candChat.emit('send_message', {
                    interviewId: roomId,
                    senderId: candId,
                    senderRole: 'candidate',
                    senderName: 'Frank',
                    message: 'Hello interviewer'
                });
                const msgEvt = await msgP;
                assert.equal(msgEvt.message, 'Hello interviewer');

                const chatHistory = await req('GET', `/api/interviews/${roomId}/chat`);
                assert.equal(chatHistory.status, 200);
                assert.equal(chatHistory.json.length, 1);

                // user_left emitted on signaling disconnect
                const leftP = waitForEvent(intSig, 'user_left');
                candSig.disconnect();
                await leftP;
            } finally {
                intSig.disconnect();
                candSig.disconnect();
                intProc.disconnect();
                candProc.disconnect();
                intChat.disconnect();
                candChat.disconnect();
            }
        });
    });

    // ── Security Hardening Regression Tests ──────────────────────────────────
    describe('Security hardening (sanitization, no leaks, auth rate limit)', () => {
        it('strips prototype-pollution and NoSQL operator keys cleanly', () => {
            const payload = JSON.parse('{"ok":1,"$where":"evil","__proto__":{"polluted":true},"nested":{"$ne":null,"constructor":"bad","safe":"yes"}}');
            const cleaned = helpers.sanitizeInput(payload);
            assert.equal(cleaned.ok, 1);
            assert.equal(cleaned.$where, undefined);
            assert.equal(Object.prototype.polluted, undefined);
            assert.equal(cleaned.nested.$ne, undefined);
            assert.equal(cleaned.nested.safe, 'yes');
            assert.equal(Object.prototype.hasOwnProperty.call(cleaned.nested, 'constructor'), false);
        });

        it('enforces auth rate limiting returning 429 JSON and Retry-After header', async () => {
            let rateLimited = null;
            for (let i = 0; i < 20; i++) {
                const res = await originalFetch(`${baseUrl}/api/login`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: 'nobody', password: 'wrong' })
                });
                if (res.status === 429) {
                    rateLimited = res;
                    break;
                }
            }
            assert.ok(rateLimited, 'Expected auth endpoint to return 429 once limit is exceeded');
            assert.ok(Number(rateLimited.headers.get('retry-after')) >= 1);
            const body = await rateLimited.json();
            assert.match(body.error, /Too many requests/i);
        });
    });
});
