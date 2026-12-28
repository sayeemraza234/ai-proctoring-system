/**
 * ProctorAI — Secure Exam Terminal Renderer
 * Handles: Login → System Check → Locked Kiosk Exam → Submission
 */

// Polyfill for simple-peer compatibility if referenced
if (typeof global === 'undefined') {
    window.global = window;
}
if (typeof process === 'undefined' || !process.env) {
    window.process = { env: {} };
}

const DEFAULT_API = 'https://ai-proctoring-system-8nma.onrender.com';

function resolveBackendUrl() {
    try {
        const raw = window.localStorage.getItem('PROCTOR_BACKEND_URL');
        if (!raw) return DEFAULT_API;
        const parsed = new URL(raw);
        const host = parsed.hostname.toLowerCase();
        const isLocal = host === 'localhost' || host === '127.0.0.1';
        if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal)) {
            return raw.replace(/\/+$/, '');
        }
    } catch {}
    return DEFAULT_API;
}

const API = resolveBackendUrl();
const TOKEN_KEY = 'proctorai_token';

function getAuthToken() {
    try {
        return window.sessionStorage.getItem(TOKEN_KEY) || window.localStorage.getItem(TOKEN_KEY) || null;
    } catch {
        return null;
    }
}

function setAuthToken(token) {
    try {
        if (token && typeof token === 'string') {
            window.sessionStorage.setItem(TOKEN_KEY, token);
        } else {
            window.sessionStorage.removeItem(TOKEN_KEY);
            window.localStorage.removeItem(TOKEN_KEY);
        }
    } catch {}
}

function clearAuthToken() {
    setAuthToken(null);
}

function getSocketOptions() {
    const token = getAuthToken();
    return token ? { auth: { token } } : undefined;
}

async function apiFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    const token = getAuthToken();
    if (token && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
    }
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401 && token && !url.endsWith('/api/login')) {
        clearAuthToken();
    }
    return res;
}

function friendlyHttpError(status, fallback) {
    if (status === 429) return 'Too many requests. Please wait a moment and try again.';
    if (status === 401) return 'Invalid credentials or expired session. Please sign in again.';
    return fallback;
}

function loadSocketIo() {
    return new Promise((resolve) => {
        if (typeof io === 'function') {
            resolve(true);
            return;
        }
        const primarySrc = `${API}/socket.io/socket.io.js`;
        const fallbackSrc = 'http://localhost:5000/socket.io/socket.io.js';

        const loadScript = (src, onFail) => {
            const s = document.createElement('script');
            s.src = src;
            s.async = true;
            s.onload = () => resolve(typeof io === 'function');
            s.onerror = onFail;
            document.head.appendChild(s);
        };

        loadScript(primarySrc, () => {
            if (primarySrc !== fallbackSrc) {
                loadScript(fallbackSrc, () => resolve(false));
            } else {
                resolve(false);
            }
        });
    });
}

let socketIoReadyPromise = loadSocketIo();
let proctorSocket = null;
let signalingSocket = null;
let rtcPeer = null;
let pendingIceCandidates = [];
let frameRelayInterval = null;
let audioProctorInterval = null;
let visionInterval = null;
let isAnalyzingFrame = false;
let audioContext = null;
let alertAudioContext = null;
let alertDialogTimeout = null;
let bannerTimeout = null;
let proctorListenersAttached = false;
let isSubmitting = false;

// ── State ─────────────────────────────────────────────────────────────────────
let currentUser = null;
let currentInterview = null;
let questions = [];
let currentQIndex = 0;
let answers = {}; // { questionKey: code/text/mcqIndex }
let trustScore = 100;
let examStartTime = null;
let timerInterval = null;
let camStream = null;
let examActive = false;
let interviewerReady = false;
let waitingProctorSocket = null;

// Mouse tracking state
let mouseLastX = null;
let mouseLastY = null;
let mouseLastT = null;
let mouseRapidCount = 0;
let mouseAlertCooldown = 0;

// ─── Utility ──────────────────────────────────────────────────────────────────
function showScreen(id) {
    document.querySelectorAll('.screen').forEach(s => {
        s.classList.remove('active');
        s.style.display = 'none';
    });
    const el = document.getElementById(id);
    if (!el) return;
    el.style.display = 'flex';
    el.classList.add('active');
    document.body.classList.toggle('exam-mode', id === 'screen-exam');
}

function ts() {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

function getQuestionKey(q, idx) {
    if (q && q._id !== undefined && q._id !== null && q._id !== '') return String(q._id);
    return String(idx);
}

function normalizeCandidate(cand, fallbackUsername, fallbackInterviewId) {
    if (!cand) {
        return {
            _id: null,
            username: fallbackUsername,
            fullname: fallbackUsername,
            role: 'candidate',
            jobRole: 'Software Engineer',
            interviewId: fallbackInterviewId || null
        };
    }
    return {
        ...cand,
        _id: cand._id || cand.id || cand.candidate_id || null,
        username: cand.username || cand.candidate_name || fallbackUsername,
        fullname: cand.fullname || cand.username || cand.candidate_name || fallbackUsername,
        role: cand.role || 'candidate',
        jobRole: cand.jobRole || cand.job_role || 'Software Engineer',
        interviewId: fallbackInterviewId || cand.interviewId || cand.interview_id || null
    };
}

function stopMediaStream() {
    if (camStream) {
        try {
            camStream.getTracks().forEach(track => track.stop());
        } catch {}
        camStream = null;
    }
    ['cam-preview', 'cam-thumb', 'cam-large', 'interviewer-video'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            try { el.srcObject = null; } catch {}
        }
    });
    const relayImg = document.getElementById('interviewer-relay-img');
    if (relayImg && relayImg.parentNode) {
        relayImg.parentNode.removeChild(relayImg);
    }
}

function closeAudioContexts() {
    if (audioContext) {
        try { audioContext.close(); } catch {}
        audioContext = null;
    }
    if (alertAudioContext) {
        try { alertAudioContext.close(); } catch {}
        alertAudioContext = null;
    }
}

function cleanupSessionResources() {
    examActive = false;
    stopStrictVisionProctoring();

    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    if (frameRelayInterval) { clearInterval(frameRelayInterval); frameRelayInterval = null; }
    if (audioProctorInterval) { clearInterval(audioProctorInterval); audioProctorInterval = null; }
    if (alertDialogTimeout) { clearTimeout(alertDialogTimeout); alertDialogTimeout = null; }
    if (bannerTimeout) { clearTimeout(bannerTimeout); bannerTimeout = null; }

    detachProctorListeners();

    if (waitingProctorSocket) {
        try { waitingProctorSocket.disconnect(); } catch {}
        waitingProctorSocket = null;
    }
    if (proctorSocket) {
        try { proctorSocket.disconnect(); } catch {}
        proctorSocket = null;
    }
    if (signalingSocket) {
        try { signalingSocket.disconnect(); } catch {}
        signalingSocket = null;
    }
    if (rtcPeer) {
        try { rtcPeer.close(); } catch {}
        rtcPeer = null;
    }
    pendingIceCandidates = [];

    stopMediaStream();
    closeAudioContexts();
}

function connectWaitingSocket() {
    if (!currentInterview || typeof io !== 'function') return;
    if (waitingProctorSocket) {
        try { waitingProctorSocket.disconnect(); } catch {}
        waitingProctorSocket = null;
    }
    waitingProctorSocket = io(`${API}/proctor`, getSocketOptions());
    waitingProctorSocket.on('connect', () => {
        if (waitingProctorSocket && currentInterview) {
            waitingProctorSocket.emit('join_room', String(currentInterview));
        }
    });
    waitingProctorSocket.on('interviewer_started', (event) => {
        interviewerReady = true;
        const notice = document.getElementById('interviewer-ready-notice');
        if (notice) {
            notice.textContent = `${event?.interviewerName || 'The interviewer'} is ready. Complete the checks, then enter the exam.`;
            notice.classList.remove('hidden');
        }
    });
}

function notifyLogoutBestEffort() {
    const token = getAuthToken();
    if (!token) return;
    try {
        fetch(`${API}/api/logout`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            keepalive: true
        }).catch(() => {});
    } catch {}
    clearAuthToken();
}

// ─── SCREEN 1: LOGIN ──────────────────────────────────────────────────────────
async function doLogin() {
    const username = document.getElementById('login-username').value.trim();
    const password = document.getElementById('login-password').value.trim();
    const errBox = document.getElementById('login-error');
    const btn = document.getElementById('login-btn');
    const btnText = document.getElementById('login-btn-text');
    const spinner = document.getElementById('login-spinner');

    if (!username || !password) {
        errBox.textContent = 'Please enter your username and password.';
        errBox.classList.remove('hidden');
        return;
    }

    errBox.classList.add('hidden');
    btn.disabled = true;
    btnText.textContent = 'Signing in...';
    spinner.classList.remove('hidden');

    try {
        const res = await fetch(`${API}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });
        let data = {};
        try { data = await res.json(); } catch {}

        if (!res.ok) {
            throw new Error(friendlyHttpError(res.status, data.error || 'Unable to sign in. Please check your credentials.'));
        }
        if (data.role !== 'candidate') {
            throw new Error('This terminal is for candidates only. Use the interviewer dashboard.');
        }

        if (data.token) {
            setAuthToken(data.token);
        }

        currentUser = normalizeCandidate(data, username, data.interviewId || data.interview_id);
        currentInterview = currentUser.interviewId;
        questions = Array.isArray(data.questions) ? data.questions : [];
        answers = {};
        currentQIndex = 0;

        await socketIoReadyPromise;
        connectWaitingSocket();

        document.getElementById('candidate-name').textContent = currentUser.fullname;
        showScreen('screen-syscheck');
        runSystemChecks();

    } catch (err) {
        const msg = err && err.name === 'TypeError'
            ? 'Unable to connect. Please check your internet connection and try again.'
            : (err.message || 'Unable to sign in.');
        errBox.textContent = msg;
        errBox.classList.remove('hidden');
    } finally {
        btn.disabled = false;
        btnText.textContent = 'Enter Exam Portal';
        spinner.classList.add('hidden');
    }
}
window.doLogin = doLogin;

// ─── Clean Application Exit Handler ───────────────────────────────────────────
function exitApplication() {
    notifyLogoutBestEffort();
    cleanupSessionResources();
    if (window.electronAPI && typeof window.electronAPI.exitApp === 'function') {
        window.electronAPI.exitApp();
    } else if (window.electronAPI && typeof window.electronAPI.emergencyExit === 'function') {
        window.electronAPI.emergencyExit();
    } else {
        window.close();
    }
}
window.exitApplication = exitApplication;

// Global shortcut: Escape or Ctrl+Q to exit before locked exam starts
window.addEventListener('keydown', (e) => {
    if (!examActive) {
        if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && (e.key === 'q' || e.key === 'Q'))) {
            exitApplication();
        }
    }
});

// ─── EMERGENCY EXIT ───────────────────────────────────────────────────────────
function showEmergencyExitModal() {
    const modal = document.getElementById('emergency-exit-modal');
    if (modal) {
        modal.classList.remove('hidden');
        const input = document.getElementById('emergency-exit-input');
        if (input) {
            input.value = '';
            input.style.borderColor = '';
            input.placeholder = 'Type EXIT to confirm';
            input.focus();
        }
    }
}
window.showEmergencyExitModal = showEmergencyExitModal;

function hideEmergencyExitModal() {
    const modal = document.getElementById('emergency-exit-modal');
    if (modal) modal.classList.add('hidden');
}
window.hideEmergencyExitModal = hideEmergencyExitModal;

function confirmEmergencyExit() {
    const input = document.getElementById('emergency-exit-input');
    if (!input) return;
    if (input.value.trim().toUpperCase() !== 'EXIT') {
        input.style.borderColor = 'var(--danger)';
        input.placeholder = 'You must type EXIT to confirm';
        input.focus();
        return;
    }
    notifyLogoutBestEffort();
    cleanupSessionResources();
    if (window.electronAPI && typeof window.electronAPI.emergencyExit === 'function') {
        window.electronAPI.emergencyExit();
    } else {
        window.close();
    }
}
window.confirmEmergencyExit = confirmEmergencyExit;

const loginPasswordEl = document.getElementById('login-password');
if (loginPasswordEl) {
    loginPasswordEl.addEventListener('keydown', e => {
        if (e.key === 'Enter') doLogin();
    });
}
const loginUsernameEl = document.getElementById('login-username');
if (loginUsernameEl) {
    loginUsernameEl.addEventListener('keydown', e => {
        if (e.key === 'Enter' && loginPasswordEl) loginPasswordEl.focus();
    });
}
const emergencyInputEl = document.getElementById('emergency-exit-input');
if (emergencyInputEl) {
    emergencyInputEl.addEventListener('keydown', e => {
        if (e.key === 'Enter') confirmEmergencyExit();
        if (e.key === 'Escape') hideEmergencyExitModal();
    });
}

// ─── SCREEN 2: SYSTEM CHECK ───────────────────────────────────────────────────
function setCheck(id, state, desc) {
    const item = document.getElementById(`check-${id}`);
    if (!item) return;
    const icon = item.querySelector('.check-icon');
    const descEl = document.getElementById(`check-${id}-desc`);
    item.className = `check-item ${state}`;
    if (icon) {
        icon.className = `check-icon ${state}`;
        if (state === 'ok') icon.textContent = '✓';
        else if (state === 'fail') icon.textContent = '✕';
        else icon.textContent = '…';
    }
    if (desc && descEl) descEl.textContent = desc;
}

async function runSystemChecks() {
    let allOk = true;
    const camHelp = document.getElementById('syscheck-camera-help');
    if (camHelp) camHelp.classList.add('hidden');

    const startBtn = document.getElementById('start-exam-btn');
    if (startBtn) {
        startBtn.disabled = true;
        startBtn.classList.add('disabled');
    }

    // Camera + microphone check (graceful video-only fallback if no mic available)
    try {
        stopMediaStream();
        try {
            camStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        } catch {
            camStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
        const preview = document.getElementById('cam-preview');
        if (preview) preview.srcObject = camStream;
        const hasAudio = camStream.getAudioTracks().length > 0;
        setCheck('camera', 'ok', hasAudio ? 'Camera and microphone detected' : 'Camera detected (no microphone)');
    } catch {
        setCheck('camera', 'fail', 'Camera not found or permission denied');
        if (camHelp) camHelp.classList.remove('hidden');
        allOk = false;
    }

    await delay(250);

    // Connection check
    try {
        const r = await apiFetch(`${API}/`);
        if (r.status === 429) {
            setCheck('backend', 'fail', 'Too many requests. Please wait a moment and retry.');
            allOk = false;
        } else if (!r.ok) {
            throw new Error();
        } else {
            setCheck('backend', 'ok', 'Connected to ProctorAI');
        }
    } catch {
        setCheck('backend', 'fail', 'Unable to connect. Please check your internet connection.');
        allOk = false;
    }

    await delay(250);

    // Interview check – proceed if an interview session exists, even with 0 questions
    if (currentInterview) {
        const qText = questions.length > 0
            ? `${questions.length} question(s) loaded`
            : 'Session ready — interviewer will send questions live';
        setCheck('interview', 'ok', qText);
        document.getElementById('info-role').textContent = (currentUser && (currentUser.jobRole || currentUser.job_role)) || 'Software Engineer';
        document.getElementById('info-qcount').textContent = questions.length > 0 ? String(questions.length) : 'Live (TBD)';
        document.getElementById('info-duration').textContent = '90 minutes';
        const infoBox = document.getElementById('exam-info-box');
        infoBox.style.display = 'flex';
        infoBox.style.flexDirection = 'column';
    } else {
        setCheck('interview', 'fail', 'No interview session assigned. Contact your interviewer.');
        allOk = false;
    }

    await delay(250);

    // Secure environment check
    setCheck('kiosk', 'ok', 'Secure exam environment ready');

    if (allOk && startBtn) {
        startBtn.disabled = false;
        startBtn.classList.remove('disabled');
    }
}
window.runSystemChecks = runSystemChecks;

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── BEGIN EXAM ───────────────────────────────────────────────────────────────
async function beginExam() {
    if (examActive) return;

    // Activate kiosk lockdown in Electron main process
    if (window.electronAPI) {
        window.electronAPI.startAiEngine();
        window.electronAPI.onAiLog((log) => {
            handleProctoringEvent(log);
        });
    }

    // Activate interview on server
    if (currentInterview) {
        try {
            await apiFetch(`${API}/api/interviews/${currentInterview}/activate`, { method: 'POST' });
        } catch {}
    }

    if (waitingProctorSocket) {
        try { waitingProctorSocket.disconnect(); } catch {}
        waitingProctorSocket = null;
    }

    await socketIoReadyPromise;

    // Connect proctoring socket (re-join room on reconnect)
    if (typeof io === 'function' && currentInterview) {
        try {
            proctorSocket = io(`${API}/proctor`, getSocketOptions());
            proctorSocket.on('connect', () => {
                if (proctorSocket && currentInterview) {
                    proctorSocket.emit('join_room', String(currentInterview));
                }
            });

            // Listen for manual questions from the interviewer in real-time
            proctorSocket.on('question_assigned', (question) => {
                if (!question) return;
                const incomingId = question._id !== undefined ? String(question._id) : null;
                if (incomingId && questions.some(q => q._id !== undefined && String(q._id) === incomingId)) {
                    return;
                }
                const wasEmpty = questions.length === 0;
                questions.push(question);
                buildQuestionNav();
                renderQuestion(wasEmpty ? 0 : currentQIndex);
            });

            // Listen for server-authoritative trust score updates
            proctorSocket.on('score_update', (data) => {
                if (data && data.score !== undefined && Number.isFinite(Number(data.score))) {
                    trustScore = Math.max(0, Math.min(100, Math.round(Number(data.score))));
                    updateTrust();
                }
            });

            // Listen for remote interview termination by interviewer
            proctorSocket.on('interview_terminated', (data) => {
                clearAuthToken();
                cleanupSessionResources();

                const titleEl = document.getElementById('done-title');
                const descEl = document.getElementById('done-desc');
                if (titleEl) titleEl.textContent = 'Session Concluded';
                if (descEl) descEl.textContent = (data && data.reason) || 'Your interview session has been concluded by the interviewer.';

                showScreen('screen-done');

                if (window.electronAPI && typeof window.electronAPI.endInterview === 'function') {
                    window.electronAPI.endInterview();
                }
            });

            proctorSocket.on('candidate_warning', (data) => {
                if (data && (data.message || data.details)) {
                    const msg = data.message || data.details;
                    showBanner(`Proctor Notice: ${msg}`);
                    logAnomaly('proctor_warning', 'medium', `Proctor: ${msg}`, 'warn');
                }
            });
        } catch {}
    }

    isSubmitting = false;
    examActive = true;
    showScreen('screen-exam');

    // Attach camera to exam views
    if (camStream) {
        const thumb = document.getElementById('cam-thumb');
        const large = document.getElementById('cam-large');
        if (thumb) thumb.srcObject = camStream;
        if (large) large.srcObject = camStream;
        initWebRTC(camStream);
        initAudioProctoring(camStream);
    }

    // Start timer
    examStartTime = Date.now();
    if (timerInterval) clearInterval(timerInterval);
    updateTimer();
    timerInterval = setInterval(updateTimer, 1000);

    // Build question nav and render first question
    buildQuestionNav();
    renderQuestion(0);

    // Start strict Gemini AI multimodal vision proctoring
    startStrictVisionProctoring();

    // Attach keyboard, mouse, focus, and visibility listeners once
    attachProctorListeners();
}
window.beginExam = beginExam;

// ─── Native WebRTC Live Call (Candidate = Answerer, zero SDP glare) ───────────
const rtcConfig = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        { urls: 'stun:stun3.l.google.com:19302' },
        { urls: 'stun:stun4.l.google.com:19302' }
    ]
};

function initWebRTC(localStream) {
    if (!currentInterview || typeof io !== 'function') return;

    try {
        if (signalingSocket) {
            try { signalingSocket.disconnect(); } catch {}
        }
        pendingIceCandidates = [];
        signalingSocket = io(`${API}/signaling`, getSocketOptions());

        signalingSocket.on('connect', () => {
            signalingSocket.emit('join_room', String(currentInterview));
        });

        async function flushPendingIceCandidates() {
            if (!rtcPeer || !rtcPeer.remoteDescription) return;
            const queued = pendingIceCandidates;
            pendingIceCandidates = [];
            for (const candidate of queued) {
                try {
                    await rtcPeer.addIceCandidate(new RTCIceCandidate(candidate));
                } catch {}
            }
        }

        function setupPeerConnection() {
            if (rtcPeer) {
                try { rtcPeer.close(); } catch {}
                rtcPeer = null;
            }

            rtcPeer = new RTCPeerConnection(rtcConfig);

            if (localStream) {
                localStream.getTracks().forEach(track => {
                    rtcPeer.addTrack(track, localStream);
                });
            }

            rtcPeer.ontrack = (event) => {
                const remoteStream = (event.streams && event.streams[0]) || new MediaStream([event.track]);
                const interviewerVideo = document.getElementById('interviewer-video');
                if (interviewerVideo) {
                    interviewerVideo.srcObject = remoteStream;
                    interviewerVideo.style.display = 'block';
                    interviewerVideo.play().catch(() => {});
                    const placeholder = document.getElementById('interviewer-placeholder');
                    if (placeholder) placeholder.classList.add('hidden');
                    const relayImg = document.getElementById('interviewer-relay-img');
                    if (relayImg) relayImg.style.display = 'none';
                }
            };

            rtcPeer.onicecandidate = (event) => {
                if (event.candidate && signalingSocket && signalingSocket.connected) {
                    signalingSocket.emit('ice_candidate', {
                        roomId: String(currentInterview),
                        candidate: event.candidate
                    });
                }
            };
        }

        // Glare-free handshake: interviewer dashboard always offers; candidate always answers.
        signalingSocket.on('offer', async (data) => {
            if (!data) return;
            setupPeerConnection();
            try {
                const sdp = data.signal || data;
                await rtcPeer.setRemoteDescription(new RTCSessionDescription(sdp));
                await flushPendingIceCandidates();
                const answer = await rtcPeer.createAnswer();
                await rtcPeer.setLocalDescription(answer);
                if (signalingSocket && signalingSocket.connected) {
                    signalingSocket.emit('answer', {
                        roomId: String(currentInterview),
                        signal: answer
                    });
                }
            } catch {}
        });

        signalingSocket.on('ice_candidate', async (data) => {
            if (!data || !data.candidate) return;
            if (rtcPeer && rtcPeer.remoteDescription) {
                try {
                    await rtcPeer.addIceCandidate(new RTCIceCandidate(data.candidate));
                } catch {}
            } else {
                pendingIceCandidates.push(data.candidate);
            }
        });

        // Fail-safe frame relay: if interviewer video is relayed over socket
        signalingSocket.on('remote_frame', (data) => {
            if (!data || !data.image || data.role === 'candidate') return;
            const placeholder = document.getElementById('interviewer-placeholder');
            if (placeholder) placeholder.classList.add('hidden');

            let imgEl = document.getElementById('interviewer-relay-img');
            if (!imgEl) {
                imgEl = document.createElement('img');
                imgEl.id = 'interviewer-relay-img';
                imgEl.alt = 'Interviewer feed';
                imgEl.style.width = '100%';
                imgEl.style.height = '100%';
                imgEl.style.objectFit = 'cover';
                imgEl.style.position = 'absolute';
                imgEl.style.top = '0';
                imgEl.style.left = '0';
                imgEl.style.zIndex = '2';
                const wrap = document.querySelector('.interviewer-video-wrap');
                if (wrap) wrap.appendChild(imgEl);
            }
            imgEl.style.display = 'block';
            imgEl.src = data.image;
        });

        // Periodic candidate frame relay every 1.5s as fail-safe fallback
        if (frameRelayInterval) clearInterval(frameRelayInterval);
        frameRelayInterval = setInterval(() => {
            if (!examActive || !camStream || !signalingSocket || !signalingSocket.connected) return;
            const canvas = document.getElementById('vision-canvas');
            const video = document.getElementById('cam-thumb');
            if (canvas && video && video.readyState >= 2 && video.videoWidth > 0) {
                const ctx = canvas.getContext('2d');
                if (!ctx) return;
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                const frameData = canvas.toDataURL('image/jpeg', 0.45);
                signalingSocket.emit('relay_frame', {
                    roomId: String(currentInterview),
                    role: 'candidate',
                    image: frameData
                });
            }
        }, 1500);

    } catch {}
}

// ─── AUDIO & SPEECH PROCTORING SENSOR ─────────────────────────────────────────
function initAudioProctoring(stream) {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx || !stream) return;
        if (typeof stream.getAudioTracks !== 'function' || stream.getAudioTracks().length === 0) {
            return;
        }
        if (audioProctorInterval) {
            clearInterval(audioProctorInterval);
            audioProctorInterval = null;
        }
        if (audioContext) {
            try { audioContext.close(); } catch {}
            audioContext = null;
        }
        audioContext = new AudioCtx();
        const source = audioContext.createMediaStreamSource(stream);
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);

        const dataArray = new Uint8Array(analyser.frequencyBinCount);
        let sustainedLoudCount = 0;
        let lastAudioAlert = 0;

        audioProctorInterval = setInterval(() => {
            if (!examActive) return;
            analyser.getByteFrequencyData(dataArray);
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
            const avgVolume = dataArray.length > 0 ? sum / dataArray.length : 0;

            // Threshold raised to 75 to ignore typing, fan hum, and background breathing
            if (avgVolume > 75) {
                sustainedLoudCount++;
                if (sustainedLoudCount >= 3 && Date.now() - lastAudioAlert > 25000) {
                    lastAudioAlert = Date.now();
                    sustainedLoudCount = 0;
                    handleProctoringEvent({
                        event: 'speech_detected',
                        severity: 'low',
                        confidence: 0.85,
                        text: 'Notice: Moderate background voice or audio detected in room.'
                    });
                }
            } else {
                sustainedLoudCount = Math.max(0, sustainedLoudCount - 1);
            }
        }, 1200);
    } catch {}
}

// ─── EVENT HANDLERS (attached/detached cleanly) ──────────────────────────────
function onMouseMove(e) {
    if (!examActive) return;
    const now = Date.now();
    if (mouseLastX !== null && mouseLastT !== null) {
        const dt = (now - mouseLastT) || 1;
        const dist = Math.hypot(e.clientX - mouseLastX, e.clientY - mouseLastY);
        const speed = dist / dt;

        if (speed > 8.0 && dt < 25) {
            mouseRapidCount++;
            if (mouseRapidCount > 12 && now - mouseAlertCooldown > 20000) {
                mouseAlertCooldown = now;
                mouseRapidCount = 0;
                handleProctoringEvent({
                    event: 'abnormal_mouse_movement',
                    severity: 'low',
                    confidence: 0.75,
                    text: 'Notice: Rapid mouse movement detected.'
                });
            }
        } else if (mouseRapidCount > 0) {
            mouseRapidCount = Math.max(0, mouseRapidCount - 1);
        }
    }
    mouseLastX = e.clientX;
    mouseLastY = e.clientY;
    mouseLastT = now;
}

function onWindowBlur() {
    if (examActive) {
        handleProctoringEvent({
            event: 'window_switch_attempt',
            severity: 'high',
            confidence: 1.0,
            text: 'Unauthorized attempt to switch away from the exam window.'
        });
    }
}

function onVisibilityChange() {
    if (document.hidden && examActive) {
        handleProctoringEvent({
            event: 'window_switch_attempt',
            severity: 'high',
            confidence: 1.0,
            text: 'Exam window lost focus or was minimized.'
        });
    }
}

function onKioskKeydown(e) {
    if (!examActive) return;

    const emergencyModal = document.getElementById('emergency-exit-modal');
    if (emergencyModal && !emergencyModal.classList.contains('hidden')) {
        return;
    }

    const tag = document.activeElement?.tagName;
    const isInput = tag === 'TEXTAREA' || tag === 'INPUT';
    const key = (e.key || '').toLowerCase();
    const isMod = e.ctrlKey || e.metaKey;

    const isClipboard = isMod && ['c', 'v', 'x'].includes(key);
    const isRestrictedShortcut =
        e.altKey ||
        isClipboard ||
        (isMod && !isInput && !['a', 'z'].includes(key)) ||
        (isMod && ['r', 'w', 'q', 't', 'n'].includes(key)) ||
        e.key === 'Escape' ||
        e.key === 'F11' ||
        e.key === 'F12' ||
        e.key === 'F5' ||
        e.key === 'Meta';

    if (isRestrictedShortcut) {
        e.preventDefault();
        e.stopPropagation();
        handleProctoringEvent({
            event: 'keyboard_shortcut_attempt',
            severity: isClipboard ? 'high' : 'medium',
            confidence: 1.0,
            text: isClipboard ? `Clipboard shortcut (${key.toUpperCase()}) blocked` : `Blocked keyboard shortcut (${e.key})`
        });
    }
}

function onContextMenu(e) {
    if (!examActive) return;
    e.preventDefault();
    handleProctoringEvent({
        event: 'context_menu_attempt',
        severity: 'low',
        confidence: 1.0,
        text: 'Right-click context menu blocked'
    });
}

function onDragStart(e) {
    if (examActive) e.preventDefault();
}

function attachProctorListeners() {
    if (proctorListenersAttached) return;
    proctorListenersAttached = true;
    mouseLastX = null;
    mouseLastY = null;
    mouseLastT = null;
    mouseRapidCount = 0;
    mouseAlertCooldown = 0;

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('keydown', onKioskKeydown, true);
    document.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('dragstart', onDragStart);
}

function detachProctorListeners() {
    if (!proctorListenersAttached) return;
    proctorListenersAttached = false;

    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('blur', onWindowBlur);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('keydown', onKioskKeydown, true);
    document.removeEventListener('contextmenu', onContextMenu);
    document.removeEventListener('dragstart', onDragStart);
}

// ─── TIMER ────────────────────────────────────────────────────────────────────
function updateTimer() {
    if (!examStartTime) return;
    const elapsed = Math.max(0, Math.floor((Date.now() - examStartTime) / 1000));
    const h = Math.floor(elapsed / 3600);
    const m = Math.floor((elapsed % 3600) / 60);
    const s = elapsed % 60;
    const el = document.getElementById('exam-timer');
    if (el) {
        el.textContent = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
}

// ─── QUESTIONS ────────────────────────────────────────────────────────────────
function buildQuestionNav() {
    const nav = document.getElementById('q-nav');
    if (!nav) return;
    nav.replaceChildren();
    questions.forEach((q, i) => {
        const qKey = getQuestionKey(q, i);
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'q-dot' + (i === currentQIndex ? ' active' : '') + (answers[qKey] !== undefined ? ' answered' : '');
        dot.textContent = String(i + 1);
        dot.onclick = () => goToQuestion(i);
        dot.id = `q-dot-${i}`;
        nav.appendChild(dot);
    });
}

function renderQuestion(idx) {
    const codeOutput = document.getElementById('code-output');
    if (codeOutput) codeOutput.classList.add('hidden');

    if (questions.length === 0) {
        document.getElementById('q-number').textContent = '—';
        const diffEl = document.getElementById('q-difficulty');
        diffEl.textContent = '—';
        diffEl.className = 'q-badge';
        document.getElementById('q-topic').textContent = '—';
        document.getElementById('q-title').textContent = 'Waiting for questions...';
        document.getElementById('q-description').textContent = 'The interviewer has not assigned any questions yet. Once a question is asked, it will appear here in real-time.';
        document.getElementById('q-progress-text').textContent = '0 / 0';
        document.getElementById('progress-fill').style.width = '0%';
        document.getElementById('mcq-options').classList.add('hidden');
        document.getElementById('code-section').classList.add('hidden');
        document.getElementById('text-section').classList.add('hidden');
        return;
    }

    if (!questions[idx]) return;
    const q = questions[idx];
    const qKey = getQuestionKey(q, idx);
    currentQIndex = idx;

    // Update nav dots
    document.querySelectorAll('.q-dot').forEach((d, i) => {
        const dotKey = getQuestionKey(questions[i], i);
        d.className = 'q-dot' + (i === idx ? ' active' : '') + (answers[dotKey] !== undefined ? ' answered' : '');
    });

    // Header
    document.getElementById('q-number').textContent = `Q${idx + 1}`;
    const diffEl = document.getElementById('q-difficulty');
    const diff = (q.difficulty || 'medium').toLowerCase();
    diffEl.textContent = q.difficulty || 'Medium';
    diffEl.className = `q-badge ${diff}`;
    document.getElementById('q-topic').textContent = q.topic || 'General';
    document.getElementById('q-title').textContent = q.title || 'Question';
    document.getElementById('q-description').textContent = q.description || '';

    // Progress
    document.getElementById('q-progress-text').textContent = `${idx + 1} / ${questions.length}`;
    document.getElementById('progress-fill').style.width = `${((idx + 1) / questions.length) * 100}%`;

    // Hide all answer sections
    document.getElementById('mcq-options').classList.add('hidden');
    document.getElementById('code-section').classList.add('hidden');
    document.getElementById('text-section').classList.add('hidden');

    if (q.type === 'mcq') {
        const opts = document.getElementById('mcq-options');
        opts.classList.remove('hidden');
        opts.replaceChildren();
        (q.options || []).forEach((opt, oi) => {
            const div = document.createElement('div');
            div.className = 'mcq-opt' + (answers[qKey] === oi ? ' selected' : '');
            div.textContent = (typeof opt === 'object' && opt !== null) ? (opt.text || '') : String(opt);
            div.onclick = () => selectMcq(q, qKey, oi, div, opts);
            opts.appendChild(div);
        });
    } else if (q.type === 'coding') {
        document.getElementById('code-section').classList.remove('hidden');
        const lang = q.language || 'javascript';
        document.getElementById('code-lang-label').textContent = lang.charAt(0).toUpperCase() + lang.slice(1);
        const editor = document.getElementById('code-editor');
        editor.value = answers[qKey] !== undefined ? answers[qKey] : '';
        editor.oninput = () => {
            answers[qKey] = editor.value;
            markAnswered(idx);
            if (proctorSocket && currentInterview) {
                proctorSocket.emit('answer_update', {
                    roomId: String(currentInterview),
                    questionId: qKey,
                    questionIndex: idx,
                    answer: editor.value,
                    answerType: 'code'
                });
            }
        };
    } else {
        document.getElementById('text-section').classList.remove('hidden');
        const ta = document.getElementById('text-answer');
        ta.value = answers[qKey] || '';
        ta.oninput = () => {
            answers[qKey] = ta.value;
            markAnswered(idx);
            if (proctorSocket && currentInterview) {
                proctorSocket.emit('answer_update', {
                    roomId: String(currentInterview),
                    questionId: qKey,
                    questionIndex: idx,
                    answer: ta.value,
                    answerType: 'text'
                });
            }
        };
    }
}

function selectMcq(q, qKey, oi, el, container) {
    container.querySelectorAll('.mcq-opt').forEach(o => o.classList.remove('selected'));
    el.classList.add('selected');
    answers[qKey] = oi;
    markAnswered(currentQIndex);
    if (proctorSocket && currentInterview) {
        proctorSocket.emit('answer_update', {
            roomId: String(currentInterview),
            questionId: qKey,
            questionIndex: currentQIndex,
            answer: oi,
            answerType: 'mcq'
        });
    }
}

function markAnswered(idx) {
    const dot = document.getElementById(`q-dot-${idx}`);
    if (dot && !dot.classList.contains('active')) dot.classList.add('answered');
}

function goToQuestion(idx) { renderQuestion(idx); }
function nextQuestion() { if (currentQIndex < questions.length - 1) renderQuestion(currentQIndex + 1); }
function prevQuestion() { if (currentQIndex > 0) renderQuestion(currentQIndex - 1); }
window.nextQuestion = nextQuestion;
window.prevQuestion = prevQuestion;

// ─── CODE EXECUTION ───────────────────────────────────────────────────────────
async function runCode() {
    const q = questions[currentQIndex];
    if (!q) return;
    const code = document.getElementById('code-editor').value;
    const outBox = document.getElementById('code-output');
    const outText = document.getElementById('output-text');

    outBox.classList.remove('hidden');
    outText.textContent = 'Running...';
    outText.style.color = '#94a3b8';

    try {
        const res = await apiFetch(`${API}/api/run-code`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, language: q.language || 'javascript', stdin: '' })
        });
        let data = {};
        try { data = await res.json(); } catch {}
        if (!res.ok || data.error) {
            outText.textContent = friendlyHttpError(res.status, data.error || 'Code execution is currently unavailable.');
            outText.style.color = '#f87171';
        } else if (data.stderr || data.compile_output) {
            outText.textContent = data.stderr || data.compile_output;
            outText.style.color = '#f87171';
        } else {
            outText.textContent = data.stdout || data.output || '(no output)';
            outText.style.color = '#34d399';
        }
    } catch {
        outText.textContent = 'Unable to run code right now. Please try again.';
        outText.style.color = '#f87171';
    }
}
window.runCode = runCode;

// ─── STRICT PROCTORING & VISION MONITORING ─────────────────────────────────────
function startStrictVisionProctoring() {
    stopStrictVisionProctoring();
    const canvas = document.getElementById('vision-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const video = document.getElementById('cam-thumb');
    let consecutiveDarkFrames = 0;

    // Analysis interval: runs every 5 seconds using Gemini Multimodal Vision
    visionInterval = setInterval(async () => {
        if (!examActive || !camStream || isAnalyzingFrame) return;
        if (!video || video.readyState < 2 || video.videoWidth === 0) return;

        try {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const pixels = imgData.data;

            let totalBrightness = 0;
            let sampleCount = 0;
            for (let i = 0; i < pixels.length; i += 16) {
                totalBrightness += (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
                sampleCount++;
            }
            const avgBrightness = sampleCount > 0 ? totalBrightness / sampleCount : 0;

            // Require 3 consecutive pitch-black frames (15s) before flagging camera obstruction
            if (avgBrightness < 10) {
                consecutiveDarkFrames++;
                if (consecutiveDarkFrames >= 3) {
                    consecutiveDarkFrames = 0;
                    handleProctoringEvent({
                        event: 'camera_error',
                        severity: 'high',
                        confidence: 0.95,
                        text: 'Camera appears physically covered or dark. Please ensure your face is well-lit.'
                    });
                }
                return;
            }
            consecutiveDarkFrames = 0;

            isAnalyzingFrame = true;
            const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
            const res = await apiFetch(`${API}/api/proctor/analyze-frame`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    image: dataUrl,
                    roomId: String(currentInterview || '')
                })
            });

            if (res.ok) {
                const data = await res.json();
                if (data && data.analyzed && data.result) {
                    const r = data.result;
                    if (r.alert && r.eventCode) {
                        showBanner(r.alert);
                        logAnomaly(r.eventCode, r.severity || 'high', r.alert, r.severity === 'high' ? 'danger' : 'warn');
                        if (r.severity === 'high') {
                            showAlertDialog(
                                r.eventCode.replace(/_/g, ' ').toUpperCase(),
                                r.alert,
                                r.penalty || 10
                            );
                        }
                    }
                }
            }
        } catch {
            // Silently continue vision loop on transient network issues
        } finally {
            isAnalyzingFrame = false;
        }
    }, 5000);
}

function stopStrictVisionProctoring() {
    if (visionInterval) {
        clearInterval(visionInterval);
        visionInterval = null;
    }
    isAnalyzingFrame = false;
}

function showAlertDialog(title, desc, penalty = 10) {
    const dialog = document.getElementById('proctor-alert-dialog');
    if (!dialog) return;
    document.getElementById('alert-dialog-title').textContent = title;
    document.getElementById('alert-dialog-desc').textContent = desc;
    document.getElementById('alert-dialog-penalty').textContent = `-${penalty} pts`;
    document.getElementById('alert-dialog-score').textContent = String(trustScore);
    document.getElementById('alert-dialog-time').textContent = new Date().toLocaleTimeString();
    dialog.classList.remove('hidden');

    // Audio alert chime (reuses single AudioContext to prevent leak)
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        if (!alertAudioContext || alertAudioContext.state === 'closed') {
            alertAudioContext = new AudioCtx();
        }
        if (alertAudioContext.state === 'suspended') {
            alertAudioContext.resume().catch(() => {});
        }
        const osc = alertAudioContext.createOscillator();
        const gain = alertAudioContext.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(520, alertAudioContext.currentTime);
        osc.frequency.exponentialRampToValueAtTime(260, alertAudioContext.currentTime + 0.3);
        gain.gain.setValueAtTime(0.18, alertAudioContext.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, alertAudioContext.currentTime + 0.3);
        osc.connect(gain);
        gain.connect(alertAudioContext.destination);
        osc.start();
        osc.stop(alertAudioContext.currentTime + 0.3);
    } catch {}
}

function dismissAlertDialog() {
    const dialog = document.getElementById('proctor-alert-dialog');
    if (dialog) dialog.classList.add('hidden');
}
window.dismissAlertDialog = dismissAlertDialog;

const lastEventTimes = {};

function handleProctoringEvent(log) {
    if (!log || !log.event) return;
    if (log.event === 'system_start') {
        logAnomaly('system_start', 'low', 'AI Proctoring Active', 'info');
        return;
    }

    const now = Date.now();
    // Cooldown per event type to prevent duplicate alert storms (15s minimum)
    if (lastEventTimes[log.event] && (now - lastEventTimes[log.event] < 15000)) {
        return;
    }
    lastEventTimes[log.event] = now;

    const msgMap = {
        no_face:                   { text: 'Face not detected in camera frame', title: 'FACE NOT DETECTED', sev: 'danger', penalty: 8 },
        multiple_faces:            { text: 'Multiple people detected in camera frame', title: 'MULTIPLE FACES DETECTED', sev: 'danger', penalty: 10 },
        off_screen_gaze:           { text: 'Candidate looking away from screen', title: 'OFF-SCREEN GAZE', sev: 'warn', penalty: 3 },
        window_switch_attempt:     { text: 'Window / Tab switch attempt blocked', title: 'WINDOW SWITCH ATTEMPT', sev: 'danger', penalty: 12 },
        keyboard_shortcut_attempt: { text: 'Blocked keyboard shortcut', title: 'KEYBOARD SHORTCUT ATTEMPT', sev: 'warn', penalty: 2 },
        context_menu_attempt:      { text: 'Right-click blocked', title: 'RIGHT-CLICK ATTEMPT', sev: 'warn', penalty: 1 },
        suspicious_material:       { text: 'Unauthorized material or device detected', title: 'UNAUTHORIZED MATERIAL', sev: 'danger', penalty: 15 },
        speech_detected:           { text: 'Background conversation or audio detected', title: 'AUDIO DETECTED', sev: 'warn', penalty: 2 },
        abnormal_mouse_movement:   { text: 'Notice: Rapid mouse movement', title: 'RAPID MOUSE MOVEMENT', sev: 'info', penalty: 0 },
        abnormal_movement:         { text: 'Unusual movement pattern detected', title: 'MOVEMENT NOTICE', sev: 'warn', penalty: 5 },
        camera_obstructed:         { text: 'Camera appears obstructed or covered', title: 'CAMERA OBSTRUCTED', sev: 'danger', penalty: 10 },
        camera_error:              { text: 'Camera feed obstructed or unreadable', title: 'CAMERA WARNING', sev: 'danger', penalty: 5 },
        dependency_error:          { text: 'Standard monitoring mode is active for this session.', title: 'MONITORING NOTICE', sev: 'info', penalty: 0 }
    };

    const info = msgMap[log.event] || {
        text: log.text || String(log.event || 'notice').replace(/_/g, ' '),
        title: 'PROCTORING NOTICE',
        sev: log.severity === 'high' ? 'danger' : 'warn',
        penalty: log.severity === 'high' ? 5 : 2
    };

    const drop = info.penalty !== undefined ? info.penalty : (log.severity === 'high' ? 5 : 2);
    const displayText = log.event === 'dependency_error' ? info.text : (log.text || info.text);
    logAnomaly(log.event, log.severity || 'medium', displayText, info.sev);

    // System/environment notices should not penalize the candidate or broadcast as malpractice
    if (log.event === 'dependency_error') {
        const statusEl = document.getElementById('proctor-status');
        if (statusEl) statusEl.textContent = 'Monitoring';
        return;
    }

    if (drop > 0) {
        trustScore = Math.max(0, Math.min(100, trustScore - drop));
        updateTrust();
    }

    if (proctorSocket && currentInterview) {
        proctorSocket.emit('anomaly_alert', {
            roomId: String(currentInterview),
            event: log.event,
            severity: log.severity || (info.sev === 'danger' ? 'high' : 'medium'),
            confidence: Number.isFinite(Number(log.confidence)) ? Number(log.confidence) : 0.9,
            details: displayText
        });
    }

    showBanner(displayText);

    if (info.sev === 'danger' && drop >= 5) {
        showAlertDialog(info.title, displayText, drop);
        if (alertDialogTimeout) clearTimeout(alertDialogTimeout);
        alertDialogTimeout = setTimeout(() => {
            dismissAlertDialog();
        }, 6000);
    }
}

function logAnomaly(event, severity, text, cls) {
    if (!text) text = String(event || 'event').replace(/_/g, ' ');
    if (!cls) cls = severity === 'high' ? 'danger' : 'warn';

    const entries = document.getElementById('log-entries');
    if (!entries) return;
    const el = document.createElement('div');
    el.className = `log-entry ${cls}`;
    el.textContent = `[${ts()}] ${text}`;
    entries.insertBefore(el, entries.firstChild);

    while (entries.children.length > 30) entries.removeChild(entries.lastChild);
}

function updateTrust() {
    const el = document.getElementById('trust-display');
    if (!el) return;
    const clamped = Math.max(0, Math.min(100, Number.isFinite(trustScore) ? Math.round(trustScore) : 100));
    trustScore = clamped;
    el.textContent = String(clamped);
    if (clamped >= 75) el.className = 'trust-val';
    else if (clamped >= 40) el.className = 'trust-val warn';
    else el.className = 'trust-val danger';
}

function showBanner(msg) {
    const b = document.getElementById('anomaly-banner');
    const textEl = document.getElementById('anomaly-text');
    if (!b || !textEl) return;
    textEl.textContent = msg;
    b.classList.remove('hidden');
    if (bannerTimeout) clearTimeout(bannerTimeout);
    bannerTimeout = setTimeout(() => b.classList.add('hidden'), 4000);
}

// ─── END INTERVIEW ────────────────────────────────────────────────────────────
function confirmEndInterview() {
    const modal = document.getElementById('modal-end');
    if (modal) modal.classList.remove('hidden');
}
window.confirmEndInterview = confirmEndInterview;

function closeModal() {
    const modal = document.getElementById('modal-end');
    if (modal) modal.classList.add('hidden');
}
window.closeModal = closeModal;

async function submitAndEnd() {
    if (isSubmitting) return;
    isSubmitting = true;
    closeModal();
    stopStrictVisionProctoring();
    detachProctorListeners();

    // Collect all answers
    const codeAnswers = {};
    const mcqAnswers = {};
    questions.forEach((q, i) => {
        const qKey = getQuestionKey(q, i);
        const ans = answers[qKey];
        if (q.type === 'mcq') mcqAnswers[qKey] = ans;
        else codeAnswers[qKey] = ans || '';
    });

    // Save to backend
    if (currentInterview) {
        try {
            await apiFetch(`${API}/api/interviews/${currentInterview}/end`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ codeAnswers, mcqAnswers })
            });

            const candidateId = currentUser && (currentUser._id || currentUser.id || currentUser.candidate_id);
            if (candidateId) {
                await apiFetch(`${API}/api/candidates/${candidateId}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ trust_score: trustScore })
                });
            }
        } catch {}
    }

    notifyLogoutBestEffort();
    cleanupSessionResources();

    // Show done screen
    showScreen('screen-done');

    // Release kiosk and quit Electron
    if (window.electronAPI && typeof window.electronAPI.endInterview === 'function') {
        window.electronAPI.endInterview();
    }

    // Countdown fallback
    let count = 5;
    const countEl = document.getElementById('close-countdown');
    const iv = setInterval(() => {
        count--;
        if (countEl) countEl.textContent = String(Math.max(0, count));
        if (count <= 0) {
            clearInterval(iv);
            window.close();
        }
    }, 1000);
}
window.submitAndEnd = submitAndEnd;

// ─── AUTO-SESSION & BOOTSTRAP ─────────────────────────────────────────────────
async function loginCandidateDirectly(username, interviewId) {
    try {
        let cand = null;

        const res = await apiFetch(`${API}/api/candidates`);
        if (res.ok) {
            const list = await res.json();
            if (Array.isArray(list)) {
                const lower = username.toLowerCase();
                cand = list.find(c =>
                    (c.username && c.username.toLowerCase() === lower) ||
                    (c.candidate_name && c.candidate_name.toLowerCase() === lower)
                );
            }
        }

        let resolvedInterviewId = interviewId || cand?.interview_id || cand?.interviewId;

        if (!resolvedInterviewId) {
            try {
                const termRes = await apiFetch(`${API}/api/auth/terminal-session`);
                if (termRes.ok) {
                    const termData = await termRes.json();
                    if (termData.active && termData.session?.interviewId) {
                        resolvedInterviewId = termData.session.interviewId;
                    }
                }
            } catch {}
        }

        currentUser = normalizeCandidate(cand, username, resolvedInterviewId);
        currentInterview = currentUser.interviewId;
        questions = [];
        answers = {};
        currentQIndex = 0;

        if (currentInterview) {
            try {
                const intRes = await apiFetch(`${API}/api/interviews/${currentInterview}`);
                if (intRes.ok) {
                    const intData = await intRes.json();
                    if (Array.isArray(intData.questions) && intData.questions.length > 0) {
                        questions = intData.questions;
                    }
                    if (intData.jobRole) {
                        currentUser.jobRole = intData.jobRole;
                    }
                }
            } catch {}
        }

        // If still no questions loaded, load default question catalog
        if (!questions || questions.length === 0) {
            try {
                const qRes = await apiFetch(`${API}/api/questions`);
                if (qRes.ok) {
                    const allQs = await qRes.json();
                    if (Array.isArray(allQs)) questions = allQs.slice(0, 5);
                }
            } catch {}
        }

        await socketIoReadyPromise;
        connectWaitingSocket();

        document.getElementById('candidate-name').textContent = currentUser.fullname;
        showScreen('screen-syscheck');
        runSystemChecks();
    } catch {
        showScreen('screen-login');
    }
}

function bindUiListeners() {
    const bind = (id, handler) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('click', handler);
    };
    bind('global-exit-btn', exitApplication);
    bind('login-btn', doLogin);
    bind('login-exit-btn', exitApplication);
    bind('start-exam-btn', beginExam);
    bind('retry-checks-btn', runSystemChecks);
    bind('syscheck-exit-btn', exitApplication);
    bind('emergency-exit-btn', showEmergencyExitModal);
    bind('emergency-cancel-btn', hideEmergencyExitModal);
    bind('emergency-confirm-btn', confirmEmergencyExit);
    bind('alert-dialog-dismiss-btn', dismissAlertDialog);
    bind('run-code-btn', runCode);
    bind('prev-q-btn', prevQuestion);
    bind('next-q-btn', nextQuestion);
    bind('end-interview-btn', confirmEndInterview);
    bind('modal-end-cancel-btn', closeModal);
    bind('modal-end-confirm-btn', submitAndEnd);
}

async function bootTerminal() {
    bindUiListeners();

    let session = null;
    if (window.electronAPI && typeof window.electronAPI.getSessionArgs === 'function') {
        try {
            session = await window.electronAPI.getSessionArgs();
        } catch {}
    }

    const params = new URLSearchParams(window.location.search);
    const userFromUrl = params.get('user') || params.get('username');
    const interviewFromUrl = params.get('interview') || params.get('interviewId');

    const username = session?.username || userFromUrl;
    const interviewId = session?.interviewId || interviewFromUrl;

    if (username) {
        await loginCandidateDirectly(username, interviewId);
        return;
    }

    try {
        const res = await apiFetch(`${API}/api/auth/terminal-session`);
        if (res.ok) {
            const data = await res.json();
            if (data.active && data.session?.username) {
                await loginCandidateDirectly(data.session.username, data.session.interviewId);
                return;
            }
        }
    } catch {}

    try {
        const res = await apiFetch(`${API}/api/candidate/active-session`);
        if (res.ok) {
            const data = await res.json();
            if (data.active && data.session?.username) {
                await loginCandidateDirectly(data.session.username, data.session.interviewId);
                return;
            }
        }
    } catch {}

    showScreen('screen-login');
}

if (window.electronAPI && typeof window.electronAPI.onCliSession === 'function') {
    window.electronAPI.onCliSession((session) => {
        if (!examActive && session && session.username) {
            loginCandidateDirectly(session.username, session.interviewId);
        }
    });
}

bootTerminal();
