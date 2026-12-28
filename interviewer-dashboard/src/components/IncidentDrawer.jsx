import { useEffect, useState } from 'react';
import {
  ShieldAlert, AlertTriangle, AlertCircle, Info, X,
  CheckCircle2, User
} from 'lucide-react';

const classifySeverity = (severity) => {
  const sev = String(severity || 'medium').toLowerCase();
  if (sev === 'high' || sev === 'critical') return 'critical';
  if (sev === 'medium' || sev === 'warning') return 'warning';
  return 'info';
};

export default function IncidentDrawer({
  isOpen = true,
  onClose,
  incidents = [],
  onSelectIncident,
  allCandidates = []
}) {
  const [severityFilter, setSeverityFilter] = useState('all'); // 'all' | 'critical' | 'warning' | 'info'
  const [candidateFilter, setCandidateFilter] = useState('all');

  useEffect(() => {
    if (!isOpen || !onClose) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const safeIncidents = Array.isArray(incidents) ? incidents : [];
  const selectedCandidateObj = candidateFilter !== 'all'
    ? allCandidates.find(c => String(c.interview_id || c.candidate_id || c.id) === String(candidateFilter))
    : null;

  // Filter incidents
  const filteredIncidents = safeIncidents.filter(inc => {
    if (!inc) return false;
    const sevGroup = classifySeverity(inc.severity);

    if (severityFilter !== 'all' && sevGroup !== severityFilter) return false;

    // Candidate matching handles both /api/incidents (candidateId=interviewId) and live alerts (candidateId=userId)
    if (candidateFilter !== 'all') {
      const incRoom = String(inc.roomId || inc.interviewId || '');
      const incCand = String(inc.candidateId || '');
      if (selectedCandidateObj) {
        const interviewKey = selectedCandidateObj.interview_id ? String(selectedCandidateObj.interview_id) : '';
        const candidateKey = selectedCandidateObj.candidate_id ? String(selectedCandidateObj.candidate_id) : '';
        const matchesInterview = interviewKey && (incRoom === interviewKey || incCand === interviewKey);
        const matchesCandidate = candidateKey && incCand === candidateKey;
        if (!matchesInterview && !matchesCandidate) return false;
      } else if (incCand !== String(candidateFilter) && incRoom !== String(candidateFilter)) {
        return false;
      }
    }

    return true;
  });

  const criticalCount = safeIncidents.filter(i => i && classifySeverity(i.severity) === 'critical').length;
  const warningCount = safeIncidents.filter(i => i && classifySeverity(i.severity) === 'warning').length;
  const infoCount = Math.max(0, safeIncidents.length - criticalCount - warningCount);

  const formatTime = (ts) => {
    if (!ts) return 'Just now';
    const d = ts instanceof Date ? ts : new Date(ts);
    return Number.isNaN(d.getTime())
      ? 'Just now'
      : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  const formatEventTitle = (raw) => {
    if (!raw) return 'Activity Event';
    const rawClean = String(raw).trim();
    const map = {
      window_switch_attempt: 'Window Switch Attempt',
      window_switch: 'Window Switch Attempt',
      tab_switch_detected: 'Tab Switch Attempt',
      tab_switch: 'Tab Switch Attempt',
      tab_switches: 'Tab Switch Attempt',
      face_absent: 'Face Absent from Frame',
      no_face: 'Face Absent from Frame',
      face_not_found: 'Face Absent from Frame',
      multiple_faces: 'Multiple Faces in Frame',
      multi_face: 'Multiple Faces in Frame',
      speech_detected: 'Voice / Speech Detected',
      audio_detected: 'Background Audio Flagged',
      suspicious_audio: 'Background Speech Detected',
      secondary_device: 'Unauthorized Secondary Device',
      phone_detected: 'Phone Detected in Frame',
      suspicious_material: 'Unauthorized Object Flagged',
      gaze_away: 'Prolonged Gaze Shift',
      off_screen_gaze: 'Off-Screen Gaze Shift',
      abnormal_movement: 'Unusual Movement Detected',
      camera_obstructed: 'Camera Obstructed',
      copy_attempt: 'Clipboard Copy Blocked',
      paste_detected: 'Clipboard Paste Blocked',
      proctor_warning: 'Warning Sent',
      manual_flag: 'Flagged by Interviewer',
      screen_share_lost: 'Screen Share Lost',
      device_disconnected: 'Device Disconnected'
    };
    const key = rawClean.toLowerCase().replace(/[\s-]+/g, '_');
    if (map[key]) return map[key];
    return rawClean
      .replace(/[_-]+/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());
  };

  return (
    <aside className="incident-drawer-panel" role="complementary" aria-label="Live Activity Audit Feed">
      {/* ── DRAWER HEADER ──────────────────────────────────────────────── */}
      <div style={{
        padding: '12px 16px',
        borderBottom: '1px solid var(--border-subtle)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        background: 'var(--bg-surface)'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{
            width: 26,
            height: 26,
            borderRadius: 6,
            background: 'var(--danger-bg)',
            color: 'var(--danger)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            border: '1px solid var(--danger-border)'
          }}>
            <ShieldAlert size={14} />
          </div>
          <div>
            <h3 style={{ fontSize: 13, fontWeight: 700, margin: 0, color: 'var(--text-primary)' }}>Live Audit Feed</h3>
            <p style={{ fontSize: 10, color: 'var(--text-muted)', margin: 0 }}>Real-time session activity</p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="btn btn-ghost btn-icon btn-sm"
          title="Collapse Audit Feed (Esc)"
          aria-label="Collapse Audit Feed"
        >
          <X size={14} />
        </button>
      </div>

      {/* ── SEVERITY FILTER TABS ───────────────────────────────────────── */}
      <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', gap: 4, background: 'var(--bg-elevated)', padding: 2, borderRadius: 8, border: '1px solid var(--border-subtle)' }}>
          {[
            { id: 'all', label: 'All', count: safeIncidents.length },
            { id: 'critical', label: 'Critical', count: criticalCount, color: 'var(--danger)' },
            { id: 'warning', label: 'Warning', count: warningCount, color: 'var(--warning)' },
            { id: 'info', label: 'Info', count: infoCount }
          ].map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSeverityFilter(tab.id)}
              className="btn btn-ghost btn-sm"
              aria-pressed={severityFilter === tab.id}
              style={{
                flex: 1,
                fontSize: 10,
                padding: '4px 2px',
                borderRadius: 6,
                fontWeight: severityFilter === tab.id ? 700 : 500,
                background: severityFilter === tab.id ? 'var(--bg-card)' : 'transparent',
                color: severityFilter === tab.id ? (tab.color || 'var(--text-primary)') : 'var(--text-muted)',
                boxShadow: severityFilter === tab.id ? 'var(--shadow-sm)' : 'none',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4
              }}
            >
              <span>{tab.label}</span>
              {tab.count > 0 && (
                <span style={{ fontSize: 9, opacity: 0.8, fontFamily: "'JetBrains Mono', monospace" }}>
                  ({tab.count})
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Candidate Selector Filter if multiple candidates */}
        {allCandidates.length > 0 && (
          <select
            value={candidateFilter}
            onChange={e => setCandidateFilter(e.target.value)}
            className="toolbar-select"
            aria-label="Filter incidents by candidate"
            style={{ width: '100%', height: 32, fontSize: 11, padding: '0 24px 0 8px' }}
          >
            <option value="all">All Active Candidates</option>
            {allCandidates.map(c => {
              const optionValue = String(c.interview_id || c.candidate_id || c.id || '');
              return (
                <option key={optionValue} value={optionValue}>
                  {c.candidate_name || c.fullname || 'Candidate'} ({c.job_role || 'Candidate'})
                </option>
              );
            })}
          </select>
        )}
      </div>

      {/* ── TIMELINE INCIDENTS LIST ────────────────────────────────────── */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {filteredIncidents.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '40px 14px', color: 'var(--text-muted)' }}>
            <CheckCircle2 size={32} style={{ color: 'var(--success)', opacity: 0.7, margin: '0 auto 8px' }} />
            <p style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', margin: 0 }}>No Activity Recorded</p>
            <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>No events match the selected filters.</p>
          </div>
        ) : (
          filteredIncidents.map((item, idx) => {
            const sevGroup = classifySeverity(item.severity);
            const isCritical = sevGroup === 'critical';
            const isWarning = sevGroup === 'warning';

            const severityClass = isCritical
              ? 'severity-critical'
              : isWarning
                ? 'severity-warning'
                : 'severity-info';

            const Icon = isCritical ? AlertTriangle : isWarning ? AlertCircle : Info;
            const iconColor = isCritical ? 'var(--danger)' : isWarning ? 'var(--warning)' : 'var(--info)';
            const badgeLabel = isCritical ? 'Critical' : isWarning ? 'Warning' : 'Notice';
            const badgeBg = isCritical ? 'var(--danger-bg)' : isWarning ? 'var(--warning-bg)' : 'var(--info-bg)';
            const badgeBorder = isCritical ? 'var(--danger-border)' : isWarning ? 'var(--warning-border)' : 'var(--info-border)';

            return (
              <div
                key={item.id || item.logId || `${idx}-${item.timestamp || ''}-${item.event || ''}`}
                className={`incident-timeline-item ${severityClass}`}
                role={onSelectIncident ? 'button' : undefined}
                tabIndex={onSelectIncident ? 0 : undefined}
                onClick={() => onSelectIncident && onSelectIncident(item)}
                onKeyDown={(e) => {
                  if (onSelectIncident && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    onSelectIncident(item);
                  }
                }}
                title="Focus on this candidate"
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                    <Icon size={13} style={{ color: iconColor, flexShrink: 0 }} />
                    <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-primary)' }} className="truncate">
                      {formatEventTitle(item.event || item.anomalyType)}
                    </span>
                    <span
                      style={{
                        fontSize: 9,
                        fontWeight: 700,
                        padding: '1px 5px',
                        borderRadius: 4,
                        textTransform: 'uppercase',
                        letterSpacing: '0.04em',
                        flexShrink: 0,
                        background: badgeBg,
                        color: iconColor,
                        border: `1px solid ${badgeBorder}`
                      }}
                    >
                      {badgeLabel}
                    </span>
                  </div>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontFamily: "'JetBrains Mono', monospace", flexShrink: 0 }}>
                    {formatTime(item.timestamp)}
                  </span>
                </div>

                {item.candidateName && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 10, color: 'var(--primary)', marginTop: 2 }}>
                    <User size={10} />
                    <span style={{ fontWeight: 600 }}>{item.candidateName}</span>
                  </div>
                )}

                {item.details && (
                  <p style={{ fontSize: 11, color: 'var(--text-secondary)', margin: '3px 0 0', lineHeight: 1.4 }}>
                    {item.details}
                  </p>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* ── DRAWER FOOTER ──────────────────────────────────────────────── */}
      <div style={{
        padding: '8px 14px',
        borderTop: '1px solid var(--border-subtle)',
        background: 'var(--bg-surface)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        fontSize: 10,
        color: 'var(--text-muted)'
      }}>
        <span>Auto-logging enabled</span>
        <span>{filteredIncidents.length} event{filteredIncidents.length === 1 ? '' : 's'} recorded</span>
      </div>
    </aside>
  );
}
