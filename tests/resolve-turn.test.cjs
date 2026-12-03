// node --test tests/      (no dependencies; contract 2026-12-03 B)
const test = require('node:test');
const assert = require('node:assert/strict');
const { isClosure, resolveTurn, contextFloor } = require('../casca-classifier.cjs');

test('closings in the validated languages are closures', () => {
  for (const p of ['Got it, thanks.', 'ok bye!', "thanks so much, that's all for today", 'this is super helpful, thank you',
    'thanks for everything', 'never mind', 'thanks, that is all', '謝謝', '了解。', '就這樣,謝謝', '收到,謝謝', '谢谢你', '不用了謝謝', '算了',
    'ありがとうございます', 'ขอบคุณครับ', '감사합니다!', 'merci beaucoup', 'vielen Dank, das war\'s für heute',
    'gracias, eso es todo', 'cảm ơn bạn nhiều nhé', 'thanks 🙋‍♂️'])
    assert.equal(isClosure(p), true, p);
});

test('review r2 S1: an affirmative (maybe accepting an offer) is not a closing without a goodbye', () => {
  for (const p of ['yes thanks', 'Yes, thank you!', 'sure, thanks', 'ok, thanks', 'great, thanks', 'sounds good', 'perfect', 'yes, perfect',
    '好,謝謝', '好的,謝謝', 'はい、ありがとう', '네, 감사합니다', 'oui merci', 'sí, gracias', 'ja, danke', 'vâng, cảm ơn',
    'all, thanks', 'everything, thanks', 'todo, gracias', 'great, again', 'cool, clear all', 'no']) {
    assert.equal(isClosure(p), false, p);
    assert.notEqual(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: p }).cx, 'LOW', p);
  }
});

test('review r2 S2/S4: short continuations vs questions vs explicit MED tasks after HIGH', () => {
  for (const p of ['繼續', 'continue', '多給幾個例子', '再舉幾個例子', '無論如何繼續', 'どうぞ続けて', 'wie zuvor', 'como antes', 'add a comment', 'the second one', 'yes'])
    assert.deepEqual(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: p }), { cx: 'HIGH', why: 'short-continuation' }, p);
  assert.equal(resolveTurn({ cx: 'MED', lastTier: 'HIGH', prompt: '翻成英文', l1Rule: 'R3: 中等任務關鍵字 → MED', l1DynConf: 90, l2Used: false }).why, 'explicit-med-task');
  // R1 says LOW; L1's internal floor lifted it to MED → still a continuation, not an explicit MED task
  assert.equal(resolveTurn({ cx: 'MED', lastTier: 'HIGH', prompt: 'go deeper on the small business part', l1Rule: 'R1: 查詢/定義/短 token → LOW', l1DynConf: 95, l2Used: false }).cx, 'HIGH');
});

test('requests, questions, continuations and bare affirmatives are not closures', () => {
  for (const p of ['繼續', 'continue', 'thanks, now make it shorter', 'thanks! can you also translate it?',
    '了解、ありがとう。じゃあそれを夫に送るLINEっぽい文章にまとめて', '好,那幫我寫成一則LINE訊息傳給房東',
    'ok', '好', '好的', 'yes', '네', 'the second one', '好 很清楚了 謝啦', 'what does EBITDA stand for?', '', null,
    'thank you — one more thing, please walk me through how the tax treatment changes if we sell next year instead'])
    assert.equal(isClosure(p), false, String(p));
});

test('review B1: thanks + an instruction is work, never a closing', () => {
  for (const p of ['thanks, make it shorter', 'Thanks. Fix the bug', 'ok thanks, continue', 'thanks, go on', 'thx, add unit tests',
    'thanks, same for Q3', 'thanks, rewrite the intro', '感謝,繼續', '好,謝謝,繼續', '謝謝,繼續寫第三章', '謝謝,翻成英文', '谢谢 接着算下一年',
    'ありがとう、続けて', 'ありがとう。次は第二章を書いて', 'ขอบคุณครับ ทำต่อเลย', 'ต่อเลยนะครับ', 'merci, continue', 'danke, weiter',
    'gracias, sigue', 'cảm ơn, tiếp tục', '고마워요, 계속', 'ok great, go', 'ok sounds good, next', 'cool, ok, perfect: do it',
    'Thanksgiving menu ideas', 'write a thank you note', 'goodbye email for Sam', '寫封感謝信給客戶']) {
    assert.equal(isClosure(p), false, p);
    assert.notEqual(resolveTurn({ cx: 'MED', lastTier: 'HIGH', prompt: p }).cx, 'LOW', p);
  }
});

test('review S1: closings with 再見 / どうも / 了解です / curly apostrophes', () => {
  for (const p of ['再見', '謝謝,再見', '谢谢,再见', 'どうも', 'どうもありがとう', '了解です', '了解しました',
    'thanks, that’s all for today', 'that’s all', '以上です。失礼します。'])
    assert.equal(isClosure(p), true, p);
});

test('review S2: a short question after HIGH is not promoted as a continuation', () => {
  for (const p of ['what time is it', '幾點了', 'why', 'それは何ですか'])
    assert.equal(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: p }).cx, 'MED', p);
});

test('long or non-string prompts are cheap and never closings', () => {
  assert.equal(isClosure('thanks '.repeat(300000)), false);
  assert.equal(isClosure(42), false);
});

test('no lastTier → unchanged', () => {
  for (const cx of ['LOW', 'MED', 'HIGH', 'AMBIG'])
    assert.equal(resolveTurn({ cx, prompt: 'thanks' }).cx, cx);
});

test('closing → LOW whatever the last tier', () => {
  for (const lastTier of ['LOW', 'MED', 'HIGH'])
    for (const cx of ['MED', 'HIGH', 'AMBIG'])
      assert.equal(resolveTurn({ cx, lastTier, prompt: 'thanks, bye!' }).cx, 'LOW');
});

test('after HIGH: continuations stay HIGH', () => {
  assert.deepEqual(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: '繼續', l2Used: true }), { cx: 'HIGH', why: 'short-continuation' });
  assert.equal(resolveTurn({ cx: 'AMBIG', lastTier: 'HIGH', prompt: 'continue' }).cx, 'HIGH');
  assert.equal(resolveTurn({ cx: 'MED', lastTier: 'HIGH', l1Rule: 'R4: Token 20–200 → MED', l1DynConf: 95, l2Used: false,
    prompt: '如果明年景氣差、營收掉兩成,用這個保守情境再推演一次' }).why, 'inherit');
  assert.equal(resolveTurn({ cx: 'MED', lastTier: 'HIGH', l1Rule: 'R3: 中等任務關鍵字 → MED', l1DynConf: 90, l2Used: true,
    prompt: 'what if she bought out my half instead? walk me through it' }).cx, 'HIGH');
});

test('after HIGH: explicit MED task stays MED, simple aside drops one tier', () => {
  assert.deepEqual(resolveTurn({ cx: 'MED', lastTier: 'HIGH', l1Rule: 'R3: 中等任務關鍵字 → MED', l1DynConf: 90, l2Used: false,
    prompt: 'translate the summary into English for my boss' }), { cx: 'MED', why: 'explicit-med-task' });
  assert.deepEqual(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: 'btw what time zone is Phoenix in?' }), { cx: 'MED', why: 'aside-drop1' });
  assert.equal(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: '高雄捷運有幾條線?' }).cx, 'MED');   // short but a question
});

test('after MED / LOW: same as the old floor (closings aside)', () => {
  for (const lastTier of ['MED', 'LOW'])
    for (const cx of ['LOW', 'MED', 'HIGH'])
      assert.equal(resolveTurn({ cx, lastTier, prompt: 'make it sound more premium and mention the warranty' }).cx, contextFloor(cx, lastTier));
});

test('AMBIG is preserved when the tier does not move', () => {
  assert.equal(resolveTurn({ cx: 'AMBIG', lastTier: 'MED', prompt: 'hmm that part' }).cx, 'AMBIG');
  assert.equal(resolveTurn({ cx: 'AMBIG', lastTier: 'LOW', prompt: 'hmm that part' }).cx, 'AMBIG');
});

test('bad input does not throw', () => {
  assert.doesNotThrow(() => resolveTurn());
  assert.doesNotThrow(() => resolveTurn({ cx: 'MED', lastTier: 'WEIRD', prompt: 42 }));
  assert.equal(resolveTurn({ cx: 'MED', lastTier: 'WEIRD', prompt: 'x' }).cx, 'MED');
});

test('review r3: finality + affirmative, status reports, thanks + work, abort words', () => {
  // S1 — "yes, do it that way" / end of a brief is not a goodbye
  for (const p of ['好,就這樣', '可以,就這樣', '好 就这样', 'ok, 就這樣', 'はい、以上です', "ok, that's all", "yes, that's all", 'OK 就用這版,感恩'])
    assert.equal(isClosure(p), false, p);
  // S2 — status reports, S4 — abort words are not forced to LOW
  for (const p of ['停了', '收到了', '你收到了', 'เรียบร้อยครับ', 'เรียบร้อย', 'stop', 'no stop', 'no', 'no thanks', '停'])
    assert.equal(isClosure(p), false, p);
  // S3 — thanks + work in a short reply still continues the HIGH thread
  for (const p of ['thanks, continue', '謝謝,繼續', '收到,繼續', '了解,下一步', 'got it, next', '1, thanks', 'option b, thanks', '算了 用第一版'])
    assert.deepEqual(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: p }), { cx: 'HIGH', why: 'short-continuation' }, p);
  // a bare thanks after HIGH is a closing, not a continuation
  assert.equal(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: '謝謝' }).cx, 'LOW');
});

test('explicit MED needs confidence ≥ 80; odd prompt types on the HIGH path do not throw', () => {
  assert.equal(resolveTurn({ cx: 'MED', lastTier: 'HIGH', prompt: 'translate the summary into English for my boss', l1Rule: 'R3: 中等任務關鍵字 → MED', l1DynConf: 70, l2Used: false }).cx, 'HIGH');
  for (const prompt of [null, undefined, 42, {}, []])
    assert.doesNotThrow(() => resolveTurn({ cx: 'MED', lastTier: 'HIGH', prompt }));
  for (const p of ['¿Qué hora es', '"why"', 'but why?'])
    assert.equal(resolveTurn({ cx: 'LOW', lastTier: 'HIGH', prompt: p }).cx, 'MED', p);
});
