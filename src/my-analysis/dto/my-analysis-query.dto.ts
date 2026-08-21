import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class MyAnalysisQueryDto {
  @IsNotEmpty()
  @IsString()
  workspaceId!: string;

  @IsOptional()
  @IsString()
  time_filter?: string;

  // Client's Date.prototype.getTimezoneOffset() value, used to resolve
  // "Today"/"Calls Today" against the agent's local day instead of UTC.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  tz_offset_minutes?: number;
}
