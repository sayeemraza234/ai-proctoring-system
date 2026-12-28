/**
 * MongoDB Startup Helper
 *
 * Priority:
 *   1. Use MONGO_URI from .env if set (supports MongoDB Atlas)
 *   2. Try connecting to local MongoDB (localhost:27017)
 *   3. Fall back to mongodb-memory-server only when explicitly enabled for local development
 *
 * Production must use a persistent MongoDB URI.
 */

const mongoose = require('mongoose');
const dns = require('dns');

function sanitizeMongoUri(uri) {
    if (!uri || typeof uri !== 'string') return '';
    return uri.replace(/\/\/([^:/?#\s]+):([^@/?#\s]+)@/, '//$1:***@');
}

async function startMongoDB() {
    const MONGO_URI = process.env.MONGO_URI || '';

    // ── Option 1: Explicit URI in .env (Atlas or custom host) ───────────────
    if (MONGO_URI && MONGO_URI.trim()) {
        const trimmedUri = MONGO_URI.trim();
        const isSrv = trimmedUri.includes('mongodb+srv://');
        const isAtlas = trimmedUri.includes('mongodb.net') || isSrv;
        console.log('📡 Connecting to MongoDB URI from .env...');
        if (isAtlas) console.log('   ☁️  MongoDB Atlas detected');

        // On Windows, local router DNS often fails SRV records with ECONNREFUSED.
        // Only override DNS resolvers when connecting to an Atlas SRV URI.
        if (isSrv) {
            try {
                dns.setServers(['8.8.8.8', '1.1.1.1']);
            } catch {}
        }

        try {
            await mongoose.connect(trimmedUri, {
                serverSelectionTimeoutMS: 15000,
                connectTimeoutMS: 15000
            });
            console.log('✅ Connected to MongoDB:', isAtlas ? 'Atlas Cloud ☁️' : sanitizeMongoUri(trimmedUri));
            return sanitizeMongoUri(trimmedUri);
        } catch (err) {
            console.warn('⚠️  MongoDB URI connection failed:', err.message.split('\n')[0]);
            if (isAtlas) {
                console.warn('');
                console.warn('   Atlas troubleshooting:');
                console.warn('   • Go to cloud.mongodb.com → Network Access → Add IP Address → Allow from Anywhere (0.0.0.0/0)');
                console.warn('   • Make sure your cluster is NOT paused (click "Resume" if needed)');
                console.warn('   • Verify username/password in the MONGO_URI');
                console.warn('');
                console.warn('   ⚠️  In-memory fallback is disabled unless ALLOW_IN_MEMORY_DB=true (or non-production default).');
            }
            // Fall through to local / optional dev fallback
        }
    }

    // ── Option 2: Local MongoDB ──────────────────────────────────────────────
    const localUri = 'mongodb://127.0.0.1:27017/ai_proctoring';
    try {
        await mongoose.connect(localUri, {
            serverSelectionTimeoutMS: 2000,
            connectTimeoutMS: 2000
        });
        console.log('✅ Connected to local MongoDB at', localUri);
        return localUri;
    } catch {
        console.warn('⚠️  Local MongoDB not available.');
    }

    const allowInMemoryEnv = String(process.env.ALLOW_IN_MEMORY_DB || '').trim().toLowerCase();
    const inMemoryDisabled =
        allowInMemoryEnv === 'false' ||
        (process.env.NODE_ENV === 'production' && allowInMemoryEnv !== 'true');

    if (inMemoryDisabled) {
        throw new Error('Persistent MongoDB is required. Set MONGO_URI, start local MongoDB, or explicitly set ALLOW_IN_MEMORY_DB=true for local development only.');
    }

    console.warn('   Using in-memory fallback for local development...');

    // ── Option 3: Explicit local development fallback ───────────────────────
    try {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        const mongod = await MongoMemoryServer.create({
            instance: { dbName: 'ai_proctoring' }
        });
        const uri = mongod.getUri();

        await mongoose.connect(uri);
        console.log('');
        console.log('🧪 ════════════════════════════════════════════════════════════');
        console.log('   Running with IN-MEMORY MongoDB (development mode)');
        console.log('   ⚠️  All data will be LOST when the server restarts.');
        console.log('   → To persist data: Set MONGO_URI in backend/.env');
        console.log('   → Or install MongoDB Community: https://www.mongodb.com/try/download/community');
        console.log('   ════════════════════════════════════════════════════════════');
        console.log('');

        // Graceful cleanup (awaited on signals to prevent orphan mongod processes)
        let stopping = false;
        const stopMemoryServer = async (signal) => {
            if (stopping) return;
            stopping = true;
            try { await mongoose.disconnect(); } catch {}
            try { await mongod.stop(); } catch {}
            if (signal) process.exit(0);
        };
        process.on('exit', () => { if (!stopping) { try { mongod.stop(); } catch {} } });
        process.once('SIGINT', () => { stopMemoryServer('SIGINT'); });
        process.once('SIGTERM', () => { stopMemoryServer('SIGTERM'); });

        return uri;
    } catch (memErr) {
        console.error('❌ Failed to start any MongoDB instance:', memErr.message);
        console.error('');
        console.error('── Fix Options ──────────────────────────────────────────────');
        console.error('  Option A (Recommended): MongoDB Atlas (free cloud DB)');
        console.error('    1. Go to https://cloud.mongodb.com and sign up');
        console.error('    2. Create a free M0 cluster');
        console.error('    3. Whitelist your IP: Network Access → Allow from Anywhere');
        console.error('    4. Set MONGO_URI in backend/.env');
        console.error('');
        console.error('  Option B: Install MongoDB Community Server');
        console.error('    https://www.mongodb.com/try/download/community');
        console.error('─────────────────────────────────────────────────────────────');
        throw memErr;
    }
}

module.exports = { startMongoDB };
