import { useState } from 'react';
import {
  Camera, CameraOff, Monitor, Mic, MicOff, Wifi
} from 'lucide-react';
import LiveStream from './LiveStream';

/**
 * LiveStreamContainer
 * Enterprise 16:9 Aspect Ratio WebRTC Video / Screen Stream Container
 * Features:
 * - Clean 16:9 aspect ratio
 * - Live status indicators
 * - Source switching (Webcam feed vs Screen share)
 * - Deep dive inspect overlay
 * - Standby/Offline placeholder
 */
export default function LiveStreamContainer({
  candidate,
  roomId,
  isLive = false,
  compact = false,
  streamType = 'webcam', // 'webcam' | 'screen'
  onInspect,
  interviewerName = 'Interviewer',
  height
}) {
  const [activeStreamSource, setActiveStreamSource] = useState(streamType);
  const [isMuted, setIsMuted] = useState(false);

  const candidateName = candidate?.candidate_name || candidate?.fullname || 'Candidate';
  const resolvedRoomId = roomId || candidate?.interview_id || candidate?.id;

  return (
    <div
      className="stream-aspect-container"
      style={{
        position: 'relative',
        width: '100%',
        aspectRatio: compact ? '16 / 9' : (height ? undefined : 'auto'),
        height: height || undefined,
        backgroundColor: '#0d1117',
        borderRadius: compact ? 0 : 8,
        overflow: 'hidden',
        border: compact ? 'none' : '1px solid var(--border-subtle)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: compact ? 'center' : 'stretch',
        justifyContent: compact ? 'center' : 'flex-start'
      }}
    >
      {/* ── TOP-LEFT STATUS BADGE (Compact Card Only; Full View uses dedicated bar) ── */}
      {compact && isLive && (
        <div className="stream-overlay-badge stream-badge-top-left" style={{ zIndex: 10, padding: '2px 6px' }}>
          <span style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: '#10b981'
          }} />
          <span style={{ fontWeight: 700, fontSize: 9, letterSpacing: '0.05em' }}>LIVE</span>
        </div>
      )}

      {/* ── FULL-VIEW TELEMETRY BAR (Dedicated non-overlapping strip) ─────── */}
      {!compact && (
        <div style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px 12px',
          background: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-subtle)',
          fontSize: 11,
          gap: 8,
          flexShrink: 0
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: isLive ? 'var(--success)' : 'var(--text-muted)'
            }} />
            <span style={{ fontWeight: 700, letterSpacing: '0.04em', color: isLive ? 'var(--text-primary)' : 'var(--text-muted)' }}>
              {isLive ? 'LIVE · Video' : 'STANDBY'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {isLive ? (
              <>
                <Wifi size={11} style={{ color: 'var(--success)' }} />
                <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 10, color: 'var(--text-secondary)' }}>
                  Active
                </span>
                <span className={`badge ${activeStreamSource === 'screen' ? 'badge-primary' : 'badge-secondary'}`} style={{ fontSize: 9, padding: '1px 5px' }}>
                  {activeStreamSource === 'screen' ? 'SCREEN' : 'CAM'}
                </span>
                <span style={{ width: 1, height: 12, background: 'var(--border-subtle)', margin: '0 2px' }} />
                <button
                  type="button"
                  onClick={() => setActiveStreamSource(s => s === 'webcam' ? 'screen' : 'webcam')}
                  className="btn btn-ghost btn-sm"
                  style={{ padding: '2px 7px', fontSize: 10, height: 22, display: 'flex', alignItems: 'center', gap: 4 }}
                  title="Toggle between Webcam and Screen Share feed"
                >
                  {activeStreamSource === 'webcam' ? <Monitor size={11} /> : <Camera size={11} />}
                  <span>{activeStreamSource === 'webcam' ? 'View Screen' : 'View Cam'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsMuted(m => !m)}
                  className="btn btn-ghost btn-icon btn-sm"
                  style={{ width: 22, height: 22, color: isMuted ? 'var(--danger)' : 'var(--text-secondary)' }}
                  title={isMuted ? 'Unmute Audio Preview' : 'Mute Audio Preview'}
                  aria-label={isMuted ? 'Unmute Audio Preview' : 'Mute Audio Preview'}
                  aria-pressed={isMuted}
                >
                  {isMuted ? <MicOff size={12} /> : <Mic size={12} />}
                </button>
              </>
            ) : (
              <>
                <Wifi size={11} style={{ color: 'var(--text-muted)' }} />
                <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>Offline</span>
              </>
            )}
          </div>
        </div>
      )}

      {/* ── MAIN STREAM CANVAS / WEBRTC FEED ────────────────────────────── */}
      {isLive ? (
        compact ? (
          /* Compact Stream Preview for Grid Cards - Entire Card Feed is Clickable */
          <div
            role={onInspect ? 'button' : undefined}
            tabIndex={onInspect ? 0 : undefined}
            onClick={() => onInspect && onInspect(candidate)}
            onKeyDown={(e) => {
              if (onInspect && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                onInspect(candidate);
              }
            }}
            title="Open candidate monitoring view"
            style={{
              width: '100%',
              height: '100%',
              position: 'relative',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: onInspect ? 'pointer' : 'default',
              background: '#0d1117'
            }}
          >
            {/* Candidate Stream Icon */}
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: '50%',
                background: 'rgba(255, 255, 255, 0.06)',
                border: '1px solid rgba(255, 255, 255, 0.14)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#cbd5e1',
                position: 'relative',
                zIndex: 2
              }}
            >
              {activeStreamSource === 'screen' ? <Monitor size={20} /> : <Camera size={20} />}
              <span
                style={{
                  position: 'absolute',
                  bottom: -1,
                  right: -1,
                  width: 10,
                  height: 10,
                  borderRadius: '50%',
                  background: '#10b981',
                  border: '2px solid #0d1117'
                }}
              />
            </div>

            <div style={{ textAlign: 'center', zIndex: 2, marginTop: 8, padding: '0 12px' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#f3f4f6' }}>
                {candidateName}
              </div>
              <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 2 }}>
                Live Video Active
              </div>
            </div>
          </div>
        ) : (
          /* Full Deep-Dive WebRTC Feed Container */
          <div style={{ width: '100%', flex: 1, minHeight: 0, overflow: 'auto', position: 'relative' }}>
            <LiveStream
              roomId={resolvedRoomId}
              candidateName={candidateName}
              interviewerName={interviewerName}
              remoteMuted={isMuted}
              compact={false}
            />
          </div>
        )
      ) : (
        /* Standby / Offline Placeholder */
        <div
          style={{
            width: '100%',
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#0d1117',
            color: '#94a3b8',
            padding: 16,
            textAlign: 'center'
          }}
        >
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: '50%',
              background: 'rgba(255, 255, 255, 0.05)',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: 8,
              color: '#94a3b8'
            }}
          >
            <CameraOff size={22} />
          </div>
          <div style={{ fontSize: 12, fontWeight: 600, color: '#e2e8f0' }}>
            Candidate Awaiting in Lobby
          </div>
          <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 3 }}>
            {candidate?.status === 'scheduled'
              ? 'Exam scheduled · Stream activates when started'
              : 'Candidate stream offline'}
          </div>
        </div>
      )}

    </div>
  );
}
