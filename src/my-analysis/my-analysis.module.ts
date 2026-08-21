import { Module } from '@nestjs/common';
import { MyAnalysisController } from './my-analysis.controller';
import { MyAnalysisService } from './my-analysis.service';
import { CallsModule } from '../calls/calls.module';

@Module({
  imports: [CallsModule],
  controllers: [MyAnalysisController],
  providers: [MyAnalysisService],
})
export class MyAnalysisModule {}
