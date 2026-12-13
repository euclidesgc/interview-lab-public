import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  beginTurnTiming,
  finishTurnTiming,
  formatSttTiming,
  formatTtsTurn,
  markTurn,
  setTurnSentences,
  setTurnStt,
  setTurnTts,
  ttsWhere,
  type TtsSentence,
} from './turnTimings.ts';

const s = (where: TtsSentence['where'], ms: number): TtsSentence => ({ where, ms, synthMs: ms - 10, audioS: 2 });

test('ttsWhere summarizes where a turn was synthesized', () => {
  assert.equal(ttsWhere([]), 'none');
  assert.equal(ttsWhere([s('browser', 500), s('browser', 400)]), 'browser');
  assert.equal(ttsWhere([s('server', 5000)]), 'server');
  assert.equal(ttsWhere([s('browser', 500), s('fallback', 6000)]), 'mixed');
});

test('formatTtsTurn has numbers only', () => {
  const line = formatTtsTurn({ mode: 'interview', where: 'mixed', sentences: [s('browser', 512.4), s('fallback', 6100)] });
  assert.equal(line, '[tts] mode=interview where=mixed sentences=2 audio=4.0s ms(wait/synth)=b512/502,f6100/6090');
});

test('formatSttTiming has closed values and numbers only', () => {
  assert.equal(formatSttTiming(undefined), '');
  assert.equal(formatSttTiming({ where: 'browser', model: 'small', threads: 8, ms: 812.6 }), ' stt_where=browser stt_model=small stt_threads=8 stt_ms=813');
  assert.equal(formatSttTiming({ where: 'browser', model: 'base', threads: null, ms: 500 }), ' stt_where=browser stt_model=base stt_threads=- stt_ms=500');
  assert.equal(formatSttTiming({ where: 'server', model: null, threads: null, ms: 1400 }), ' stt_where=server stt_ms=1400');
  assert.equal(
    formatSttTiming({ where: 'fallback', model: 'small', threads: 4, ms: 6100.2, reason: 'timeout' }),
    ' stt_where=fallback stt_model=small stt_threads=4 stt_ms=6100 stt_fallback=timeout',
  );
});

test('finishTurnTiming logs the stt part in the [turn-timing] line', () => {
  const info = mock.method(console, 'info', () => {});
  try {
    beginTurnTiming(1000);
    markTurn('sent', 1100);
    markTurn('transcribed', 1900);
    markTurn('turnReceived', 3000);
    markTurn('firstAudio', 3500);
    setTurnSentences(2);
    setTurnTts({ where: 'browser', ms: 400.4, synthMs: 300, audioS: 2 });
    setTurnStt({ where: 'fallback', model: 'base', threads: 8, ms: 2400, reason: 'empty' });
    finishTurnTiming();
    // Sem transcrição registrada: nenhum pedaço stt_.
    beginTurnTiming(5000);
    markTurn('firstAudio', 5600);
    finishTurnTiming();
    assert.deepEqual(
      info.mock.calls.map((c) => c.arguments[0]),
      [
        '[turn-timing] upload=100 transcribe=800 interviewer=1100 tts=500 total=2500 ms sentences=2 tts_where=browser tts_first=400 stt_where=fallback stt_model=base stt_threads=8 stt_ms=2400 stt_fallback=empty',
        '[turn-timing] total=600 ms sentences=-',
      ],
    );
  } finally {
    info.mock.restore();
  }
});
