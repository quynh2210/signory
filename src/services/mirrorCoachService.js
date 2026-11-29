/**
 * Tier 2: Gemini AI Sign Coach Service (Quota-Safe & Text-Only Diagnostics)
 *
 * Strictly sends ONLY lightweight text diagnostics (never video/images) to Gemini
 * via the existing Firebase AI Logic setup (`ai` in firebase.js + `AI_MODELS` in aiConfig.js).
 * Includes:
 *  - Client-side debounce / cooldown
 *  - Per-attempt result caching (avoids duplicate calls)
 *  - Graceful automatic fallback to Tier 1 Natural Language Feedback if API fails/throttles
 */

import { getGenerativeModel } from 'firebase/ai';
import { getToken as getAppCheckToken } from 'firebase/app-check';
import { ai, appCheck } from './firebase';
import { AI_MODELS } from '../config/aiConfig';
import { generateNaturalFeedback } from '../utils/feedbackTemplates';

const COACH_SYSTEM_INSTRUCTION = `Bạn là giáo viên ngôn ngữ ký hiệu tận tâm, ấm áp của nền tảng SIGNORY.
Nhiệm vụ: Dựa trên dữ liệu phân tích góc tay & vị trí từ hệ thống, hãy đưa ra lời khuyên ngắn gọn, dễ nhớ nhất giúp người học sửa tư thế tay và ghi nhớ ký hiệu tự nhiên.

QUY TẮC BẮT BUỘC:
- Trả lời TỐI ĐA 3 câu ngắn gọn bằng tiếng Việt tự nhiên, khích lệ, không phán xét.
- Đưa ra đúng 1 mẹo hình ảnh/liên tưởng dễ nhớ (mnemonic) gắn với tư thế tay cần chỉnh.
- Không nói về kỹ thuật AI, JSON hay góc độ toán học khô khan.`;

const coachResponseCache = new Map();
let lastCoachCallAt = 0;
const MIN_COACH_INTERVAL_MS = 2500;

function buildDiagnosticsPrompt({ signName, signDescription, diagnostics }) {
  const score = diagnostics?.overallScore ?? 50;
  const bd = diagnostics?.breakdown || {};
  const issues = diagnostics?.topIssues?.length
    ? diagnostics.topIssues.join('; ')
    : 'Các khớp tay tương đối ổn, chỉ cần tập đều nhịp để ghi nhớ tự nhiên.';
  const tempo = diagnostics?.tempo?.label || 'đúng nhịp';

  return [
    `Ký hiệu đang tập: "${signName || 'Ký hiệu mẫu'}"`,
    signDescription ? `Mô tả chuẩn của bài học: ${signDescription}` : '',
    `Điểm tổng: ${score}/100 (Hình dáng tay: ${bd.handShapeScore ?? score}%, Vị trí tay: ${bd.trajectoryScore ?? score}%, Biểu cảm: ${bd.expressionScore ?? 80}%)`,
    `Nhịp độ: ${tempo}`,
    `Các điểm cần chỉnh từ cảm biến: ${issues}`,
    `Hãy viết tối đa 3 câu hướng dẫn ngắn gọn, ấm áp và 1 mẹo dễ nhớ giúp người học sửa ngay trong lượt tập tiếp theo.`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Request a concise, memorable coaching tip from Gemini (Tier 2).
 * Automatically falls back to Tier 1 template feedback if rate-limited, offline, or API errors occur.
 *
 * @param {object} params
 * @param {string} params.signName
 * @param {string} [params.signDescription]
 * @param {object} params.diagnostics
 * @param {string} [params.cacheKey]
 * @returns {Promise<{ text: string, source: 'gemini' | 'tier1-fallback', modelUsed?: string }>}
 */
export async function askGeminiSignCoach({
  signName,
  signDescription = '',
  diagnostics,
  cacheKey = '',
}) {
  const fallback = generateNaturalFeedback(diagnostics, { signName });

  if (cacheKey && coachResponseCache.has(cacheKey)) {
    return coachResponseCache.get(cacheKey);
  }

  const now = Date.now();
  if (now - lastCoachCallAt < MIN_COACH_INTERVAL_MS) {
    return {
      text: `${fallback.summary} (Mẹo: Hãy giữ nguyên tư thế tay cuối 1 giây trước gương để não ghi nhớ rõ hơn nhé!)`,
      source: 'tier1-fallback',
    };
  }
  lastCoachCallAt = now;

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { text: fallback.summary, source: 'tier1-fallback' };
  }

  try {
    if (appCheck) {
      await getAppCheckToken(appCheck, false);
    }

    const prompt = buildDiagnosticsPrompt({ signName, signDescription, diagnostics });
    const candidates = [
      AI_MODELS.primary,
      ...(AI_MODELS.verifiedFallbacks || []),
    ].filter(Boolean);

    for (const modelName of candidates) {
      try {
        const lower = String(modelName || '').toLowerCase();
        const thinkingConfig = lower.includes('flash-lite')
          ? { thinkingLevel: 'MINIMAL' }
          : lower.includes('3.') || lower.includes('gemini-4')
          ? { thinkingLevel: 'LOW' }
          : null;
        const model = getGenerativeModel(ai, {
          model: modelName,
          systemInstruction: COACH_SYSTEM_INSTRUCTION,
          generationConfig: {
            temperature: 0.6,
            topP: 0.9,
            maxOutputTokens: 220,
            ...(thinkingConfig ? { thinkingConfig } : {}),
          },
        });
        const res = await model.generateContent(prompt, { timeout: 10000 });
        const text = res?.response?.text?.()?.trim();
        if (text) {
          const payload = { text, source: 'gemini', modelUsed: modelName };
          if (cacheKey) coachResponseCache.set(cacheKey, payload);
          return payload;
        }
      } catch (modelErr) {
        const status = modelErr?.status || modelErr?.customErrorData?.status;
        if (status === 401 || status === 403) break;
      }
    }
  } catch (err) {
    console.warn('Gemini Sign Coach fallback to Tier 1:', err?.message || err);
  }

  return {
    text: fallback.summary,
    source: 'tier1-fallback',
  };
}
