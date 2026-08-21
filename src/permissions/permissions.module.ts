import { Module } from '@nestjs/common';
import { PermissionsService } from './permissions.service';
import { PermissionsGuard } from './permissions.guard';
import { WorkspaceOwnerGuard } from './workspace-owner.guard';

@Module({
  providers: [PermissionsService, PermissionsGuard, WorkspaceOwnerGuard],
  exports: [PermissionsService, PermissionsGuard, WorkspaceOwnerGuard],
})
export class PermissionsModule {}
