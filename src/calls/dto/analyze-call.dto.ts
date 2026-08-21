import { IsArray, IsIn, IsOptional, IsString } from 'class-validator';
import { Transform } from 'class-transformer';

function toStringArray({ value }: { value: unknown }): string[] {
  if (value === undefined || value === null || value === '') return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr.map((v) => String(v)).filter((v) => v.trim().length > 0);
}

export class AnalyzeCallDto {
  @IsString()
  workspaceId: string;

  @IsOptional()
  @IsString()
  teamId?: string;

  @Transform(toStringArray)
  @IsArray()
  @IsString({ each: true })
  rubricIds: string[] = [];

  @Transform(toStringArray)
  @IsArray()
  @IsString({ each: true })
  customQuestions: string[] = [];

  @IsOptional()
  @IsIn(['english', 'hindi', 'gujarati'])
  suggestionLanguage?: 'english' | 'hindi' | 'gujarati';

  @IsOptional()
  @IsString()
  callContext?: string;

  @IsOptional()
  @IsString()
  agentName?: string;

  @IsOptional()
  @IsString()
  customerName?: string;

  @IsOptional()
  @IsString()
  mobileNumber?: string;
}
