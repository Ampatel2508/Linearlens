import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { TeamInsightsService } from './team-insights.service';

@Injectable()
export class TeamInsightsCronService {
  private readonly logger = new Logger(TeamInsightsCronService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly insights: TeamInsightsService,
  ) {}

  // Fires at minute 0 of hours 0, 8, 16 UTC (every 8 hours)
  @Cron('0 0,8,16 * * *')
  async refreshAllTeamInsights(): Promise<void> {
    this.logger.log('Starting 8-hour team insights refresh...');
    try {
      const teams = await this.prisma.team.findMany({
        where: { isActive: true },
        select: { id: true },
      });
      this.logger.log(`Refreshing insights for ${teams.length} active teams`);

      for (const team of teams) {
        try {
          await this.insights.generateAndCacheInsights(team.id);
        } catch (err) {
          this.logger.error(
            `Failed to refresh insights for team ${team.id}: ${err}`,
          );
        }
        // 2-second inter-team delay to respect Gemini rate limits
        await new Promise((r) => setTimeout(r, 2000));
      }
      this.logger.log('Team insights refresh complete.');
    } catch (err) {
      this.logger.error(`Cron job failed: ${err}`);
    }
  }
}
