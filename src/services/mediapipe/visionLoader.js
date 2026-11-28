/**
 * MediaPipe Tasks Vision Loader (Singleton & Mode-Isolated)
 *
 * Manages lazy loading of @mediapipe/tasks-vision (HandLandmarker, PoseLandmarker, FaceLandmarker)
 * with separate instances for:
 *  - 'IMAGE' mode: used by Admin offline frame-by-frame video extraction (immune to timestamp order issues)
 *  - 'VIDEO' mode: used by live webcam tracking in SignMirror (optimal temporal tracking)
 */

import {
  FilesetResolver,
  HandLandmarker,
  PoseLandmarker,
  FaceLandmarker,
} from '@mediapipe/tasks-vision';

// Match installed @mediapipe/tasks-vision@1.2.3 WASM assets with automatic CDN fallback
const WASM_ROOTS = [
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm',
  'https://unpkg.com/@mediapipe/tasks-vision@1.2.3/wasm',
];

const MODEL_URLS = {
  hand: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
  pose: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
  face: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
};

let visionFilesetPromise = null;
const bundlePromises = {
  IMAGE: null,
  VIDEO: null,
};

async function getVisionFileset() {
  if (!visionFilesetPromise) {
    visionFilesetPromise = (async () => {
      let lastErr = null;
      for (const root of WASM_ROOTS) {
        try {
          return await FilesetResolver.forVisionTasks(root);
        } catch (err) {
          lastErr = err;
          console.warn(`MediaPipe WASM load failed from ${root}:`, err?.message || err);
        }
      }
      throw lastErr || new Error('Không thể tải MediaPipe WASM.');
    })().catch((err) => {
      visionFilesetPromise = null;
      throw err;
    });
  }
  return visionFilesetPromise;
}

async function createWithDelegateFallback(factoryFn, baseOptions, options) {
  try {
    return await factoryFn(baseOptions, {
      ...options,
      baseOptions: { ...options.baseOptions, delegate: 'GPU' },
    });
  } catch (gpuErr) {
    console.warn('MediaPipe GPU delegate fallback to CPU:', gpuErr?.message || gpuErr);
    return await factoryFn(baseOptions, {
      ...options,
      baseOptions: { ...options.baseOptions, delegate: 'CPU' },
    });
  }
}

/**
 * Load all three MediaPipe landmarkers (Hands, Pose, Face) for the specified running mode.
 * @param {'IMAGE' | 'VIDEO'} runningMode
 * @returns {Promise<{ handLandmarker: HandLandmarker, poseLandmarker: PoseLandmarker, faceLandmarker: FaceLandmarker }>}
 */
export async function getMediaPipeLandmarkers(runningMode = 'VIDEO') {
  const mode = runningMode === 'IMAGE' ? 'IMAGE' : 'VIDEO';
  if (bundlePromises[mode]) {
    return bundlePromises[mode];
  }

  bundlePromises[mode] = (async () => {
    const vision = await getVisionFileset();

    const [handLandmarker, poseLandmarker, faceLandmarker] = await Promise.all([
      createWithDelegateFallback(
        (v, opts) => HandLandmarker.createFromOptions(v, opts),
        vision,
        {
          baseOptions: { modelAssetPath: MODEL_URLS.hand },
          runningMode: mode,
          numHands: 2,
          minHandDetectionConfidence: 0.55,
          minHandPresenceConfidence: 0.55,
          minTrackingConfidence: 0.55,
        }
      ),
      createWithDelegateFallback(
        (v, opts) => PoseLandmarker.createFromOptions(v, opts),
        vision,
        {
          baseOptions: { modelAssetPath: MODEL_URLS.pose },
          runningMode: mode,
          numPoses: 1,
          minPoseDetectionConfidence: 0.55,
          minPosePresenceConfidence: 0.55,
          minTrackingConfidence: 0.55,
        }
      ),
      createWithDelegateFallback(
        (v, opts) => FaceLandmarker.createFromOptions(v, opts),
        vision,
        {
          baseOptions: { modelAssetPath: MODEL_URLS.face },
          runningMode: mode,
          numFaces: 1,
          outputFaceBlendshapes: true,
          outputFacialTransformationMatrixes: false,
          minFaceDetectionConfidence: 0.5,
          minFacePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        }
      ),
    ]);

    return { handLandmarker, poseLandmarker, faceLandmarker };
  })().catch((err) => {
    bundlePromises[mode] = null;
    throw err;
  });

  return bundlePromises[mode];
}

/**
 * Check whether MediaPipe models are already cached in memory for a given mode.
 */
export function areLandmarkersLoaded(runningMode = 'VIDEO') {
  return Boolean(bundlePromises[runningMode === 'IMAGE' ? 'IMAGE' : 'VIDEO']);
}
