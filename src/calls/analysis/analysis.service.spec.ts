import {
  AnalysisService,
  findEvidenceLine,
  splitTranscriptForEvidence,
} from './analysis.service';
import { RubricsService } from './rubrics.service';
import { ValidationError } from './errors';
import { CoverageResult, TeamQuestionInput, TopicItem } from './types';

/**
 * Pins the evidence-gating fix: a topic must never earn score/coverage credit on
 * an evaluator's self-reported score alone. Credit requires a verified transcript
 * match via findEvidenceLine (exercised indirectly here through applyCoverageResults).
 */
describe('AnalysisService.applyCoverageResults', () => {
  const service = new AnalysisService(
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
  );

  const evalLines = [
    '[00:05][Agent]: Thank you for calling, this call may be recorded for quality purposes.',
    '[00:12][Customer]: Sure, go ahead.',
    '[00:20][Agent]: Can I confirm your account number ending in 4321?',
  ];

  function makeTopic(overrides: Partial<TopicItem> = {}): TopicItem {
    return {
      id: 'P-1',
      name: 'Consent Disclosure',
      text: 'Agent discloses that the call may be recorded.',
      language: 'en',
      source: 'rubric',
      covered: false,
      evidence_lines: [],
      weight: 10,
      scoring_guide: {},
      ...overrides,
    };
  }

  it('zeroes score and coverage when the evaluator returns no evidence_quote', () => {
    const topic = makeTopic();
    const results: CoverageResult[] = [
      { parameter_id: 'P-1', score: 9, evidence_quote: null },
    ];

    service.applyCoverageResults([topic], results, evalLines);

    expect(topic.score).toBe(0);
    expect(topic.covered).toBe(false);
    expect(topic.evidence_lines).toEqual([]);
  });

  it('zeroes score and coverage when the quote is "none"', () => {
    const topic = makeTopic();
    const results: CoverageResult[] = [
      { parameter_id: 'P-1', score: 8, evidence_quote: 'none' },
    ];

    service.applyCoverageResults([topic], results, evalLines);

    expect(topic.score).toBe(0);
    expect(topic.covered).toBe(false);
  });

  it('zeroes score and coverage when the quote is hallucinated (no transcript match)', () => {
    const topic = makeTopic();
    const results: CoverageResult[] = [
      {
        parameter_id: 'P-1',
        score: 10,
        evidence_quote:
          'I fully explained the refund policy and the customer agreed enthusiastically.',
      },
    ];

    service.applyCoverageResults([topic], results, evalLines);

    expect(topic.score).toBe(0);
    expect(topic.covered).toBe(false);
    expect(topic.evidence_lines).toEqual([]);
  });

  it('zeroes score and coverage for _failed evaluator results regardless of any stray fields', () => {
    const topic = makeTopic();
    const results: CoverageResult[] = [
      {
        parameter_id: 'P-1',
        score: 7,
        evidence_quote: 'go ahead',
        _failed: true,
      },
    ];

    service.applyCoverageResults([topic], results, evalLines);

    expect(topic.score).toBe(0);
    expect(topic.covered).toBe(false);
  });

  it('preserves score and marks covered when the quote is verified in the transcript', () => {
    const topic = makeTopic();
    const results: CoverageResult[] = [
      {
        parameter_id: 'P-1',
        score: 9,
        evidence_quote: 'this call may be recorded for quality purposes',
        evidence_timestamp: null,
      },
    ];

    service.applyCoverageResults([topic], results, evalLines);

    expect(topic.score).toBe(9);
    expect(topic.covered).toBe(true);
    expect(topic.evidence_lines).toEqual([evalLines[0]]);
    expect(topic.evidence_timestamp).toBe('00:05');
  });

  it('applies the same gate to custom (unweighted) topics', () => {
    const topic = makeTopic({
      source: 'custom',
      weight: 0,
      scoring_guide: {},
    });
    const results: CoverageResult[] = [
      { parameter_id: 'P-1', score: 6, evidence_quote: null },
    ];

    service.applyCoverageResults([topic], results, evalLines);

    expect(topic.score).toBeNull();
    expect(topic.covered).toBe(false);
  });

  it('treats a missing coverage result the same as no evidence', () => {
    const topic = makeTopic();

    service.applyCoverageResults([topic], [], evalLines);

    expect(topic.score).toBe(0);
    expect(topic.covered).toBe(false);
  });

  it('marks a translated (unmatchable) evidence_quote as _evidence_unverified, distinct from "no evidence at all"', () => {
    const topic = makeTopic();
    const result: CoverageResult = {
      parameter_id: 'P-1',
      score: 9,
      // A Gujarati translation of the English transcript line above — this is
      // exactly what the old evaluatorEvidenceLanguageInstruction told the
      // model to produce, and it can never be found verbatim in evalLines.
      evidence_quote: 'આ કૉલ ગુણવત્તા હેતુ માટે રેકોર્ડ થઈ શકે છે',
    };

    service.applyCoverageResults([topic], [result], evalLines);

    expect(topic.score).toBe(0);
    expect(topic.covered).toBe(false);
    expect(topic.evidence).toBeNull();
    expect(result._evidence_unverified).toBe(true);
  });

  it('allows a score without a verified quote when requires_evidence is explicitly false', () => {
    const topic = makeTopic({ requires_evidence: false });
    const results: CoverageResult[] = [
      { parameter_id: 'P-1', score: 8, evidence_quote: null },
    ];

    service.applyCoverageResults([topic], results, evalLines);

    expect(topic.score).toBe(8);
    expect(topic.covered).toBe(true);
  });
});

/**
 * Pins the fix for selecting a rubric (e.g. the QA discovery rubric) producing a
 * topic list dominated by unrelated team questions instead of the rubric's own
 * parameters — a rubric selection now scopes the analysis rather than merely
 * appending to it.
 */
describe('AnalysisService.buildTopicList', () => {
  const rubrics = new RubricsService();
  const service = new AnalysisService(
    undefined as never,
    undefined as never,
    undefined as never,
    rubrics,
    undefined as never,
    undefined as never,
  );

  function makeTeamQuestions(count: number): TeamQuestionInput[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `tq_${i}`,
      text: `Team question ${i}`,
      name: `Team Question ${i}`,
      description: `Team question ${i}`,
      weight: 5,
      scoringGuide: null,
    }));
  }

  it('selecting a rubric by team_type alias ("qa") drops team questions and returns only the rubric params', () => {
    const teamQuestions = makeTeamQuestions(20);

    const [topics, hasRubric] = service.buildTopicList(
      ['qa'],
      [],
      teamQuestions,
    );

    expect(hasRubric).toBe(true);
    expect(topics).toHaveLength(10);
    expect(topics.every((t) => t.source === 'rubric')).toBe(true);
    expect(topics.map((t) => t.id).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `P-QA${i + 1}`).sort(),
    );
    const totalWeight = topics.reduce((sum, t) => sum + t.weight, 0);
    expect(totalWeight).toBeCloseTo(100, 5);
  });

  it('selecting a rubric by its canonical rubric_id ("qa_v1") behaves the same and includes custom questions', () => {
    const teamQuestions = makeTeamQuestions(20);

    const [topics] = service.buildTopicList(
      ['qa_v1'],
      ['Anything else you would add?'],
      teamQuestions,
    );

    expect(topics).toHaveLength(11);
    expect(
      topics.filter((t) => t.source === 'custom').map((t) => t.text),
    ).toEqual(['Anything else you would add?']);
    expect(topics.filter((t) => t.source === 'team_question')).toHaveLength(0);
  });

  it('with no rubric selected, behaves as before: team questions plus custom questions', () => {
    const teamQuestions = makeTeamQuestions(3);

    const [topics, hasRubric] = service.buildTopicList(
      [],
      ['Extra question?'],
      teamQuestions,
    );

    expect(hasRubric).toBe(true); // team questions here carry weight > 0
    expect(topics.filter((t) => t.source === 'team_question')).toHaveLength(3);
    expect(topics.filter((t) => t.source === 'custom')).toHaveLength(1);
  });

  it('an unknown rubric id throws ValidationError instead of silently producing team-question-only topics', () => {
    expect(() =>
      service.buildTopicList(['qaa'], [], makeTeamQuestions(5)),
    ).toThrow(ValidationError);
  });
});

describe('AnalysisService.findEvidenceLine — mis-attribution regression', () => {
  // Reproduces the sample payload where an unrelated IVR fragment
  // ("No arrest. Still are refused press charges.") was cited as evidence for
  // both P-QA1 ("Current QA Handling") and P-QA3 ("Internal vs External QA").
  const ivrLines = [
    '[00:00][Customer]: Welcome. Thank you for calling Appnovation.',
    '[00:36][Agent]: director named Wood.',
    '[00:42][Agent]: No arrest. Still are refused press charges.',
    '[00:45][Customer]: Thank you for calling Appnovation. Please choose from the following options.',
  ];

  it('does not attach the IVR filler line as evidence for an unrelated QA discovery question', () => {
    const quote =
      "Did the agent ask about the prospect's current QA processes, tools, and testing setup across products or projects?";
    expect(findEvidenceLine(quote, ivrLines)).toBeNull();
  });

  it('does not match on short generic lines shared across unrelated quotes', () => {
    expect(
      findEvidenceLine('director named Wood', [
        '[00:42][Agent]: No arrest. Still are refused press charges.',
      ]),
    ).toBeNull();
  });
});

/**
 * Pins the fix for "every topic scores 0 even though the transcript is fine".
 *
 * The evidence gate in applyCoverageResults discards the evaluator's score
 * unless findEvidenceLine can locate the quote, so any matcher blind spot shows
 * up as a uniformly-zero scorecard rather than as an error. Each case below was
 * such a blind spot.
 */
describe('AnalysisService.findEvidenceLine — verification blind spots', () => {
  const hindiLines = [
    '[00:12][Agent]: नमस्ते सर, मैं ABC बैंक से बोल रहा हूं। आपका खाता नंबर बता सकते हैं?',
    '[00:30][Customer]: हां जी, बताइए।',
  ];

  it('matches a Devanagari quote — the ASCII-only tokenizer stripped every Indic character, so no Hindi call could ever verify evidence', () => {
    expect(
      findEvidenceLine('नमस्ते सर मैं ABC बैंक से बोल रहा हूं', hindiLines),
    ).toBe(hindiLines[0]);
  });

  it('matches a Devanagari quote via token overlap when the model reorders words', () => {
    expect(findEvidenceLine('मैं ABC बैंक से बोल रहा हूं सर', hindiLines)).toBe(
      hindiLines[0],
    );
  });

  it('still rejects an unrelated Devanagari quote — the unicode fix must not make matching promiscuous', () => {
    expect(
      findEvidenceLine(
        'मैंने ग्राहक को रिफंड नीति समझाई और शुल्क बताया',
        hindiLines,
      ),
    ).toBeNull();
  });

  const englishLines = [
    '[00:05][Agent]: Thank you for calling, this call may be recorded for quality purposes.',
    '[00:12][Customer]: Sure, go ahead.',
  ];

  it('matches when the model copies the [MM:SS][Speaker] prefix into the quote, as the prompt format invites', () => {
    expect(findEvidenceLine(englishLines[0], englishLines)).toBe(
      englishLines[0],
    );
  });

  it('matches through cosmetic re-punctuation of an otherwise verbatim quote', () => {
    expect(
      findEvidenceLine(
        '“this call may be recorded —  for quality purposes!!”',
        englishLines,
      ),
    ).toBe(englishLines[0]);
  });
});

describe('splitTranscriptForEvidence', () => {
  it('breaks an undiarized wall-of-text transcript into sentence-level proof lines', () => {
    const flat =
      'Thank you for calling Acme support, my name is Priya. ' +
      'Can I please confirm the account number ending in 4321 before we proceed? ' +
      'I have raised a replacement request and you will receive it within five working days. ' +
      'Is there anything else I can help you with today?';

    const lines = splitTranscriptForEvidence(flat);

    expect(lines.length).toBe(4);
    expect(lines[1]).toContain('4321');
  });

  it('splits Devanagari sentences on the danda', () => {
    const flat =
      'नमस्ते सर, मैं ABC बैंक से बोल रहा हूं और आपकी सहायता के लिए उपलब्ध हूं। ' +
      'आपका खाता नंबर बता सकते हैं ताकि मैं विवरण देख सकूं। ' +
      'आपकी शिकायत दर्ज कर ली गई है और तीन दिन में समाधान हो जाएगा।';

    expect(splitTranscriptForEvidence(flat).length).toBe(3);
  });

  it('yields a usable haystack for a flat transcript, so evidence verifies instead of zeroing every topic', () => {
    const flat =
      'Thank you for calling Acme support, my name is Priya. ' +
      'Can I please confirm the account number ending in 4321 before we proceed? ' +
      'I have raised a replacement request and you will receive it within five working days. ' +
      'Is there anything else I can help you with today?';

    const lines = splitTranscriptForEvidence(flat);

    expect(
      findEvidenceLine('confirm the account number ending in 4321', lines),
    ).toContain('4321');
  });
});
