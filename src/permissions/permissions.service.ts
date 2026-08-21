import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  ALL_PERMISSIONS,
  LEGACY_ROLE_ALIASES,
  SYSTEM_ROLES,
} from './permission.constants';

export interface ResolvedRole {
  key: string;
  name: string;
  description?: string | null;
  permissions: string[];
  isSystem: boolean;
  isOwner: boolean;
}

export interface EffectivePermissions {
  member: { id: string; agentId: string; workspaceId: string; role: string };
  role: ResolvedRole;
  permissions: Set<string>;
}

/**
 * Single source of truth for customer-side authorization. Everything that used
 * to be an inline `['OWNER','TEAM_LEAD'].includes(member.role.toUpperCase())`
 * check in CallsService now goes through `assertPermission`/`resolveRole` here.
 */
@Injectable()
export class PermissionsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Same membership lookup CallsService.resolveMembership already performs. */
  async resolveMembership(agentId: string, workspaceId: string) {
    const member = await this.prisma.workspaceMember.findFirst({
      where: { agentId, workspaceId, status: 'ACTIVE' },
    });
    if (!member) {
      throw new ForbiddenException('You do not have access to this workspace.');
    }
    return member;
  }

  /**
   * Lower-cases a role key and applies the legacy alias map. Public because
   * RolesService needs the same canonicalization to tally member counts per
   * role without duplicating the alias table.
   */
  normalizeRoleKey(roleKey: string): string {
    const normalized = roleKey.trim().toLowerCase();
    return LEGACY_ROLE_ALIASES[normalized] ?? normalized;
  }

  /**
   * Resolves a role key to its permission set. All four system roles (owner,
   * team_lead, agent, viewer) are editable per workspace — editing one saves a
   * `Role` document keyed by that system key, which is what this checks first.
   * Absent an override, the hardcoded default in SYSTEM_ROLES applies. Custom
   * roles are plain workspace-scoped `Role` rows with a non-system key. Legacy
   * UPPERCASE values (OWNER, MEMBER, ADMIN, ...) resolve via the alias map with
   * no data migration required.
   */
  async resolveRole(
    workspaceId: string,
    roleKey: string,
  ): Promise<ResolvedRole> {
    const canonicalKey = this.normalizeRoleKey(roleKey);

    const dbRole = await this.prisma.role.findUnique({
      where: { workspaceId_key: { workspaceId, key: canonicalKey } },
    });

    if (dbRole) {
      return {
        key: dbRole.key,
        name: dbRole.name,
        description: dbRole.description,
        permissions: dbRole.permissions,
        isSystem: !!SYSTEM_ROLES[dbRole.key],
        // Once a system role has an explicit saved override, that permission
        // list is authoritative — no more automatic "owner always has
        // everything" bypass. Every role, owner included, is genuinely
        // editable rather than silently ignored once saved.
        isOwner: false,
      };
    }

    const systemRole = SYSTEM_ROLES[canonicalKey];
    if (systemRole) {
      return {
        key: systemRole.key,
        name: systemRole.name,
        description: systemRole.description,
        permissions: systemRole.permissions,
        isSystem: true,
        isOwner: !!systemRole.isOwner,
      };
    }

    throw new BadRequestException(`Unknown role "${roleKey}".`);
  }

  /**
   * effective = owner ? ALL : rolePermissions ∪ grantedPermissions − revokedPermissions
   */
  async resolveEffectivePermissions(
    agentId: string,
    workspaceId: string,
  ): Promise<EffectivePermissions> {
    const member = await this.resolveMembership(agentId, workspaceId);
    const role = await this.resolveRole(workspaceId, member.role);

    const permissions = role.isOwner
      ? new Set(ALL_PERMISSIONS)
      : new Set(role.permissions);

    if (!role.isOwner) {
      for (const granted of member.grantedPermissions) permissions.add(granted);
      for (const revoked of member.revokedPermissions)
        permissions.delete(revoked);
    }

    return { member, role, permissions };
  }

  async assertPermission(
    agentId: string,
    workspaceId: string,
    permission: string,
  ): Promise<EffectivePermissions> {
    const resolved = await this.resolveEffectivePermissions(
      agentId,
      workspaceId,
    );
    if (!resolved.permissions.has(permission)) {
      throw new ForbiddenException(
        `You do not have permission to perform this action (${permission}).`,
      );
    }
    return resolved;
  }

  /** Used by @RequirePermissions(..., 'team') to resolve workspaceId from a bare teamId. */
  async resolveWorkspaceIdForTeam(teamId: string): Promise<string> {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { workspaceId: true },
    });
    if (!team) {
      throw new NotFoundException('Team not found');
    }
    return team.workspaceId;
  }
}
