import { Module } from '@nestjs/common';

import { AcousticService } from './analysis/acoustic.service';
import { AnalysisConfigService } from './analysis/analysis-config.service';
import { AnalysisService } from './analysis/analysis.service';
import { GeminiService } from './analysis/gemini.service';
import { RubricsService } from './analysis/rubrics.service';
import { SarvamService } from './analysis/sarvam.service';
import { SpeakerRolesService } from './analysis/speaker-roles.service';
import { CallsController } from './calls.controller';
import { CallsService } from './calls.service';
import { EmailModule } from '../email/email.module';
import { PermissionsModule } from '../permissions/permissions.module';
import { AuditLogModule } from '../audit-log/audit-log.module';

@Module({
  imports: [EmailModule, PermissionsModule, AuditLogModule],
  controllers: [CallsController],
  providers: [
    CallsService,
    AnalysisService,
    SarvamService,
    GeminiService,
    AcousticService,
    RubricsService,
    AnalysisConfigService,
    SpeakerRolesService,
  ],
  exports: [GeminiService, AnalysisConfigService, PermissionsModule],
})
export class CallsModule {}
