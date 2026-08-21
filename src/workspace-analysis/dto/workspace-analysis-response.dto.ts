export interface LeaderboardEntryDto {
  id: string;
  name: string;
  score: number;
  call_count: number;
  top_call_id: string | null;
}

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

export interface TeamPerformanceDto {
  team_id: string;
  team_name: string;
  team_type: string;
  call_count: number;
  avg_score: number;
}

export interface WorkspaceAnalysisResponseDto {
  calls_today: number;
  avg_score: number;
  avg_sentiment: string;
  avg_duration: string;
  team_performance: TeamPerformanceDto[];
  leaderboard: LeaderboardEntryDto[];
  needs_coaching: LeaderboardEntryDto[];
  trends: TrendPointDto[];
  recent_calls: RecentCallDto[];
  ai_insights: string[];
}
