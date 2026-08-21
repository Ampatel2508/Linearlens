import { IsOptional, IsString } from 'class-validator';
import { Type } from 'class-transformer';

export class UserListItemDto {
  id: string;
  name: string;
  email: string;
  role: string;
  status: 'active' | 'suspended';
  createdAt: string;
  lastLoginAt: string | null;
  lastActivityAt: string | null;
  totalCalls: number;
  workspaceCount: number;
}

export class UserListResponseDto {
  data: UserListItemDto[];
  total: number;
  page: number;
  limit: number;
}

export class UserListQueryDto {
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
  sortBy?: 'name' | 'signupDate' | 'lastLogin' | 'lastActivity' | 'callCount';

  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc';
}
