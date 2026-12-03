// node --test tests/      (no dependencies; contract 2026-12-03 B)
const test = require('node:test');
const assert = require('node:assert/strict');
const { isClosure, resolveTurn, contextFloor } = require('../casca-classifier.cjs');

test('closings in the validated languages are closures', () => {
  for (const p of ['great, thanks', 'Got it, thanks.', 'perfect', 'ok bye!', "thanks so much, that's all for today",
    '謝謝', '好 很清楚了 謝啦', '了解。', 'OK 就用這版,感恩', '谢谢你', 'ありがとうございます', 'ขอบคุณครับ',
    '감사합니다!', 'merci beaucoup', 'vielen Dank, das war\'s für heute', 'gracias, eso es todo', 'cảm ơn bạn nhiều nhé'])
    assert.equal(isClosure(p), true, p);
});

test('requests, questions, continuations and bare affirmatives are not closures', () => {
  for (const p of ['繼續', 'continue', 'thanks, now make it shorter', 'thanks! can you also translate it?',
    '了解、ありがとう。じゃあそれを夫に送るLINEっぽい文章にまとめて', '好,那幫我寫成一則LINE訊息傳給房東',
    'ok', '好', '好的', 'yes', '네', 'the second one', 'what does EBITDA stand for?', '', null,
    'thank you — one more thing, please walk me through how the tax treatment changes if we sell next year instead'])
    assert.equal(isClosure(p), false, String(p));
});

test('no lastTier → unchanged', () => {
  for (const cx of ['LOW', 'MED', 'HIGH', 'AMBIG'])
    assert.equal(resolveTurn({ cx, prompt: 'thanks' }).cx, cx);
});

test('closing → LOW whatever the last tier', () => {
  for (const lastTier of ['LOW', 'MED', 'HIGH'])
    for (const cx of ['MED', 'HIGH', 'AMBIG'])
      assert.equal(resolveTurn({ cx, lastTier, prompt: 'great, thanks' }).cx, 'LOW');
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
