import { Module } from '@nestjs/common';
import { TeamAnalysisController } from './team-analysis.controller';
import { TeamAnalysisService } from './team-analysis.service';
import { TeamInsightsService } from './team-insights.service';
import { TeamInsightsCronService } from './team-insights-cron.service';
import { CallsModule } from '../calls/calls.module';
import { PermissionsModule } from '../permissions/permissions.module';

@Module({
  imports: [CallsModule, PermissionsModule],
  controllers: [TeamAnalysisController],
  providers: [
    TeamAnalysisService,
    TeamInsightsService,
    TeamInsightsCronService,
  ],
})
export class TeamAnalysisModule {}
