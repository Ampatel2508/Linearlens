import { Module } from '@nestjs/common';
import { WorkspaceAnalysisController } from './workspace-analysis.controller';
import { WorkspaceAnalysisService } from './workspace-analysis.service';
import { WorkspaceInsightsService } from './workspace-insights.service';
import { WorkspaceInsightsCronService } from './workspace-insights-cron.service';
import { CallsModule } from '../calls/calls.module';
import { PermissionsModule } from '../permissions/permissions.module';

@Module({
  imports: [CallsModule, PermissionsModule],
  controllers: [WorkspaceAnalysisController],
  providers: [
    WorkspaceAnalysisService,
    WorkspaceInsightsService,
    WorkspaceInsightsCronService,
  ],
})
export class WorkspaceAnalysisModule {}
