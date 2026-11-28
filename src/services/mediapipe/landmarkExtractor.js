/**
 * MediaPipe Landmark Extractor, Body-Frame Normalizer & Video Batch Scanner
 *
 * Responsibilities:
 *  1. Normalize Hands, Pose, and Face landmarks into a body-centric coordinate system:
 *     - Origin (0, 0, 0) = midpoint between Left Shoulder (11) and Right Shoulder (12)
 *     - Unit length (1.0) = Euclidean distance between the two shoulders
 *  2. Extract 5-finger flexion/curl angles (in degrees) & 3D palm orientation normals.
 *  3. Extract facial expression cues (mouthOpen, smile, browRaise, headTiltDeg).
 *  4. Drop noisy detections (confidence < 0.65) and smooth trajectories via linear interpolation.
 *  5. Run client-side on Admin video Files OR existing remote video URLs (single or batch).
 */

import { getMediaPipeLandmarkers } from './visionLoader.js';

export const MIN_CONFIDENCE_THRESHOLD = 0.65;
export const DEFAULT_EXTRACTION_FPS = 10;
export const MAX_EXTRACTION_FRAMES = 140;

const FINGER_CHAINS = [
  [1, 2, 3, 4],     // 0: Thumb (Ngón cái)
  [5, 6, 7, 8],     // 1: Index (Ngón trỏ)
  [9, 10, 11, 12],  // 2: Middle (Ngón giữa)
  [13, 14, 15, 16], // 3: Ring (Ngón áp út)
  [17, 18, 19, 20], // 4: Pinky (Ngón út)
];

function round4(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function sub3(a, b) {
  return {
    x: (a?.x || 0) - (b?.x || 0),
    y: (a?.y || 0) - (b?.y || 0),
    z: (a?.z || 0) - (b?.z || 0),
  };
}

function dot3(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function mag3(v) {
  return Math.hypot(v.x, v.y, v.z);
}

function normalize3(v) {
  const m = mag3(v);
  if (m < 1e-6) return { x: 0, y: 0, z: 0 };
  return { x: v.x / m, y: v.y / m, z: v.z / m };
}

function cross3(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

/**
 * Angle in degrees [0..180] between two 3D vectors v1 and v2.
 * Returns 0 when straight (parallel same direction), ~90 when bent 90 deg, ~180 when folded back.
 */
function bendAngleDeg(v1, v2) {
  const m1 = mag3(v1);
  const m2 = mag3(v2);
  if (m1 < 1e-6 || m2 < 1e-6) return 0;
  const cos = Math.max(-1, Math.min(1, dot3(v1, v2) / (m1 * m2)));
  return (Math.acos(cos) * 180) / Math.PI;
}

/**
 * Compute flexion/curl angle (0 deg = straight, ~150+ deg = fully curled) for each of the 5 fingers.
 * @param {Array<{x:number, y:number, z:number}>} landmarks21
 * @returns {number[]} [thumb, index, middle, ring, pinky] in degrees
 */
export function computeFingerAngles(landmarks21) {
  if (!Array.isArray(landmarks21) || landmarks21.length < 21) {
    return [0, 0, 0, 0, 0];
  }
  const wrist = landmarks21[0];

  return FINGER_CHAINS.map((chain, idx) => {
    const [a, b, c, d] = chain;
    if (idx === 0) {
      // Thumb: measure angle between palm-base->MCP and MCP->TIP, plus IP bend
      const vBase = sub3(landmarks21[b], wrist);
      const vProx = sub3(landmarks21[c], landmarks21[b]);
      const vDist = sub3(landmarks21[d], landmarks21[c]);
      const bend1 = bendAngleDeg(vBase, vProx);
      const bend2 = bendAngleDeg(vProx, vDist);
      return round1(Math.min(180, bend1 * 0.65 + bend2 * 0.85));
    }
    // Index..Pinky: combine PIP bend (a->b vs b->c) and DIP bend (b->c vs c->d)
    const vMcp = sub3(landmarks21[a], wrist);
    const vProx = sub3(landmarks21[b], landmarks21[a]);
    const vMid = sub3(landmarks21[c], landmarks21[b]);
    const vDist = sub3(landmarks21[d], landmarks21[c]);

    const mcpBend = bendAngleDeg(vMcp, vProx);
    const pipBend = bendAngleDeg(vProx, vMid);
    const dipBend = bendAngleDeg(vMid, vDist);
    // Weighted curl metric in [0..180]
    return round1(Math.min(180, mcpBend * 0.35 + pipBend * 0.55 + dipBend * 0.45));
  });
}

/**
 * Compute palm orientation normal and upward finger direction from 21 hand landmarks.
 */
export function computePalmOrientation(landmarks21) {
  if (!Array.isArray(landmarks21) || landmarks21.length < 21) {
    return { normal: [0, 0, 0], dir: [0, -1, 0] };
  }
  const wrist = landmarks21[0];
  const indexMcp = landmarks21[5];
  const middleMcp = landmarks21[9];
  const pinkyMcp = landmarks21[17];

  const v1 = sub3(indexMcp, wrist);
  const v2 = sub3(pinkyMcp, wrist);
  const normal = normalize3(cross3(v1, v2));
  const dir = normalize3(sub3(middleMcp, wrist));

  return {
    normal: [round4(normal.x), round4(normal.y), round4(normal.z)],
    dir: [round4(dir.x), round4(dir.y), round4(dir.z)],
  };
}

/**
 * Extract compact body reference frame from PoseLandmarker result.
 * Requires shoulders (11 & 12) with visibility >= MIN_CONFIDENCE_THRESHOLD (or fallback if enabled).
 */
function extractBodyReference(poseResult) {
  const poseLms = poseResult?.landmarks?.[0];
  if (!poseLms || poseLms.length < 17) return null;

  const leftShoulder = poseLms[11];
  const rightShoulder = poseLms[12];
  const lVis = leftShoulder?.visibility ?? 1;
  const rVis = rightShoulder?.visibility ?? 1;

  if (lVis < MIN_CONFIDENCE_THRESHOLD || rVis < MIN_CONFIDENCE_THRESHOLD) {
    return null;
  }

  const origin = {
    x: (leftShoulder.x + rightShoulder.x) / 2,
    y: (leftShoulder.y + rightShoulder.y) / 2,
    z: ((leftShoulder.z || 0) + (rightShoulder.z || 0)) / 2,
  };

  const shoulderWidth = Math.max(
    0.08,
    Math.hypot(leftShoulder.x - rightShoulder.x, leftShoulder.y - rightShoulder.y)
  );

  const normPt = (p) => {
    if (!p || (p.visibility ?? 1) < MIN_CONFIDENCE_THRESHOLD) return null;
    return [
      round4((p.x - origin.x) / shoulderWidth),
      round4((p.y - origin.y) / shoulderWidth),
      round4(((p.z || 0) - origin.z) / shoulderWidth),
    ];
  };

  const nose = normPt(poseLms[0]);
  // Approximate chin & chest in shoulder-normalized coordinates
  const chin = nose ? [nose[0], round4(nose[1] + 0.16), nose[2]] : [0, -0.45, 0];
  const chest = [0, 0.35, 0];

  return {
    origin,
    shoulderWidth: round4(shoulderWidth),
    pose: {
      shoulderWidth: round4(shoulderWidth),
      leftShoulder: normPt(leftShoulder),
      rightShoulder: normPt(rightShoulder),
      leftElbow: normPt(poseLms[13]),
      rightElbow: normPt(poseLms[14]),
      leftWrist: normPt(poseLms[15]),
      rightWrist: normPt(poseLms[16]),
      nose,
      chin,
      chest,
    },
    rawLeftWrist: poseLms[15],
    rawRightWrist: poseLms[16],
  };
}

/**
 * Extract compact facial expression metrics from FaceLandmarker result.
 */
function extractFaceFeatures(faceResult) {
  const faceLms = faceResult?.faceLandmarks?.[0];
  if (!faceLms || faceLms.length < 300) return null;

  // Blendshapes (preferred when available)
  const categories = faceResult?.faceBlendshapes?.[0]?.categories || [];
  const bsMap = {};
  for (const c of categories) {
    bsMap[c.categoryName] = c.score;
  }

  let mouthOpen = bsMap.jawOpen;
  if (typeof mouthOpen !== 'number') {
    // Fallback geometric mouth ratio (landmarks 13 upper lip, 14 lower lip, 61 & 291 corners)
    const lipGap = Math.hypot(faceLms[13].x - faceLms[14].x, faceLms[13].y - faceLms[14].y);
    const mouthW = Math.max(0.01, Math.hypot(faceLms[61].x - faceLms[291].x, faceLms[61].y - faceLms[291].y));
    mouthOpen = Math.min(1, lipGap / (mouthW * 0.65));
  }

  const smile =
    typeof bsMap.mouthSmileLeft === 'number' && typeof bsMap.mouthSmileRight === 'number'
      ? (bsMap.mouthSmileLeft + bsMap.mouthSmileRight) / 2
      : 0;

  const browRaise =
    typeof bsMap.browInnerUp === 'number'
      ? bsMap.browInnerUp
      : 0;

  // Head tilt angle from eye corners (33 outer left eye, 263 outer right eye)
  const eyeLeft = faceLms[33];
  const eyeRight = faceLms[263];
  const headTiltDeg =
    eyeLeft && eyeRight
      ? round1((Math.atan2(eyeRight.y - eyeLeft.y, eyeRight.x - eyeLeft.x) * 180) / Math.PI)
      : 0;

  return {
    mouthOpen: round4(mouthOpen),
    smile: round4(smile),
    browRaise: round4(browRaise),
    headTiltDeg,
  };
}

/**
 * Normalize raw MediaPipe detections for a single frame into our body-centric schema.
 * Drops detections whose confidence < MIN_CONFIDENCE_THRESHOLD (0.65).
 *
 * @param {object} detections - { handResult, poseResult, faceResult, timestampSec, lastValidOrigin }
 * @returns {{ frame: object | null, bodyOrigin: object | null }}
 */
export function normalizeDetectionsToFrame({
  handResult,
  poseResult,
  faceResult,
  timestampSec = 0,
  lastValidOrigin = null,
}) {
  const bodyRef = extractBodyReference(poseResult);

  // Use current body origin, or fallback to last valid origin if shoulders momentarily occluded
  const origin = bodyRef?.origin || lastValidOrigin?.origin || null;
  const shoulderWidth = bodyRef?.shoulderWidth || lastValidOrigin?.shoulderWidth || null;

  if (!origin || !shoulderWidth) {
    return { frame: null, bodyOrigin: lastValidOrigin };
  }

  const hands = { left: null, right: null };
  const rawHands = handResult?.landmarks || [];
  const rawHandedness = handResult?.handedness || [];

  const assigned = [];
  for (let i = 0; i < rawHands.length; i++) {
    const lm21 = rawHands[i];
    const hInfo = rawHandedness[i]?.[0];
    const handednessScore = hInfo?.score ?? 1;
    if (!lm21 || lm21.length < 21) {
      continue;
    }

    // Determine anatomical side using nearest Pose wrist when reliable, else MediaPipe handedness
    let side = (hInfo?.categoryName || '').toLowerCase() === 'left' ? 'left' : 'right';
    const wrist = lm21[0];
    let matchedPoseWristVis = 0;
    if (bodyRef?.rawLeftWrist && bodyRef?.rawRightWrist) {
      const distL = Math.hypot(wrist.x - bodyRef.rawLeftWrist.x, wrist.y - bodyRef.rawLeftWrist.y);
      const distR = Math.hypot(wrist.x - bodyRef.rawRightWrist.x, wrist.y - bodyRef.rawRightWrist.y);
      if (Math.min(distL, distR) < 0.24) {
        side = distL <= distR ? 'left' : 'right';
        matchedPoseWristVis =
          side === 'left'
            ? (bodyRef.rawLeftWrist.visibility ?? 0.8)
            : (bodyRef.rawRightWrist.visibility ?? 0.8);
      }
    }

    // Drop noisy hand detections (< 0.65), while allowing side-view hands near face/ear if Pose wrist confirms (>= 0.65)
    const effectiveConfidence = Math.max(handednessScore, matchedPoseWristVis);
    if (effectiveConfidence < MIN_CONFIDENCE_THRESHOLD) {
      continue;
    }

    // Store as flat 63-number array [x0,y0,z0, x1,y1,z1, ...] — Firestore forbids nested arrays!
    const flatPts = [];
    for (let k = 0; k < 21; k++) {
      const p = lm21[k];
      flatPts.push(
        round4((p.x - origin.x) / shoulderWidth),
        round4((p.y - origin.y) / shoulderWidth),
        round4(((p.z || 0) - origin.z) / shoulderWidth)
      );
    }

    const angles = computeFingerAngles(lm21);
    const palm = computePalmOrientation(lm21);

    assigned.push({
      side,
      confidence: round4(effectiveConfidence),
      data: {
        confidence: round4(effectiveConfidence),
        wrist: [flatPts[0], flatPts[1], flatPts[2]],
        angles,
        palmNormal: palm.normal,
        handDir: palm.dir,
        pts: flatPts,
      },
    });
  }

  for (const item of assigned) {
    if (!hands[item.side]) {
      hands[item.side] = item.data;
    } else {
      // If collision, put second hand on the remaining slot
      const other = item.side === 'left' ? 'right' : 'left';
      if (!hands[other]) hands[other] = item.data;
    }
  }

  const face = extractFaceFeatures(faceResult);

  // If neither hand nor pose is reliable, skip frame as noise
  if (!hands.left && !hands.right && !bodyRef) {
    return { frame: null, bodyOrigin: bodyRef || lastValidOrigin };
  }

  const frame = {
    t: Math.round(timestampSec * 1000) / 1000,
    pose: bodyRef?.pose || {
      shoulderWidth,
      leftShoulder: null,
      rightShoulder: null,
      leftElbow: null,
      rightElbow: null,
      leftWrist: hands.left ? hands.left.wrist : null,
      rightWrist: hands.right ? hands.right.wrist : null,
      nose: null,
      chin: [0, -0.45, 0],
      chest: [0, 0.35, 0],
    },
    hands,
    face,
  };

  return {
    frame,
    bodyOrigin: bodyRef ? { origin: bodyRef.origin, shoulderWidth: bodyRef.shoulderWidth } : lastValidOrigin,
  };
}

function lerp(a, b, alpha) {
  return a + (b - a) * alpha;
}

function lerpVec(va, vb, alpha) {
  if (!va || !vb) return va || vb || null;
  return va.map((val, i) => round4(lerp(val, vb[i], alpha)));
}

function flattenHandPts(pts) {
  if (!Array.isArray(pts)) return [];
  if (pts.length > 0 && Array.isArray(pts[0])) {
    const flat = [];
    for (const pt of pts) {
      flat.push(round4(pt?.[0] || 0), round4(pt?.[1] || 0), round4(pt?.[2] || 0));
    }
    return flat;
  }
  return pts.map((v) => round4(v || 0));
}

function lerpHand(ha, hb, alpha) {
  if (!ha || !hb) return null;
  const ptsA = flattenHandPts(ha.pts);
  const ptsB = flattenHandPts(hb.pts);
  return {
    confidence: round4(lerp(ha.confidence, hb.confidence, alpha)),
    wrist: lerpVec(ha.wrist, hb.wrist, alpha),
    angles: ha.angles.map((a, i) => round1(lerp(a, hb.angles[i], alpha))),
    palmNormal: lerpVec(ha.palmNormal, hb.palmNormal, alpha),
    handDir: lerpVec(ha.handDir, hb.handDir, alpha),
    pts: lerpVec(ptsA, ptsB, alpha),
  };
}

/**
 * Ensure `landmarks_data` contains ZERO nested arrays so Firestore `setDoc`/`updateDoc` never throws.
 */
export function flattenLandmarksData(landmarksData) {
  if (!landmarksData || !Array.isArray(landmarksData.frames)) return landmarksData;
  return {
    ...landmarksData,
    frames: landmarksData.frames.map((f) => ({
      ...f,
      hands: {
        left: f.hands?.left
          ? { ...f.hands.left, pts: flattenHandPts(f.hands.left.pts) }
          : null,
        right: f.hands?.right
          ? { ...f.hands.right, pts: flattenHandPts(f.hands.right.pts) }
          : null,
      },
    })),
  };
}

/**
 * Filter missing gaps via linear interpolation (up to maxGapFrames) and apply
 * a light 3-point temporal smoothing kernel [0.25, 0.5, 0.25] for smooth kinematics.
 */
export function interpolateAndSmoothFrames(rawFrames, maxGapFrames = 5) {
  if (!Array.isArray(rawFrames) || rawFrames.length === 0) return [];

  // Deep clone minimal mutable structure
  const frames = rawFrames.map((f) => ({
    ...f,
    pose: f.pose ? { ...f.pose } : null,
    hands: {
      left: f.hands?.left ? { ...f.hands.left } : null,
      right: f.hands?.right ? { ...f.hands.right } : null,
    },
    face: f.face ? { ...f.face } : null,
  }));

  // 1. Linear interpolation across short hand gaps
  for (const side of ['left', 'right']) {
    let i = 0;
    while (i < frames.length) {
      if (frames[i].hands[side]) {
        i++;
        continue;
      }
      const gapStart = i;
      while (i < frames.length && !frames[i].hands[side]) i++;
      const gapEnd = i;
      const gapLen = gapEnd - gapStart;

      if (gapStart > 0 && gapEnd < frames.length && gapLen <= maxGapFrames) {
        const prevHand = frames[gapStart - 1].hands[side];
        const nextHand = frames[gapEnd].hands[side];
        for (let k = gapStart; k < gapEnd; k++) {
          const alpha = (k - gapStart + 1) / (gapLen + 1);
          frames[k].hands[side] = lerpHand(prevHand, nextHand, alpha);
        }
      }
    }
  }

  // 2. Linear interpolation for wrists & nose in pose
  for (const field of ['leftWrist', 'rightWrist', 'nose']) {
    let i = 0;
    while (i < frames.length) {
      if (frames[i].pose?.[field]) {
        i++;
        continue;
      }
      const gapStart = i;
      while (i < frames.length && !frames[i].pose?.[field]) i++;
      const gapEnd = i;
      const gapLen = gapEnd - gapStart;
      if (gapStart > 0 && gapEnd < frames.length && gapLen <= maxGapFrames) {
        const prevV = frames[gapStart - 1].pose[field];
        const nextV = frames[gapEnd].pose[field];
        for (let k = gapStart; k < gapEnd; k++) {
          const alpha = (k - gapStart + 1) / (gapLen + 1);
          frames[k].pose[field] = lerpVec(prevV, nextV, alpha);
        }
      }
    }
  }

  // 3. Temporal smoothing [0.25, 0.5, 0.25] on hand angles & wrists
  if (frames.length < 3) return frames;

  return frames.map((cur, idx) => {
    if (idx === 0 || idx === frames.length - 1) return cur;
    const prev = frames[idx - 1];
    const next = frames[idx + 1];

    const smoothedHands = { left: cur.hands.left, right: cur.hands.right };
    for (const side of ['left', 'right']) {
      const hPrev = prev.hands[side];
      const hCur = cur.hands[side];
      const hNext = next.hands[side];
      if (hPrev && hCur && hNext) {
        smoothedHands[side] = {
          ...hCur,
          wrist: hCur.wrist.map((v, j) => round4(0.25 * hPrev.wrist[j] + 0.5 * v + 0.25 * hNext.wrist[j])),
          angles: hCur.angles.map((a, j) => round1(0.25 * hPrev.angles[j] + 0.5 * a + 0.25 * hNext.angles[j])),
        };
      }
    }

    return {
      ...cur,
      hands: smoothedHands,
    };
  });
}

/**
 * Load a video source (File, Blob, or remote URL) into an HTMLVideoElement ready for frame seeking.
 * Automatically tries CORS fetch -> Blob URL fallback for remote URLs (e.g. Cloudinary) so canvas pixels are readable.
 */
async function loadVideoElementForExtraction(source) {
  let objectUrl = null;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  const loadSrc = (srcUrl, useCors) =>
    new Promise((resolve, reject) => {
      if (useCors) video.crossOrigin = 'anonymous';
      else video.removeAttribute('crossorigin');

      const onReady = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error('Không thể đọc dữ liệu video để phân tích khung xương.'));
      };
      const cleanup = () => {
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('error', onErr);
      };

      video.addEventListener('loadeddata', onReady);
      video.addEventListener('error', onErr);
      video.src = srcUrl;
      video.load();
    });

  if (source instanceof Blob) {
    objectUrl = URL.createObjectURL(source);
    await loadSrc(objectUrl, false);
  } else if (typeof source === 'string' && source.trim()) {
    // Prefer fresh CORS fetch -> Blob URL so Chrome's non-CORS video cache never blocks canvas pixel reads
    let fetchedBlob = null;
    try {
      const resp = await fetch(source, { mode: 'cors', cache: 'no-store' });
      if (resp.ok) fetchedBlob = await resp.blob();
    } catch {
      try {
        const sep = source.includes('?') ? '&' : '?';
        const resp2 = await fetch(`${source}${sep}_mp_cors=${Date.now()}`, { mode: 'cors', cache: 'no-store' });
        if (resp2.ok) fetchedBlob = await resp2.blob();
      } catch {
        // Fall through to direct CORS video load
      }
    }

    if (fetchedBlob) {
      objectUrl = URL.createObjectURL(fetchedBlob);
      await loadSrc(objectUrl, false);
    } else {
      await loadSrc(source, true);
    }
  } else {
    throw new Error('Nguồn video không hợp lệ.');
  }

  return {
    video,
    dispose: () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    },
  };
}

function seekVideoTo(video, timeSec) {
  return new Promise((resolve) => {
    const target = Math.min(Math.max(0, timeSec), Math.max(0, (video.duration || 0) - 0.02));
    if (Math.abs(video.currentTime - target) < 0.01) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', done);
      resolve();
    };
    const timer = setTimeout(done, 1500);
    video.addEventListener('seeked', done);
    video.currentTime = target;
  });
}

/**
 * Extract normalized MediaPipe `landmarks_data` from a video File/Blob or remote URL in the browser.
 *
 * @param {File | Blob | string} source
 * @param {object} options
 * @param {(progress: { percent: number, stage: string, frame?: number, totalFrames?: number }) => void} [options.onProgress]
 * @param {number} [options.fps=10]
 * @returns {Promise<object>} Compact landmarks_data JSON object ready for Firestore & DTW scoring
 */
export async function extractLandmarksFromVideo(source, options = {}) {
  const { onProgress = () => {}, fps = DEFAULT_EXTRACTION_FPS } = options;

  onProgress({ percent: 5, stage: 'Đang tải mô hình MediaPipe (Hands, Pose, Face)...' });
  const { handLandmarker, poseLandmarker, faceLandmarker } = await getMediaPipeLandmarkers('IMAGE');

  onProgress({ percent: 15, stage: 'Đang mở video để đọc khung hình...' });
  const { video, dispose } = await loadVideoElementForExtraction(source);

  try {
    const duration = Number(video.duration) || 0;
    if (!duration || !Number.isFinite(duration)) {
      throw new Error('Không xác định được thời lượng video.');
    }

    const totalFrames = Math.min(MAX_EXTRACTION_FRAMES, Math.max(4, Math.ceil(duration * fps)));
    const stepSec = duration / totalFrames;

    // Downscale processing canvas to max 480px width for fast, accurate client-side extraction
    const srcW = video.videoWidth || 640;
    const srcH = video.videoHeight || 360;
    const scale = Math.min(1, 480 / Math.max(srcW, srcH));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(160, Math.round(srcW * scale));
    canvas.height = Math.max(120, Math.round(srcH * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const rawFrames = [];
    let lastValidOrigin = null;

    for (let i = 0; i < totalFrames; i++) {
      const t = i * stepSec;
      await seekVideoTo(video, t);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const handResult = handLandmarker.detect(canvas);
      const poseResult = poseLandmarker.detect(canvas);
      const faceResult = faceLandmarker.detect(canvas);

      const { frame, bodyOrigin } = normalizeDetectionsToFrame({
        handResult,
        poseResult,
        faceResult,
        timestampSec: t,
        lastValidOrigin,
      });

      if (bodyOrigin) lastValidOrigin = bodyOrigin;
      if (frame) {
        rawFrames.push(frame);
      }

      const pct = 18 + Math.round(((i + 1) / totalFrames) * 75);
      onProgress({
        percent: pct,
        stage: `Đang trích xuất khung xương (${i + 1}/${totalFrames})...`,
        frame: i + 1,
        totalFrames,
      });

      // Yield to browser UI thread every 4 frames so Admin UI stays responsive
      if (i % 4 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    onProgress({ percent: 95, stage: 'Đang lọc nhiễu và làm mượt chuyển động...' });
    const frames = interpolateAndSmoothFrames(rawFrames);

    if (frames.length === 0) {
      throw new Error('Không phát hiện được cơ thể hoặc bàn tay rõ nét trong video (confidence < 0.65).');
    }

    // Detect if sign video meaningfully involves facial cues (mouth movement or brow raise)
    const faceFrames = frames.filter((f) => f.face);
    const maxMouth = faceFrames.reduce((m, f) => Math.max(m, f.face.mouthOpen || 0), 0);
    const maxSmile = faceFrames.reduce((m, f) => Math.max(m, f.face.smile || 0), 0);
    const hasExpressiveFace = faceFrames.length > 0 && (maxMouth > 0.22 || maxSmile > 0.35);

    const landmarksData = {
      version: 1,
      fps: Math.round((totalFrames / duration) * 10) / 10,
      durationSec: Math.round(duration * 100) / 100,
      frameCount: frames.length,
      minConfidence: MIN_CONFIDENCE_THRESHOLD,
      hasExpressiveFace,
      extractedAt: new Date().toISOString(),
      frames,
    };

    onProgress({ percent: 100, stage: 'Trích xuất dữ liệu AI hoàn tất!' });
    return landmarksData;
  } finally {
    dispose();
  }
}

/**
 * Batch extract AI landmarks for existing sample videos that do not yet have `landmarks_data`
 * (or when forceRescan = true).
 *
 * @param {Array<{ id: string, name?: string, videoUrl: string, landmarks_data?: object }>} items
 * @param {object} handlers
 * @param {(item: object, landmarksData: object) => Promise<void>} handlers.onItemExtracted
 * @param {(status: { currentIndex: number, total: number, currentName: string, percent: number, stage: string }) => void} [handlers.onProgress]
 * @param {boolean} [handlers.forceRescan=false]
 */
export async function batchExtractLandmarksForVideos(items = [], handlers = {}) {
  const {
    onItemExtracted,
    onProgress = () => {},
    forceRescan = false,
  } = handlers;

  const targets = items.filter(
    (item) => item?.videoUrl && (forceRescan || !item?.landmarks_data?.frames?.length)
  );

  const summary = { total: targets.length, succeeded: 0, failed: [] };

  for (let idx = 0; idx < targets.length; idx++) {
    const item = targets[idx];
    const label = item.name || item.signName || item.title || item.id;
    try {
      const landmarksData = await extractLandmarksFromVideo(item.videoUrl, {
        onProgress: ({ percent, stage }) => {
          onProgress({
            currentIndex: idx + 1,
            total: targets.length,
            currentName: label,
            percent,
            stage,
          });
        },
      });
      if (onItemExtracted) {
        await onItemExtracted(item, landmarksData);
      }
      summary.succeeded += 1;
    } catch (err) {
      summary.failed.push({ id: item.id, name: label, error: err?.message || 'Lỗi trích xuất' });
    }
  }

  return summary;
}
