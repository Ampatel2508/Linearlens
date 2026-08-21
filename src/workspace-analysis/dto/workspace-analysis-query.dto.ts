import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString } from 'class-validator';

export class WorkspaceAnalysisQueryDto {
  @IsOptional()
  @IsString()
  time_filter?: string;

  // Client's Date.prototype.getTimezoneOffset() value, used to resolve
  // "Today"/"Calls Today" against the workspace's local day instead of UTC.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  tz_offset_minutes?: number;
}
