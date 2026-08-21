import { applyDecorators, SetMetadata } from '@nestjs/common';

export const PERMISSION_KEY = 'requiredPermission';
export const PERMISSION_SOURCE_KEY = 'requiredPermissionSource';

/**
 * `'workspace'` (default) — PermissionsGuard reads `workspaceId` from the
 * request body, then query, then route params (in that order).
 *
 * `'team'` — for routes that only carry a `teamId` (e.g. team questions,
 * team analysis). The guard resolves the owning workspace via
 * `PermissionsService.resolveWorkspaceIdForTeam` before checking the permission.
 */
export type PermissionSource = 'workspace' | 'team';

export function RequirePermissions(
  permission: string,
  source: PermissionSource = 'workspace',
) {
  return applyDecorators(
    SetMetadata(PERMISSION_KEY, permission),
    SetMetadata(PERMISSION_SOURCE_KEY, source),
  );
}
