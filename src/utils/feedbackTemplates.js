/**
 * Tier 1: Natural Language Template Engine (0ms latency, offline-safe, zero API quota)
 *
 * Generates warm, natural, encouraging Vietnamese feedback by assembling:
 *  - Tiered opening praise templates (21 templates across < 50, 50-75, > 75)
 *  - Natural phrasing of Error Diagnostics (finger flexion, palm orientation, wrist height, tempo, face)
 *  - Encouraging closings tailored to family/kids learning on SIGNORY
 */

const OPENING_TEMPLATES = {
  low: [
    'Cảm ơn bạn đã mạnh dạn thử sức!',
    'Bước khởi đầu rất đáng khen ngợi!',
    'Mỗi lần giơ tay thực hành là một lần tiến bộ rõ rệt!',
    'Không sao cả, ký hiệu mới nào lúc đầu cũng cần làm quen!',
    'Tinh thần tập luyện của bạn thật tuyệt vời!',
    'Bạn đã hoàn thành trọn vẹn lượt thử đầu tiên rồi đấy!',
    'Rất hoan nghênh sự kiên trì của bạn trước gương!',
  ],
  mid: [
    'Rất cố gắng! Động tác của bạn đang vào phom rất tốt.',
    'Khá lắm! Bạn đã nắm được tinh thần chính của ký hiệu này.',
    'Tuyệt vời ở nỗ lực! Chỉ cần tinh chỉnh thêm một chút nữa thôi.',
    'Làm tốt lắm! Chuyển động của bạn đã rất tự nhiên và rõ ràng.',
    'Ấn tượng đấy! Bạn đã bám sát nhịp điệu của video mẫu rồi.',
    'Rất đáng khen! Đường nét bàn tay của bạn ngày càng chuẩn xác.',
    'Xuất sắc hơn nhiều rồi! Bạn chỉ còn cách mức hoàn hảo một xíu nữa.',
  ],
  high: [
    'Quá tuyệt vời! Động tác của bạn cực kỳ chuẩn xác và tự nhiên.',
    'Xuất sắc! Bạn thực hiện ký hiệu đẹp như người hướng dẫn luôn đấy!',
    'Tuyệt đỉnh! Từng khớp tay và nhịp độ của bạn khớp rất mượt mà.',
    'Hoan hô! Ký hiệu vừa rồi thật rõ ràng, ấm áp và giàu biểu cảm.',
    'Rất ấn tượng! Bạn đã làm chủ hoàn toàn động tác này rồi.',
    'Tuyệt hảo! Đôi tay của bạn di chuyển vô cùng uyển chuyển và đúng chuẩn.',
    'Quá đỉnh! Bạn có thể tự tin dùng ký hiệu này giao tiếp hằng ngày ngay.',
  ],
};

const CLOSING_TEMPLATES = {
  low: [
    'Hãy thử bật tốc độ 0.75x xem lại mẫu một lần nữa, bạn sẽ thấy dễ hơn nhiều nhé!',
    'Cứ tập chậm rãi từng bước theo nhịp riêng của mình, bạn chắc chắn làm được!',
    'Bạn có thể tập lại thêm 1 lượt hoặc chuyển sang câu tiếp theo bất cứ lúc nào nhé.',
  ],
  mid: [
    'Chỉ cần chỉnh nhẹ chi tiết trên là đạt độ chuẩn xác gần như tuyệt đối rồi nhé!',
    'Tập thêm một lượt chậm nữa sẽ giúp cơ tay ghi nhớ tự nhiên hơn rất nhiều.',
    'Bạn đang tiến bộ rất nhanh — cứ giữ phong độ thoải mái như vậy nhé!',
  ],
  high: [
    'Hãy giữ thói quen luyện tập vui vẻ này cùng gia đình mỗi ngày nhé!',
    'Bạn đã sẵn sàng chinh phục những ký hiệu tiếp theo rồi đấy!',
    'Thật tự hào về bạn — tiếp tục phát huy nhé!',
  ],
};

function pickTemplate(list, seed = 0) {
  if (!Array.isArray(list) || list.length === 0) return '';
  const idx = Math.abs(Math.floor(seed)) % list.length;
  return list[idx];
}

function joinVietnameseClauses(clauses) {
  if (clauses.length === 0) return '';
  if (clauses.length === 1) return clauses[0];
  if (clauses.length === 2) return `${clauses[0]} và ${clauses[1]}`;
  return `${clauses.slice(0, -1).join(', ')} và ${clauses[clauses.length - 1]}`;
}

/**
 * Convert structured diagnostics from `scoreSignAttempt` into natural Vietnamese feedback.
 *
 * @param {object} diagnostics - Output from `scoreSignAttempt`
 * @param {object} [options]
 * @param {string} [options.signName]
 * @param {number} [options.attemptSeed]
 * @returns {{ summary: string, tips: string[], tier: 'low' | 'mid' | 'high' }}
 */
export function generateNaturalFeedback(diagnostics, options = {}) {
  const score = Math.max(1, Math.min(100, Number(diagnostics?.overallScore) || 50));
  const seed = (options.attemptSeed ?? 0) + score;
  const signLabel = options.signName ? `ký hiệu "${options.signName}"` : 'động tác';

  const tier = score < 50 ? 'low' : score <= 75 ? 'mid' : 'high';
  const opening = pickTemplate(OPENING_TEMPLATES[tier], seed);
  const closing = pickTemplate(CLOSING_TEMPLATES[tier], seed + 3);

  const tempoStatus = diagnostics?.tempo?.status;
  const tempoPhrase =
    tempoStatus === 'on_pace'
      ? 'và giữ đúng nhịp rồi'
      : tempoStatus === 'too_fast'
      ? '(nhưng nhịp tay hơi nhanh một chút so với mẫu)'
      : tempoStatus === 'slow'
      ? 'với tốc độ chậm rãi rất dễ quan sát'
      : '';

  const middleScoreLine = `Lượt thực hành ${signLabel} của bạn đạt ${score}/100 điểm ${tempoPhrase}.`.replace(/\s+/g, ' ');

  // Build natural corrective hints from diagnostics
  const tips = [];
  const fingerErrors = diagnostics?.fingerErrors || [];
  const positionErrors = diagnostics?.positionErrors || [];
  const faceErrors = diagnostics?.faceErrors || [];

  for (const fe of fingerErrors.slice(0, 2)) {
    if (fe.finger.includes('lòng bàn tay')) {
      tips.push(`xoay ${fe.finger} khớp hướng với video mẫu hơn`);
    } else if (fe.issue.includes('chưa gập đủ sâu')) {
      tips.push(`gập ${fe.finger} sâu thêm một chút`);
    } else if (fe.issue.includes('duỗi')) {
      tips.push(`thả lỏng và duỗi nhẹ ${fe.finger} hơn`);
    } else {
      tips.push(`giữ ${fe.finger} rõ nét trong khung hình`);
    }
  }

  for (const pe of positionErrors.slice(0, 2)) {
    if (pe.position.includes('đưa hơi thấp')) {
      tips.push(pe.position.replace(/^(tay (?:trái|phải)) đưa hơi thấp/, 'nâng $1 cao thêm một chút'));
    } else if (pe.position.includes('đưa hơi cao')) {
      tips.push(pe.position.replace(/^(tay (?:trái|phải)) đưa hơi cao/, 'hạ $1 xuống nhẹ một chút'));
    } else {
      tips.push(pe.position.replace('đặt hơi lệch', 'điều chỉnh nhẹ vào giữa trục cơ thể'));
    }
  }

  if (faceErrors.length > 0 && tips.length < 3) {
    tips.push(faceErrors[0].issue);
  }

  let suggestionSentence = '';
  if (tips.length > 0) {
    suggestionSentence = `Bạn chỉ cần ${joinVietnameseClauses(tips)} là sẽ chuẩn xác hơn nữa nhé!`;
  } else if (tier === 'high') {
    suggestionSentence = 'Các khớp tay, vị trí đặt tay và biểu cảm của bạn đều rất hài hòa.';
  } else {
    suggestionSentence = 'Hãy chú ý quan sát hướng lòng bàn tay và độ cao của cổ tay so với vai trong video mẫu nhé.';
  }

  const summary = `${opening} ${middleScoreLine} ${suggestionSentence} ${closing}`.replace(/\s+/g, ' ').trim();

  return {
    summary,
    tips,
    tier,
  };
}
