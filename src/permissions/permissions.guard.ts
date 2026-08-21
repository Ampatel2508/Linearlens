import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  PERMISSION_KEY,
  PERMISSION_SOURCE_KEY,
  PermissionSource,
} from './require-permissions.decorator';
import { PermissionsService } from './permissions.service';

/**
 * Stacks after JwtAdminGuard. Routes without @RequirePermissions() pass through
 * unchecked (authentication only) — the decorator is opt-in per-route, same as
 * every other guard in this codebase being opt-in per-controller.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly permissionsService: PermissionsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const permission = this.reflector.getAllAndOverride<string | undefined>(
      PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!permission) {
      return true;
    }

    const source =
      this.reflector.getAllAndOverride<PermissionSource | undefined>(
        PERMISSION_SOURCE_KEY,
        [context.getHandler(), context.getClass()],
      ) ?? 'workspace';

    const req = context.switchToHttp().getRequest();
    const agentId = req.user?.sub;
    if (!agentId) {
      throw new ForbiddenException('Not authenticated.');
    }

    let workspaceId: string | undefined;

    if (source === 'team') {
      const teamId =
        req.params?.teamId || req.body?.teamId || req.query?.teamId;
      if (!teamId) {
        throw new BadRequestException('teamId is required.');
      }
      workspaceId =
        await this.permissionsService.resolveWorkspaceIdForTeam(teamId);
    } else {
      workspaceId =
        req.body?.workspaceId ||
        req.query?.workspaceId ||
        req.params?.workspaceId;
    }

    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }

    await this.permissionsService.assertPermission(
      agentId,
      workspaceId,
      permission,
    );
    return true;
  }
}
