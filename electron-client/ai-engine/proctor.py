import json
import math
import signal
import sys
import threading
import time
import traceback


def log_stderr(message):
    try:
        sys.stderr.write(f"[proctor] {message}\n")
        sys.stderr.flush()
    except OSError:
        pass


def build_event_payload(event, severity, confidence=1.0):
    try:
        conf = float(confidence)
    except (TypeError, ValueError):
        conf = 1.0
    if not math.isfinite(conf):
        conf = 1.0
    conf = max(0.0, min(1.0, conf))
    return {
        "event": str(event),
        "severity": str(severity),
        "confidence": conf,
    }


def emit_event(event, severity, confidence=1.0):
    payload = build_event_payload(event, severity, confidence)
    try:
        sys.stdout.write(json.dumps(payload, ensure_ascii=True) + "\n")
        sys.stdout.flush()
        return True
    except (BrokenPipeError, OSError):
        return False


def compute_gaze_ratio(nose_x, left_x, right_x):
    """Return normalized horizontal nose position in [0, 1] between face edges, or None if invalid."""
    try:
        nx = float(nose_x)
        lx = float(left_x)
        rx = float(right_x)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(nx) and math.isfinite(lx) and math.isfinite(rx)):
        return None
    span = abs(rx - lx)
    if span <= 1e-6:
        return None
    min_x = min(lx, rx)
    return (nx - min_x) / span


def is_gaze_off_screen(ratio, low_threshold=0.20, high_threshold=0.80):
    if ratio is None or not math.isfinite(ratio):
        return False
    return ratio < low_threshold or ratio > high_threshold


class ProctorStateMachine:
    """Temporal smoothing for face count and gaze direction alerts."""

    def __init__(self, no_face_limit=5, multi_face_limit=4, gaze_limit=6):
        self.no_face_limit = no_face_limit
        self.multi_face_limit = multi_face_limit
        self.gaze_limit = gaze_limit
        self.consecutive_no_face = 0
        self.consecutive_multi_face = 0
        self.consecutive_gaze = 0

    def update_face_count(self, num_faces):
        if num_faces is None or num_faces < 0:
            return None
        if num_faces == 0:
            self.consecutive_no_face += 1
            self.consecutive_multi_face = 0
            self.consecutive_gaze = max(0, self.consecutive_gaze - 1)
            if self.consecutive_no_face >= self.no_face_limit:
                self.consecutive_no_face = 0
                return ("no_face", "high", 0.95)
            return None
        if num_faces > 1:
            self.consecutive_multi_face += 1
            self.consecutive_no_face = 0
            self.consecutive_gaze = max(0, self.consecutive_gaze - 1)
            if self.consecutive_multi_face >= self.multi_face_limit:
                self.consecutive_multi_face = 0
                return ("multiple_faces", "high", 0.95)
            return None
        self.consecutive_no_face = 0
        self.consecutive_multi_face = 0
        return None

    def update_gaze_ratio(self, ratio):
        if is_gaze_off_screen(ratio):
            self.consecutive_gaze += 1
            if self.consecutive_gaze >= self.gaze_limit:
                self.consecutive_gaze = 0
                return ("off_screen_gaze", "medium", 0.85)
            return None
        self.consecutive_gaze = max(0, self.consecutive_gaze - 1)
        return None


def _start_stop_watchers(stop_event):
    def handle_signal(_signum, _frame):
        stop_event.set()

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, handle_signal)
            except (ValueError, OSError):
                pass

    def watch_stdin():
        if sys.stdin is None or sys.stdin.closed:
            return
        try:
            for line in sys.stdin:
                cmd = line.strip().lower()
                if cmd in ("quit", "stop", "exit"):
                    stop_event.set()
                    return
            # EOF reached (parent closed pipe)
            stop_event.set()
        except Exception:
            stop_event.set()

    watcher = threading.Thread(target=watch_stdin, daemon=True)
    watcher.start()


def run_real_mode():
    stop_event = threading.Event()
    _start_stop_watchers(stop_event)

    try:
        import cv2
        import mediapipe as mp
    except ImportError as exc:
        log_stderr(f"missing dependency: {exc}")
        emit_event("dependency_error", "high", 1.0)
        return 1

    if not hasattr(mp, "solutions") or not hasattr(mp.solutions, "face_detection") or not hasattr(mp.solutions, "face_mesh"):
        log_stderr("mediapipe.solutions API is unavailable in the installed mediapipe version (requires mediapipe<0.10.30)")
        emit_event("dependency_error", "high", 1.0)
        return 1

    cap = None
    try:
        cap = cv2.VideoCapture(0)
        if not cap.isOpened():
            log_stderr("unable to open camera index 0")
            emit_event("camera_error", "high", 1.0)
            return 1

        if not emit_event("system_start", "low", 1.0):
            return 0

        mp_face_detection = mp.solutions.face_detection
        mp_face_mesh = mp.solutions.face_mesh
        state = ProctorStateMachine()
        frame_count = 0
        consecutive_read_failures = 0

        with mp_face_detection.FaceDetection(model_selection=0, min_detection_confidence=0.6) as face_detection, \
             mp_face_mesh.FaceMesh(
                 max_num_faces=2,
                 refine_landmarks=True,
                 min_detection_confidence=0.6,
                 min_tracking_confidence=0.6,
             ) as face_mesh:

            while not stop_event.is_set() and cap.isOpened():
                success, image = cap.read()
                if not success or image is None or getattr(image, "size", 0) == 0:
                    consecutive_read_failures += 1
                    if consecutive_read_failures >= 5:
                        log_stderr("camera read failed 5 consecutive times")
                        emit_event("camera_error", "high", 1.0)
                        return 1
                    stop_event.wait(0.05)
                    continue

                consecutive_read_failures = 0
                frame_count += 1
                if frame_count % 8 != 0:
                    stop_event.wait(0.02)
                    continue

                rgb_image = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
                rgb_image.flags.writeable = False

                results_det = face_detection.process(rgb_image)
                num_faces = len(results_det.detections) if results_det and results_det.detections else 0

                face_alert = state.update_face_count(num_faces)
                if face_alert is not None:
                    if not emit_event(*face_alert):
                        return 0
                elif num_faces == 1:
                    results_mesh = face_mesh.process(rgb_image)
                    if results_mesh and results_mesh.multi_face_landmarks:
                        face_landmarks = results_mesh.multi_face_landmarks[0]
                        if len(face_landmarks.landmark) > 454:
                            nose = face_landmarks.landmark[1]
                            left = face_landmarks.landmark[234]
                            right = face_landmarks.landmark[454]
                            ratio = compute_gaze_ratio(nose.x, left.x, right.x)
                            gaze_alert = state.update_gaze_ratio(ratio)
                            if gaze_alert is not None:
                                if not emit_event(*gaze_alert):
                                    return 0

                stop_event.wait(0.02)
        return 0
    except Exception as exc:
        log_stderr(f"runtime error: {exc}\n{traceback.format_exc()}")
        emit_event("dependency_error", "high", 1.0)
        return 1
    finally:
        if cap is not None:
            try:
                cap.release()
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(run_real_mode() or 0)
