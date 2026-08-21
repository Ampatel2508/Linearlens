import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAdminGuard } from '../auth/jwt-admin.guard';
import { WorkspaceOwnerGuard } from '../permissions/workspace-owner.guard';
import { WorkspaceAnalysisService } from './workspace-analysis.service';
import { WorkspaceAnalysisQueryDto } from './dto/workspace-analysis-query.dto';

@Controller('customer/workspaces')
@UseGuards(JwtAdminGuard, WorkspaceOwnerGuard)
export class WorkspaceAnalysisController {
  constructor(private readonly service: WorkspaceAnalysisService) {}

  // Owner-only — WorkspaceOwnerGuard rejects every other role, unlike the
  // team-level analysis endpoint which admits owner and team_lead alike.
  @Get(':workspaceId/analysis')
  getAnalysis(
    @Param('workspaceId') workspaceId: string,
    @Query() query: WorkspaceAnalysisQueryDto,
  ) {
    return this.service.getWorkspaceAnalysis(
      workspaceId,
      query.time_filter ?? '7 Days',
      query.tz_offset_minutes,
    );
  }
}
