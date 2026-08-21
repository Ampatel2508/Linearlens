import { IsIn, IsOptional, IsString } from 'class-validator';

export class CreateTeamDto {
  @IsString()
  name: string;

  @IsString()
  workspaceId: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  color?: string;

  @IsOptional()
  @IsIn(['SALES', 'SUPPORT', 'COLLECTIONS', 'QA', 'CUSTOM'])
  teamType?: string;

  @IsOptional()
  @IsString()
  defaultLanguage?: string;
}
