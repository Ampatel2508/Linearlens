import { ArrayNotEmpty, IsArray, IsString } from 'class-validator';

export class DeleteCallsDto {
  @IsString()
  workspaceId: string;

  @IsArray()
  @IsString({ each: true })
  @ArrayNotEmpty()
  callIds: string[];
}
