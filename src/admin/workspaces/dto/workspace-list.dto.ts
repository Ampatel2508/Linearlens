import { IsOptional, IsString } from 'class-validator';
import { Type } from 'class-transformer';

export class WorkspaceListItemDto {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  lastActivityAt: string | null;
  ownerName: string;
  ownerEmail: string;
  totalTeams: number;
  totalMembers: number;
  totalCalls: number;
}

export class WorkspaceListResponseDto {
  data: WorkspaceListItemDto[];
  total: number;
  page: number;
  limit: number;
}

export class WorkspaceListQueryDto {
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
  sortBy?:
    'name' | 'createdAt' | 'lastActivity' | 'totalCalls' | 'totalMembers';

  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc';
}
