import {
  Layers, Users, Mic, Monitor, Volume2, UserX, AlertTriangle
} from 'lucide-react';

/**
 * Compact, accessible telemetry & violation indicator badges with hover tooltips.
 */
export default function ViolationPills({
  tabSwitches = 0,
  faceStatus = 'normal', // 'normal' | 'multiple' | 'no_face'
  audioStatus = 'quiet', // 'quiet' | 'speech' | 'noise'
  screenShare = 'active', // 'active' | 'inactive' | 'locked'
  compact = false
}) {
  const safeTabSwitches = Number.isFinite(Number(tabSwitches))
    ? Math.max(0, Math.floor(Number(tabSwitches)))
    : 0;
  const normalizedFace = String(faceStatus || 'normal').toLowerCase();
  const normalizedAudio = String(audioStatus || 'quiet').toLowerCase();
  const normalizedScreen = String(screenShare || 'inactive').toLowerCase();

  // Tab Switch configuration
  const tabPillClass = safeTabSwitches === 0
    ? 'pill-normal'
    : safeTabSwitches <= 2
      ? 'pill-warning'
      : 'pill-danger';

  const tabTooltip = safeTabSwitches === 0
    ? 'No window or tab switches detected'
    : `${safeTabSwitches} window or tab switch${safeTabSwitches > 1 ? 'es' : ''} detected`;

  // Face Detection configuration
  let facePillClass = 'pill-normal';
  let faceLabel = '1 Face';
  let faceTooltip = 'Single face detected in camera view';
  let FaceIcon = Users;

  if (normalizedFace === 'multiple' || normalizedFace === 'multiple_faces' || normalizedFace === 'multi_face') {
    facePillClass = 'pill-danger';
    faceLabel = 'Multi-Face';
    faceTooltip = 'Multiple faces detected in camera view';
    FaceIcon = AlertTriangle;
  } else if (normalizedFace === 'no_face' || normalizedFace === 'none' || normalizedFace === 'face_absent' || normalizedFace === 'absent') {
    facePillClass = 'pill-warning';
    faceLabel = 'No Face';
    faceTooltip = 'Candidate face is not visible in camera view';
    FaceIcon = UserX;
  }

  // Audio / Speech configuration
  let audioPillClass = 'pill-normal';
  let audioLabel = 'Quiet';
  let audioTooltip = 'Background audio is within normal levels';
  let AudioIcon = Mic;

  if (normalizedAudio === 'speech' || normalizedAudio === 'speech_detected') {
    audioPillClass = 'pill-warning';
    audioLabel = 'Speech Detected';
    audioTooltip = 'Background speech or voice detected';
    AudioIcon = Volume2;
  } else if (normalizedAudio === 'noise' || normalizedAudio === 'unauthorized') {
    audioPillClass = 'pill-danger';
    audioLabel = 'Audio Anomaly';
    audioTooltip = 'Loud or persistent background audio detected';
    AudioIcon = AlertTriangle;
  }

  // Screen Share configuration
  const isScreenActive = normalizedScreen === 'active' || normalizedScreen === 'sharing' || normalizedScreen === 'locked';
  const screenPillClass = isScreenActive ? 'pill-success' : 'pill-danger';
  const screenLabel = isScreenActive ? 'Screen Active' : 'Unshared';
  const screenTooltip = isScreenActive
    ? 'Screen sharing is active'
    : 'Screen sharing is paused or disconnected';

  return (
    <div className="violation-pills-row" role="region" aria-label="Live monitoring status">
      {/* 1. Tab Switches */}
      <div
        className={`violation-pill-item ${tabPillClass}`}
        data-tooltip={tabTooltip}
        tabIndex={0}
        aria-label={tabTooltip}
      >
        <Layers size={compact ? 10 : 11} style={{ flexShrink: 0 }} />
        <span>{compact ? `${safeTabSwitches} Tabs` : `Tabs: ${safeTabSwitches}`}</span>
      </div>

      {/* 2. Face Presence */}
      <div
        className={`violation-pill-item ${facePillClass}`}
        data-tooltip={faceTooltip}
        tabIndex={0}
        aria-label={faceTooltip}
      >
        <FaceIcon size={compact ? 10 : 11} style={{ flexShrink: 0 }} />
        <span>{faceLabel}</span>
      </div>

      {/* 3. Audio / Speech */}
      <div
        className={`violation-pill-item ${audioPillClass}`}
        data-tooltip={audioTooltip}
        tabIndex={0}
        aria-label={audioTooltip}
      >
        <AudioIcon size={compact ? 10 : 11} style={{ flexShrink: 0 }} />
        <span>{audioLabel}</span>
      </div>

      {/* 4. Screen Share Status */}
      <div
        className={`violation-pill-item ${screenPillClass}`}
        data-tooltip={screenTooltip}
        tabIndex={0}
        aria-label={screenTooltip}
      >
        <Monitor size={compact ? 10 : 11} style={{ flexShrink: 0 }} />
        <span>{screenLabel}</span>
      </div>
    </div>
  );
}
