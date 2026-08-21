import {
  parseLlmJsonObject,
  tryParseTruncatedJsonObject,
} from './llm-json.util';

/**
 * These pin the salvage path added for sarvam-30b's reasoning-token exhaustion: a
 * short/low-signal transcript can make the model spend its whole budget "thinking"
 * and get cut off (finish_reason: 'length') before closing its JSON answer. Without
 * salvage, every topic in a call falls back to the same generic "evaluation failed"
 * placeholder instead of a real, if imperfect, score.
 */
describe('tryParseTruncatedJsonObject', () => {
  it('recovers an object truncated mid-value (missing closing braces)', () => {
    const truncated =
      '{"parameter_id":"P-S1","score":3,"reasoning":"No greeting given';
    const result = tryParseTruncatedJsonObject(truncated);
    expect(result).toEqual({
      parameter_id: 'P-S1',
      score: 3,
      reasoning: 'No greeting given',
    });
  });

  it('recovers an object truncated after a complete field but before the closing brace', () => {
    const truncated =
      '{"parameter_id":"team_q_0","score":0,"evidence_quote":null,';
    const result = tryParseTruncatedJsonObject(truncated);
    expect(result?.parameter_id).toBe('team_q_0');
    expect(result?.score).toBe(0);
  });

  it('returns null for a complete object (nothing to salvage)', () => {
    const complete = '{"parameter_id":"P-S1","score":9}';
    expect(tryParseTruncatedJsonObject(complete)).toBeNull();
  });

  it('returns null when the fragment cannot be repaired into valid JSON', () => {
    const garbage = 'not json at all';
    expect(tryParseTruncatedJsonObject(garbage)).toBeNull();
  });

  it('strips markdown fences and <think> blocks before salvaging, like parseLlmJsonObject', () => {
    const truncated =
      '<think>reasoning about the call...\n```json\n{"parameter_id":"P-S2","score":5';
    const result = tryParseTruncatedJsonObject(truncated);
    expect(result).toEqual({ parameter_id: 'P-S2', score: 5 });
  });
});

describe('parseLlmJsonObject (regression guard)', () => {
  it('still parses a well-formed response unaffected by the new salvage helper', () => {
    const raw = '{"parameter_id":"P-S1","score":8,"reasoning":"Clear intro."}';
    expect(parseLlmJsonObject(raw)).toEqual({
      parameter_id: 'P-S1',
      score: 8,
      reasoning: 'Clear intro.',
    });
  });
});
