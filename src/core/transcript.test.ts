import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTranscripts, type TranscriptInput } from './transcript.ts';
import { castSpeakerNames, DEFAULT_CAST, LEGACY_SPEAKER_NAMES } from '../shared/avatars.ts';

const at = (s: number) => new Date(Date.UTC(2026, 11, 12, 12, 0, s)).toISOString();

function input(speakers: TranscriptInput['speakers']): TranscriptInput {
  return {
    turns: [
      { role: 'interviewer', mode: 'interview', text: 'Hi, tell me about yourself.', blockId: 'perfil', at: at(1) },
      { role: 'student', mode: 'interview', text: 'Me ajuda?', blockId: 'perfil', at: at(5) },
      { role: 'interviewer', mode: 'coach', text: 'Claro! Tente "I work as a developer".', blockId: 'perfil', at: at(8) },
    ],
    cues: [],
    recordingStartEpochMs: Date.parse(at(0)),
    durationMs: 20_000,
    speakers,
    title: 'Mock',
    startedAt: at(0),
    endReason: 'user_ended',
    hasVideo: true,
  };
}

test('buildTranscripts labels each turn with the cast names (VTT voices, entries and Markdown)', () => {
  const t = buildTranscripts(input(castSpeakerNames(DEFAULT_CAST)));
  assert.deepEqual(
    t.entries.map((e) => [e.speaker, e.name]),
    [
      ['interviewer', 'Angela'],
      ['student', 'Você'],
      ['coach', 'Miguel (coach)'],
    ],
  );
  assert.match(t.vtt, /<v Angela>Hi, tell me/);
  assert.match(t.vtt, /<v Você>Me ajuda\?/);
  assert.match(t.vtt, /<v Miguel \(coach\)>Claro!/);
  assert.match(t.md, /Falas marcadas como Miguel \(coach\) são a ajuda em português/);
  assert.doesNotMatch(t.vtt + t.md, /Sarah/);
});

test('buildTranscripts with the legacy names keeps "Sarah" and "Coach"', () => {
  const t = buildTranscripts(input(LEGACY_SPEAKER_NAMES));
  assert.deepEqual(
    t.entries.map((e) => e.name),
    ['Sarah', 'Você', 'Coach'],
  );
  assert.match(t.vtt, /<v Coach>Claro!/);
});

test('recorded coach cues (role interviewer, mode coach) get the cast coach label in the VTT', () => {
  const base = input(castSpeakerNames({ interviewer: 'nova', coach: 'ember' }));
  const t = buildTranscripts({
    ...base,
    cues: [
      { turn: 0, role: 'interviewer', mode: 'interview', text: 'Hi, tell me about yourself.', startMs: 500, endMs: 2500 },
      { turn: 2, role: 'interviewer', mode: 'coach', text: 'Claro! Tente "I work as a developer".', startMs: 9000, endMs: 12000 },
    ],
  });
  assert.match(t.vtt, /<v Michael>Hi, tell me/);
  assert.match(t.vtt, /00:00:09\.000 --> [0-9:.]+\n<v Bia \(coach\)>Claro!/);
  const d = buildTranscripts({ ...input(castSpeakerNames(DEFAULT_CAST)), cues: [{ turn: 2, role: 'interviewer', mode: 'coach', text: 'Claro!', startMs: 9000, endMs: 10000 }] });
  assert.match(d.vtt, /<v Miguel \(coach\)>/);
});
