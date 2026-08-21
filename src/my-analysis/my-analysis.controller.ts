import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAdminGuard } from '../auth/jwt-admin.guard';
import { MyAnalysisService } from './my-analysis.service';
import { MyAnalysisQueryDto } from './dto/my-analysis-query.dto';

@Controller('customer')
@UseGuards(JwtAdminGuard)
export class MyAnalysisController {
  constructor(private readonly service: MyAnalysisService) {}

  @Get('me/analysis')
  getMyAnalysis(@Req() req: any, @Query() query: MyAnalysisQueryDto) {
    return this.service.getMyAnalysis(
      req.user.sub,
      query.workspaceId,
      query.time_filter ?? '7 Days',
      query.tz_offset_minutes,
    );
  }
}
