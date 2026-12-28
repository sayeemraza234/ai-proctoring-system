'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_GEMINI_API_KEY', 'GOOGLE_API_KEY'];
const savedEnv = {};
const originalFetch = global.fetch;

function createMockRes() {
    const res = {
        statusCode: 200,
        headers: {},
        body: undefined,
        setHeader(name, value) {
            this.headers[name.toLowerCase()] = value;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
    return res;
}

async function loadHandler(relPath) {
    const full = path.resolve(__dirname, '../../interviewer-dashboard/api', relPath);
    const mod = await import(pathToFileURL(full).href);
    return mod.default;
}

describe('Vercel Serverless API Handlers (interviewer-dashboard/api)', () => {
    beforeEach(() => {
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
            process.env[key] = '';
        }
        global.fetch = originalFetch;
    });

    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
        global.fetch = originalFetch;
    });

    it('ai/status returns clean non-secret status with security headers and rejects non-GET', async () => {
        const handler = await loadHandler('ai/status.js');

        const r1 = createMockRes();
        handler({ method: 'GET' }, r1);
        assert.equal(r1.statusCode, 200);
        assert.deepEqual(r1.body, { aiEnabled: false, mode: 'standard' });
        assert.equal(r1.headers['x-content-type-options'], 'nosniff');
        assert.equal(r1.headers['cache-control'], 'no-store');

        process.env.GEMINI_API_KEY = 'your_gemini_api_key_here';
        const r2 = createMockRes();
        handler({ method: 'GET' }, r2);
        assert.deepEqual(r2.body, { aiEnabled: false, mode: 'standard' });

        process.env.GEMINI_API_KEY = 'short';
        const rShort = createMockRes();
        handler({ method: 'GET' }, rShort);
        assert.deepEqual(rShort.body, { aiEnabled: true, mode: 'live' });

        process.env.GEMINI_API_KEY = 'AIzaSy1234567890EFGH';
        const r3 = createMockRes();
        handler({ method: 'GET' }, r3);
        assert.deepEqual(r3.body, { aiEnabled: true, mode: 'live' });
        assert.doesNotMatch(JSON.stringify(r3.body), /AIzaSy|EFGH|gemini|Vercel|maskedKey/i);

        const r405 = createMockRes();
        handler({ method: 'POST' }, r405);
        assert.equal(r405.statusCode, 405);
    });

    it('gemini proxy handles 405, 503, 400, mocked 200, and hides upstream/secret details on error', async () => {
        const handler = await loadHandler('gemini.js');

        const r405 = createMockRes();
        await handler({ method: 'GET' }, r405);
        assert.equal(r405.statusCode, 405);

        const r503 = createMockRes();
        await handler({ method: 'POST', body: { prompt: 'hi' } }, r503);
        assert.equal(r503.statusCode, 503);
        assert.doesNotMatch(r503.body.error, /GEMINI_API_KEY|Vercel/i);

        process.env.GEMINI_API_KEY = 'AIzaSySECRETKEY99999';
        const r400 = createMockRes();
        await handler({ method: 'POST', body: { prompt: '   ' } }, r400);
        assert.equal(r400.statusCode, 400);

        global.fetch = async () => ({
            ok: true,
            json: async () => ({ candidates: [{ content: { parts: [{ text: 'hello' }] } }] })
        });
        const r200 = createMockRes();
        await handler({ method: 'POST', body: { prompt: 'say hello' } }, r200);
        assert.equal(r200.statusCode, 200);
        assert.equal(r200.body.text, 'hello');
        assert.equal(r200.body.raw, undefined);

        global.fetch = async () => ({
            ok: false,
            json: async () => ({ error: { message: 'Invalid key AIzaSySECRETKEY99999' } })
        });
        const rErr = createMockRes();
        await handler({ method: 'POST', body: { prompt: 'hi' } }, rErr);
        assert.equal(rErr.statusCode, 502);
        assert.doesNotMatch(rErr.body.error, /AIzaSySECRETKEY99999|Invalid key/i);
    });

    it('ai/evaluate preserves trustScore=0, penalizes nested loops, handles fenced JSON & fallback', async () => {
        const handler = await loadHandler('ai/evaluate.js');

        const r405 = createMockRes();
        await handler({ method: 'GET' }, r405);
        assert.equal(r405.statusCode, 405);

        const rZero = createMockRes();
        await handler({
            method: 'POST',
            body: {
                trustScore: 0,
                questions: [{ _id: 'q1', title: 'Nested' }],
                submissions: {
                    q1: 'function f(a){ for (let i = 0; i < a.length; i++) { for (let j = 0; j < a.length; j++) {} } return a; }'
                }
            }
        }, rZero);
        assert.equal(rZero.statusCode, 200);
        assert.equal(rZero.body.source, 'smart_synthesis_engine');
        assert.match(rZero.body.evaluation.summary, /0% trust rating/);
        assert.equal(rZero.body.evaluation.recommendation, 'reject');

        process.env.GEMINI_API_KEY = 'AIzaSyMOCKKEY1234567890';
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                candidates: [{
                    content: {
                        parts: [{
                            text: '```json\n{"overallScore":91,"recommendation":"hire","perQuestion":[]}\n```'
                        }]
                    }
                }]
            })
        });
        const rGem = createMockRes();
        await handler({ method: 'POST', body: { questions: [], submissions: [] } }, rGem);
        assert.equal(rGem.statusCode, 200);
        assert.equal(rGem.body.source, 'gemini');
        assert.equal(rGem.body.evaluation.overallScore, 91);
    });

    it('ai/generate-questions handles invalid count, empty topics, fenced JSON & non-array fallback', async () => {
        const handler = await loadHandler('ai/generate-questions.js');

        const r405 = createMockRes();
        await handler({ method: 'GET' }, r405);
        assert.equal(r405.statusCode, 405);

        const rFallback = createMockRes();
        await handler({
            method: 'POST',
            body: { jobRole: null, topics: [''], count: 'abc' }
        }, rFallback);
        assert.equal(rFallback.statusCode, 200);
        assert.equal(rFallback.body.source, 'smart_synthesis_engine');
        assert.equal(rFallback.body.questions.length, 3);

        process.env.GEMINI_API_KEY = 'AIzaSyMOCKKEY1234567890';
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                candidates: [{
                    content: { parts: [{ text: '{"not":"an array"}' }] }
                }]
            })
        });
        const rBadShape = createMockRes();
        await handler({ method: 'POST', body: { count: 2 } }, rBadShape);
        assert.equal(rBadShape.statusCode, 200);
        assert.equal(rBadShape.body.source, 'smart_synthesis_engine');
        assert.equal(rBadShape.body.questions.length, 2);
    });

    it('ai/suggest-followup provides role-aware fallback and parses fenced Gemini JSON', async () => {
        const handler = await loadHandler('ai/suggest-followup.js');

        const r405 = createMockRes();
        await handler({ method: 'GET' }, r405);
        assert.equal(r405.statusCode, 405);

        const rBack = createMockRes();
        await handler({ method: 'POST', body: { jobRole: 'Backend Engineer' } }, rBack);
        assert.equal(rBack.statusCode, 200);
        assert.equal(rBack.body.source, 'smart_synthesis_engine');
        assert.match(rBack.body.suggestions[1], /concurrency control/i);

        process.env.GEMINI_API_KEY = 'AIzaSyMOCKKEY1234567890';
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                candidates: [{
                    content: { parts: [{ text: '```json\n["Q1?","Q2?","Q3?"]\n```' }] }
                }]
            })
        });
        const rGem = createMockRes();
        await handler({ method: 'POST', body: { question: 'LRU' } }, rGem);
        assert.equal(rGem.statusCode, 200);
        assert.equal(rGem.body.source, 'gemini');
        assert.deepEqual(rGem.body.suggestions, ['Q1?', 'Q2?', 'Q3?']);
    });
});
