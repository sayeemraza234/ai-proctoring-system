import { useState, useEffect } from 'react';
import {
  Maximize2, MessageSquare, PhoneOff, Play,
  Shield, Flag, Tv
} from 'lucide-react';
import ViolationPills from './ViolationPills';
import LiveStreamContainer from './LiveStreamContainer';

export default function CandidateCard({
  candidate,
  isSelected = false,
  onInspect,
  onQuickExpand,
  onPiP,
  onIntervene,
  onFlagIncident,
  onTerminate,
  onActivate
}) {
  const [elapsedSecs, setElapsedSecs] = useState(0);

  const safeCandidate = candidate || {};
  const candidateId = safeCandidate.candidate_id || safeCandidate.id;
  const candidateName = (safeCandidate.candidate_name || safeCandidate.fullname || 'Candidate').trim() || 'Candidate';
  const status = safeCandidate.status || 'scheduled';
  const isLive = status === 'active' || status === 'in_progress';

  const rawTrust = safeCandidate.trust_score ?? 100;
  const numericTrust = Number(rawTrust);
  const trustScore = Number.isFinite(numericTrust)
    ? Math.min(100, Math.max(0, Math.round(numericTrust)))
    : 100;
  const isFlagged = Boolean(safeCandidate.isFlagged) || trustScore < 70;

  // Active session timer
  useEffect(() => {
    if (!isLive) {
      setElapsedSecs(0);
      return undefined;
    }
    const startMs = safeCandidate.startTime ? new Date(safeCandidate.startTime).getTime() : NaN;
    const syncElapsed = () => {
      if (Number.isFinite(startMs) && startMs > 0) {
        setElapsedSecs(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
      } else {
        setElapsedSecs(prev => prev + 1);
      }
    };
    if (Number.isFinite(startMs) && startMs > 0) {
      syncElapsed();
    } else {
      setElapsedSecs(0);
    }
    const interval = setInterval(syncElapsed, 1000);
    return () => clearInterval(interval);
  }, [isLive, candidateId, safeCandidate.startTime]);

  const formatTimer = (s) => {
    const safe = Math.max(0, Math.floor(Number(s) || 0));
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  const getTrustClass = (score) => score >= 80 ? 'trust-high' : score >= 50 ? 'trust-medium' : 'trust-low';
  const getTrustColor = (score) => score >= 80 ? 'var(--success)' : score >= 50 ? 'var(--warning)' : 'var(--danger)';
  const getTrustLabel = (score) => score >= 80 ? 'Optimal' : score >= 50 ? 'Moderate Risk' : 'Critical Flag';

  // Extract real violation telemetry with neutral defaults
  const tabSwitches = safeCandidate.tab_switches ?? safeCandidate.tabSwitches ?? 0;
  const faceStatus = safeCandidate.face_status ?? safeCandidate.faceStatus ?? 'normal';
  const audioStatus = safeCandidate.audio_status ?? safeCandidate.audioStatus ?? 'quiet';
  const screenShare = safeCandidate.screen_share ?? safeCandidate.screenShare ?? (isLive ? 'active' : 'inactive');

  return (
    <div
      id={candidateId ? `candidate-card-${candidateId}` : undefined}
      className={`candidate-card-wrapper ${isSelected ? 'card-focused' : ''} ${isFlagged ? 'card-flagged' : ''}`}
      role="article"
      aria-label={`Monitoring session for ${candidateName}`}
    >
      {/* ── CARD HEADER ──────────────────────────────────────────────── */}
      <div style={{
        padding: '10px 14px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        borderBottom: '1px solid var(--border-subtle)',
        background: 'var(--bg-surface)'
      }}>
        {/* Candidate Identity */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <div style={{
            width: 32,
            height: 32,
            borderRadius: 7,
            background: isLive ? 'var(--primary)' : 'var(--bg-elevated)',
            border: `1px solid ${isLive ? 'var(--primary)' : 'var(--border-subtle)'}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: isLive ? '#ffffff' : 'var(--text-primary)',
            fontWeight: 700,
            fontSize: 12,
            flexShrink: 0
          }}>
            {candidateName[0].toUpperCase()}
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <h3 style={{
                fontSize: 13,
                fontWeight: 600,
                color: 'var(--text-primary)',
                margin: 0,
                lineHeight: 1.2
              }} className="truncate">
                {candidateName}
              </h3>
              <span className={`badge ${isLive ? 'badge-active' : status === 'scheduled' ? 'badge-scheduled' : status === 'terminated' ? 'badge-terminated' : 'badge-completed'}`} style={{ fontSize: 10, padding: '1px 6px' }}>
                {isLive ? 'Live' : status}
              </span>
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
              <span>{safeCandidate.job_role || 'Software Engineer'}</span>
            </div>
          </div>
        </div>

        {/* Live Elapsed Timer & Corner Quick Actions */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {isLive && (
            <div style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '2px 7px',
              borderRadius: 9999,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              fontSize: 11,
              fontFamily: "'JetBrains Mono', monospace",
              fontWeight: 600,
              color: 'var(--text-primary)'
            }}>
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--success)' }} />
              <span>{formatTimer(elapsedSecs)}</span>
            </div>
          )}

          {/* Picture-in-Picture & Quick-Expand Corner Buttons */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onPiP && onPiP(safeCandidate); }}
              className="btn btn-ghost btn-icon btn-sm"
              style={{ width: 22, height: 22, padding: 0, color: 'var(--text-muted)' }}
              title="Picture-in-Picture floating stream"
              aria-label="Picture-in-Picture"
            >
              <Tv size={11} />
            </button>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onQuickExpand && onQuickExpand(safeCandidate); }}
              className="btn btn-ghost btn-icon btn-sm"
              style={{ width: 22, height: 22, padding: 0, color: 'var(--text-muted)' }}
              title="Quick-Expand candidate into full overlay modal"
              aria-label="Quick-Expand"
            >
              <Maximize2 size={11} />
            </button>
          </div>
        </div>
      </div>

      {/* ── 16:9 STREAM WINDOW ────────────────────────────────────────── */}
      <LiveStreamContainer
        candidate={safeCandidate}
        roomId={safeCandidate.interview_id || safeCandidate.id}
        isLive={isLive}
        compact={true}
        onInspect={onInspect}
      />

      {/* ── METRICS & TELEMETRY ROW ────────────────────────────────────── */}
      <div style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* Trust Score Gauge */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Shield size={13} style={{ color: getTrustColor(trustScore) }} />
            <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)' }}>Integrity Score:</span>
            <span style={{ fontSize: 12, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace", color: getTrustColor(trustScore) }}>
              {trustScore}%
            </span>
          </div>
          <span style={{ fontSize: 10, fontWeight: 600, color: getTrustColor(trustScore), textTransform: 'uppercase', letterSpacing: 0.3 }}>
            {getTrustLabel(trustScore)}
          </span>
        </div>

        {/* Visual Progress Bar */}
        <div className="trust-bar-track">
          <div className={`trust-bar-fill ${getTrustClass(trustScore)}`} style={{ width: `${trustScore}%` }} />
        </div>

        {/* Compact Real-Time Violation Badges */}
        <ViolationPills
          tabSwitches={tabSwitches}
          faceStatus={faceStatus}
          audioStatus={audioStatus}
          screenShare={screenShare}
          compact
        />
      </div>

      {/* ── STANDARDIZED ACTION TOOLBAR ─────────────────────────────────── */}
      <div style={{
        marginTop: 'auto',
        padding: '8px 12px',
        borderTop: '1px solid var(--border-subtle)',
        background: 'var(--bg-surface)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 6
      }}>
        {/* Primary Inspect CTA */}
        <button
          type="button"
          onClick={() => onInspect && onInspect(safeCandidate)}
          className="btn btn-primary btn-sm"
          style={{ flex: 1, padding: '5px 12px', fontSize: 11, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}
          title="Inspect stream, synchronized code, and telemetry in focused view"
        >
          <Maximize2 size={12} />
          <span>Inspect</span>
        </button>

        {/* Compact Icon Buttons: Warn, Flag, Terminate */}
        <button
          type="button"
          onClick={() => onIntervene && onIntervene(safeCandidate)}
          className="btn btn-secondary btn-icon btn-sm"
          title="Send warning message to candidate"
          aria-label="Send warning message"
        >
          <MessageSquare size={13} />
        </button>

        <button
          type="button"
          onClick={() => onFlagIncident && onFlagIncident(safeCandidate)}
          className="btn btn-secondary btn-icon btn-sm"
          title="Flag proctoring incident"
          aria-label="Flag incident"
        >
          <Flag size={13} />
        </button>

        {isLive && (
          <button
            type="button"
            onClick={() => onTerminate && onTerminate(safeCandidate)}
            className="btn btn-danger-outline btn-icon btn-sm"
            title="Terminate candidate session"
            aria-label="Terminate session"
          >
            <PhoneOff size={13} />
          </button>
        )}

        {status === 'scheduled' && onActivate && (safeCandidate.interview_id || safeCandidate.id) && (
          <button
            type="button"
            onClick={() => onActivate(safeCandidate.interview_id || safeCandidate.id)}
            className="btn btn-success btn-icon btn-sm"
            title="Activate scheduled exam"
            aria-label="Activate exam"
          >
            <Play size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
