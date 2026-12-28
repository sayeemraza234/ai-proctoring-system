import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import {
  Camera, CameraOff, Maximize2, Minimize2, Mic, MicOff,
  SwitchCamera, Radio, User
} from 'lucide-react';

const BACKEND = import.meta.env.VITE_BACKEND_URL
  || (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
      ? 'http://127.0.0.1:5000'
      : (window.location.hostname.includes('loca.lt')
          ? `https://${window.location.hostname.replace('.loca.lt', '-api.loca.lt')}`
          : 'https://ai-proctoring-system-8nma.onrender.com'));

const rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' }
  ]
};

const getAuthToken = () => {
  try {
    return window.localStorage.getItem('proctorai_token')
      || window.sessionStorage.getItem('proctorai_token')
      || null;
  } catch {
    return null;
  }
};

const closePeerSafely = (pc) => {
  if (!pc) return;
  try {
    pc.ontrack = null;
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.close();
  } catch {
    // Peer may already be closed
  }
};

const LiveStream = ({
  roomId,
  candidateName,
  interviewerName = 'Interviewer',
  compact = false,
  remoteMuted = false,
  onStartCall = null
}) => {
  const videoRef = useRef(null);
  const containerRef = useRef(null);
  const localVideoRef = useRef(null);
  const relayCanvasRef = useRef(null);
  const peerRef = useRef(null);
  const peerGenRef = useRef(0);
  const pendingIceCandidatesRef = useRef([]);
  const socketRef = useRef(null);
  const localStreamRef = useRef(null);
  const hasRelayFrameRef = useRef(false);

  const [streamActive, setStreamActive] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [streamDuration, setStreamDuration] = useState(0);
  const [connectionQuality, setConnectionQuality] = useState('waiting');
  const [localStream, setLocalStream] = useState(null);
  const [hasAudioTrack, setHasAudioTrack] = useState(false);
  const [hasVideoTrack, setHasVideoTrack] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isVideoOff, setIsVideoOff] = useState(false);
  const [hasRelayFrame, setHasRelayFrame] = useState(false);
  const [isSwapped, setIsSwapped] = useState(false);
  const [interviewerStarted, setInterviewerStarted] = useState(false);

  // Sync remote mute control
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = Boolean(remoteMuted);
    }
  }, [remoteMuted]);

  // Keep fullscreen state in sync when exited via Escape
  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(document.fullscreenElement === containerRef.current);
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  // Capture local interviewer webcam for 2-way interview (with unmount cancellation)
  useEffect(() => {
    let cancelled = false;
    let activeLocalStream = null;

    const applyStream = (stream) => {
      if (cancelled) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      activeLocalStream = stream;
      localStreamRef.current = stream;
      setHasAudioTrack(stream.getAudioTracks().length > 0);
      setHasVideoTrack(stream.getVideoTracks().length > 0);
      setLocalStream(stream);
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }

      // If a peer already exists without local senders, attach tracks safely
      const pc = peerRef.current;
      if (pc && pc.connectionState !== 'closed' && pc.connectionState !== 'failed') {
        const existingTrackIds = new Set(
          pc.getSenders().map(s => s.track?.id).filter(Boolean)
        );
        stream.getTracks().forEach(track => {
          if (!existingTrackIds.has(track.id)) {
            try {
              pc.addTrack(track, stream);
            } catch {
              // Ignore if peer transitioned mid-add
            }
          }
        });
      }
    };

    if (!navigator.mediaDevices?.getUserMedia) {
      return undefined;
    }

    navigator.mediaDevices.getUserMedia({ video: true, audio: true })
      .then(applyStream)
      .catch(() => {
        if (cancelled) return;
        navigator.mediaDevices.getUserMedia({ video: true, audio: false })
          .then(applyStream)
          .catch(() => {});
      });

    return () => {
      cancelled = true;
      if (activeLocalStream) {
        activeLocalStream.getTracks().forEach(track => track.stop());
      }
      if (localStreamRef.current === activeLocalStream) {
        localStreamRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (localVideoRef.current && localStream) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [localStream]);

  // Stream timer
  useEffect(() => {
    let timer;
    if (streamActive) {
      timer = setInterval(() => setStreamDuration(t => t + 1), 1000);
    } else {
      setStreamDuration(0);
    }
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [streamActive]);

  // Toggle Mute Audio
  const toggleMute = () => {
    const stream = localStreamRef.current || localStream;
    if (!stream) return;
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) return;
    const nextEnabled = !audioTracks[0].enabled;
    audioTracks.forEach(track => { track.enabled = nextEnabled; });
    setIsMuted(!nextEnabled);
  };

  // Toggle Video Off
  const toggleVideo = () => {
    const stream = localStreamRef.current || localStream;
    if (!stream) return;
    const videoTracks = stream.getVideoTracks();
    if (videoTracks.length === 0) return;
    const nextEnabled = !videoTracks[0].enabled;
    videoTracks.forEach(track => { track.enabled = nextEnabled; });
    setIsVideoOff(!nextEnabled);
  };

  const startInterview = () => {
    if (!socketRef.current || !roomId) return;
    socketRef.current.emit('interviewer_started', { roomId: String(roomId), interviewerName });
    setInterviewerStarted(true);
    if (onStartCall) onStartCall();
  };

  useEffect(() => {
    hasRelayFrameRef.current = hasRelayFrame;
  }, [hasRelayFrame]);

  // WebRTC & Fail-safe Relay Connection (keyed on roomId only so localStream never tears down active call)
  useEffect(() => {
    if (!roomId) return undefined;
    let disposed = false;
    const normalizedRoomId = String(roomId);
    const remoteVideoEl = videoRef.current;

    setStreamActive(false);
    setHasRelayFrame(false);
    hasRelayFrameRef.current = false;
    setConnectionQuality('waiting');
    setInterviewerStarted(false);
    setStreamDuration(0);
    pendingIceCandidatesRef.current = [];

    if (remoteVideoEl) {
      remoteVideoEl.srcObject = null;
    }

    const socketToken = getAuthToken();
    const socket = io(`${BACKEND}/signaling`, socketToken ? { auth: { token: socketToken } } : undefined);
    socketRef.current = socket;

    const flushPendingIce = async (pc, gen) => {
      if (!pc || !pc.remoteDescription || gen !== peerGenRef.current) return;
      const queued = pendingIceCandidatesRef.current.splice(0);
      for (const candidate of queued) {
        if (disposed || gen !== peerGenRef.current || pc !== peerRef.current) break;
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch {
          // Ignore stale/duplicate ICE candidates
        }
      }
    };

    const createPeer = async (isInitiator) => {
      if (disposed) return null;
      const gen = ++peerGenRef.current;
      // Preserve ICE candidates queued before an incoming offer arrives
      if (isInitiator) {
        pendingIceCandidatesRef.current = [];
      }

      closePeerSafely(peerRef.current);
      const pc = new RTCPeerConnection(rtcConfig);
      peerRef.current = pc;

      const stream = localStreamRef.current;
      if (stream) {
        stream.getTracks().forEach(track => {
          pc.addTrack(track, stream);
        });
      }

      pc.ontrack = (event) => {
        if (disposed || gen !== peerGenRef.current) return;
        const remoteStream = event.streams[0] || new MediaStream([event.track]);
        if (videoRef.current) {
          videoRef.current.srcObject = remoteStream;
          videoRef.current.play().catch(() => {});
          setStreamActive(true);
          setConnectionQuality('good');
        }
      };

      pc.onicecandidate = (event) => {
        if (disposed || gen !== peerGenRef.current) return;
        if (event.candidate && socket.connected) {
          socket.emit('ice_candidate', {
            roomId: normalizedRoomId,
            candidate: event.candidate
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (disposed || gen !== peerGenRef.current) return;
        if (pc.connectionState === 'connected') {
          setStreamActive(true);
          setConnectionQuality('good');
        } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
          setConnectionQuality(hasRelayFrameRef.current ? 'good' : 'disconnected');
        }
      };

      if (isInitiator) {
        try {
          const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
          if (disposed || gen !== peerGenRef.current || pc !== peerRef.current) return null;
          await pc.setLocalDescription(offer);
          if (disposed || gen !== peerGenRef.current || !socket.connected) return null;
          socket.emit('offer', { roomId: normalizedRoomId, signal: offer });
        } catch (err) {
          if (import.meta.env.DEV) console.error('[video-offer]', err);
        }
      }
      return { pc, gen };
    };

    const maybeCreateInitiatorPeer = () => {
      if (disposed) return;
      const existing = peerRef.current;
      if (
        existing &&
        !['closed', 'failed', 'disconnected'].includes(existing.connectionState) &&
        existing.signalingState !== 'closed'
      ) {
        return;
      }
      createPeer(true);
    };

    const handleConnect = () => {
      if (disposed) return;
      socket.emit('join_room', normalizedRoomId);
    };

    const handleOffer = async (data) => {
      if (disposed || !data) return;
      const sdp = data.signal || data;
      if (!sdp || !sdp.type || !sdp.sdp) return;

      const created = await createPeer(false);
      if (!created || disposed) return;
      const { pc, gen } = created;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        if (disposed || gen !== peerGenRef.current || pc !== peerRef.current) return;
        await flushPendingIce(pc, gen);
        const answer = await pc.createAnswer();
        if (disposed || gen !== peerGenRef.current || pc !== peerRef.current) return;
        await pc.setLocalDescription(answer);
        if (disposed || gen !== peerGenRef.current || !socket.connected) return;
        socket.emit('answer', { roomId: normalizedRoomId, signal: answer });
      } catch (err) {
        if (import.meta.env.DEV) console.error('[video-answer]', err);
      }
    };

    const handleAnswer = async (data) => {
      if (disposed || !data) return;
      const pc = peerRef.current;
      const gen = peerGenRef.current;
      if (!pc || pc.signalingState !== 'have-local-offer') return;
      const sdp = data.signal || data;
      if (!sdp || !sdp.type || !sdp.sdp) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        await flushPendingIce(pc, gen);
      } catch (err) {
        if (import.meta.env.DEV) console.error('[video-remote-desc]', err);
      }
    };

    const handleIceCandidate = async (data) => {
      if (disposed || !data?.candidate) return;
      const pc = peerRef.current;
      if (!pc || !pc.remoteDescription) {
        pendingIceCandidatesRef.current.push(data.candidate);
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
      } catch {
        // Ignore stale ICE candidate errors
      }
    };

    const handleRemoteFrame = (data) => {
      if (disposed || !data?.image || data.role === 'interviewer') return;
      setHasRelayFrame(true);
      hasRelayFrameRef.current = true;
      setStreamActive(true);
      setConnectionQuality('good');
      const img = new Image();
      img.onload = () => {
        if (disposed || !relayCanvasRef.current) return;
        const ctx = relayCanvasRef.current.getContext('2d');
        if (!ctx) return;
        relayCanvasRef.current.width = img.width;
        relayCanvasRef.current.height = img.height;
        ctx.drawImage(img, 0, 0);
      };
      img.src = data.image;
    };

    const handleConnectionIssue = () => {
      if (disposed) return;
      if (!hasRelayFrameRef.current) {
        setConnectionQuality('disconnected');
      }
    };

    socket.on('connect', handleConnect);
    socket.on('connect_error', handleConnectionIssue);
    socket.on('peer_present', maybeCreateInitiatorPeer);
    socket.on('user_joined', maybeCreateInitiatorPeer);
    socket.on('offer', handleOffer);
    socket.on('answer', handleAnswer);
    socket.on('ice_candidate', handleIceCandidate);
    socket.on('remote_frame', handleRemoteFrame);
    if (socket.connected) handleConnect();

    // Reuse a single offscreen canvas for periodic frame relay fallback
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = 320;
    tempCanvas.height = 240;
    const tempCtx = tempCanvas.getContext('2d');

    const relayInterval = setInterval(() => {
      if (disposed || !socket.connected || !tempCtx) return;
      const vid = localVideoRef.current;
      if (vid && vid.videoWidth > 0 && vid.readyState >= 2) {
        try {
          tempCtx.drawImage(vid, 0, 0, 320, 240);
          const frameData = tempCanvas.toDataURL('image/jpeg', 0.45);
          socket.emit('relay_frame', {
            roomId: normalizedRoomId,
            role: 'interviewer',
            image: frameData
          });
        } catch {
          // Ignore transient canvas capture errors
        }
      }
    }, 1500);

    return () => {
      disposed = true;
      peerGenRef.current += 1;
      clearInterval(relayInterval);
      pendingIceCandidatesRef.current = [];
      closePeerSafely(peerRef.current);
      peerRef.current = null;
      if (remoteVideoEl) {
        remoteVideoEl.srcObject = null;
      }
      socket.off('connect', handleConnect);
      socket.off('connect_error', handleConnectionIssue);
      socket.off('peer_present', maybeCreateInitiatorPeer);
      socket.off('user_joined', maybeCreateInitiatorPeer);
      socket.off('offer', handleOffer);
      socket.off('answer', handleAnswer);
      socket.off('ice_candidate', handleIceCandidate);
      socket.off('remote_frame', handleRemoteFrame);
      socket.disconnect();
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
    };
  }, [roomId]);

  // Fullscreen
  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  };

  const fmtTime = (secs) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const isReconnecting = streamActive && connectionQuality === 'disconnected' && !hasRelayFrame;
  const statusLabel = isReconnecting
    ? 'Reconnecting...'
    : streamActive
      ? 'Live Video'
      : interviewerStarted
        ? 'Waiting for Candidate'
        : 'Session Ready';
  const statusColor = isReconnecting
    ? 'var(--warning)'
    : streamActive
      ? 'var(--success)'
      : 'var(--text-muted)';
  const statusBg = isReconnecting
    ? 'var(--warning-bg)'
    : streamActive
      ? 'var(--success-bg)'
      : 'var(--bg-elevated)';
  const statusBorder = isReconnecting
    ? 'var(--warning-border)'
    : streamActive
      ? 'var(--success-border)'
      : 'var(--border-subtle)';

  return (
    <div
      ref={containerRef}
      style={{
        background: 'var(--bg-card)',
        border: '1px solid var(--border-subtle)',
        borderRadius: '12px',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        boxShadow: 'var(--shadow-sm)',
        position: 'relative'
      }}
    >
      {/* Top Stream Bar */}
      <div
        style={{
          padding: '8px 12px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '8px',
          background: 'var(--bg-surface)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          <div style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '3px 8px',
            borderRadius: '6px',
            fontSize: '11px',
            fontWeight: '600',
            whiteSpace: 'nowrap',
            background: statusBg,
            color: statusColor,
            border: `1px solid ${statusBorder}`
          }}>
            <span style={{
              width: '6px',
              height: '6px',
              borderRadius: '50%',
              background: statusColor,
              flexShrink: 0
            }} />
            <span>{statusLabel}</span>
          </div>

          {streamActive && (
            <span style={{
              fontSize: '11px',
              fontFamily: "'JetBrains Mono', monospace",
              color: 'var(--text-secondary)',
              background: 'var(--bg-elevated)',
              padding: '2px 8px',
              borderRadius: '4px',
              border: '1px solid var(--border-faint)',
              whiteSpace: 'nowrap'
            }}>
              {fmtTime(streamDuration)}
            </span>
          )}
        </div>

        {/* Video & Audio Controls */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => setIsSwapped(value => !value)}
            title="Switch primary video view"
            className="btn btn-ghost btn-icon btn-sm"
            style={{ border: '1px solid var(--border-subtle)' }}
          >
            <SwitchCamera size={13} />
          </button>

          {!interviewerStarted && !streamActive && (
            <button
              type="button"
              onClick={startInterview}
              className="btn btn-primary btn-sm"
            >
              <Radio size={12} />
              <span>Start Interview Broadcast</span>
            </button>
          )}

          <button
            type="button"
            onClick={toggleMute}
            disabled={!hasAudioTrack}
            title={!hasAudioTrack ? 'No microphone detected' : (isMuted ? 'Unmute microphone' : 'Mute microphone')}
            className={`btn btn-sm ${isMuted ? 'btn-danger-outline' : 'btn-secondary'}`}
          >
            {isMuted ? <MicOff size={13} /> : <Mic size={13} />}
            <span>{isMuted ? 'Muted' : 'Mic'}</span>
          </button>

          <button
            type="button"
            onClick={toggleVideo}
            disabled={!hasVideoTrack}
            title={!hasVideoTrack ? 'No camera detected' : (isVideoOff ? 'Turn camera on' : 'Turn camera off')}
            className={`btn btn-sm ${isVideoOff ? 'btn-danger-outline' : 'btn-secondary'}`}
          >
            {isVideoOff ? <CameraOff size={13} /> : <Camera size={13} />}
            <span>{isVideoOff ? 'Camera Off' : 'Camera'}</span>
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            title="Toggle fullscreen video"
            className="btn btn-ghost btn-icon btn-sm"
            style={{ border: '1px solid var(--border-subtle)' }}
          >
            {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        </div>
      </div>

      {/* Main Video View Stage */}
      <div
        style={{
          position: 'relative',
          background: '#0d1117',
          height: compact ? '260px' : 'clamp(320px, 46vh, 520px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden'
        }}
      >
        {/* Waiting Placeholder */}
        {!streamActive && (
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '12px',
            textAlign: 'center',
            padding: '24px',
            maxWidth: '380px'
          }}>
            <div style={{
              width: '52px',
              height: '52px',
              borderRadius: '50%',
              background: 'rgba(255, 255, 255, 0.06)',
              border: '1px solid rgba(255, 255, 255, 0.14)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#94a3b8'
            }}>
              <Camera size={22} />
            </div>
            <div>
              <div style={{ fontSize: '14px', fontWeight: '700', color: '#f3f4f6', marginBottom: '4px' }}>
                {interviewerStarted ? `Connecting to ${candidateName || 'candidate'}...` : 'Ready to start the video stream'}
              </div>
              <div style={{ fontSize: '12px', color: '#94a3b8', lineHeight: 1.5 }}>
                {interviewerStarted
                  ? 'Waiting for the candidate to join and enable their camera.'
                  : 'Click "Start Interview Broadcast" to invite the candidate to join the video call.'}
              </div>
            </div>
          </div>
        )}

        {/* Candidate Remote Video Stream */}
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={Boolean(remoteMuted)}
          style={{
            position: 'absolute',
            inset: isSwapped ? '12px auto auto 12px' : 0,
            width: isSwapped ? 'clamp(140px, 15vw, 200px)' : '100%',
            height: isSwapped ? 'clamp(95px, 11vw, 140px)' : '100%',
            objectFit: 'cover',
            borderRadius: isSwapped ? 8 : 0,
            border: isSwapped ? '2px solid var(--primary)' : 'none',
            opacity: streamActive && !hasRelayFrame ? 1 : 0,
            transition: 'opacity 150ms cubic-bezier(0.2, 0, 0, 1)',
            zIndex: isSwapped ? 10 : 1
          }}
        />

        {/* Canvas for Socket Relay */}
        <canvas
          ref={relayCanvasRef}
          style={{
            position: 'absolute',
            inset: isSwapped ? '12px auto auto 12px' : 0,
            width: isSwapped ? 'clamp(140px, 15vw, 200px)' : '100%',
            height: isSwapped ? 'clamp(95px, 11vw, 140px)' : '100%',
            objectFit: 'cover',
            borderRadius: isSwapped ? 8 : 0,
            border: isSwapped ? '2px solid var(--primary)' : 'none',
            display: hasRelayFrame ? 'block' : 'none',
            zIndex: isSwapped ? 10 : 2
          }}
        />

        {/* Remote Candidate Label */}
        {streamActive && !isSwapped && (
          <div style={{
            position: 'absolute',
            top: 12,
            left: 12,
            background: 'rgba(15, 17, 21, 0.82)',
            border: '1px solid rgba(255, 255, 255, 0.14)',
            borderRadius: '6px',
            padding: '4px 10px',
            fontSize: '11px',
            fontWeight: '600',
            color: '#f3f4f6',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            zIndex: 5
          }}>
            <User size={12} style={{ color: '#94a3b8' }} />
            <span>{candidateName || 'Candidate'}</span>
          </div>
        )}

        {/* Local PiP Interviewer Video */}
        {localStream && (
          <div
            style={{
              position: 'absolute',
              bottom: isSwapped ? 'auto' : '12px',
              right: isSwapped ? 'auto' : '12px',
              top: isSwapped ? '12px' : 'auto',
              left: isSwapped ? '12px' : 'auto',
              width: isSwapped ? '100%' : 'clamp(140px, 15vw, 200px)',
              height: isSwapped ? '100%' : 'clamp(95px, 11vw, 140px)',
              borderRadius: isSwapped ? 0 : '8px',
              overflow: 'hidden',
              border: isSwapped ? 'none' : '1px solid rgba(255, 255, 255, 0.2)',
              boxShadow: isSwapped ? 'none' : 'var(--shadow-md)',
              zIndex: isSwapped ? 1 : 10,
              background: '#0d1117'
            }}
          >
            <video
              ref={localVideoRef}
              autoPlay
              muted
              playsInline
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                display: isVideoOff ? 'none' : 'block'
              }}
            />
            {isVideoOff && (
              <div style={{
                width: '100%',
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                background: '#14171c',
                color: '#94a3b8',
                gap: 4
              }}>
                <CameraOff size={18} />
                <span style={{ fontSize: 10 }}>Camera Off</span>
              </div>
            )}
            <div style={{
              position: 'absolute',
              bottom: 4,
              left: 6,
              fontSize: 10,
              fontWeight: 700,
              color: '#f3f4f6',
              background: 'rgba(15, 17, 21, 0.78)',
              padding: '2px 6px',
              borderRadius: 4,
              letterSpacing: '0.04em'
            }}>
              YOU {isMuted ? '• Muted' : ''}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default LiveStream;
