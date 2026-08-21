import { IsIn, IsOptional, IsString } from 'class-validator';
import { Type } from 'class-transformer';

export class ListCallsQueryDto {
  @IsString()
  workspaceId: string;

  @IsOptional()
  @IsString()
  teamId?: string;

  @IsOptional()
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  limit?: number;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  sortBy?: string;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc';
}

export interface CallCardItemDto {
  id: string;
  title: string;
  teamId: string;
  teamName: string;
  teamType: string;
  durationSec: number;
  status: 'processing' | 'ready' | 'failed';
  sentiment: 'positive' | 'neutral' | 'negative' | null;
  participantName: string;
  agentName: string;
  customerName: string | null;
  createdAt: string;
  commentCount: number;
}

export interface PaginatedResponseDto<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
}

export interface CurrentUserDto {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface CustomerTeamDto {
  id: string;
  name: string;
  teamType: string;
  totalCalls: number;
}

export interface CustomerWorkspaceDto {
  id: string;
  name: string;
  slug: string;
  /** Canonical role key — a system role ('owner'/'team_lead'/'agent'/'viewer') or a custom Role.key. */
  role: string;
  /** Effective permission keys for this member in this workspace (role ∪ granted − revoked). */
  permissions: string[];
  /** True only for the actual workspace owner — gates the owner-only analytics dashboard. */
  isOwner: boolean;
  plan: string;
  teams: CustomerTeamDto[];
}
