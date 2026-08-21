import { IsOptional, IsString } from 'class-validator';

export class GenerateTeamQuestionsDto {
  @IsOptional()
  @IsString()
  customTopic?: string;
}
