import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAdminGuard } from '../auth/jwt-admin.guard';
import { PermissionsGuard } from '../permissions/permissions.guard';
import { RequirePermissions } from '../permissions/require-permissions.decorator';
import { TeamAnalysisService } from './team-analysis.service';
import { TeamAnalysisQueryDto } from './dto/team-analysis-query.dto';

@Controller('customer')
@UseGuards(JwtAdminGuard, PermissionsGuard)
export class TeamAnalysisController {
  constructor(private readonly service: TeamAnalysisService) {}

  // Previously had zero ownership check — any authenticated agent could read
  // any team's analysis by guessing a teamId. Now resolved to the owning
  // workspace and gated on team:view like every other team-scoped read.
  @Get('teams/:teamId/analysis')
  @RequirePermissions('team:view', 'team')
  getAnalysis(
    @Param('teamId') teamId: string,
    @Query() query: TeamAnalysisQueryDto,
  ) {
    return this.service.getTeamAnalysis(
      teamId,
      query.time_filter ?? '7 Days',
      query.tz_offset_minutes,
    );
  }
}
