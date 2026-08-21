import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { AdminModule } from './admin/admin.module';
import { CallsModule } from './calls/calls.module';
import { UserWorkspacesModule } from './workspaces/workspaces.module';
import { TeamAnalysisModule } from './team-analysis/team-analysis.module';
import { WorkspaceAnalysisModule } from './workspace-analysis/workspace-analysis.module';
import { MyAnalysisModule } from './my-analysis/my-analysis.module';
import { PermissionsModule } from './permissions/permissions.module';
import { RolesModule } from './roles/roles.module';
import { AuditLogModule } from './audit-log/audit-log.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    AdminModule,
    CallsModule,
    UserWorkspacesModule,
    TeamAnalysisModule,
    WorkspaceAnalysisModule,
    MyAnalysisModule,
    PermissionsModule,
    RolesModule,
    AuditLogModule,
  ],
})
export class AppModule {}
