import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Play,
  Pause,
  RotateCcw,
  Rewind,
  Gauge,
  Maximize2,
  Minimize2,
  Camera,
  CameraOff,
  Video,
  Square,
  ChevronLeft,
  ChevronRight,
  ShieldCheck,
  Sparkles,
  CheckCircle2,
  FlipHorizontal,
  Trash2,
  Columns,
  Loader2,
  AlertCircle,
  Repeat,
  Activity,
  Award,
  Wand2,
  Clock,
} from 'lucide-react';
import { HandLandmarker, PoseLandmarker, FaceLandmarker } from '@mediapipe/tasks-vision';
import { getStorySentences } from '../../services/mirrorService';
import { getMediaPipeLandmarkers } from '../../services/mediapipe/visionLoader';
import {
  normalizeDetectionsToFrame,
  interpolateAndSmoothFrames,
  extractLandmarksFromVideo,
} from '../../services/mediapipe/landmarkExtractor';
import {
  scoreSignAttempt,
  getReferenceFrameAtTime,
  compareLiveFrameWithReference,
} from '../../utils/kinematicsScorer';
import { generateNaturalFeedback } from '../../utils/feedbackTemplates';
import { askGeminiSignCoach } from '../../services/mirrorCoachService';
import { useSound } from '../../context/SoundContext';

const UPPER_BODY_POSE_INDICES = new Set([0, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24]);

function drawArrow(ctx, fromX, fromY, dx, dy, color = '#ef4444') {
  const len = 26;
  const toX = fromX + dx * len;
  const toY = fromY + dy * len;
  const headLen = 8;
  const angle = Math.atan2(toY - fromY, toX - fromX);

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';

  ctx.beginPath();
  ctx.moveTo(fromX, fromY);
  ctx.lineTo(toX, toY);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(toX, toY);
  ctx.lineTo(toX - headLen * Math.cos(angle - Math.PI / 6), toY - headLen * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(toX - headLen * Math.cos(angle + Math.PI / 6), toY - headLen * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/**
 * Draw real-time MediaPipe skeleton & Visual Kinematics Feedback on overlay <canvas>.
 * Matches video `object-cover` / `mirrorFlip` coordinates cleanly without CSS-flipping text/arrows.
 */
function drawSkeletonOverlay(ctx, canvas, {
  handResult,
  poseResult,
  faceResult,
  liveFeedback,
  userFrame,
  mirrorFlip,
  videoEl,
}) {
  const cw = canvas.width;
  const ch = canvas.height;
  ctx.clearRect(0, 0, cw, ch);

  if (!cw || !ch || !videoEl?.videoWidth || !videoEl?.videoHeight) return;

  // Map normalized [0..1] video coordinates onto `object-cover` canvas dimensions
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const scale = Math.max(cw / vw, ch / vh);
  const drawnW = vw * scale;
  const drawnH = vh * scale;
  const offsetX = (cw - drawnW) / 2;
  const offsetY = (ch - drawnH) / 2;

  const mapPt = (p) => {
    const rawX = mirrorFlip ? 1 - p.x : p.x;
    return {
      x: rawX * drawnW + offsetX,
      y: p.y * drawnH + offsetY,
    };
  };

  // 1. Subtle Face Contours & Lips (batched into a single Canvas path for speed)
  const faceLms = faceResult?.faceLandmarks?.[0];
  if (faceLms) {
    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    const lipConns = FaceLandmarker.FACE_LANDMARKS_LIPS || [];
    for (const c of lipConns) {
      const a = faceLms[c.start];
      const b = faceLms[c.end];
      if (!a || !b) continue;
      const pa = mapPt(a);
      const pb = mapPt(b);
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
    }
    const browConns = [
      ...(FaceLandmarker.FACE_LANDMARKS_LEFT_EYEBROW || []),
      ...(FaceLandmarker.FACE_LANDMARKS_RIGHT_EYEBROW || []),
    ];
    for (const c of browConns) {
      const a = faceLms[c.start];
      const b = faceLms[c.end];
      if (!a || !b) continue;
      const pa = mapPt(a);
      const pb = mapPt(b);
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // 2. Upper-Body Pose Skeleton (batched lines + joints)
  const poseLms = poseResult?.landmarks?.[0];
  if (poseLms) {
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.65)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    const poseConns = PoseLandmarker.POSE_CONNECTIONS || [];
    for (const c of poseConns) {
      if (!UPPER_BODY_POSE_INDICES.has(c.start) || !UPPER_BODY_POSE_INDICES.has(c.end)) continue;
      const a = poseLms[c.start];
      const b = poseLms[c.end];
      if (!a || !b || (a.visibility ?? 1) < 0.5 || (b.visibility ?? 1) < 0.5) continue;
      const pa = mapPt(a);
      const pb = mapPt(b);
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
    }
    ctx.stroke();

    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    for (const idx of [11, 12, 13, 14]) {
      const p = poseLms[idx];
      if (!p || (p.visibility ?? 1) < 0.5) continue;
      const pt = mapPt(p);
      ctx.moveTo(pt.x + 4.5, pt.y);
      ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.restore();
  }

  // 3. Hands Skeleton + Green (#22c55e) / Red-Orange (#ef4444) Kinematics Feedback
  const rawHands = handResult?.landmarks || [];
  const rawHandedness = handResult?.handedness || [];
  const handConns = HandLandmarker.HAND_CONNECTIONS || [];

  for (let hIdx = 0; hIdx < rawHands.length; hIdx++) {
    const lm21 = rawHands[hIdx];
    if (!lm21 || lm21.length < 21) continue;

    // Match rendered hand to left/right feedback channel
    let side = (rawHandedness[hIdx]?.[0]?.categoryName || '').toLowerCase() === 'left' ? 'left' : 'right';
    if (poseLms?.[15] && poseLms?.[16]) {
      const dL = Math.hypot(lm21[0].x - poseLms[15].x, lm21[0].y - poseLms[15].y);
      const dR = Math.hypot(lm21[0].x - poseLms[16].x, lm21[0].y - poseLms[16].y);
      if (Math.min(dL, dR) < 0.22) side = dL <= dR ? 'left' : 'right';
    }

    const fb = liveFeedback?.hands?.[side] || {
      jointStatuses: new Array(21).fill('good'),
      wristWarning: false,
      correction: null,
    };

    // Draw bones
    ctx.save();
    for (const c of handConns) {
      const a = lm21[c.start];
      const b = lm21[c.end];
      if (!a || !b) continue;
      const pa = mapPt(a);
      const pb = mapPt(b);
      const isWarn =
        fb.jointStatuses[c.start] === 'warning' || fb.jointStatuses[c.end] === 'warning';
      ctx.strokeStyle = isWarn ? '#f97316' : '#22c55e';
      ctx.lineWidth = isWarn ? 3 : 2.5;
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    }

    // Draw joints & alert rings
    for (let i = 0; i < 21; i++) {
      const pt = mapPt(lm21[i]);
      const status = fb.jointStatuses[i];
      if (status === 'warning') {
        if (i === 0 || i % 4 === 2 || i % 4 === 0) {
          ctx.strokeStyle = '#ef4444';
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, i === 0 ? 13 : 9, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.fillStyle = '#ef4444';
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = '#22c55e';
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, i === 0 ? 5.5 : 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Draw directional adjustment arrow if wrist position is significantly off
    if (fb.wristWarning && fb.correction) {
      const wristPt = mapPt(lm21[0]);
      const arrowDx = mirrorFlip ? -fb.correction.dx : fb.correction.dx;
      const arrowDy = fb.correction.dy;
      drawArrow(ctx, wristPt.x, wristPt.y, arrowDx, arrowDy, '#ef4444');
    }

    ctx.restore();
  }

  void userFrame;
}

/**
 * SignMirrorView (also exported as SignMirror)
 * Supports both Story mode (`story` prop) and standalone Lesson/Sign mode (`singleSign` prop).
 */
export const SignMirrorView = ({
  story = null,
  singleSign = null,
  onBackToLessons,
  onLessonComplete,
}) => {
  const { playClick, playCorrect } = useSound();

  const [sentences, setSentences] = useState(() =>
    singleSign
      ? [
          {
            id: 'single-sign-sentence',
            sentenceText: singleSign.sentenceText || singleSign.signName || 'Thực hành ký hiệu',
            signVideos: [singleSign],
          },
        ]
      : []
  );
  const [loading, setLoading] = useState(() => !singleSign);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [activeSignIdx, setActiveSignIdx] = useState(0);
  const [completedFlow, setCompletedFlow] = useState(false);

  // Sample video controls
  const sampleVideoRef = useRef(null);
  const [isSamplePlaying, setIsSamplePlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [loopSample, setLoopSample] = useState(true);
  const [isSampleExpanded, setIsSampleExpanded] = useState(false);

  // Split ratio: 'balanced' (1:1), 'sample-wide' (62:38), 'camera-wide' (38:62)
  const [splitRatio, setSplitRatio] = useState('balanced');

  // Camera & overlay canvas refs
  const cameraVideoRef = useRef(null);
  const canvasOverlayRef = useRef(null);
  const streamRef = useRef(null);
  const recorderRef = useRef(null);
  const chunksRef = useRef([]);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState(null);
  const [mirrorFlip, setMirrorFlip] = useState(true);
  const [isRecording, setIsRecording] = useState(false);
  const [recordedUrl, setRecordedUrl] = useState(null);
  const [showRecordConfirm, setShowRecordConfirm] = useState(false);

  // MediaPipe & Kinematics Practice Flow states (OFF by default for ultra-smooth mirror camera)
  const [aiCoachEnabled, setAiCoachEnabled] = useState(false);
  const [aiStatus, setAiStatus] = useState('idle'); // 'idle' | 'loading' | 'ready' | 'error'
  const [aiError, setAiError] = useState(null);
  const [practiceMode, setPracticeMode] = useState('dtw'); // 'dtw' (self-paced) | 'synced'
  const [practicePhase, setPracticePhase] = useState('idle'); // 'idle' | 'countdown' | 'practicing' | 'result'
  const [countdownVal, setCountdownVal] = useState(3);
  const [liveScore, setLiveScore] = useState(null);

  // Local cache of auto-extracted reference landmarks for legacy sample videos without landmarks_data
  const [runtimeLandmarksMap, setRuntimeLandmarksMap] = useState({});
  const [extractingRef, setExtractingRef] = useState(false);

  // Result & 2-Tier Feedback states
  const [attemptCount, setAttemptCount] = useState(0);
  const [scoreResult, setScoreResult] = useState(null);
  const [tier1Feedback, setTier1Feedback] = useState(null);
  const [geminiTip, setGeminiTip] = useState(null);
  const [askingGemini, setAskingGemini] = useState(false);

  // Mutable refs for animation loop
  const landmarkersRef = useRef(null);
  const rafRef = useRef(null);
  const lastVideoTsRef = useRef(0);
  const lastBodyOriginRef = useRef(null);
  const capturedFramesRef = useRef([]);
  const lastCaptureAtRef = useRef(0);
  const practiceStartAtRef = useRef(0);
  const practicePhaseRef = useRef('idle');
  const activeLandmarksDataRef = useRef(null);
  const mirrorFlipRef = useRef(mirrorFlip);
  const practiceModeRef = useRef(practiceMode);

  useEffect(() => {
    practicePhaseRef.current = practicePhase;
  }, [practicePhase]);

  useEffect(() => {
    mirrorFlipRef.current = mirrorFlip;
  }, [mirrorFlip]);

  useEffect(() => {
    practiceModeRef.current = practiceMode;
  }, [practiceMode]);

  // Load sentences when story changes
  useEffect(() => {
    if (singleSign) return;

    let active = true;
    getStorySentences(story?.id).then((list) => {
      if (!active) return;
      setSentences(list);
      setCurrentIndex(0);
      setActiveSignIdx(0);
      setCompletedFlow(false);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [story?.id, singleSign]);

  const currentSentence = sentences[currentIndex];
  const currentSigns = currentSentence?.signVideos || [];
  const activeSign = currentSigns[activeSignIdx] || currentSigns[0] || null;

  const activeLandmarksData =
    activeSign?.landmarks_data?.frames?.length
      ? activeSign.landmarks_data
      : runtimeLandmarksMap[activeSign?.signId || activeSign?.videoUrl] || null;

  useEffect(() => {
    activeLandmarksDataRef.current = activeLandmarksData;
  }, [activeLandmarksData]);

  const resetPracticeState = useCallback(() => {
    setPracticePhase('idle');
    setScoreResult(null);
    setTier1Feedback(null);
    setGeminiTip(null);
    setLiveScore(null);
  }, []);

  // Finish a practice run and compute 1-100 DTW score + Tier 1 feedback
  const finishPracticeSession = useCallback(() => {
    const rawCaptured = capturedFramesRef.current || [];
    const smoothed = interpolateAndSmoothFrames(rawCaptured);
    const refData = activeLandmarksDataRef.current;

    const diagnostics = scoreSignAttempt(smoothed, refData);
    const nextAttempt = attemptCount + 1;
    const t1 = generateNaturalFeedback(diagnostics, {
      signName: activeSign?.signName,
      attemptSeed: nextAttempt,
    });

    setAttemptCount(nextAttempt);
    setScoreResult(diagnostics);
    setTier1Feedback(t1);
    setGeminiTip(null);
    setPracticePhase('result');
    playCorrect();

    if (sampleVideoRef.current && !sampleVideoRef.current.paused) {
      sampleVideoRef.current.pause();
      setIsSamplePlaying(false);
    }
  }, [attemptCount, activeSign?.signName, playCorrect]);

  // Stop camera & RAF loop cleanly
  const stopCamera = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {}
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (cameraVideoRef.current) {
      cameraVideoRef.current.srcObject = null;
    }
    setIsRecording(false);
    setCameraActive(false);
    setPracticePhase('idle');
    setLiveScore(null);
  }, []);

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, [stopCamera]);

  useEffect(() => {
    return () => {
      if (recordedUrl) URL.revokeObjectURL(recordedUrl);
    };
  }, [recordedUrl]);

  const handleToggleAiCoach = () => {
    playClick();
    setAiCoachEnabled((prev) => {
      const next = !prev;
      if (!next) {
        setPracticePhase('idle');
        setScoreResult(null);
        setTier1Feedback(null);
        setGeminiTip(null);
        setLiveScore(null);
        setAiStatus('idle');
        const canvas = canvasOverlayRef.current;
        if (canvas) {
          const ctx = canvas.getContext('2d');
          ctx?.clearRect(0, 0, canvas.width, canvas.height);
        }
      }
      return next;
    });
  };

  // Re-attach live stream & run MediaPipe tracking ONLY when aiCoachEnabled is ON
  useEffect(() => {
    if (!cameraActive || recordedUrl || !cameraVideoRef.current || !streamRef.current) {
      return;
    }
    const videoEl = cameraVideoRef.current;
    videoEl.srcObject = streamRef.current;

    if (!aiCoachEnabled) {
      const canvas = canvasOverlayRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }
      return;
    }

    let cancelled = false;
    let resizeObserver = null;
    const cachedSize = { width: 640, height: 360 };

    const syncCanvasSize = () => {
      const canvas = canvasOverlayRef.current;
      if (!canvas) return;
      const w = Math.max(1, Math.round(videoEl.clientWidth || cachedSize.width));
      const h = Math.max(1, Math.round(videoEl.clientHeight || cachedSize.height));
      cachedSize.width = w;
      cachedSize.height = h;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
    };

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(syncCanvasSize);
      resizeObserver.observe(videoEl);
    }
    syncCanvasSize();

    const startTracking = async () => {
      if (!landmarkersRef.current) {
        setAiStatus('loading');
        setAiError(null);
        try {
          landmarkersRef.current = await getMediaPipeLandmarkers('VIDEO');
        } catch {
          if (!cancelled) {
            setAiStatus('error');
            setAiError(
              'Không thể tải mô hình AI MediaPipe. Kiểm tra kết nối mạng rồi bật lại camera.'
            );
          }
          return;
        }
      }
      if (cancelled) return;
      setAiStatus('ready');

      let lastInferenceAt = 0;
      let lastScoreUiAt = 0;
      let lastReportedScore = null;
      let tickCounter = 0;
      let cachedPoseResult = null;
      let cachedFaceResult = null;

      const renderLoop = () => {
        if (cancelled) return;
        rafRef.current = requestAnimationFrame(renderLoop);

        // Skip inference when tab is hidden or user is inspecting final result card
        if (document.hidden || practicePhaseRef.current === 'result') {
          return;
        }

        const nowPerf = performance.now();
        // ~20 FPS while practicing/counting down, ~13 FPS while idle so main UI thread stays silky-smooth
        const targetIntervalMs = practicePhaseRef.current === 'idle' ? 75 : 50;
        if (nowPerf - lastInferenceAt < targetIntervalMs) {
          return;
        }
        lastInferenceAt = nowPerf;

        const vid = cameraVideoRef.current;
        const canvas = canvasOverlayRef.current;
        const models = landmarkersRef.current;

        if (!vid || !canvas || !models || vid.readyState < 2 || vid.videoWidth <= 0) {
          return;
        }

        if (canvas.width !== cachedSize.width || canvas.height !== cachedSize.height) {
          syncCanvasSize();
        }

        const nowMs = Math.max(lastVideoTsRef.current + 1, Math.round(nowPerf));
        lastVideoTsRef.current = nowMs;
        tickCounter += 1;

        // Stagger Pose (every 2nd tick) & Face (every 3rd tick) so we never block one frame with 3 models
        let handResult = null;
        try {
          handResult = models.handLandmarker.detectForVideo(vid, nowMs);
          if (tickCounter % 2 === 1 || !cachedPoseResult) {
            cachedPoseResult = models.poseLandmarker.detectForVideo(vid, nowMs);
          }
          if (tickCounter % 3 === 1 || !cachedFaceResult) {
            cachedFaceResult = models.faceLandmarker.detectForVideo(vid, nowMs);
          }
        } catch {
          // Skip occasional frame decode hiccup
        }

        const elapsedSec =
          practicePhaseRef.current === 'practicing'
            ? (nowPerf - practiceStartAtRef.current) / 1000
            : 0;

        const { frame: userFrame, bodyOrigin } = normalizeDetectionsToFrame({
          handResult,
          poseResult: cachedPoseResult,
          faceResult: cachedFaceResult,
          timestampSec: elapsedSec,
          lastValidOrigin: lastBodyOriginRef.current,
        });
        if (bodyOrigin) lastBodyOriginRef.current = bodyOrigin;

        const refData = activeLandmarksDataRef.current;
        let refFrame = null;
        if (refData?.frames?.length) {
          const sampleTime =
            practiceModeRef.current === 'synced' && sampleVideoRef.current
              ? sampleVideoRef.current.currentTime
              : elapsedSec % (refData.durationSec || 3);
          refFrame = getReferenceFrameAtTime(refData, sampleTime);
        }

        const liveFeedback = compareLiveFrameWithReference(userFrame, refFrame);
        // Throttle React state updates to ~3Hz so UI never lags from 60fps re-renders
        if (
          typeof liveFeedback.liveScore === 'number' &&
          nowPerf - lastScoreUiAt >= 300 &&
          (lastReportedScore === null || Math.abs(liveFeedback.liveScore - lastReportedScore) >= 2)
        ) {
          lastScoreUiAt = nowPerf;
          lastReportedScore = liveFeedback.liveScore;
          setLiveScore(liveFeedback.liveScore);
        }

        if (practicePhaseRef.current === 'practicing' && userFrame) {
          if (nowPerf - lastCaptureAtRef.current >= 80) {
            lastCaptureAtRef.current = nowPerf;
            capturedFramesRef.current.push(userFrame);
          }
        }

        const ctx = canvas.getContext('2d');
        if (ctx) {
          drawSkeletonOverlay(ctx, canvas, {
            handResult,
            poseResult: cachedPoseResult,
            faceResult: cachedFaceResult,
            liveFeedback,
            userFrame,
            mirrorFlip: mirrorFlipRef.current,
            videoEl: vid,
          });
        }
      };

      rafRef.current = requestAnimationFrame(renderLoop);
    };

    startTracking();

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [cameraActive, recordedUrl, aiCoachEnabled]);

  // Apply playback rate when sign or speed changes
  useEffect(() => {
    if (sampleVideoRef.current) {
      sampleVideoRef.current.playbackRate = playbackSpeed;
    }
  }, [playbackSpeed, activeSign?.videoUrl, currentIndex]);

  const handleToggleSamplePlay = () => {
    if (!sampleVideoRef.current) return;
    playClick();
    if (sampleVideoRef.current.paused) {
      sampleVideoRef.current.play().catch(() => {});
      setIsSamplePlaying(true);
    } else {
      sampleVideoRef.current.pause();
      setIsSamplePlaying(false);
    }
  };

  const handleRewindSample = () => {
    if (!sampleVideoRef.current) return;
    playClick();
    sampleVideoRef.current.currentTime = Math.max(0, sampleVideoRef.current.currentTime - 3);
  };

  const handleReplaySample = () => {
    if (!sampleVideoRef.current) return;
    playClick();
    sampleVideoRef.current.currentTime = 0;
    sampleVideoRef.current.playbackRate = playbackSpeed;
    sampleVideoRef.current.play().catch(() => {});
    setIsSamplePlaying(true);
  };

  const handleCycleSpeed = () => {
    playClick();
    const speeds = [1, 0.75, 0.5];
    const next = speeds[(speeds.indexOf(playbackSpeed) + 1) % speeds.length];
    setPlaybackSpeed(next);
  };

  const handleStartCamera = async () => {
    playClick();
    setCameraError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Trình duyệt của bạn không hỗ trợ mở camera trực tiếp.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: false,
      });
      streamRef.current = stream;
      setRecordedUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setCameraActive(true);
    } catch (err) {
      console.warn('Camera permission error:', err);
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        setCameraError(
          'Bạn chưa cấp quyền sử dụng camera. Hãy bật quyền Camera trong cài đặt trình duyệt rồi thử lại.'
        );
      } else {
        setCameraError('Không thể khởi động camera lúc này. Vui lòng kiểm tra thiết bị.');
      }
    }
  };

  // Start 3-2-1 countdown -> practicing
  const handleStartPractice = () => {
    playClick();
    if (!cameraActive) {
      handleStartCamera();
      return;
    }
    capturedFramesRef.current = [];
    setScoreResult(null);
    setTier1Feedback(null);
    setGeminiTip(null);
    setCountdownVal(3);
    setPracticePhase('countdown');
  };

  // Countdown timer effect (transitions to practicing asynchronously inside setTimeout)
  useEffect(() => {
    if (practicePhase !== 'countdown') return;
    const t = setTimeout(() => {
      if (countdownVal > 1) {
        setCountdownVal((c) => c - 1);
      } else {
        capturedFramesRef.current = [];
        lastCaptureAtRef.current = 0;
        practiceStartAtRef.current = performance.now();
        setPracticePhase('practicing');

        if (sampleVideoRef.current) {
          sampleVideoRef.current.currentTime = 0;
          sampleVideoRef.current.playbackRate = playbackSpeed;
          sampleVideoRef.current.play().catch(() => {});
          setIsSamplePlaying(true);
        }
      }
    }, 850);
    return () => clearTimeout(t);
  }, [practicePhase, countdownVal, playbackSpeed]);

  // Auto-finish synced mode when sample video ends
  const handleSampleVideoEnded = () => {
    setIsSamplePlaying(false);
    if (practicePhase === 'practicing' && practiceMode === 'synced') {
      finishPracticeSession();
    }
  };

  // Quick client-side extraction for legacy sample videos lacking landmarks_data
  const handleExtractReferenceOnDemand = async () => {
    if (!activeSign?.videoUrl || extractingRef) return;
    playClick();
    setExtractingRef(true);
    try {
      const data = await extractLandmarksFromVideo(activeSign.videoUrl);
      const key = activeSign.signId || activeSign.videoUrl;
      setRuntimeLandmarksMap((prev) => ({ ...prev, [key]: data }));
      playCorrect();
    } catch (err) {
      alert('Không thể phân tích video mẫu tự động: ' + (err?.message || 'Lỗi CORS hoặc định dạng'));
    } finally {
      setExtractingRef(false);
    }
  };

  // Tier 2: Controlled Gemini AI Coach button
  const handleAskGeminiCoach = async () => {
    if (!scoreResult || askingGemini) return;
    playClick();
    setAskingGemini(true);
    try {
      const cacheKey = `${activeSign?.signId || 'sign'}_${scoreResult.overallScore}_${(scoreResult.topIssues || []).join('|')}`;
      const res = await askGeminiSignCoach({
        signName: activeSign?.signName,
        signDescription: activeSign?.description,
        diagnostics: scoreResult,
        cacheKey,
      });
      setGeminiTip(res);
    } finally {
      setAskingGemini(false);
    }
  };

  const handleStartRecordingConfirmed = () => {
    setShowRecordConfirm(false);
    if (!streamRef.current) return;
    try {
      chunksRef.current = [];
      const recorder = new MediaRecorder(streamRef.current);
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: 'video/webm' });
        const url = URL.createObjectURL(blob);
        setRecordedUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return url;
        });
        setIsRecording(false);
      };
      recorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      playClick();
    } catch {
      setCameraError('Thiết bị này chưa hỗ trợ ghi hình trực tiếp trên trình duyệt.');
    }
  };

  const handleStopRecording = () => {
    playClick();
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
  };

  const handleDiscardRecording = () => {
    playClick();
    if (recordedUrl) URL.revokeObjectURL(recordedUrl);
    setRecordedUrl(null);
  };

  const handlePrevSentence = () => {
    if (currentIndex === 0) return;
    playClick();
    setCurrentIndex((i) => i - 1);
    setActiveSignIdx(0);
    setIsSamplePlaying(false);
    resetPracticeState();
  };

  const handleCompleteOrNext = () => {
    playClick();
    if (singleSign) {
      playCorrect();
      stopCamera();
      setCompletedFlow(true);
      onLessonComplete?.(scoreResult);
      return;
    }
    if (currentIndex + 1 < sentences.length) {
      setCurrentIndex((i) => i + 1);
      setActiveSignIdx(0);
      setIsSamplePlaying(false);
      resetPracticeState();
    } else {
      playCorrect();
      stopCamera();
      setCompletedFlow(true);
      onLessonComplete?.(scoreResult);
    }
  };

  if (loading) {
    return (
      <div className="bg-white dark:bg-slate-800 rounded-3xl p-12 border border-slate-200 dark:border-slate-700 text-center space-y-3">
        <Loader2 className="w-8 h-8 animate-spin text-purple-500 mx-auto" />
        <p className="text-sm font-bold text-slate-500 dark:text-slate-400">
          Đang chuẩn bị phòng luyện tập SIGN MIRROR AI...
        </p>
      </div>
    );
  }

  if (sentences.length === 0) {
    return (
      <div className="bg-white dark:bg-slate-800 rounded-3xl p-10 border border-slate-200 dark:border-slate-700 text-center space-y-4">
        <Camera className="w-12 h-12 text-slate-300 dark:text-slate-600 mx-auto" />
        <h3 className="text-lg font-black text-slate-800 dark:text-white">
          Chưa có câu luyện tập SIGN MIRROR cho câu chuyện này
        </h3>
        <p className="text-sm text-slate-500 dark:text-slate-400 font-semibold max-w-md mx-auto">
          Quản trị viên có thể bổ sung các câu truyện và video ký hiệu mẫu trong mục Admin → SIGN MIRROR.
        </p>
        {onBackToLessons && (
          <button
            onClick={onBackToLessons}
            className="px-5 py-2.5 rounded-2xl bg-purple-600 hover:bg-purple-700 text-white font-black text-sm"
          >
            Quay lại học câu chuyện
          </button>
        )}
      </div>
    );
  }

  if (completedFlow) {
    return (
      <motion.div
        initial={{ scale: 0.95, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        className="bg-white dark:bg-slate-800 rounded-3xl p-8 md:p-10 border-2 border-emerald-300 dark:border-emerald-700 shadow-xl text-center space-y-6"
      >
        <div className="w-20 h-20 rounded-3xl bg-gradient-to-br from-emerald-400 to-teal-500 text-white flex items-center justify-center mx-auto shadow-lg">
          <CheckCircle2 className="w-11 h-11" />
        </div>
        <div className="space-y-2">
          <h2 className="text-2xl md:text-3xl font-black text-slate-800 dark:text-white">
            Tuyệt vời! Bạn đã hoàn thành luyện tập {story?.title || activeSign?.signName || ''}
          </h2>
          <p className="text-sm md:text-base font-semibold text-slate-600 dark:text-slate-300 max-w-lg mx-auto">
            Mỗi lần đứng trước gương thực hành là một bước tiến gần hơn để giao tiếp tự nhiên và ấm áp mỗi ngày.
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-3 pt-2">
          <button
            onClick={() => {
              playClick();
              setCurrentIndex(0);
              setActiveSignIdx(0);
              setCompletedFlow(false);
              setPracticePhase('idle');
            }}
            className="px-6 py-3 rounded-2xl border-2 border-slate-200 dark:border-slate-600 text-slate-700 dark:text-slate-200 font-black text-sm hover:bg-slate-50 dark:hover:bg-slate-700 flex items-center gap-2"
          >
            <RotateCcw className="w-4 h-4" />
            <span>Luyện lại từ đầu</span>
          </button>
          {onBackToLessons && (
            <button
              onClick={() => {
                playClick();
                onBackToLessons();
              }}
              className="px-6 py-3 rounded-2xl bg-brand-500 hover:bg-brand-600 text-white font-black text-sm flex items-center gap-2 shadow-md"
            >
              <Sparkles className="w-4 h-4" />
              <span>Quay lại bài học</span>
            </button>
          )}
        </div>
      </motion.div>
    );
  }

  const gridRatioClass =
    splitRatio === 'sample-wide'
      ? 'lg:grid-cols-[1.55fr_1fr]'
      : splitRatio === 'camera-wide'
      ? 'lg:grid-cols-[1fr_1.55fr]'
      : 'lg:grid-cols-2';

  const progressPercent = ((currentIndex + 1) / sentences.length) * 100;

  return (
    <div className="space-y-5">
      {/* Top Bar: Privacy + AI Toggle + Layout Ratio Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-slate-800 p-3.5 md:p-4 rounded-2xl border border-slate-200 dark:border-slate-700 shadow-sm">
        <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-300">
          <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-500" />
          <span>
            Camera xử lý trực tiếp trên thiết bị — không gửi video lên máy chủ.
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* AI Skeleton & Scoring Switch (Default OFF) */}
          <button
            type="button"
            onClick={handleToggleAiCoach}
            className={`px-3 py-1.5 rounded-xl text-xs font-black flex items-center gap-2 border transition-all ${
              aiCoachEnabled
                ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-200 border-slate-200 dark:border-slate-600 hover:border-emerald-400'
            }`}
            title="Bật để hiển thị khung xương & chấm điểm AI (tắt để camera mượt tối đa)"
          >
            <Activity className="w-3.5 h-3.5" />
            <span>AI Khung Xương & Chấm Điểm</span>
            <span
              className={`px-1.5 py-0.5 rounded-md text-[10px] font-black ${
                aiCoachEnabled
                  ? 'bg-white/20 text-white'
                  : 'bg-slate-200 dark:bg-slate-600 text-slate-700 dark:text-slate-200'
              }`}
            >
              {aiCoachEnabled ? 'BẬT' : 'TẮT'}
            </span>
          </button>

          <div className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-700 p-1 rounded-xl">
          <Columns className="w-3.5 h-3.5 text-slate-500 dark:text-slate-300 ml-1.5 mr-0.5" />
          {[
            { id: 'balanced', label: '50 / 50' },
            { id: 'sample-wide', label: 'Video lớn' },
            { id: 'camera-wide', label: 'Camera lớn' },
          ].map((r) => (
            <button
              key={r.id}
              onClick={() => {
                playClick();
                setSplitRatio(r.id);
              }}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-black transition-all ${
                splitRatio === r.id
                  ? 'bg-white dark:bg-slate-900 text-purple-600 dark:text-purple-300 shadow-sm'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {r.label}
            </button>
          ))}
          </div>
        </div>
      </div>

      {/* Main Split View: LEFT Sample Video | RIGHT Live Camera + Kinematics Canvas */}
      <div className={`grid grid-cols-1 ${gridRatioClass} gap-4 lg:gap-5 items-stretch`}>
        {/* LEFT PANEL: Sample Sign Video */}
        <div className="bg-white dark:bg-slate-800 rounded-3xl border-2 border-purple-200 dark:border-purple-800/70 p-3.5 md:p-4 shadow-md flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="px-2.5 py-1 rounded-xl bg-purple-100 dark:bg-purple-900/60 text-purple-700 dark:text-purple-300 text-xs font-black shrink-0">
                Video mẫu
              </span>
              <h3 className="font-black text-slate-800 dark:text-white text-sm truncate">
                {activeSign?.signName || 'Ký hiệu mẫu'}
              </h3>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {activeLandmarksData ? (
                <span className="px-2 py-1 rounded-lg bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 text-[10px] font-black flex items-center gap-1">
                  <Activity className="w-3 h-3" />
                  AI Mẫu ({activeLandmarksData.frameCount}f)
                </span>
              ) : (
                activeSign?.videoUrl && (
                  <button
                    onClick={handleExtractReferenceOnDemand}
                    disabled={extractingRef}
                    title="Tự động trích xuất dữ liệu khung xương cho video mẫu này"
                    className="px-2 py-1 rounded-lg bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-[10px] font-black flex items-center gap-1 hover:bg-amber-200 disabled:opacity-60"
                  >
                    {extractingRef ? <Loader2 className="w-3 h-3 animate-spin" /> : <Wand2 className="w-3 h-3" />}
                    <span>{extractingRef ? 'Đang quét...' : 'Quét AI mẫu'}</span>
                  </button>
                )
              )}
              <button
                onClick={() => setIsSampleExpanded(true)}
                title="Phóng to video mẫu"
                className="p-2 rounded-xl bg-slate-100 dark:bg-slate-700 hover:bg-purple-100 dark:hover:bg-purple-900/50 text-slate-600 dark:text-slate-200 transition-all"
              >
                <Maximize2 className="w-4 h-4" />
              </button>
            </div>
          </div>

          {currentSigns.length > 1 && (
            <div className="flex flex-wrap gap-1.5">
              {currentSigns.map((sv, idx) => (
                <button
                  key={sv.signId || idx}
                  onClick={() => {
                    playClick();
                    setActiveSignIdx(idx);
                    setIsSamplePlaying(false);
                    resetPracticeState();
                  }}
                  className={`px-3 py-1 rounded-xl text-xs font-black transition-all border ${
                    idx === activeSignIdx
                      ? 'bg-purple-600 text-white border-purple-600 shadow-sm'
                      : 'bg-slate-50 dark:bg-slate-700 text-slate-600 dark:text-slate-200 border-slate-200 dark:border-slate-600 hover:border-purple-400'
                  }`}
                >
                  {idx + 1}. {sv.signName}
                </button>
              ))}
            </div>
          )}

          <div className="relative rounded-2xl overflow-hidden bg-slate-900 aspect-video min-h-[260px] sm:min-h-[340px] lg:min-h-[410px] border border-slate-200 dark:border-slate-700 flex items-center justify-center">
            {activeSign?.videoUrl ? (
              <video
                ref={sampleVideoRef}
                key={activeSign.videoUrl}
                src={activeSign.videoUrl}
                loop={practicePhase === 'practicing' && practiceMode === 'synced' ? false : loopSample}
                playsInline
                onPlay={() => setIsSamplePlaying(true)}
                onPause={() => setIsSamplePlaying(false)}
                onEnded={handleSampleVideoEnded}
                className="w-full h-full object-contain"
              />
            ) : (
              <p className="text-slate-400 text-xs font-bold p-4">Chưa có video ký hiệu cho câu này</p>
            )}
            <span className="absolute top-2.5 right-2.5 px-2.5 py-1 rounded-lg bg-black/70 text-white text-[11px] font-black">
              Tốc độ {playbackSpeed}x
            </span>
          </div>

          {activeSign?.description && (
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300 bg-purple-50/70 dark:bg-purple-950/40 p-3 rounded-2xl border border-purple-100 dark:border-purple-800/50">
              💡 {activeSign.description}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleToggleSamplePlay}
              className="flex-1 min-w-[105px] py-2.5 px-3 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-black text-xs flex items-center justify-center gap-1.5 shadow-sm transition-all"
            >
              {isSamplePlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              <span>{isSamplePlaying ? 'Tạm dừng' : 'Phát mẫu'}</span>
            </button>
            <button
              onClick={handleRewindSample}
              className="py-2.5 px-2.5 rounded-xl bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 text-slate-700 dark:text-slate-100 font-black text-xs flex items-center gap-1 transition-all"
              title="Tua lại 3 giây"
            >
              <Rewind className="w-4 h-4" />
              <span>-3s</span>
            </button>
            <button
              onClick={handleCycleSpeed}
              className="py-2.5 px-2.5 rounded-xl bg-amber-100 dark:bg-amber-900/50 hover:bg-amber-200 dark:hover:bg-amber-900 text-amber-800 dark:text-amber-200 font-black text-xs flex items-center gap-1 transition-all"
              title="Chỉnh tốc độ (0.5x / 0.75x / 1x)"
            >
              <Gauge className="w-4 h-4" />
              <span>{playbackSpeed}x</span>
            </button>
            <button
              onClick={() => {
                playClick();
                setLoopSample((v) => !v);
              }}
              className={`py-2.5 px-2.5 rounded-xl font-black text-xs flex items-center gap-1 transition-all ${
                loopSample
                  ? 'bg-purple-100 dark:bg-purple-900/60 text-purple-700 dark:text-purple-200'
                  : 'bg-slate-100 dark:bg-slate-700 text-slate-500 dark:text-slate-300'
              }`}
              title="Bật/tắt lặp lại video mẫu"
            >
              <Repeat className="w-4 h-4" />
              <span>Lặp</span>
            </button>
            <button
              onClick={handleReplaySample}
              className="py-2.5 px-2.5 rounded-xl bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 text-slate-700 dark:text-slate-100 font-black text-xs flex items-center gap-1 transition-all"
              title="Xem lại từ đầu"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* RIGHT PANEL: Live Camera + Skeleton Canvas + Kinematics Feedback */}
        <div className="bg-white dark:bg-slate-800 rounded-3xl border-2 border-emerald-200 dark:border-emerald-800/70 p-3.5 md:p-4 shadow-md flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="px-2.5 py-1 rounded-xl bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 text-xs font-black shrink-0">
                {aiCoachEnabled ? 'Gương AI' : 'Gương thực hành'}
              </span>
              <h3 className="font-black text-slate-800 dark:text-white text-sm truncate">
                {recordedUrl ? 'Xem lại thao tác vừa ghi' : 'Camera của bạn'}
              </h3>
            </div>

            <div className="flex items-center gap-1.5">
              {aiCoachEnabled && cameraActive && aiStatus === 'ready' && (
                <span className="px-2 py-1 rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-black">
                  {liveScore !== null ? `Khớp: ${liveScore}%` : 'Skeleton ON'}
                </span>
              )}
              {cameraActive && (
                <button
                  onClick={() => {
                    playClick();
                    setMirrorFlip((v) => !v);
                  }}
                  title="Lật gương ngang"
                  className={`p-2 rounded-xl text-xs font-black flex items-center gap-1 transition-all ${
                    mirrorFlip
                      ? 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                      : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <FlipHorizontal className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          <div className="relative rounded-2xl overflow-hidden bg-slate-900 aspect-video min-h-[260px] sm:min-h-[340px] lg:min-h-[410px] border border-slate-200 dark:border-slate-700 flex items-center justify-center">
            {recordedUrl ? (
              <video
                src={recordedUrl}
                controls
                autoPlay
                loop
                playsInline
                className={`w-full h-full object-contain ${mirrorFlip ? 'scale-x-[-1]' : ''}`}
              />
            ) : cameraActive ? (
              <>
                <video
                  ref={cameraVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className={`w-full h-full object-cover ${mirrorFlip ? 'scale-x-[-1]' : ''}`}
                />
                {aiCoachEnabled && (
                  <canvas
                    ref={canvasOverlayRef}
                    className="absolute inset-0 w-full h-full pointer-events-none"
                  />
                )}

                {aiCoachEnabled && aiStatus === 'loading' && (
                  <div className="absolute top-3 left-3 px-3 py-1.5 rounded-full bg-black/75 text-white text-xs font-bold flex items-center gap-2">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                    <span>Đang khởi tạo AI khung xương...</span>
                  </div>
                )}

                {aiCoachEnabled && practicePhase === 'practicing' && (
                  <div className="absolute top-3 left-3 flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-600/90 text-white text-xs font-black shadow">
                    <span className="w-2 h-2 rounded-full bg-white animate-ping" />
                    <span>Đang chấm chuyển động...</span>
                  </div>
                )}

                {isRecording && (
                  <div className="absolute bottom-3 left-3 flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-600 text-white text-xs font-black shadow animate-pulse">
                    <span className="w-2 h-2 rounded-full bg-white" />
                    <span>Đang ghi hình cục bộ...</span>
                  </div>
                )}

                {aiCoachEnabled && practicePhase === 'countdown' && (
                  <div className="absolute inset-0 bg-black/55 backdrop-blur-[2px] flex flex-col items-center justify-center text-white">
                    <motion.div
                      key={countdownVal}
                      initial={{ scale: 0.5, opacity: 0 }}
                      animate={{ scale: 1.1, opacity: 1 }}
                      className="text-6xl font-black drop-shadow-lg text-emerald-400"
                    >
                      {countdownVal > 0 ? countdownVal : 'Bắt đầu!'}
                    </motion.div>
                    <p className="text-xs font-bold text-slate-200 mt-2">
                      Đưa hai tay vào rõ khung hình nhé
                    </p>
                  </div>
                )}
              </>
            ) : (
              <div className="p-6 text-center space-y-3 max-w-xs">
                <div className="w-14 h-14 rounded-2xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto">
                  <Camera className="w-7 h-7" />
                </div>
                <p className="text-white font-black text-sm">
                  {aiCoachEnabled ? 'Bật camera để tập theo AI Sign Coach' : 'Bật camera để soi gương & tập theo video mẫu'}
                </p>
                <p className="text-slate-300 text-xs font-semibold leading-relaxed">
                  {aiCoachEnabled
                    ? 'Hệ thống vẽ khung xương trực tiếp trên thiết bị (xanh lá = chuẩn, cam/đỏ = gợi ý chỉnh nhẹ).'
                    : 'Chế độ gương tự nhiên siêu mượt. Có thể bật AI Khung Xương & Chấm Điểm ở thanh trên bất cứ lúc nào.'}
                </p>
                <button
                  onClick={handleStartCamera}
                  className="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white font-black text-xs shadow-md transition-all inline-flex items-center gap-2"
                >
                  <Camera className="w-4 h-4" />
                  <span>Đồng ý & Bật Camera</span>
                </button>
              </div>
            )}
          </div>

          {(cameraError || aiError) && (
            <div className="p-3 rounded-2xl bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-bold flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{cameraError || aiError}</span>
            </div>
          )}

          {aiCoachEnabled ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-bold bg-emerald-50/70 dark:bg-emerald-950/40 px-3 py-2.5 rounded-2xl border border-emerald-100 dark:border-emerald-800/50">
              <div className="flex items-center gap-3 text-slate-600 dark:text-slate-300">
                <span className="inline-flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#22c55e]" /> Khớp chuẩn
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#ef4444]" /> Cần chỉnh nhẹ
                </span>
              </div>

              <div className="flex items-center gap-1 bg-white dark:bg-slate-800 p-0.5 rounded-xl border border-emerald-200 dark:border-emerald-800">
                <button
                  onClick={() => {
                    playClick();
                    setPracticeMode('dtw');
                  }}
                  className={`px-2 py-1 rounded-lg transition-all ${
                    practiceMode === 'dtw'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-500 dark:text-slate-300'
                  }`}
                  title="Tự tập theo tốc độ của bạn, chấm bằng DTW"
                >
                  Nhịp tự do (DTW)
                </button>
                <button
                  onClick={() => {
                    playClick();
                    setPracticeMode('synced');
                  }}
                  className={`px-2 py-1 rounded-lg transition-all ${
                    practiceMode === 'synced'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-500 dark:text-slate-300'
                  }`}
                  title="Chạy đồng bộ cùng video mẫu"
                >
                  Đồng bộ mẫu
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300 bg-emerald-50/70 dark:bg-emerald-950/40 px-3 py-2.5 rounded-2xl border border-emerald-100 dark:border-emerald-800/50">
              <span>🪞 Đang ở chế độ gương mượt. Bật <strong>AI Khung Xương</strong> ở góc trên nếu muốn chấm điểm.</span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {!cameraActive && !recordedUrl ? (
              <button
                onClick={handleStartCamera}
                className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs flex items-center justify-center gap-2 transition-all"
              >
                <Camera className="w-4 h-4" />
                <span>Bật Camera Thực Hành</span>
              </button>
            ) : recordedUrl ? (
              <>
                <button
                  onClick={handleDiscardRecording}
                  className="flex-1 py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs flex items-center justify-center gap-1.5 transition-all"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Xóa bản ghi & Tập tiếp</span>
                </button>
                <button
                  onClick={() => {
                    playClick();
                    handleDiscardRecording();
                    stopCamera();
                  }}
                  className="py-2.5 px-3 rounded-xl bg-red-100 dark:bg-red-950 text-red-600 dark:text-red-300 font-black text-xs flex items-center gap-1.5"
                >
                  <CameraOff className="w-4 h-4" />
                  <span>Tắt Camera</span>
                </button>
              </>
            ) : (
              <>
                {aiCoachEnabled && (
                  practicePhase === 'practicing' ? (
                    <button
                      onClick={finishPracticeSession}
                      className="flex-1 py-2.5 px-3 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:opacity-95 text-white font-black text-xs flex items-center justify-center gap-1.5 shadow-md transition-all"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Xong & Chấm điểm AI</span>
                    </button>
                  ) : (
                    <button
                      onClick={handleStartPractice}
                      disabled={practicePhase === 'countdown' || aiStatus === 'loading'}
                      className="flex-1 py-2.5 px-3 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:opacity-95 text-white font-black text-xs flex items-center justify-center gap-1.5 shadow-md transition-all disabled:opacity-60"
                    >
                      <Sparkles className="w-4 h-4" />
                      <span>
                        {practicePhase === 'result' ? 'Tập lại lượt mới' : 'Bắt đầu tập (3-2-1)'}
                      </span>
                    </button>
                  )
                )}

                {!isRecording ? (
                  <button
                    onClick={() => setShowRecordConfirm(true)}
                    className={`${aiCoachEnabled ? '' : 'flex-1'} py-2.5 px-3 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-black text-xs flex items-center justify-center gap-1.5 transition-all`}
                    title="Ghi hình tạm trên máy để tự xem lại"
                  >
                    <Video className="w-4 h-4" />
                    <span>{aiCoachEnabled ? 'Ghi hình' : 'Ghi hình để xem lại'}</span>
                  </button>
                ) : (
                  <button
                    onClick={handleStopRecording}
                    className="py-2.5 px-3 rounded-xl bg-red-600 hover:bg-red-700 text-white font-black text-xs flex items-center gap-1.5 transition-all"
                  >
                    <Square className="w-4 h-4 fill-current" />
                    <span>Dừng ghi</span>
                  </button>
                )}

                <button
                  onClick={() => {
                    playClick();
                    stopCamera();
                  }}
                  className="py-2.5 px-3 rounded-xl bg-red-100 dark:bg-red-950/80 hover:bg-red-200 dark:hover:bg-red-900 text-red-700 dark:text-red-300 font-black text-xs flex items-center gap-1 transition-all"
                  title="Tắt Camera"
                >
                  <CameraOff className="w-4 h-4" />
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* SCORE & 2-TIER AI COACH FEEDBACK CARD */}
      <AnimatePresence>
        {practicePhase === 'result' && scoreResult && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className="bg-white dark:bg-slate-800 rounded-3xl border-2 border-emerald-300 dark:border-emerald-700 p-5 md:p-6 shadow-lg space-y-5"
          >
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <div
                  className={`w-20 h-20 rounded-3xl flex flex-col items-center justify-center text-white font-black shadow-lg shrink-0 ${
                    scoreResult.overallScore > 75
                      ? 'bg-gradient-to-br from-emerald-500 to-teal-600'
                      : scoreResult.overallScore >= 50
                      ? 'bg-gradient-to-br from-amber-500 to-orange-500'
                      : 'bg-gradient-to-br from-sky-500 to-indigo-500'
                  }`}
                >
                  <span className="text-3xl leading-none">{scoreResult.overallScore}</span>
                  <span className="text-[10px] opacity-90">/ 100 điểm</span>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h4 className="font-black text-lg text-slate-800 dark:text-white flex items-center gap-1.5">
                      <Award className="w-5 h-5 text-amber-500" />
                      <span>Kết quả lượt tập: {activeSign?.signName || 'Ký hiệu'}</span>
                    </h4>
                    <span className="px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 text-xs font-bold inline-flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      Nhịp độ: {scoreResult.tempo?.label}
                    </span>
                  </div>
                  <p className="text-sm font-semibold text-slate-700 dark:text-slate-200 leading-relaxed">
                    {tier1Feedback?.summary}
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {[
                { label: 'Hình dáng & góc ngón tay (50%)', val: scoreResult.breakdown?.handShapeScore ?? 0, bar: 'bg-purple-500' },
                { label: 'Vị trí & quỹ đạo tay (35%)', val: scoreResult.breakdown?.trajectoryScore ?? 0, bar: 'bg-emerald-500' },
                { label: 'Biểu cảm khuôn mặt (15%)', val: scoreResult.breakdown?.expressionScore ?? 0, bar: 'bg-sky-500' },
              ].map((item) => (
                <div
                  key={item.label}
                  className="bg-slate-50 dark:bg-slate-900/50 rounded-2xl p-3 border border-slate-100 dark:border-slate-700 space-y-1.5"
                >
                  <div className="flex items-center justify-between text-xs font-bold text-slate-600 dark:text-slate-300">
                    <span>{item.label}</span>
                    <span className="font-black text-slate-800 dark:text-white">{item.val}%</span>
                  </div>
                  <div className="h-2 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden">
                    <div className={`h-full ${item.bar} rounded-full`} style={{ width: `${item.val}%` }} />
                  </div>
                </div>
              ))}
            </div>

            <div className="pt-1 space-y-3">
              {!geminiTip ? (
                <button
                  onClick={handleAskGeminiCoach}
                  disabled={askingGemini}
                  className="px-4 py-2.5 rounded-2xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:opacity-95 text-white font-black text-xs inline-flex items-center gap-2 shadow-sm disabled:opacity-60 transition-all"
                >
                  {askingGemini ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Sparkles className="w-4 h-4" />
                  )}
                  <span>
                    {askingGemini
                      ? 'AI Coach đang tổng hợp mẹo ghi nhớ...'
                      : '✨ Hỏi AI Coach mẹo ghi nhớ & sửa chi tiết'}
                  </span>
                </button>
              ) : (
                <div className="p-4 rounded-2xl bg-gradient-to-br from-purple-50 to-indigo-50 dark:from-purple-950/50 dark:to-indigo-950/50 border border-purple-200 dark:border-purple-800 space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-black text-purple-700 dark:text-purple-300">
                    <span className="flex items-center gap-1.5">
                      <Sparkles className="w-4 h-4" />
                      Lời khuyên từ AI Sign Coach
                    </span>
                    <span className="text-[10px] opacity-75">
                      {geminiTip.source === 'gemini' ? 'Gemini AI' : 'Gợi ý nhanh'}
                    </span>
                  </div>
                  <p className="text-sm font-semibold text-slate-700 dark:text-slate-200 leading-relaxed">
                    {geminiTip.text}
                  </p>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-slate-100 dark:border-slate-700">
                <button
                  onClick={handleStartPractice}
                  className="px-5 py-2.5 rounded-2xl border-2 border-slate-200 dark:border-slate-600 text-slate-700 dark:text-slate-200 font-black text-xs hover:bg-slate-50 dark:hover:bg-slate-700 flex items-center gap-1.5"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>Tập lại</span>
                </button>
                <button
                  onClick={handleCompleteOrNext}
                  className="px-6 py-2.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:opacity-95 text-white font-black text-xs flex items-center gap-1.5 shadow-md"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    {!singleSign && currentIndex + 1 < sentences.length
                      ? 'Hoàn thành & Qua câu tiếp theo'
                      : 'Hoàn thành bài học'}
                  </span>
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* BOTTOM AREA: Current Sentence, Signs List, Progress, Navigation */}
      <div className="bg-white dark:bg-slate-800 rounded-3xl border border-slate-200 dark:border-slate-700 p-5 md:p-6 shadow-sm space-y-4">
        {!singleSign && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-black uppercase tracking-wider text-purple-600 dark:text-purple-400">
              Câu {currentIndex + 1} / {sentences.length}
            </span>
            <div className="flex-1 max-w-xs h-2.5 bg-slate-100 dark:bg-slate-700 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-purple-500 to-emerald-500 rounded-full transition-all duration-300"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          </div>
        )}

        <AnimatePresence mode="wait">
          <motion.div
            key={currentSentence?.id || currentIndex}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.2 }}
            className="space-y-3"
          >
            <p className="text-lg md:text-2xl font-black text-slate-800 dark:text-white leading-snug">
              “{currentSentence?.sentenceText}”
            </p>

            {currentSigns.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
                  Ký hiệu trong câu:
                </span>
                {currentSigns.map((sv, idx) => (
                  <button
                    key={sv.signId || idx}
                    onClick={() => {
                      playClick();
                      setActiveSignIdx(idx);
                      resetPracticeState();
                    }}
                    className={`px-3 py-1 rounded-full text-xs font-black border transition-all ${
                      idx === activeSignIdx
                        ? 'bg-purple-100 dark:bg-purple-900/70 text-purple-800 dark:text-purple-200 border-purple-300 dark:border-purple-600'
                        : 'bg-slate-50 dark:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-600'
                    }`}
                  >
                    ✨ {sv.signName}
                  </button>
                ))}
              </div>
            )}
          </motion.div>
        </AnimatePresence>

        <div className="flex items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-700">
          {!singleSign ? (
            <button
              onClick={handlePrevSentence}
              disabled={currentIndex === 0}
              className="px-4 py-2.5 rounded-2xl border-2 border-slate-200 dark:border-slate-600 text-slate-700 dark:text-slate-200 font-black text-sm flex items-center gap-1.5 disabled:opacity-40 hover:bg-slate-50 dark:hover:bg-slate-700 transition-all"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>Câu trước</span>
            </button>
          ) : (
            <div />
          )}

          <button
            onClick={handleCompleteOrNext}
            className="px-6 py-2.5 rounded-2xl bg-gradient-to-r from-purple-600 to-emerald-600 hover:opacity-95 text-white font-black text-sm flex items-center gap-1.5 shadow-md transition-all"
          >
            <span>
              {!singleSign && currentIndex + 1 < sentences.length
                ? 'Câu tiếp theo'
                : 'Hoàn thành bài học'}
            </span>
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Explicit Recording Consent Confirmation Modal */}
      {showRecordConfirm && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-800 rounded-3xl p-6 max-w-md w-full border-2 border-slate-200 dark:border-slate-700 shadow-2xl space-y-4">
            <h4 className="font-black text-lg text-slate-800 dark:text-white flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-emerald-500" />
              <span>Xác nhận ghi hình tạm trên máy</span>
            </h4>
            <p className="text-sm font-semibold text-slate-600 dark:text-slate-300 leading-relaxed">
              Video quay lại chỉ được lưu tạm trong bộ nhớ trình duyệt của bạn để bạn tự xem lại và so sánh. Video sẽ <strong>không</strong> được tự động tải lên máy chủ hay chia sẻ ra ngoài.
            </p>
            <div className="flex gap-3 pt-1">
              <button
                onClick={() => setShowRecordConfirm(false)}
                className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-600 text-slate-600 dark:text-slate-300 font-bold text-sm"
              >
                Hủy
              </button>
              <button
                onClick={handleStartRecordingConfirmed}
                className="flex-1 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-black text-sm"
              >
                Bắt đầu ghi
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Expanded Sample Video Modal */}
      {isSampleExpanded && activeSign?.videoUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setIsSampleExpanded(false)}
        >
          <div
            className="bg-white dark:bg-slate-800 rounded-3xl max-w-3xl w-full overflow-hidden border border-slate-200 dark:border-slate-700 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
              <h4 className="font-black text-slate-800 dark:text-white">
                Video mẫu: {activeSign.signName}
              </h4>
              <button
                onClick={() => setIsSampleExpanded(false)}
                className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300"
              >
                <Minimize2 className="w-4 h-4" />
              </button>
            </div>
            <div className="bg-black">
              <video
                src={activeSign.videoUrl}
                controls
                autoPlay
                loop
                playsInline
                className="w-full max-h-[70vh] object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SignMirrorView;
