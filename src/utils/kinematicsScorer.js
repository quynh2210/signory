/**
 * High-Precision Kinematics Scorer & DTW Sequence Aligner (Scale 1 - 100)
 *
 * Weights:
 *  - Hand shape, 5-finger curl states & palm-normalized geometry ratios: 50%
 *  - Hand position, body-zone trajectory & movement dynamics: 35%
 *  - Facial expression & head tilt: 15%
 *
 * Calibration & Anti-False-Positive Design:
 *  - No artificial high floor on handshape/trajectory: wrong poses score 10-38, partial 45-70, accurate 82-98.
 *  - Scale-invariant 9D finger-tip & pinch geometry signature distinguishes open palm, Y-hand, single index, cupped hand, fist.
 *  - Motion energy & direction check prevents holding a static hand from scoring high on dynamic signs.
 *  - Supports both anatomical hand matching and horizontally-mirrored selfie imitation.
 */

const FINGER_NAMES_VI = ['ngón cái', 'ngón trỏ', 'ngón giữa', 'ngón áp út', 'ngón út'];

const FINGER_LANDMARK_GROUPS = [
  [1, 2, 3, 4],     // Thumb
  [5, 6, 7, 8],     // Index
  [9, 10, 11, 12],  // Middle
  [13, 14, 15, 16], // Ring
  [17, 18, 19, 20], // Pinky
];

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] || 0;
    const vb = b[i] || 0;
    dot += va * vb;
    magA += va * va;
    magB += vb * vb;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  if (denom < 1e-6) return 0;
  return clamp(dot / denom, -1, 1);
}

/**
 * Extract 21 (x, y, z) points from either flat 63-number array or nested [[x,y,z], ...].
 */
function getHandPoints(hand) {
  const pts = hand?.pts;
  if (!Array.isArray(pts)) return null;
  if (pts.length >= 63 && typeof pts[0] === 'number') {
    const out = [];
    for (let i = 0; i < 21; i++) {
      const b = i * 3;
      out.push([pts[b] || 0, pts[b + 1] || 0, pts[b + 2] || 0]);
    }
    return out;
  }
  if (pts.length >= 21 && Array.isArray(pts[0])) {
    return pts;
  }
  return null;
}

function dist2D(a, b) {
  return Math.hypot((a?.[0] || 0) - (b?.[0] || 0), (a?.[1] || 0) - (b?.[1] || 0));
}

/**
 * Flatten relative hand skeleton vectors (pt[i] - wrist) into a 60D vector.
 * Weights 2D (x, y) strongly over monocular depth (z * 0.3).
 */
function flattenRelativeHandShape(hand) {
  const pts = getHandPoints(hand);
  if (!pts) return null;
  const wrist = pts[0];
  const vec = [];
  for (let i = 1; i < 21; i++) {
    vec.push(
      (pts[i][0] || 0) - (wrist[0] || 0),
      (pts[i][1] || 0) - (wrist[1] || 0),
      ((pts[i][2] || 0) - (wrist[2] || 0)) * 0.3
    );
  }
  return vec;
}

/**
 * Compute scale-invariant 9D hand geometry signature normalized by palm size (wrist -> middle MCP).
 * Captures: 5 fingertip-to-wrist extensions + 4 adjacent fingertip spread/pinch ratios.
 */
function computeHandGeometrySignature(hand) {
  const pts = getHandPoints(hand);
  if (!pts) return null;
  const palmScale = Math.max(0.04, dist2D(pts[0], pts[9]));
  return [
    dist2D(pts[0], pts[4]) / palmScale,  // Thumb reach
    dist2D(pts[0], pts[8]) / palmScale,  // Index reach
    dist2D(pts[0], pts[12]) / palmScale, // Middle reach
    dist2D(pts[0], pts[16]) / palmScale, // Ring reach
    dist2D(pts[0], pts[20]) / palmScale, // Pinky reach
    dist2D(pts[4], pts[8]) / palmScale,  // Thumb-Index pinch/gap
    dist2D(pts[8], pts[12]) / palmScale, // Index-Middle spread
    dist2D(pts[12], pts[16]) / palmScale,// Middle-Ring spread
    dist2D(pts[16], pts[20]) / palmScale,// Ring-Pinky spread
  ];
}

function classifyFingerCurlState(angleDeg) {
  if (angleDeg < 52) return 0; // extended
  if (angleDeg < 96) return 1; // half-bent / cupped
  return 2;                    // curled
}

function mirrorHandObject(hand) {
  if (!hand) return null;
  const pts = hand.pts;
  let mirroredPts = pts;
  if (Array.isArray(pts)) {
    if (pts.length >= 63 && typeof pts[0] === 'number') {
      mirroredPts = pts.map((v, idx) => (idx % 3 === 0 ? -v : v));
    } else if (pts.length >= 21 && Array.isArray(pts[0])) {
      mirroredPts = pts.map((p) => [-p[0], p[1], p[2]]);
    }
  }
  return {
    ...hand,
    wrist: hand.wrist ? [-hand.wrist[0], hand.wrist[1], hand.wrist[2]] : null,
    palmNormal: hand.palmNormal ? [-hand.palmNormal[0], hand.palmNormal[1], hand.palmNormal[2]] : null,
    handDir: hand.handDir ? [-hand.handDir[0], hand.handDir[1], hand.handDir[2]] : null,
    pts: mirroredPts,
  };
}

function mirrorFramesHorizontally(frames) {
  return frames.map((f) => ({
    ...f,
    pose: f.pose
      ? {
          ...f.pose,
          leftWrist: f.pose.rightWrist ? [-f.pose.rightWrist[0], f.pose.rightWrist[1], f.pose.rightWrist[2]] : null,
          rightWrist: f.pose.leftWrist ? [-f.pose.leftWrist[0], f.pose.leftWrist[1], f.pose.leftWrist[2]] : null,
        }
      : null,
    hands: {
      left: mirrorHandObject(f.hands?.right),
      right: mirrorHandObject(f.hands?.left),
    },
  }));
}

/**
 * Compare single-side handshape with sharp discrimination against wrong finger postures.
 */
function compareHandShape(userHand, refHand) {
  if (!refHand && !userHand) return null;
  if (refHand && !userHand) {
    return {
      score: 5,
      angleDiffs: [0, 0, 0, 0, 0],
      palmCos: 0,
      missingUserHand: true,
    };
  }
  if (!refHand && userHand) {
    // Mild penalty only if user raises an unused extra hand prominently
    return { score: 78, angleDiffs: [0, 0, 0, 0, 0], palmCos: 1, extraUserHand: true };
  }

  // 1. Cosine similarity of 60D relative hand vectors (steep curve, zero high floor)
  const uVec = flattenRelativeHandShape(userHand);
  const rVec = flattenRelativeHandShape(refHand);
  const shapeCos = uVec && rVec ? cosineSimilarity(uVec, rVec) : 0.4;
  const shapeNorm = clamp((shapeCos - 0.25) / 0.67, 0, 1);
  const shapeCosScore = Math.pow(shapeNorm, 1.35) * 100;

  // 2. Palm-normalized 9D fingertip & pinch geometry comparison
  const uGeom = computeHandGeometrySignature(userHand);
  const rGeom = computeHandGeometrySignature(refHand);
  let geomScore = 50;
  if (uGeom && rGeom) {
    const meanRatioErr =
      uGeom.reduce((sum, val, idx) => sum + Math.abs(val - rGeom[idx]), 0) / uGeom.length;
    // <= 0.14 ratio error is very accurate (~95+), >= 0.65 drops sharply (< 20)
    const effErr = Math.max(0, meanRatioErr - 0.12);
    geomScore = clamp(100 - effErr * 155, 0, 100);
  }

  // 3. Per-finger curl angle deviation + discrete curl-state mismatch penalty
  const angleDiffs = [0, 1, 2, 3, 4].map((idx) => {
    const ua = userHand.angles?.[idx] ?? 0;
    const ra = refHand.angles?.[idx] ?? 0;
    return ua - ra;
  });

  let stateConflicts = 0;
  for (let i = 0; i < 5; i++) {
    const uState = classifyFingerCurlState(userHand.angles?.[i] ?? 0);
    const rState = classifyFingerCurlState(refHand.angles?.[i] ?? 0);
    if (Math.abs(uState - rState) >= 2) {
      stateConflicts += 1; // Full extended vs full curled conflict
    }
  }

  const effectiveAbsDeg =
    angleDiffs.reduce((sum, d) => sum + Math.max(0, Math.abs(d) - 13), 0) / angleDiffs.length;
  const angleScore = clamp(100 - effectiveAbsDeg * 1.45 - stateConflicts * 14, 0, 100);

  // 4. Hand & palm orientation
  const palmCos = cosineSimilarity(userHand.palmNormal, refHand.palmNormal);
  const dirCos = cosineSimilarity(userHand.handDir, refHand.handDir);
  const orientRaw = palmCos * 0.35 + dirCos * 0.65;
  const orientScore = clamp(((orientRaw + 0.15) / 1.0) * 100, 0, 100);

  const combined =
    angleScore * 0.36 +
    geomScore * 0.30 +
    shapeCosScore * 0.20 +
    orientScore * 0.14;

  return {
    score: clamp(combined, 1, 100),
    angleDiffs,
    palmCos,
    missingUserHand: false,
  };
}

/**
 * Compare wrist/hand trajectory relative to body reference frame (shoulders, chin, chest).
 */
function compareTrajectory(userFrame, refFrame) {
  const distances = [];
  const offsets = {};

  for (const side of ['left', 'right']) {
    const refWrist =
      refFrame?.hands?.[side]?.wrist ||
      (side === 'left' ? refFrame?.pose?.leftWrist : refFrame?.pose?.rightWrist);
    const userWrist =
      userFrame?.hands?.[side]?.wrist ||
      (side === 'left' ? userFrame?.pose?.leftWrist : userFrame?.pose?.rightWrist);

    if (!refWrist) continue;
    if (!userWrist) {
      distances.push(1.0);
      offsets[side] = { dx: 0, dy: 0.45, dist: 1.0, missing: true };
      continue;
    }

    const dx = (userWrist[0] || 0) - (refWrist[0] || 0);
    const dy = (userWrist[1] || 0) - (refWrist[1] || 0);
    const dist = Math.hypot(dx, dy);
    distances.push(dist);
    offsets[side] = { dx, dy, dist, refY: refWrist[1], missing: false };
  }

  if (distances.length === 0) {
    return { score: 80, offsets };
  }

  const avgDist = distances.reduce((s, d) => s + d, 0) / distances.length;
  // Tighter deadzone (0.12) & sharper falloff (95) so wrong spatial zone drops clearly
  const effectiveDist = Math.max(0, avgDist - 0.12);
  const score = clamp(100 - effectiveDist * 95, 2, 100);
  return { score, offsets };
}

/**
 * Compute total wrist travel & net displacement vector for a frame sequence.
 */
function computeSequenceMotionStats(frames) {
  const stats = { left: { travel: 0, net: [0, 0], count: 0 }, right: { travel: 0, net: [0, 0], count: 0 } };
  for (const side of ['left', 'right']) {
    let prev = null;
    let first = null;
    let last = null;
    let travel = 0;
    let count = 0;
    for (const f of frames) {
      const w =
        f?.hands?.[side]?.wrist ||
        (side === 'left' ? f?.pose?.leftWrist : f?.pose?.rightWrist);
      if (!w) continue;
      if (!first) first = w;
      if (prev) {
        travel += Math.hypot((w[0] || 0) - (prev[0] || 0), (w[1] || 0) - (prev[1] || 0));
      }
      prev = w;
      last = w;
      count += 1;
    }
    stats[side] = {
      travel,
      net: first && last ? [(last[0] || 0) - (first[0] || 0), (last[1] || 0) - (first[1] || 0)] : [0, 0],
      count,
    };
  }
  return stats;
}

function compareFace(userFrame, refFrame, hasExpressiveFace = false) {
  const rf = refFrame?.face;
  const uf = userFrame?.face;

  if (!rf || !hasExpressiveFace) {
    if (!uf) return { score: 55, mouthDiff: 0, smileDiff: 0, tiltDiff: 0 };
    const tiltDiff = Math.abs((uf.headTiltDeg || 0) - (rf?.headTiltDeg || 0));
    return {
      score: clamp(88 - Math.max(0, tiltDiff - 12) * 1.1, 45, 92),
      mouthDiff: 0,
      smileDiff: 0,
      tiltDiff,
    };
  }
  if (!uf) {
    return { score: 45, mouthDiff: 0, smileDiff: 0, tiltDiff: 0, missing: true };
  }

  const mouthDiff = (uf.mouthOpen || 0) - (rf.mouthOpen || 0);
  const smileDiff = (uf.smile || 0) - (rf.smile || 0);
  const browDiff = (uf.browRaise || 0) - (rf.browRaise || 0);
  const tiltDiff = Math.abs((uf.headTiltDeg || 0) - (rf.headTiltDeg || 0));

  const exprPenalty =
    Math.max(0, Math.abs(mouthDiff) - 0.1) * 70 +
    Math.max(0, Math.abs(smileDiff) - 0.12) * 55 +
    Math.max(0, Math.abs(browDiff) - 0.12) * 35 +
    Math.max(0, Math.min(35, tiltDiff) - 10) * 0.9;

  return {
    score: clamp(100 - exprPenalty, 25, 100),
    mouthDiff,
    smileDiff,
    tiltDiff,
  };
}

function computeFrameDistance(userFrame, refFrame, hasExpressiveFace) {
  let shapePenalty = 0;
  let shapeCount = 0;

  for (const side of ['left', 'right']) {
    if (refFrame?.hands?.[side]) {
      const cmp = compareHandShape(userFrame?.hands?.[side], refFrame.hands[side]);
      shapePenalty += (100 - (cmp?.score ?? 40)) / 100;
      shapeCount += 1;
    }
  }
  const shapeDist = shapeCount > 0 ? shapePenalty / shapeCount : 0.18;

  const traj = compareTrajectory(userFrame, refFrame);
  const trajDist = (100 - traj.score) / 100;

  const face = compareFace(userFrame, refFrame, hasExpressiveFace);
  const faceDist = (100 - face.score) / 100;

  return 0.52 * shapeDist + 0.36 * trajDist + 0.12 * faceDist;
}

export function computeDTWAlignment(userFrames, refFrames, hasExpressiveFace = false) {
  const n = userFrames.length;
  const m = refFrames.length;
  if (n === 0 || m === 0) return [];

  const cost = Array.from({ length: n }, () => new Float64Array(m).fill(Infinity));
  const trace = Array.from({ length: n }, () => new Uint8Array(m));

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const d = computeFrameDistance(userFrames[i], refFrames[j], hasExpressiveFace);
      if (i === 0 && j === 0) {
        cost[0][0] = d;
        trace[0][0] = 1;
      } else {
        const diag = i > 0 && j > 0 ? cost[i - 1][j - 1] : Infinity;
        const up = i > 0 ? cost[i - 1][j] : Infinity;
        const left = j > 0 ? cost[i][j - 1] : Infinity;

        if (diag <= up && diag <= left) {
          cost[i][j] = d + diag;
          trace[i][j] = 1;
        } else if (up <= left) {
          cost[i][j] = d + up;
          trace[i][j] = 2;
        } else {
          cost[i][j] = d + left;
          trace[i][j] = 3;
        }
      }
    }
  }

  const path = [];
  let i = n - 1;
  let j = m - 1;
  while (i >= 0 && j >= 0) {
    path.push([i, j]);
    if (i === 0 && j === 0) break;
    const step = trace[i][j];
    if (step === 1) {
      i -= 1;
      j -= 1;
    } else if (step === 2) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  path.reverse();
  return path;
}

function describeBodyHeightAnchor(refY) {
  if (typeof refY !== 'number') return '';
  if (refY < -0.35) return ' so với cằm/mặt';
  if (refY < 0.15) return ' so với ngang vai';
  return ' so với trước ngực';
}

function evaluateAlignedAttempt(userFrames, landmarksData) {
  const refFrames = landmarksData?.frames || [];
  const hasExpressiveFace = Boolean(landmarksData?.hasExpressiveFace);
  const path = computeDTWAlignment(userFrames, refFrames, hasExpressiveFace);

  let shapeSum = 0;
  let shapeCount = 0;
  let trajSum = 0;
  let faceSum = 0;

  const fingerAcc = {
    left: [0, 0, 0, 0, 0],
    right: [0, 0, 0, 0, 0],
    leftCount: 0,
    rightCount: 0,
    leftPalmMismatch: 0,
    rightPalmMismatch: 0,
    leftMissing: 0,
    rightMissing: 0,
  };
  const posAcc = {
    left: { dx: 0, dy: 0, refY: 0, count: 0, missing: 0 },
    right: { dx: 0, dy: 0, refY: 0, count: 0, missing: 0 },
  };
  let faceMissing = 0;
  let mouthUnder = 0;
  let smileUnder = 0;

  for (const [uIdx, rIdx] of path) {
    const uf = userFrames[uIdx];
    const rf = refFrames[rIdx];

    let frameShapeSum = 0;
    let frameShapeN = 0;
    for (const side of ['left', 'right']) {
      if (rf.hands?.[side]) {
        const cmp = compareHandShape(uf.hands?.[side], rf.hands[side]);
        if (cmp) {
          frameShapeSum += cmp.score;
          frameShapeN += 1;
          if (cmp.missingUserHand) {
            fingerAcc[`${side}Missing`] += 1;
          } else {
            fingerAcc[`${side}Count`] += 1;
            for (let f = 0; f < 5; f++) {
              fingerAcc[side][f] += cmp.angleDiffs[f];
            }
            if (cmp.palmCos < 0.15) {
              fingerAcc[`${side}PalmMismatch`] += 1;
            }
          }
        }
      }
    }
    if (frameShapeN > 0) {
      shapeSum += frameShapeSum / frameShapeN;
      shapeCount += 1;
    }

    const traj = compareTrajectory(uf, rf);
    trajSum += traj.score;
    for (const side of ['left', 'right']) {
      const off = traj.offsets[side];
      if (!off) continue;
      if (off.missing) {
        posAcc[side].missing += 1;
      } else {
        posAcc[side].dx += off.dx;
        posAcc[side].dy += off.dy;
        posAcc[side].refY += off.refY || 0;
        posAcc[side].count += 1;
      }
    }

    const face = compareFace(uf, rf, hasExpressiveFace);
    faceSum += face.score;
    if (face.missing) faceMissing += 1;
    if (face.mouthDiff < -0.2) mouthUnder += 1;
    if (face.smileDiff < -0.25) smileUnder += 1;
  }

  const handShapeScoreRaw = shapeCount > 0 ? shapeSum / shapeCount : 55;
  let trajectoryScoreRaw = trajSum / path.length;
  const expressionScoreRaw = faceSum / path.length;

  // Dynamic motion verification: penalize holding a frozen hand when the sample clearly moves
  const refMotion = computeSequenceMotionStats(refFrames);
  const userMotion = computeSequenceMotionStats(userFrames);
  let staticHandPenalty = false;
  for (const side of ['left', 'right']) {
    if (refMotion[side].travel > 0.35 && userMotion[side].count > 2) {
      if (userMotion[side].travel < refMotion[side].travel * 0.25) {
        trajectoryScoreRaw *= 0.72;
        staticHandPenalty = true;
      } else {
        const rNetMag = Math.hypot(refMotion[side].net[0], refMotion[side].net[1]);
        const uNetMag = Math.hypot(userMotion[side].net[0], userMotion[side].net[1]);
        if (rNetMag > 0.22 && uNetMag > 0.18) {
          const dirCos = cosineSimilarity(userMotion[side].net, refMotion[side].net);
          if (dirCos < -0.25) {
            trajectoryScoreRaw *= 0.75;
          }
        }
      }
    }
  }

  const handShapeScore = clamp(Math.round(handShapeScoreRaw), 1, 100);
  const trajectoryScore = clamp(Math.round(trajectoryScoreRaw), 1, 100);
  const expressionScore = clamp(Math.round(expressionScoreRaw), 1, 100);

  let weighted = 0.5 * handShapeScore + 0.35 * trajectoryScore + 0.15 * expressionScore;

  // Coherence gate: prevents completely wrong hand postures from floating to ~70
  if (handShapeScore < 40 && trajectoryScore < 55) {
    weighted *= 0.65;
  } else if (handShapeScore < 35 || trajectoryScore < 35) {
    weighted *= 0.78;
  } else if (handShapeScore >= 78 && trajectoryScore >= 75) {
    // Gentle boost for genuinely accurate performances so good tries hit 85-98 cleanly
    weighted = Math.min(100, weighted * 1.05);
  }

  const overallScore = clamp(Math.round(weighted), 1, 100);

  const userDur =
    (userFrames[userFrames.length - 1].t || 0) - (userFrames[0].t || 0) ||
    userFrames.length / 10;
  const refDur =
    landmarksData.durationSec ||
    (refFrames[refFrames.length - 1].t || 0) - (refFrames[0].t || 0) ||
    refFrames.length / 10;
  const ratio = refDur > 0.2 ? userDur / refDur : 1;

  let tempo = { ratio: Math.round(ratio * 100) / 100, status: 'on_pace', label: 'đúng nhịp' };
  if (ratio < 0.65) {
    tempo = { ratio: Math.round(ratio * 100) / 100, status: 'too_fast', label: 'hơi nhanh so với mẫu' };
  } else if (ratio > 1.55) {
    tempo = { ratio: Math.round(ratio * 100) / 100, status: 'slow', label: 'chậm rãi và chắc chắn' };
  }

  const fingerErrors = [];
  for (const side of ['right', 'left']) {
    const sideLabel = side === 'right' ? 'phải' : 'trái';
    const cnt = fingerAcc[`${side}Count`];
    const miss = fingerAcc[`${side}Missing`];

    if (miss > path.length * 0.5 && cnt < 3) {
      fingerErrors.push({
        hand: side,
        finger: `bàn tay ${sideLabel}`,
        issue: 'chưa đưa vào khung hình rõ nét',
        deviation_deg: 45,
      });
      continue;
    }

    if (cnt > 0) {
      for (let f = 0; f < 5; f++) {
        const avgDiff = fingerAcc[side][f] / cnt;
        const absDeg = Math.round(Math.abs(avgDiff));
        if (absDeg >= 20) {
          fingerErrors.push({
            hand: side,
            finger: `${FINGER_NAMES_VI[f]} ${sideLabel}`,
            issue: avgDiff < 0 ? 'chưa gập đủ sâu' : 'gập hơi quá tay, cần duỗi nhẹ thêm',
            deviation_deg: absDeg,
            fingerIndex: f,
          });
        }
      }

      if (fingerAcc[`${side}PalmMismatch`] > cnt * 0.55) {
        fingerErrors.push({
          hand: side,
          finger: `lòng bàn tay ${sideLabel}`,
          issue: 'hướng xoay lòng bàn tay chưa khớp với video mẫu',
          deviation_deg: 35,
        });
      }
    }
  }
  fingerErrors.sort((a, b) => b.deviation_deg - a.deviation_deg);

  const positionErrors = [];
  for (const side of ['right', 'left']) {
    const sideLabel = side === 'right' ? 'phải' : 'trái';
    const p = posAcc[side];
    if (p.count > 0) {
      const avgDx = p.dx / p.count;
      const avgDy = p.dy / p.count;
      const avgRefY = p.refY / p.count;
      const anchor = describeBodyHeightAnchor(avgRefY);

      if (avgDy > 0.2) {
        positionErrors.push({
          hand: side,
          position: `tay ${sideLabel} đưa hơi thấp${anchor}`,
          axis: 'y',
          delta: Math.round(avgDy * 100) / 100,
        });
      } else if (avgDy < -0.2) {
        positionErrors.push({
          hand: side,
          position: `tay ${sideLabel} đưa hơi cao${anchor}`,
          axis: 'y',
          delta: Math.round(avgDy * 100) / 100,
        });
      } else if (Math.abs(avgDx) > 0.26) {
        positionErrors.push({
          hand: side,
          position: `tay ${sideLabel} đặt hơi lệch sang ngang so với trục cơ thể`,
          axis: 'x',
          delta: Math.round(avgDx * 100) / 100,
        });
      }
    }
  }
  if (staticHandPenalty) {
    positionErrors.push({
      hand: 'both',
      position: 'cần di chuyển tay theo quỹ đạo động tác rõ ràng hơn thay vì giữ yên một chỗ',
      axis: 'motion',
      delta: 0,
    });
  }

  const faceErrors = [];
  if (hasExpressiveFace && expressionScore < 72) {
    if (faceMissing > path.length * 0.55) {
      faceErrors.push({ issue: 'giữ khuôn mặt rõ trong khung hình để kết hợp biểu cảm tự nhiên' });
    } else if (smileUnder > path.length * 0.4) {
      faceErrors.push({ issue: 'thêm nét cười tươi tắn trên khuôn mặt như video mẫu' });
    } else if (mouthUnder > path.length * 0.4) {
      faceErrors.push({ issue: 'kết hợp cử động khẩu hình miệng tự nhiên hơn' });
    } else {
      faceErrors.push({ issue: 'biểu cảm khuôn mặt cần sinh động hơn một chút theo ngữ cảnh' });
    }
  }

  const topIssues = [
    ...fingerErrors.slice(0, 2).map((e) => `${e.finger} ${e.issue} (lệch ~${e.deviation_deg}°)`),
    ...positionErrors.slice(0, 2).map((e) => e.position),
    ...faceErrors.slice(0, 1).map((e) => e.issue),
  ];

  return {
    overallScore,
    breakdown: {
      handShapeScore,
      trajectoryScore,
      expressionScore,
    },
    tempo,
    fingerErrors,
    positionErrors,
    faceErrors,
    topIssues,
    alignedPairsCount: path.length,
  };
}

export function scoreSignAttempt(userFrames = [], landmarksData = null) {
  const refFrames = landmarksData?.frames || [];
  const totalUser = Array.isArray(userFrames) ? userFrames.length : 0;
  const activeHandFrames = Array.isArray(userFrames)
    ? userFrames.filter((f) => f.hands?.left || f.hands?.right).length
    : 0;

  if (totalUser < 2 || activeHandFrames < Math.max(2, totalUser * 0.15)) {
    const lowScore = clamp(Math.round(5 + (activeHandFrames / Math.max(1, totalUser)) * 18), 1, 15);
    return {
      overallScore: lowScore,
      breakdown: { handShapeScore: lowScore, trajectoryScore: lowScore, expressionScore: 25 },
      tempo: { ratio: 1, status: 'short', label: 'chưa thấy chuyển động tay' },
      fingerErrors: [],
      positionErrors: [
        {
          hand: 'both',
          position: 'chưa đưa bàn tay vào rõ khung hình camera khi thực hành',
          axis: 'visibility',
          delta: 1,
        },
      ],
      faceErrors: [],
      topIssues: ['Hãy đưa tay lên rõ trước camera và thực hiện ký hiệu trọn vẹn nhé'],
      alignedPairsCount: 0,
    };
  }

  if (refFrames.length === 0) {
    const handPresence = activeHandFrames / totalUser;
    const baseScore = clamp(Math.round(68 + handPresence * 24), 45, 92);
    return {
      overallScore: baseScore,
      breakdown: {
        handShapeScore: baseScore,
        trajectoryScore: baseScore,
        expressionScore: 80,
      },
      tempo: { ratio: 1, status: 'on_pace', label: 'đúng nhịp' },
      fingerErrors: [],
      positionErrors: [],
      faceErrors: [],
      topIssues: [],
      alignedPairsCount: totalUser,
    };
  }

  const directEval = evaluateAlignedAttempt(userFrames, landmarksData);
  const mirroredEval = evaluateAlignedAttempt(mirrorFramesHorizontally(userFrames), landmarksData);

  return mirroredEval.overallScore > directEval.overallScore + 4 ? mirroredEval : directEval;
}

export function getReferenceFrameAtTime(landmarksData, timeSec) {
  const frames = landmarksData?.frames;
  if (!Array.isArray(frames) || frames.length === 0) return null;

  let best = frames[0];
  let bestDiff = Math.abs((best.t || 0) - timeSec);
  for (let i = 1; i < frames.length; i++) {
    const diff = Math.abs((frames[i].t || 0) - timeSec);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = frames[i];
    }
  }
  return best;
}

export function compareLiveFrameWithReference(userFrame, refFrame) {
  const result = {
    liveScore: null,
    hands: {
      left: { jointStatuses: new Array(21).fill('neutral'), wristWarning: false, correction: null },
      right: { jointStatuses: new Array(21).fill('neutral'), wristWarning: false, correction: null },
    },
  };

  if (!userFrame) return result;
  if (!refFrame) {
    for (const side of ['left', 'right']) {
      if (userFrame.hands?.[side]) {
        result.hands[side].jointStatuses = new Array(21).fill('good');
      }
    }
    return result;
  }

  const directHasMatch = Boolean(
    (userFrame.hands?.left && refFrame.hands?.left) ||
    (userFrame.hands?.right && refFrame.hands?.right)
  );
  const activeRefHands = directHasMatch
    ? refFrame.hands
    : {
        left: mirrorHandObject(refFrame.hands?.right),
        right: mirrorHandObject(refFrame.hands?.left),
      };

  const shapeScores = [];
  for (const side of ['left', 'right']) {
    const uHand = userFrame.hands?.[side];
    const rHand = activeRefHands?.[side];
    if (!uHand) continue;

    if (!rHand) {
      result.hands[side].jointStatuses = new Array(21).fill('good');
      continue;
    }

    const cmp = compareHandShape(uHand, rHand);
    if (cmp) shapeScores.push(cmp.score);

    const statuses = new Array(21).fill('good');
    for (let f = 0; f < 5; f++) {
      const degDiff = Math.abs(cmp?.angleDiffs?.[f] || 0);
      if (degDiff > 22) {
        for (const lmIdx of FINGER_LANDMARK_GROUPS[f]) {
          statuses[lmIdx] = 'warning';
        }
      }
    }

    const dx = (rHand.wrist?.[0] || 0) - (uHand.wrist?.[0] || 0);
    const dy = (rHand.wrist?.[1] || 0) - (uHand.wrist?.[1] || 0);
    const wristDist = Math.hypot(dx, dy);

    let wristWarning = false;
    let correction = null;
    if (wristDist > 0.24) {
      wristWarning = true;
      statuses[0] = 'warning';
      correction = {
        dx: dx / wristDist,
        dy: dy / wristDist,
        dist: Math.round(wristDist * 100) / 100,
      };
    }

    result.hands[side] = {
      jointStatuses: statuses,
      wristWarning,
      correction,
    };
  }

  const effectiveRefFrame = directHasMatch
    ? refFrame
    : { ...refFrame, hands: activeRefHands };
  const traj = compareTrajectory(userFrame, effectiveRefFrame);
  const avgShape =
    shapeScores.length > 0
      ? shapeScores.reduce((s, v) => s + v, 0) / shapeScores.length
      : 72;
  result.liveScore = clamp(Math.round(avgShape * 0.6 + traj.score * 0.4), 1, 100);

  return result;
}
