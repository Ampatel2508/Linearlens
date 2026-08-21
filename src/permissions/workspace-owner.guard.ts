import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { PermissionsService } from './permissions.service';

/**
 * Stricter than PermissionsGuard/@RequirePermissions: the workspace-owner
 * dashboard must be invisible to every role except the actual workspace
 * owner, including team_lead (who otherwise holds every other permission a
 * workspace grants). Reuses PermissionsService.resolveEffectivePermissions
 * so a workspace whose 'owner' system role has been explicitly overridden in
 * the Role table (isOwner becomes false in that case) is still respected.
 */
@Injectable()
export class WorkspaceOwnerGuard implements CanActivate {
  constructor(private readonly permissionsService: PermissionsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const agentId = req.user?.sub;
    if (!agentId) {
      throw new ForbiddenException('Not authenticated.');
    }

    const workspaceId = req.params?.workspaceId;
    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }

    const resolved = await this.permissionsService.resolveEffectivePermissions(
      agentId,
      workspaceId,
    );
    if (!resolved.role.isOwner) {
      throw new ForbiddenException(
        'Only the workspace owner can view this dashboard.',
      );
    }
    return true;
  }
}
