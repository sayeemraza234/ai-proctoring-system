const { app, BrowserWindow, globalShortcut, ipcMain, Menu } = require('electron');
const path = require('path');
const { spawn } = require('child_process');

let mainWindow = null;
let aiProcess = null;
let blurInterval = null;
let isKioskMode = false;
let examActive = false;
let isQuitting = false;

// ─── Custom OS Protocol Registration & Utilities ──────────────────────────────
if (process.defaultApp) {
    if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('proctorai', process.execPath, [path.resolve(process.argv[1])]);
    }
} else {
    app.setAsDefaultProtocolClient('proctorai');
}

function sendToWindow(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send(channel, payload);
    }
}

function clearBlurInterval() {
    if (blurInterval) {
        clearInterval(blurInterval);
        blurInterval = null;
    }
}

function isTrustedOrigin(rawUrl, allowEmpty = false) {
    if (!rawUrl || rawUrl === 'null') return allowEmpty;
    if (/[\u0000-\u001f\u007f]/.test(String(rawUrl))) return false;
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === 'file:') return true;
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            const host = parsed.hostname.toLowerCase();
            const isLocal = host === 'localhost' || host === '127.0.0.1';
            if (isLocal && (parsed.port === '5000' || parsed.port === '5180' || parsed.port === '5173')) {
                return true;
            }
        }
    } catch {
        return false;
    }
    return false;
}

function isTrustedIpcSender(event) {
    if (!event || !event.senderFrame) return false;
    return isTrustedOrigin(event.senderFrame.url || '', false);
}

function sanitizeSessionValue(raw, pattern, maxLen = 80) {
    if (typeof raw !== 'string') return null;
    if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
    const cleaned = raw.replace(/"/g, '').trim();
    if (!cleaned || cleaned.length > maxLen) return null;
    return pattern.test(cleaned) ? cleaned : null;
}

function sanitizeRole(raw) {
    const val = typeof raw === 'string' ? raw.replace(/"/g, '').trim().toLowerCase() : '';
    return val === 'interviewer' ? 'interviewer' : 'candidate';
}

function getCommandLineSession(argv = []) {
    let username = null;
    let interviewId = null;
    let role = 'candidate';
    const userPattern = /^[a-zA-Z0-9._@ -]+$/;
    const idPattern = /^[a-zA-Z0-9_-]+$/;

    argv.forEach(arg => {
        if (typeof arg !== 'string') return;
        if (/[\u0000-\u001f\u007f]/.test(arg)) return;
        if (arg.startsWith('--user=')) {
            const val = sanitizeSessionValue(arg.slice('--user='.length), userPattern, 80);
            if (val) username = val;
        }
        if (arg.startsWith('--role=')) {
            role = sanitizeRole(arg.slice('--role='.length));
        }
        if (arg.startsWith('--interview=')) {
            const val = sanitizeSessionValue(arg.slice('--interview='.length), idPattern, 64);
            if (val) interviewId = val;
        }
        if (arg.startsWith('proctorai://')) {
            try {
                const u = new URL(arg);
                if (u.protocol !== 'proctorai:') return;
                const parsedUser = sanitizeSessionValue(
                    u.searchParams.get('username') || u.searchParams.get('user'),
                    userPattern,
                    80
                );
                const parsedRole = u.searchParams.get('role');
                const parsedInterview = sanitizeSessionValue(
                    u.searchParams.get('interviewId') || u.searchParams.get('interview'),
                    idPattern,
                    64
                );
                if (parsedUser) username = parsedUser;
                if (parsedRole) role = sanitizeRole(parsedRole);
                if (parsedInterview) interviewId = parsedInterview;
            } catch {}
        }
    });
    return { username, role, interviewId };
}

function stopAiEngine(force = false) {
    const proc = aiProcess;
    aiProcess = null;
    if (!proc) return;

    try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
            proc.stdin.write('quit\n');
            proc.stdin.end();
        }
    } catch {}

    const killTree = () => {
        if (!proc.pid) return;
        try {
            if (process.platform === 'win32') {
                const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
                    stdio: 'ignore',
                    windowsHide: true
                });
                killer.on('error', () => {
                    try { proc.kill(); } catch {}
                });
            } else {
                try { proc.kill('SIGKILL'); } catch {}
            }
        } catch {}
    };

    if (force) {
        killTree();
        return;
    }

    try {
        proc.kill('SIGTERM');
    } catch {}

    const timer = setTimeout(() => {
        if (proc.exitCode === null && !proc.killed) {
            killTree();
        } else if (process.platform === 'win32' && proc.exitCode === null) {
            killTree();
        }
    }, 1200);
    if (typeof timer.unref === 'function') timer.unref();
}

ipcMain.handle('get-session-args', (event) => {
    if (!isTrustedIpcSender(event)) {
        return { username: null, role: 'candidate', interviewId: null };
    }
    return getCommandLineSession(process.argv);
});

// Single Instance Lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    console.log('[SYSTEM] Another instance is running. Quitting.');
    app.quit();
} else {
    app.on('second-instance', (_event, commandLine) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();

            const session = getCommandLineSession(commandLine);
            if (session.username) {
                sendToWindow('cli-session-received', session);
            }
        }
    });
}

function createWindow() {
    const initialSession = getCommandLineSession(process.argv);
    const isCandidate = initialSession.role !== 'interviewer';

    mainWindow = new BrowserWindow({
        width: 1280,
        height: 800,
        minWidth: 1024,
        minHeight: 680,
        fullscreen: false,
        kiosk: false,
        alwaysOnTop: false,
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            experimentalFeatures: false,
            navigateOnDragDrop: false,
            devTools: process.env.NODE_ENV !== 'production'
        },
        title: isCandidate ? 'ProctorAI — Secure Candidate Exam Terminal' : 'ProctorAI — Interviewer Command Center',
        backgroundColor: '#0f1115',
    });

    // Remove default application menu
    Menu.setApplicationMenu(null);

    // Approve webcam/mic media permissions only for trusted app origins
    mainWindow.webContents.session.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
        if (permission === 'media') {
            const origin = requestingOrigin || (webContents ? webContents.getURL() : '');
            return isTrustedOrigin(origin, Boolean(webContents && webContents.getURL().startsWith('file://')));
        }
        return false;
    });
    mainWindow.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
        if (permission === 'media') {
            const origin = (details && details.requestingUrl) || (webContents ? webContents.getURL() : '');
            return callback(isTrustedOrigin(origin, Boolean(webContents && webContents.getURL().startsWith('file://'))));
        }
        return callback(false);
    });

    // Candidate starts in standard maximized window WITHOUT kiosk lockdown.
    // Kiosk lockdown and security shortcuts engage ONLY when candidate starts the actual exam.
    examActive = false;
    isKioskMode = false;
    mainWindow.maximize();
    console.log('[BOOT] Initialized window in standard maximized mode. Kiosk lock deferred until exam begins.');

    // Automatically close DevTools if opened during exam mode
    mainWindow.webContents.on('devtools-opened', () => {
        if (examActive && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.closeDevTools();
        }
    });

    // Load appropriate interface based on role
    if (initialSession.role === 'interviewer') {
        const targetUrl = `http://localhost:5180/?role=interviewer&user=${encodeURIComponent(initialSession.username || '')}&electron=true`;
        mainWindow.loadURL(targetUrl).catch(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
            }
        });
        console.log('[BOOT] Loading Interviewer Command Center.');
    } else {
        const examPage = path.join(__dirname, 'src', 'index.html');
        const queryParams = { role: 'candidate' };
        if (initialSession.username) queryParams.user = initialSession.username;
        if (initialSession.interviewId) queryParams.interview = initialSession.interviewId;

        mainWindow.loadFile(examPage, { query: queryParams }).catch(err => {
            console.error('Failed to load exam page:', err.message);
        });
        console.log('[BOOT] Loading secure exam terminal.');
    }

    // Handle window blur — pull focus back during active exam
    mainWindow.on('blur', () => {
        if (examActive && !isQuitting && mainWindow && !mainWindow.isDestroyed()) {
            clearBlurInterval();
            blurInterval = setInterval(() => {
                if (!examActive || isQuitting || !mainWindow || mainWindow.isDestroyed()) {
                    clearBlurInterval();
                    return;
                }
                if (!mainWindow.isFocused()) {
                    mainWindow.focus();
                    mainWindow.setAlwaysOnTop(true, 'screen-saver');
                } else {
                    clearBlurInterval();
                }
            }, 100);

            sendToWindow('ai-log', {
                event: 'window_switch_attempt',
                severity: 'high',
                confidence: 1.0
            });
        }
    });

    mainWindow.on('focus', () => {
        clearBlurInterval();
    });

    // Prevent minimizing during exam
    mainWindow.on('minimize', (event) => {
        if (examActive && !isQuitting && mainWindow && !mainWindow.isDestroyed()) {
            event.preventDefault();
            mainWindow.restore();
            mainWindow.focus();
        }
    });

    // Block new window popups
    mainWindow.webContents.setWindowOpenHandler(() => {
        return { action: 'deny' };
    });

    // Block unexpected navigations (strictly parsed origin check)
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (!isTrustedOrigin(url)) {
            event.preventDefault();
            if (examActive) {
                sendToWindow('ai-log', {
                    event: 'window_switch_attempt',
                    severity: 'high',
                    confidence: 1.0
                });
            }
        }
    });

    mainWindow.on('close', (event) => {
        // Block closing during ACTIVE exam only
        if (examActive && !isQuitting) {
            event.preventDefault();
            sendToWindow('ai-log', {
                event: 'window_switch_attempt',
                severity: 'high',
                confidence: 1.0
            });
        } else {
            clearBlurInterval();
            unregisterExamShortcuts();
            stopAiEngine(true);
        }
    });

    mainWindow.on('closed', () => {
        clearBlurInterval();
        mainWindow = null;
    });
}

function registerExamShortcuts() {
    // Release any previous registrations cleanly
    globalShortcut.unregisterAll();

    // Block escape/switching/clipboard routes during exam.
    // Note: Ctrl+A and Ctrl+Z remain available inside the exam editor inputs.
    const blockedShortcuts = [
        { key: 'Alt+F4', event: 'window_switch_attempt', severity: 'high' },
        { key: 'CommandOrControl+W', event: 'window_switch_attempt', severity: 'high' },
        { key: 'CommandOrControl+Q', event: 'window_switch_attempt', severity: 'high' },
        { key: 'CommandOrControl+R', event: 'keyboard_shortcut_attempt', severity: 'medium' },
        { key: 'CommandOrControl+Shift+R', event: 'keyboard_shortcut_attempt', severity: 'medium' },
        { key: 'CommandOrControl+C', event: 'keyboard_shortcut_attempt', severity: 'high' },
        { key: 'CommandOrControl+V', event: 'keyboard_shortcut_attempt', severity: 'high' },
        { key: 'CommandOrControl+X', event: 'keyboard_shortcut_attempt', severity: 'high' },
        { key: 'CommandOrControl+Tab', event: 'window_switch_attempt', severity: 'high' },
        { key: 'CommandOrControl+Shift+Tab', event: 'window_switch_attempt', severity: 'high' },
        { key: 'Alt+Tab', event: 'window_switch_attempt', severity: 'high' },
        { key: 'Super+Tab', event: 'window_switch_attempt', severity: 'high' },
        { key: 'Escape', event: 'keyboard_shortcut_attempt', severity: 'medium' },
        { key: 'F5', event: 'keyboard_shortcut_attempt', severity: 'medium' },
        { key: 'F11', event: 'keyboard_shortcut_attempt', severity: 'medium' },
        { key: 'F12', event: 'keyboard_shortcut_attempt', severity: 'high' },
        { key: 'CommandOrControl+Shift+I', event: 'keyboard_shortcut_attempt', severity: 'high' },
        { key: 'CommandOrControl+Shift+J', event: 'keyboard_shortcut_attempt', severity: 'high' },
        { key: 'CommandOrControl+F', event: 'keyboard_shortcut_attempt', severity: 'low' },
        { key: 'CommandOrControl+G', event: 'keyboard_shortcut_attempt', severity: 'low' },
    ];

    blockedShortcuts.forEach(({ key, event, severity }) => {
        try {
            globalShortcut.register(key, () => {
                console.log(`[SECURITY] Blocked shortcut: ${key}`);
                sendToWindow('ai-log', {
                    event,
                    severity,
                    confidence: 1.0,
                    text: `Blocked keyboard shortcut (${key})`
                });
            });
        } catch {
            console.warn(`Could not register shortcut: ${key}`);
        }
    });
    console.log('[SECURITY] Exam security shortcuts registered.');
}

function unregisterExamShortcuts() {
    globalShortcut.unregisterAll();
    console.log('[SECURITY] Exam shortcuts unregistered.');
}

function releaseKioskLocks() {
    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            mainWindow.setKiosk(false);
            mainWindow.setFullScreen(false);
            mainWindow.setAlwaysOnTop(false);
            mainWindow.setResizable(true);
            mainWindow.setMovable(true);
            mainWindow.setMinimizable(true);
            mainWindow.setMaximizable(true);
            mainWindow.setClosable(true);
        } catch {}
    }
}

app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('will-quit', () => {
    isQuitting = true;
    clearBlurInterval();
    unregisterExamShortcuts();
    stopAiEngine(true);
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// ─── IPC: Start AI Engine (called when candidate starts exam) ────────────
ipcMain.on('start-ai-engine', (event) => {
    if (!isTrustedIpcSender(event)) return;
    const wasAlreadyActive = examActive && isKioskMode;
    examActive = true;
    isKioskMode = true;

    if (!wasAlreadyActive && mainWindow && !mainWindow.isDestroyed()) {
        // Hide, apply kiosk/fullscreen properties, and show to force Windows OS-level style update
        mainWindow.hide();
        mainWindow.setFullScreen(true);
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow.setKiosk(true);
        mainWindow.setResizable(false);
        mainWindow.setMovable(false);
        mainWindow.setMinimizable(false);
        mainWindow.setMaximizable(false);
        mainWindow.setClosable(false);
        mainWindow.show();
        mainWindow.focus();
        console.log('[KIOSK] Kiosk mode activated. Exam in progress.');
    }

    if (!wasAlreadyActive) {
        registerExamShortcuts();
    }

    // Start AI engine
    if (aiProcess) {
        console.log('[AI Engine] Already running.');
        return;
    }

    const scriptPath = path.join(__dirname, 'ai-engine', 'proctor.py');
    const pythonCandidates = process.platform === 'win32'
        ? ['python', 'py', 'python3']
        : ['python3', 'python'];

    function trySpawnPython(candidates) {
        if (!examActive || isQuitting) return;

        if (candidates.length === 0) {
            console.error('[AI Engine] Unavailable: Python and MediaPipe are required.');
            sendToWindow('ai-log', {
                event: 'dependency_error',
                severity: 'low',
                confidence: 1.0,
                details: 'Standard monitoring mode is active for this session.'
            });
            return;
        }

        const executable = candidates[0];
        const remaining = candidates.slice(1);
        const spawnArgs = executable === 'py' ? ['-3', '-u', scriptPath] : ['-u', scriptPath];

        let proc;
        let fellBack = false;
        let stdoutBuffer = '';

        function fallback(reason) {
            if (fellBack) return;
            fellBack = true;
            if (aiProcess === proc) aiProcess = null;
            console.log(`[AI Engine] "${executable}" unavailable (${reason}). Trying next candidate.`);
            if (proc) {
                proc.on('error', () => {});
                try { proc.kill(); } catch {}
            }
            trySpawnPython(remaining);
        }

        try {
            proc = spawn(executable, spawnArgs, {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true
            });
        } catch (err) {
            fallback(err.message);
            return;
        }

        aiProcess = proc;

        proc.on('error', (err) => {
            fallback(err.message);
        });

        proc.stdout.on('data', (data) => {
            stdoutBuffer += data.toString('utf8');
            const lines = stdoutBuffer.split(/\r?\n/);
            stdoutBuffer = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line) continue;
                try {
                    const parsed = JSON.parse(line);
                    if (parsed && typeof parsed === 'object') {
                        sendToWindow('ai-log', parsed);
                    }
                } catch {
                    console.log('[AI Engine] stdout:', line);
                }
            }
        });

        proc.stderr.on('data', (data) => {
            const errMsg = data.toString('utf8').trim();
            if (!errMsg) return;

            // Only fall back when the Python executable itself is missing (e.g. Windows Store stub)
            const executableMissing =
                /python(?:3)?\s+was not found/i.test(errMsg) ||
                /is not recognized as an internal or external command/i.test(errMsg) ||
                /No such file or directory:\s*['"]?(python3?|py)['"]?/i.test(errMsg) ||
                /No installed Python found/i.test(errMsg);
            if (executableMissing) {
                fallback('missing executable');
                return;
            }

            console.error('[AI Engine] stderr:', errMsg);
            if (/camera|webcam|VideoCapture/i.test(errMsg)) {
                sendToWindow('ai-log', { event: 'camera_error', severity: 'medium', confidence: 1.0 });
            } else if (/ModuleNotFoundError|ImportError/i.test(errMsg)) {
                sendToWindow('ai-log', { event: 'dependency_error', severity: 'high', confidence: 1.0 });
            }
        });

        proc.on('close', (code) => {
            if (stdoutBuffer.trim()) {
                try {
                    const parsed = JSON.parse(stdoutBuffer.trim());
                    if (parsed && typeof parsed === 'object') sendToWindow('ai-log', parsed);
                } catch {}
                stdoutBuffer = '';
            }
            console.log(`[AI Engine] Process exited with code ${code}`);
            if (aiProcess === proc) {
                aiProcess = null;
            }
        });

        console.log(`[AI Engine] Starting via "${executable}"`);
    }

    trySpawnPython(pythonCandidates);
});

// ─── IPC: End Interview (called when candidate submits answers) ───────────────
ipcMain.on('end-interview', (event) => {
    if (!isTrustedIpcSender(event)) return;
    console.log('[KIOSK] Interview ended. Releasing kiosk mode.');
    examActive = false;
    isKioskMode = false;
    isQuitting = true;

    clearBlurInterval();
    releaseKioskLocks();
    unregisterExamShortcuts();
    stopAiEngine(true);

    setTimeout(() => {
        if (app) app.quit();
    }, 5000);
});

// ─── Clean Application Exit Handler ──────────────────────────────────
function performSafeExit(reason = 'User Request') {
    console.log(`[EXIT] Safe exit invoked (${reason}). Releasing locks and shutting down.`);
    examActive = false;
    isKioskMode = false;
    isQuitting = true;

    clearBlurInterval();
    unregisterExamShortcuts();
    stopAiEngine(true);
    releaseKioskLocks();

    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            mainWindow.destroy();
        } catch {}
    }

    setTimeout(() => {
        if (app) {
            app.exit(0);
        }
    }, 50);
}

// IPC: Standard Exit (available from initial launch)
ipcMain.on('exit-app', (event) => {
    if (!isTrustedIpcSender(event)) return;
    performSafeExit('exit-app IPC');
});

// IPC: Emergency Exit (safety valve – always available)
ipcMain.on('emergency-exit', (event) => {
    if (!isTrustedIpcSender(event)) return;
    performSafeExit('emergency-exit IPC');
});
