export interface TrendPointDto {
  date: string;
  calls: number;
  avg_score: number;
}

export interface RecentCallDto {
  id: string;
  agent_name: string;
  duration: string;
  score: number | null;
  sentiment: string;
  status: string;
  date: string;
}

export interface MyAnalysisResponseDto {
  calls_today: number;
  avg_score: number;
  avg_pitch: string;
  avg_speech_rate: string;
  avg_sentiment: string;
  avg_duration: string;
  trends: TrendPointDto[];
  recent_calls: RecentCallDto[];
  ai_insights: string[];
}
