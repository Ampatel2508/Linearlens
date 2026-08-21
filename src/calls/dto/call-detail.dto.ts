import { AnalyzeCallResult, TopicItem } from '../analysis/types';

/** Per-parameter score persisted in CallScore.teams — a superset of the source's
 * `normalize_and_group_topics` shape so the detail view can be fully reconstructed. */
export interface StoredParameterScore {
  parameter_id: string;
  parameter_name: string;
  text: string;
  source: TopicItem['source'];
  weight: number;
  covered: boolean;
  score: number | null;
  evidence_quote: string | null;
  evidence_timestamp: string | null;
  evidence_lines: string[];
  coaching_note: string | null;
}

export type StoredTeamsJson = Record<string, StoredParameterScore[]>;

/**
 * `acoustic_analysis` is omitted deliberately. It is O(segments), repeats each segment's
 * text, and reaches several MB on a long call — this is the hot read path, hit on every
 * call-page open. The client lazy-loads it from GET /customer/calls/:id/acoustic when
 * the acoustic tab is opened, and renders an informative empty state when it is null.
 */
export interface CallDetailDto extends Omit<
  AnalyzeCallResult,
  'file_metadata' | 'call_id' | 'acoustic_analysis'
> {
  id: string;
  agentName: string;
  customerName: string | null;
  mobileNumber: string | null;
  callDate: string;
  processingStatus: string;
  flaggedForReview: boolean;
  suggestionLanguage: string | null;
}
