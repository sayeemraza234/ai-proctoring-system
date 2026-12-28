import { useState, useEffect, useRef, useCallback } from 'react';
import { io } from 'socket.io-client';
import {
  Shield, Terminal, Maximize2, Clock, AlertTriangle, CheckCircle,
  Code, Play, LogOut, AlertOctagon, ChevronRight, ChevronLeft
} from 'lucide-react';

const getAuthHeaders = (extra = {}) => {
  try {
    const token = localStorage.getItem('proctorai_token');
    return token ? { Authorization: `Bearer ${token}`, ...extra } : { ...extra };
  } catch {
    return { ...extra };
  }
};

const BACKEND = (() => {
  if (import.meta.env.VITE_BACKEND_URL) return import.meta.env.VITE_BACKEND_URL;
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return 'http://127.0.0.1:5000';
  if (host.includes('loca.lt')) return `https://${host.replace('.loca.lt', '-api.loca.lt')}`;
  return 'https://ai-proctoring-system-8nma.onrender.com';
})();

const rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' }
  ]
};

export default function CandidateExamKiosk({ currentUser, onExit }) {
  // ── Session State ──────────────────────────────────────────────────────────
  const interviewId = currentUser?.interview_id || currentUser?.interviewId || currentUser?._id;
  const [questions, setQuestions] = useState(currentUser?.questions || []);
  const [currentQIndex, setCurrentQIndex] = useState(0);
  const [answers, setAnswers] = useState({});
  const [trustScore, setTrustScore] = useState(100);
  const [violations, setViolations] = useState([]);
  const [isFullscreen, setIsFullscreen] = useState(Boolean(document.fullscreenElement));
  const [showExitConfirm, setShowExitConfirm] = useState(false);
  const [exitConfirmInput, setExitConfirmInput] = useState('');
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [runOutput, setRunOutput] = useState('');
  const [isRunningCode, setIsRunningCode] = useState(false);
  const [activeAlert, setActiveAlert] = useState(null);
  const [newQuestionAlert, setNewQuestionAlert] = useState(null);

  // Timer
  const [timeRemaining, setTimeRemaining] = useState(90 * 60); // 90 minutes
  const [camActive, setCamActive] = useState(false);
  const [camError, setCamError] = useState(null);

  // Refs
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const localStreamRef = useRef(null);
  const proctorSocketRef = useRef(null);
  const signalingSocketRef = useRef(null);
  const rtcPeerRef = useRef(null);
  const pendingIceRef = useRef([]);
  const visionTimerRef = useRef(null);
  const newQuestionTimerRef = useRef(null);
  const isAnalyzingFrameRef = useRef(false);
  const answersRef = useRef(answers);
  const handleSubmitExamRef = useRef(null);
  const audioCtxRef = useRef(null);

  useEffect(() => {
    answersRef.current = answers;
  }, [answers]);

  // ── Fullscreen Request & Listener ──────────────────────────────────────────
  const ensureFullscreen = useCallback(async () => {
    try {
      if (!document.fullscreenElement) {
        if (document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
        } else if (document.documentElement.webkitRequestFullscreen) {
          await document.documentElement.webkitRequestFullscreen();
        }
      }
      setIsFullscreen(true);
    } catch {
      // Browser may require a direct user gesture before granting fullscreen
    }
  }, []);

  // ── Stop Camera & Signaling Helper ─────────────────────────────────────────
  const stopMediaAndRTC = useCallback(() => {
    if (rtcPeerRef.current) {
      try { rtcPeerRef.current.close(); } catch {}
      rtcPeerRef.current = null;
    }
    pendingIceRef.current = [];
    if (signalingSocketRef.current) {
      try { signalingSocketRef.current.disconnect(); } catch {}
      signalingSocketRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach(t => t.stop());
      localStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCamActive(false);
  }, []);

  // ── Logging Malpractice & Penalties ─────────────────────────────────────────
  const logViolation = useCallback((eventType, severity = 'medium', details = '') => {
    const penalty = severity === 'high' ? 10 : severity === 'medium' ? 5 : 2;
    setTrustScore(prev => Math.max(0, prev - penalty));

    const violationItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type: eventType,
      severity,
      details,
      timestamp: new Date().toLocaleTimeString(),
      penalty
    };

    setViolations(prev => [violationItem, ...prev.slice(0, 19)]);
    setActiveAlert(violationItem);

    // Audio chime feedback (reuse AudioContext to avoid browser instance limit)
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
          audioCtxRef.current = new AudioCtx();
        }
        const ctx = audioCtxRef.current;
        if (ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(520, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(260, ctx.currentTime + 0.3);
        gain.gain.setValueAtTime(0.16, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.35);
      }
    } catch {}

    // Emit to backend proctoring room
    if (proctorSocketRef.current && interviewId) {
      proctorSocketRef.current.emit('anomaly_alert', {
        roomId: String(interviewId),
        event: eventType,
        severity,
        details: details || `Web Kiosk Alert: ${eventType.replace(/_/g, ' ')}`
      });
    }
  }, [interviewId]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsFullscreen(active);
      if (!active && !isSubmitted) {
        logViolation('fullscreen_exit', 'high', 'Candidate exited secure fullscreen kiosk mode.');
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, [isSubmitted, logViolation]);

  // ── Tab Switch & Window Blur Detection ──────────────────────────────────────
  useEffect(() => {
    if (isSubmitted) return undefined;

    const handleVisibilityChange = () => {
      if (document.hidden) {
        logViolation('tab_switch_attempt', 'high', 'Candidate switched away from exam tab or minimized browser.');
      }
    };

    const handleBlur = () => {
      logViolation('window_switch_attempt', 'high', 'Browser window lost focus / external application invoked.');
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
    };
  }, [logViolation, isSubmitted]);

  // ── Keyboard & Context Menu Lockdown ────────────────────────────────────────
  useEffect(() => {
    if (isSubmitted) return undefined;

    const handleKeyDown = (e) => {
      const targetTag = e.target?.tagName;
      const isInput = targetTag === 'TEXTAREA' || targetTag === 'INPUT';

      if (e.key === 'Escape' && showExitConfirm) {
        setShowExitConfirm(false);
        setExitConfirmInput('');
        return undefined;
      }

      // Disallowed global shortcuts
      if (
        e.altKey ||
        e.key === 'F11' ||
        e.key === 'F12' ||
        e.key === 'F5' ||
        (e.key === 'Escape' && !isInput) ||
        (e.ctrlKey && ['c', 'v', 'x'].includes(e.key.toLowerCase())) ||
        (e.ctrlKey && ['w', 'q', 'r', 't', 'n', 'p'].includes(e.key.toLowerCase())) ||
        e.key === 'Meta'
      ) {
        e.preventDefault();
        e.stopPropagation();
        const isClipboard = e.ctrlKey && ['c', 'v', 'x'].includes(e.key.toLowerCase());
        logViolation(
          isClipboard ? 'clipboard_attempt' : 'forbidden_shortcut',
          isClipboard ? 'high' : 'medium',
          `Restricted key action: ${e.ctrlKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.key}`
        );
        return false;
      }
      return undefined;
    };

    const handleContextMenu = (e) => {
      e.preventDefault();
      logViolation('context_menu_attempt', 'low', 'Right-click context menu blocked.');
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('contextmenu', handleContextMenu);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('contextmenu', handleContextMenu);
    };
  }, [logViolation, isSubmitted, showExitConfirm]);

  // ── WebRTC Signaling Setup (Candidate answers incoming offers) ──────────────
  const initWebRTCSignaling = useCallback((stream) => {
    if (!interviewId) return;
    try {
      if (rtcPeerRef.current) {
        try { rtcPeerRef.current.close(); } catch {}
        rtcPeerRef.current = null;
      }
      if (signalingSocketRef.current) {
        try { signalingSocketRef.current.disconnect(); } catch {}
        signalingSocketRef.current = null;
      }
      pendingIceRef.current = [];

      const sigSocket = io(`${BACKEND}/signaling`);
      signalingSocketRef.current = sigSocket;

      sigSocket.on('connect', () => {
        sigSocket.emit('join_room', String(interviewId));
      });

      const pc = new RTCPeerConnection(rtcConfig);
      rtcPeerRef.current = pc;

      stream.getTracks().forEach(track => pc.addTrack(track, stream));

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          sigSocket.emit('ice_candidate', {
            roomId: String(interviewId),
            candidate: event.candidate
          });
        }
      };

      const flushIce = async () => {
        const queued = pendingIceRef.current.splice(0);
        for (const cand of queued) {
          try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch {}
        }
      };

      sigSocket.on('offer', async (data) => {
        try {
          const sdp = data?.signal || data;
          if (!sdp?.type || !sdp?.sdp) return;
          await pc.setRemoteDescription(new RTCSessionDescription(sdp));
          await flushIce();
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          sigSocket.emit('answer', { roomId: String(interviewId), signal: answer });
        } catch {
          // Ignore transient negotiation errors
        }
      });

      sigSocket.on('answer', async (data) => {
        try {
          const sdp = data?.signal || data;
          if (!sdp?.type || !sdp?.sdp) return;
          await pc.setRemoteDescription(new RTCSessionDescription(sdp));
          await flushIce();
        } catch {
          // Ignore stale remote descriptions
        }
      });

      sigSocket.on('ice_candidate', async (data) => {
        if (!data?.candidate) return;
        if (pc.remoteDescription) {
          try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch {}
        } else {
          pendingIceRef.current.push(data.candidate);
        }
      });
    } catch {
      // Video connection falls back to periodic relay frames
    }
  }, [interviewId]);

  // ── Camera Initialization & WebRTC Relay ───────────────────────────────────
  useEffect(() => {
    if (isSubmitted) {
      stopMediaAndRTC();
      return undefined;
    }

    let mounted = true;
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamError('Camera API unavailable in this browser.');
      return undefined;
    }

    navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: true })
      .then(stream => {
        if (!mounted) {
          stream.getTracks().forEach(t => t.stop());
          return;
        }
        localStreamRef.current = stream;
        setCamActive(true);
        setCamError(null);
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
        initWebRTCSignaling(stream);
      })
      .catch(() => {
        navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false })
          .then(stream => {
            if (!mounted) {
              stream.getTracks().forEach(t => t.stop());
              return;
            }
            localStreamRef.current = stream;
            setCamActive(true);
            setCamError(null);
            if (videoRef.current) videoRef.current.srcObject = stream;
            initWebRTCSignaling(stream);
          })
          .catch(() => {
            if (mounted) {
              setCamError('Camera unavailable or permission denied.');
            }
          });
      });

    return () => {
      mounted = false;
      stopMediaAndRTC();
    };
  }, [initWebRTCSignaling, isSubmitted, stopMediaAndRTC]);

  // Close AudioContext on unmount
  useEffect(() => {
    return () => {
      if (newQuestionTimerRef.current) clearTimeout(newQuestionTimerRef.current);
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => {});
      }
    };
  }, []);

  // ── Automated Vision Proctoring Loop ───────────────────────────────────────
  useEffect(() => {
    if (!camActive || isSubmitted) return undefined;

    visionTimerRef.current = setInterval(async () => {
      if (isAnalyzingFrameRef.current || !videoRef.current || !canvasRef.current) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video.readyState < 2 || video.videoWidth === 0) return;

      try {
        isAnalyzingFrameRef.current = true;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.65);

        // Relay canvas frame to signaling for fail-safe interviewer preview
        if (signalingSocketRef.current && interviewId) {
          signalingSocketRef.current.emit('relay_frame', {
            roomId: String(interviewId),
            role: 'candidate',
            image: dataUrl
          });
        }

        // Send frame for automated integrity analysis
        const res = await fetch(`${BACKEND}/api/proctor/analyze-frame`, {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ image: dataUrl, roomId: String(interviewId || '') })
        });

        if (res.ok) {
          const resultData = await res.json();
          if (resultData?.analyzed && resultData?.result?.alert) {
            const r = resultData.result;
            logViolation(r.eventCode || 'ai_vision_flag', r.severity || 'high', r.alert);
          }
        }
      } catch {
        // Silently continue
      } finally {
        isAnalyzingFrameRef.current = false;
      }
    }, 6000);

    return () => {
      if (visionTimerRef.current) clearInterval(visionTimerRef.current);
    };
  }, [camActive, interviewId, isSubmitted, logViolation]);

  // ── Proctor Socket Connection & Question Sync ──────────────────────────────
  useEffect(() => {
    if (!interviewId) return undefined;
    let active = true;

    const pSocket = io(`${BACKEND}/proctor`);
    proctorSocketRef.current = pSocket;

    pSocket.on('connect', () => {
      pSocket.emit('join_room', String(interviewId));
    });

    pSocket.on('question_assigned', (newQ) => {
      if (!newQ) return;
      setQuestions(prev => {
        if (prev.some(q => (q._id || q.id) === (newQ._id || newQ.id))) return prev;
        return [...prev, newQ];
      });
      setNewQuestionAlert(newQ.title || 'New Question Assigned');
      if (newQuestionTimerRef.current) clearTimeout(newQuestionTimerRef.current);
      newQuestionTimerRef.current = setTimeout(() => setNewQuestionAlert(null), 6000);
    });

    pSocket.on('score_update', (data) => {
      if (data && typeof data.score === 'number' && Number.isFinite(data.score)) {
        setTrustScore(Math.min(100, Math.max(0, data.score)));
      }
    });

    pSocket.on('interview_terminated', (data) => {
      setActiveAlert({
        id: `term-${Date.now()}`,
        type: 'interview_terminated',
        severity: 'high',
        details: `The interview was ended by the interviewer: ${data?.reason || 'Concluded.'}`,
        penalty: 0
      });
      setIsSubmitted(true);
    });

    // Fetch assigned questions for this specific interview session
    fetch(`${BACKEND}/api/interviews/${interviewId}`, { headers: getAuthHeaders() })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!active) return;
        if (data && Array.isArray(data.questions) && data.questions.length > 0) {
          setQuestions(data.questions);
        } else {
          fetch(`${BACKEND}/api/questions`, { headers: getAuthHeaders() })
            .then(r => (r.ok ? r.json() : []))
            .then(qList => {
              if (!active) return;
              if (Array.isArray(qList) && qList.length > 0) {
                setQuestions(prev => (prev.length === 0 ? qList.slice(0, 5) : prev));
              }
            })
            .catch(() => {});
        }
      })
      .catch(() => {});

    // Activate interview on server
    fetch(`${BACKEND}/api/interviews/${interviewId}/activate`, { method: 'POST', headers: getAuthHeaders() }).catch(() => {});

    return () => {
      active = false;
      pSocket.disconnect();
      if (proctorSocketRef.current === pSocket) proctorSocketRef.current = null;
    };
  }, [interviewId]);

  // ── Countdown Timer ────────────────────────────────────────────────────────
  useEffect(() => {
    if (isSubmitted) return undefined;
    const interval = setInterval(() => {
      setTimeRemaining(prev => {
        if (prev <= 1) {
          clearInterval(interval);
          if (handleSubmitExamRef.current) handleSubmitExamRef.current();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [isSubmitted]);

  const formatTimerDisplay = (seconds) => {
    const safe = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(safe / 3600);
    const m = Math.floor((safe % 3600) / 60);
    const s = safe % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  // ── Question Input Handlers ────────────────────────────────────────────────
  const activeQuestion = questions[currentQIndex] || null;
  const activeQId = activeQuestion ? (activeQuestion._id || activeQuestion.id || currentQIndex) : null;

  const handleAnswerChange = (val) => {
    if (!activeQuestion) return;
    setAnswers(prev => ({ ...prev, [activeQId]: val }));

    if (proctorSocketRef.current && interviewId) {
      proctorSocketRef.current.emit('answer_update', {
        roomId: String(interviewId),
        questionId: activeQId,
        questionIndex: currentQIndex,
        answer: typeof val === 'string' ? val : String(val ?? ''),
        answerType: activeQuestion.type || 'coding'
      });
    }
  };

  // ── Code Runner / Testing ──────────────────────────────────────────────────
  const handleRunCode = async () => {
    if (!activeQuestion) return;
    const code = String(answersRef.current[activeQId] ?? activeQuestion.starterCode ?? '');
    if (!code.trim()) {
      setRunOutput('Please write some code before running.');
      return;
    }
    setIsRunningCode(true);
    setRunOutput('Executing solution...');
    try {
      const res = await fetch(`${BACKEND}/api/run-code`, {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ code, language: activeQuestion.language || 'javascript' })
      });
      const data = await res.json().catch(() => ({}));
      const stdout = data.output ?? data.stdout ?? '';
      const stderr = data.stderr ?? data.compile_output ?? data.error ?? data.message ?? '';
      if (!res.ok) {
        setRunOutput(`Error: ${stderr || 'Code execution failed.'}`);
      } else if (stderr && !stdout) {
        setRunOutput(`Error: ${stderr}`);
      } else if (stdout && stderr) {
        setRunOutput(`${stdout}\n\n[stderr]\n${stderr}`);
      } else {
        setRunOutput(stdout || 'Execution completed with no output.');
      }
    } catch {
      setRunOutput('Execution error: Could not reach code execution runtime.');
    } finally {
      setIsRunningCode(false);
    }
  };

  // ── Submit Assessment ──────────────────────────────────────────────────────
  const handleSubmitExam = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      if (interviewId) {
        const latestAnswers = answersRef.current;
        await fetch(`${BACKEND}/api/interviews/${interviewId}/end`, {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ codeAnswers: latestAnswers, mcqAnswers: latestAnswers })
        });
      }
    } catch {}
    stopMediaAndRTC();
    setSubmitting(false);
    setIsSubmitted(true);
    if (document.fullscreenElement) {
      try { await document.exitFullscreen(); } catch {}
    }
  }, [interviewId, stopMediaAndRTC, submitting]);

  useEffect(() => {
    handleSubmitExamRef.current = handleSubmitExam;
  }, [handleSubmitExam]);

  // ── Confirm Emergency Exit ─────────────────────────────────────────────────
  const handleConfirmExit = () => {
    if (exitConfirmInput.trim().toUpperCase() === 'EXIT') {
      stopMediaAndRTC();
      if (document.fullscreenElement) {
        try { document.exitFullscreen(); } catch {}
      }
      onExit();
    } else {
      alert('Please type EXIT to confirm leaving the session.');
    }
  };

  // ════════════════════════════════════════════════════════════════════════════
  // RENDER: EXAM COMPLETED SCREEN
  // ════════════════════════════════════════════════════════════════════════════
  if (isSubmitted) {
    return (
      <div style={{
        minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: '#0f1115', color: '#f3f4f6', padding: 24, textAlign: 'center'
      }}>
        <div style={{
          maxWidth: 520, width: '100%', background: '#171a21',
          border: '1px solid rgba(255,255,255,0.12)', borderRadius: 12, padding: 36,
          boxShadow: '0 16px 36px rgba(0,0,0,0.45)'
        }}>
          <div style={{
            width: 56, height: 56, borderRadius: '50%', background: 'rgba(16, 185, 129, 0.14)',
            border: '1px solid rgba(16, 185, 129, 0.28)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 20px',
            color: '#34d399'
          }}>
            <CheckCircle size={30} />
          </div>
          <h2 style={{ fontSize: 22, fontWeight: 700, margin: '0 0 8px', color: '#f3f4f6' }}>Assessment Completed</h2>
          <p style={{ fontSize: 14, color: '#94a3b8', lineHeight: 1.6, margin: '0 0 24px' }}>
            Your exam answers and proctor integrity metrics have been securely submitted to your interviewer for evaluation.
          </p>

          <div style={{
            display: 'flex', justifyContent: 'space-around', padding: '16px 0',
            background: '#1e222b', borderRadius: 8, margin: '0 0 24px', border: '1px solid rgba(255,255,255,0.08)'
          }}>
            <div>
              <div style={{ fontSize: 11, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em' }}>Final Trust Score</div>
              <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace", color: trustScore >= 80 ? '#34d399' : trustScore >= 50 ? '#fbbf24' : '#f87171', marginTop: 4 }}>
                {trustScore} / 100
              </div>
            </div>
            <div>
              <div style={{ fontSize: 11, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em' }}>Questions Answered</div>
              <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace", color: '#f3f4f6', marginTop: 4 }}>
                {Object.keys(answers).length} / {questions.length || '—'}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 11, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em' }}>Flags Logged</div>
              <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace", color: violations.length > 0 ? '#fbbf24' : '#34d399', marginTop: 4 }}>
                {violations.length}
              </div>
            </div>
          </div>

          <button type="button" onClick={onExit} className="btn btn-primary w-full" style={{ padding: '12px 20px' }}>
            Return to Candidate Terminal
          </button>
        </div>
      </div>
    );
  }

  // ════════════════════════════════════════════════════════════════════════════
  // RENDER: ACTIVE IN-BROWSER SECURE KIOSK
  // ════════════════════════════════════════════════════════════════════════════
  return (
    <div style={{
      width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column',
      background: '#0f1115', color: '#f3f4f6', overflow: 'hidden', userSelect: 'none'
    }}>
      {/* Hidden Vision Analysis Canvas */}
      <canvas ref={canvasRef} width="320" height="240" style={{ display: 'none' }} />

      {/* ── TOP LOCKDOWN BAR ────────────────────────────────────────────── */}
      <header style={{
        height: 60, display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '0 20px', background: '#14171c', borderBottom: '1px solid rgba(255,255,255,0.09)',
        zIndex: 100
      }}>
        {/* Brand & Kiosk Badge */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#f3f4f6', fontWeight: 700, fontSize: 15 }}>
            <Shield size={18} style={{ color: '#3b82f6' }} />
            <span>ProctorAI</span>
          </div>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '3px 10px',
            borderRadius: 9999, background: 'rgba(59, 130, 246, 0.12)', border: '1px solid rgba(59, 130, 246, 0.28)',
            fontSize: 11, fontWeight: 600, color: '#93c5fd', letterSpacing: '0.03em'
          }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#3b82f6' }} />
            IN-BROWSER SECURE KIOSK
          </div>
          {!isFullscreen && (
            <button
              type="button"
              onClick={ensureFullscreen}
              style={{
                display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px',
                borderRadius: 6, background: '#dc2626', color: '#ffffff', border: 'none',
                fontSize: 11, fontWeight: 600, cursor: 'pointer'
              }}
            >
              <Maximize2 size={12} /> Click to Re-Enter Fullscreen
            </button>
          )}
        </div>

        {/* Center: Exam Timer */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8, background: '#1e222b',
          padding: '6px 14px', borderRadius: 7, border: '1px solid rgba(255,255,255,0.09)',
          fontFamily: "'JetBrains Mono', monospace", fontSize: 15, fontWeight: 700,
          color: timeRemaining < 300 ? '#f87171' : '#f3f4f6'
        }}>
          <Clock size={15} style={{ color: timeRemaining < 300 ? '#f87171' : '#94a3b8' }} />
          <span>{formatTimerDisplay(timeRemaining)}</span>
        </div>

        {/* Right: Trust Score & Camera Feed */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          {/* Trust Meter */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10, background: '#1e222b',
            padding: '5px 12px', borderRadius: 7, border: '1px solid rgba(255,255,255,0.09)'
          }}>
            <span style={{ fontSize: 11, color: '#94a3b8', textTransform: 'uppercase', fontWeight: 600 }}>Trust Score</span>
            <span style={{
              fontSize: 14, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace",
              color: trustScore >= 80 ? '#34d399' : trustScore >= 50 ? '#fbbf24' : '#f87171'
            }}>
              {trustScore}
            </span>
          </div>

          {/* Camera Thumbnail */}
          <div
            title={camError || (camActive ? 'Webcam proctoring active' : 'Initializing webcam...')}
            style={{
              position: 'relative', width: 90, height: 50, borderRadius: 6,
              overflow: 'hidden', background: '#0d1117', border: `1px solid ${camError ? 'rgba(248,113,113,0.45)' : 'rgba(255,255,255,0.14)'}`
            }}
          >
            <video
              ref={videoRef}
              autoPlay
              muted
              playsInline
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
            />
            <div style={{
              position: 'absolute', top: 4, left: 4, display: 'flex', alignItems: 'center', gap: 4,
              background: 'rgba(15,17,21,0.78)', padding: '2px 5px', borderRadius: 4, fontSize: 9, color: '#f3f4f6', fontWeight: 600
            }}>
              <span style={{ width: 5, height: 5, borderRadius: '50%', background: camError ? '#fbbf24' : '#f87171' }} />
              {camError ? 'NO CAM' : 'REC'}
            </div>
          </div>

          {/* Submit Action */}
          <button
            type="button"
            onClick={handleSubmitExam}
            disabled={submitting}
            className="btn btn-primary"
            style={{ padding: '8px 16px', fontSize: 13 }}
          >
            {submitting ? 'Submitting...' : 'Submit Exam'}
          </button>

          {/* Emergency Exit */}
          <button
            type="button"
            onClick={() => setShowExitConfirm(true)}
            className="btn btn-ghost btn-sm"
            style={{ color: '#f87171' }}
            title="Emergency Exit"
          >
            <LogOut size={14} /> Exit
          </button>
        </div>
      </header>

      {/* ── PERSISTENT FULLSCREEN BREACH ALERT ──────────────────────────── */}
      {!isFullscreen && (
        <div style={{
          background: '#b91c1c', color: '#ffffff', padding: '8px 20px',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          fontSize: 13, fontWeight: 600, zIndex: 90
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertOctagon size={17} />
            <span>WARNING: You have exited secure fullscreen mode. A proctoring violation has been logged.</span>
          </div>
          <button
            type="button"
            onClick={ensureFullscreen}
            style={{
              background: '#ffffff', color: '#991b1b', border: 'none',
              padding: '4px 12px', borderRadius: 5, fontWeight: 700, cursor: 'pointer', fontSize: 12
            }}
          >
            Return to Fullscreen Now
          </button>
        </div>
      )}

      {/* ── NEW QUESTION ASSIGNED BANNER ─────────────────────────────────── */}
      {newQuestionAlert && (
        <div style={{
          background: '#047857', color: '#ffffff', padding: '10px 20px',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          fontSize: 13, borderBottom: '1px solid #065f46', zIndex: 85
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <CheckCircle size={17} />
            <span>
              <strong>NEW QUESTION ASSIGNED:</strong> &ldquo;{newQuestionAlert}&rdquo; has been added to your assessment.
            </span>
          </div>
          <button
            type="button"
            onClick={() => setNewQuestionAlert(null)}
            aria-label="Dismiss new question notice"
            style={{ background: 'none', border: 'none', color: '#ffffff', cursor: 'pointer', fontSize: 16 }}
          >
            ×
          </button>
        </div>
      )}

      {/* ── MALPRACTICE VIOLATION BANNER ─────────────────────────────────── */}
      {activeAlert && (
        <div style={{
          background: '#991b1b', color: '#ffffff', padding: '10px 20px',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          fontSize: 13, borderBottom: '1px solid #7f1d1d', zIndex: 85
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <AlertTriangle size={17} />
            <span>
              <strong>VIOLATION FLAGGED:</strong> {activeAlert.details || activeAlert.type} (Trust Penalty: -{activeAlert.penalty} pts)
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveAlert(null)}
            style={{
              background: 'rgba(0,0,0,0.28)', border: '1px solid rgba(255,255,255,0.35)',
              color: '#fff', borderRadius: 4, padding: '3px 8px', fontSize: 11, cursor: 'pointer'
            }}
          >
            Acknowledge
          </button>
        </div>
      )}

      {/* ── EXAM WORKSPACE (SIDEBAR + MAIN CONTENT) ─────────────────────── */}
      <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
        {/* Left: Questions Navigation List */}
        <aside style={{
          width: 260, background: '#12141a', borderRight: '1px solid rgba(255,255,255,0.09)',
          display: 'flex', flexDirection: 'column', padding: '16px 12px'
        }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 12, paddingLeft: 6 }}>
            Questions ({questions.length})
          </div>

          <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {questions.length === 0 ? (
              <div style={{ padding: 16, textAlign: 'center', fontSize: 13, color: '#94a3b8' }}>
                <Clock size={20} style={{ margin: '0 auto 8px', color: '#3b82f6' }} />
                Waiting for interviewer to assign questions...
              </div>
            ) : (
              questions.map((q, idx) => {
                const qId = q._id || q.id || idx;
                const isAnswered = answers[qId] !== undefined && answers[qId] !== '';
                const isCurrent = idx === currentQIndex;
                return (
                  <button
                    type="button"
                    key={qId}
                    onClick={() => setCurrentQIndex(idx)}
                    style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                      padding: '9px 11px', borderRadius: 7,
                      background: isCurrent ? 'rgba(59, 130, 246, 0.14)' : '#171a21',
                      border: `1px solid ${isCurrent ? '#3b82f6' : 'rgba(255,255,255,0.08)'}`,
                      color: isCurrent ? '#f3f4f6' : '#cbd5e1', textAlign: 'left', cursor: 'pointer',
                      transition: 'background-color 0.14s ease, border-color 0.14s ease'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span style={{
                        width: 22, height: 22, borderRadius: '50%',
                        background: isCurrent ? '#3b82f6' : 'rgba(255,255,255,0.09)',
                        color: '#ffffff', fontSize: 11, fontWeight: 700,
                        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0
                      }}>
                        {idx + 1}
                      </span>
                      <span style={{ fontSize: 13, fontWeight: 500, maxWidth: 145, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {q.title || `Question ${idx + 1}`}
                      </span>
                    </div>
                    {isAnswered ? (
                      <CheckCircle size={14} style={{ color: '#34d399', flexShrink: 0 }} />
                    ) : (
                      <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'rgba(255,255,255,0.2)', flexShrink: 0 }} />
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* Integrity Status Card in Sidebar */}
          <div style={{
            background: '#171a21', borderRadius: 8, padding: 14, marginTop: 12,
            border: '1px solid rgba(255,255,255,0.09)', fontSize: 12
          }}>
            <div style={{ fontWeight: 600, color: '#f3f4f6', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
              <Shield size={14} style={{ color: '#34d399' }} />
              <span>Proctor Integrity</span>
            </div>
            <div style={{ color: '#94a3b8', lineHeight: 1.45, fontSize: 11 }}>
              Full browser lockdown active. Alt-Tab, copy/paste, and window switching are monitored.
            </div>
            {camError && (
              <div style={{ color: '#fbbf24', lineHeight: 1.4, fontSize: 11, marginTop: 6 }}>
                {camError}
              </div>
            )}
          </div>
        </aside>

        {/* Center: Question Workspace */}
        <main style={{ flex: 1, display: 'flex', flexDirection: 'column', background: '#0f1115', overflowY: 'auto', padding: 24 }}>
          {activeQuestion ? (
            <div style={{ maxWidth: 960, width: '100%', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 }}>
              {/* Question Header */}
              <div style={{
                background: '#171a21', border: '1px solid rgba(255,255,255,0.09)', borderRadius: 10, padding: 24
              }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{
                      background: 'rgba(59, 130, 246, 0.14)', color: '#93c5fd',
                      border: '1px solid rgba(59, 130, 246, 0.28)',
                      padding: '3px 10px', borderRadius: 6, fontSize: 12, fontWeight: 600
                    }}>
                      Question {currentQIndex + 1} of {questions.length}
                    </span>
                    <span style={{
                      background: activeQuestion.difficulty === 'hard' ? 'rgba(239,68,68,0.14)' : activeQuestion.difficulty === 'easy' ? 'rgba(16,185,129,0.14)' : 'rgba(245,158,11,0.14)',
                      color: activeQuestion.difficulty === 'hard' ? '#f87171' : activeQuestion.difficulty === 'easy' ? '#34d399' : '#fbbf24',
                      border: `1px solid ${activeQuestion.difficulty === 'hard' ? 'rgba(239,68,68,0.28)' : activeQuestion.difficulty === 'easy' ? 'rgba(16,185,129,0.28)' : 'rgba(245,158,11,0.28)'}`,
                      padding: '3px 10px', borderRadius: 6, fontSize: 11, fontWeight: 600, textTransform: 'capitalize'
                    }}>
                      {activeQuestion.difficulty || 'Medium'}
                    </span>
                    <span style={{ fontSize: 12, color: '#94a3b8' }}>
                      Topic: <strong style={{ color: '#cbd5e1' }}>{activeQuestion.topic || 'General'}</strong>
                    </span>
                  </div>

                  <div style={{ fontSize: 12, color: '#94a3b8' }}>
                    Type: <strong style={{ color: '#f3f4f6' }}>{activeQuestion.type || 'Coding'}</strong>
                  </div>
                </div>

                <h1 style={{ fontSize: 20, fontWeight: 700, color: '#f3f4f6', margin: '0 0 12px' }}>
                  {activeQuestion.title || 'Untitled Assessment Question'}
                </h1>

                <div style={{
                  fontSize: 14, color: '#cbd5e1', lineHeight: 1.65, whiteSpace: 'pre-wrap'
                }}>
                  {activeQuestion.description || 'Analyze the prompt and provide your implementation or solution below.'}
                </div>
              </div>

              {/* Answer Input Area: Coding / MCQ / Text */}
              <div style={{
                background: '#171a21', border: '1px solid rgba(255,255,255,0.09)', borderRadius: 10, padding: 24,
                display: 'flex', flexDirection: 'column', gap: 16
              }}>
                {activeQuestion.type === 'mcq' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#94a3b8', marginBottom: 4 }}>
                      Select the correct answer:
                    </div>
                    {(activeQuestion.options || ['Option A', 'Option B', 'Option C', 'Option D']).map((opt, oIdx) => {
                      const selected = answers[activeQId] === oIdx;
                      const label = typeof opt === 'object' && opt !== null ? (opt.text ?? '') : String(opt ?? '');
                      return (
                        <button
                          type="button"
                          key={oIdx}
                          onClick={() => handleAnswerChange(oIdx)}
                          style={{
                            padding: '13px 16px', borderRadius: 8,
                            background: selected ? 'rgba(59, 130, 246, 0.14)' : '#1e222b',
                            border: `1px solid ${selected ? '#3b82f6' : 'rgba(255,255,255,0.09)'}`,
                            color: selected ? '#f3f4f6' : '#cbd5e1',
                            textAlign: 'left', cursor: 'pointer', fontSize: 14, fontWeight: selected ? 600 : 400,
                            display: 'flex', alignItems: 'center', gap: 12,
                            transition: 'background-color 0.14s ease, border-color 0.14s ease'
                          }}
                        >
                          <span style={{
                            width: 20, height: 20, borderRadius: '50%',
                            border: `2px solid ${selected ? '#3b82f6' : '#64748b'}`,
                            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0
                          }}>
                            {selected && <span style={{ width: 9, height: 9, borderRadius: '50%', background: '#3b82f6' }} />}
                          </span>
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : activeQuestion.type === 'text' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <label htmlFor="kiosk-text-answer" style={{ fontSize: 13, fontWeight: 600, color: '#94a3b8' }}>
                      Your Written Solution / Explanation:
                    </label>
                    <textarea
                      id="kiosk-text-answer"
                      rows={10}
                      value={answers[activeQId] || ''}
                      onChange={(e) => handleAnswerChange(e.target.value)}
                      placeholder="Type your response here..."
                      style={{
                        width: '100%', background: '#111419', border: '1px solid rgba(255,255,255,0.14)',
                        borderRadius: 8, padding: 14, color: '#f3f4f6', fontSize: 14, lineHeight: 1.6,
                        outline: 'none', resize: 'vertical', fontFamily: 'inherit'
                      }}
                    />
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#94a3b8' }}>
                        <Code size={16} style={{ color: '#3b82f6' }} />
                        <span>Language: <strong style={{ color: '#f3f4f6' }}>{activeQuestion.language || 'JavaScript (Node.js)'}</strong></span>
                      </div>
                      <button
                        type="button"
                        onClick={handleRunCode}
                        disabled={isRunningCode}
                        className="btn btn-secondary btn-sm"
                        style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                      >
                        <Play size={13} /> {isRunningCode ? 'Testing...' : 'Run Test Cases'}
                      </button>
                    </div>

                    <textarea
                      rows={14}
                      value={answers[activeQId] !== undefined ? answers[activeQId] : (activeQuestion.starterCode || '// Write your algorithmic solution here\nfunction solution() {\n  \n}\n')}
                      onChange={(e) => handleAnswerChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Tab') {
                          e.preventDefault();
                          const target = e.target;
                          const start = target.selectionStart;
                          const end = target.selectionEnd;
                          const val = target.value;
                          const nextVal = val.substring(0, start) + '  ' + val.substring(end);
                          handleAnswerChange(nextVal);
                          requestAnimationFrame(() => {
                            target.selectionStart = target.selectionEnd = start + 2;
                          });
                        }
                      }}
                      spellCheck={false}
                      style={{
                        width: '100%', background: '#0d1117', border: '1px solid rgba(255,255,255,0.14)',
                        borderRadius: 8, padding: 16, color: '#e6edf3', fontFamily: "'JetBrains Mono', Consolas, monospace",
                        fontSize: 13, lineHeight: 1.6, outline: 'none', resize: 'vertical'
                      }}
                    />

                    {/* Code Execution Output Console */}
                    {runOutput && (
                      <div style={{
                        background: '#0d1117', border: '1px solid rgba(255,255,255,0.09)',
                        borderRadius: 8, padding: 12, fontFamily: "'JetBrains Mono', monospace", fontSize: 12,
                        color: runOutput.startsWith('Error:') || runOutput.startsWith('Execution error:') ? '#fca5a5' : '#34d399',
                        whiteSpace: 'pre-wrap'
                      }}>
                        {runOutput}
                      </div>
                    )}
                  </div>
                )}

                {/* Question Navigation Controls */}
                <div style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  marginTop: 12, paddingTop: 16, borderTop: '1px solid rgba(255,255,255,0.08)'
                }}>
                  <button
                    type="button"
                    disabled={currentQIndex === 0}
                    onClick={() => setCurrentQIndex(i => Math.max(0, i - 1))}
                    className="btn btn-secondary btn-sm"
                    style={{ opacity: currentQIndex === 0 ? 0.45 : 1 }}
                  >
                    <ChevronLeft size={14} /> Previous Question
                  </button>

                  <div style={{ fontSize: 12, color: '#94a3b8' }}>
                    Answers auto-sync live with interviewer
                  </div>

                  <button
                    type="button"
                    disabled={currentQIndex >= questions.length - 1}
                    onClick={() => setCurrentQIndex(i => Math.min(questions.length - 1, i + 1))}
                    className="btn btn-secondary btn-sm"
                    style={{ opacity: currentQIndex >= questions.length - 1 ? 0.45 : 1 }}
                  >
                    Next Question <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div style={{ margin: 'auto', textAlign: 'center', color: '#94a3b8' }}>
              <Terminal size={36} style={{ color: '#3b82f6', margin: '0 auto 12px' }} />
              <h3 style={{ color: '#f3f4f6' }}>Assessment Session Ready</h3>
              <p>Waiting for questions to load from interviewer...</p>
            </div>
          )}
        </main>
      </div>

      {/* ── EMERGENCY EXIT MODAL ────────────────────────────────────────── */}
      {showExitConfirm && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.72)', backdropFilter: 'blur(4px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999, padding: 20
        }}>
          <div style={{
            maxWidth: 440, width: '100%', background: '#171a21',
            border: '1px solid rgba(248,113,113,0.35)', borderRadius: 12, padding: 28, textAlign: 'center',
            boxShadow: '0 16px 36px rgba(0,0,0,0.55)'
          }}>
            <div style={{
              width: 48, height: 48, borderRadius: '50%', background: 'rgba(239,68,68,0.14)',
              border: '1px solid rgba(239,68,68,0.28)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px',
              color: '#f87171'
            }}>
              <AlertTriangle size={24} />
            </div>
            <h3 style={{ fontSize: 18, fontWeight: 700, margin: '0 0 8px', color: '#f3f4f6' }}>Emergency Exit Confirmation</h3>
            <p style={{ fontSize: 13, color: '#94a3b8', lineHeight: 1.5, margin: '0 0 16px' }}>
              Exiting prematurely will terminate your active kiosk session and flag the attempt to your interviewer.
              Type <strong style={{ color: '#f3f4f6' }}>EXIT</strong> to confirm.
            </p>
            <input
              type="text"
              value={exitConfirmInput}
              onChange={(e) => setExitConfirmInput(e.target.value)}
              placeholder="Type EXIT to confirm"
              style={{
                width: '100%', padding: '10px 14px', borderRadius: 7,
                background: '#111419', border: '1px solid rgba(255,255,255,0.14)',
                color: '#f3f4f6', fontSize: 14, marginBottom: 20, textAlign: 'center'
              }}
            />
            <div style={{ display: 'flex', gap: 10 }}>
              <button
                type="button"
                onClick={() => { setShowExitConfirm(false); setExitConfirmInput(''); }}
                className="btn btn-secondary w-full"
              >
                Cancel & Resume Exam
              </button>
              <button
                type="button"
                onClick={handleConfirmExit}
                className="btn btn-danger w-full"
              >
                Confirm Exit
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
