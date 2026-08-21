import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../permissions/permissions.service';
import {
  ACTIONS,
  isValidPermission,
  PERMISSION_CATALOG,
  RESOURCES,
  resourceLabel,
  SYSTEM_ROLE_KEYS,
  SYSTEM_ROLES,
} from '../permissions/permission.constants';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';

@Injectable()
export class RolesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissionsService: PermissionsService,
  ) {}

  // ---------------------------------------------------------------------------
  // GET /customer/roles/catalog
  // ---------------------------------------------------------------------------

  getCatalog() {
    return {
      resources: RESOURCES.map((key) => ({ key, label: resourceLabel(key) })),
      actions: ACTIONS,
      permissions: PERMISSION_CATALOG,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/roles?workspaceId=
  // ---------------------------------------------------------------------------

  async listRoles(workspaceId: string) {
    const [dbRoles, memberCounts] = await Promise.all([
      this.prisma.role.findMany({
        where: { workspaceId },
        orderBy: { createdAt: 'asc' },
      }),
      this.getMemberCountsByRole(workspaceId),
    ]);

    // A system role that's been edited has a Role document keyed by its
    // system key (e.g. "owner") — that override, not the hardcoded default,
    // is what should show up in the system-roles row below.
    const dbRoleByKey = new Map(dbRoles.map((r) => [r.key, r]));

    const systemRoles = SYSTEM_ROLE_KEYS.map((key) => {
      const def = SYSTEM_ROLES[key];
      const override = dbRoleByKey.get(key);
      return {
        id: override ? override.id : key,
        key,
        name: override?.name ?? def.name,
        description: override?.description ?? def.description,
        baseRoleKey: null as string | null,
        permissions: override?.permissions ?? def.permissions,
        isSystem: true,
        memberCount: memberCounts.get(key) ?? 0,
      };
    });

    const custom = dbRoles
      .filter((role) => !SYSTEM_ROLE_KEYS.includes(role.key))
      .map((role) => this.toRoleDto(role, memberCounts.get(role.key) ?? 0));

    return [...systemRoles, ...custom];
  }

  // ---------------------------------------------------------------------------
  // GET /customer/roles/:key?workspaceId=
  // ---------------------------------------------------------------------------

  async getRoleDetail(workspaceId: string, key: string) {
    const resolved = await this.permissionsService.resolveRole(
      workspaceId,
      key,
    );
    const memberCounts = await this.getMemberCountsByRole(workspaceId);
    return {
      ...resolved,
      memberCount: memberCounts.get(resolved.key) ?? 0,
    };
  }

  // ---------------------------------------------------------------------------
  // POST /customer/roles
  // ---------------------------------------------------------------------------

  async createRole(creatorAgentId: string, dto: CreateRoleDto) {
    const baseKey = dto.baseRoleKey.toLowerCase();
    const baseRole = SYSTEM_ROLES[baseKey];
    if (!baseRole) {
      throw new BadRequestException(`Unknown base role "${dto.baseRoleKey}".`);
    }

    const key = this.slugify(dto.name);
    if (!key) {
      throw new BadRequestException(
        'Role name must contain at least one letter or number.',
      );
    }
    if (SYSTEM_ROLE_KEYS.includes(key)) {
      throw new ConflictException(
        `"${dto.name}" collides with a system role and cannot be reused.`,
      );
    }

    const existing = await this.prisma.role.findUnique({
      where: { workspaceId_key: { workspaceId: dto.workspaceId, key } },
    });
    if (existing) {
      throw new ConflictException(
        `A role named "${dto.name}" already exists in this workspace.`,
      );
    }

    const role = await this.prisma.role.create({
      data: {
        workspaceId: dto.workspaceId,
        key,
        name: dto.name,
        description: dto.description ?? null,
        baseRoleKey: baseKey,
        permissions: [...baseRole.permissions],
        createdBy: creatorAgentId,
      },
    });

    return this.toRoleDto(role, 0);
  }

  // ---------------------------------------------------------------------------
  // PATCH /customer/roles/:id
  // ---------------------------------------------------------------------------

  async updateRole(requesterAgentId: string, id: string, dto: UpdateRoleDto) {
    if (dto.permissions) {
      const invalid = dto.permissions.filter((p) => !isValidPermission(p));
      if (invalid.length > 0) {
        throw new BadRequestException(
          `Unknown permission(s): ${invalid.join(', ')}`,
        );
      }
    }

    // The frontend's role list gives a system role's `id` as its bare key
    // (e.g. "owner") until it's been edited for the first time — see
    // listRoles(). Saving one now upserts a per-workspace override rather
    // than being rejected; every role, system or custom, is editable.
    const systemKey = SYSTEM_ROLE_KEYS.find((key) => key === id.toLowerCase());
    if (systemKey) {
      return this.upsertSystemRoleOverride(requesterAgentId, systemKey, dto);
    }

    const role = await this.findRoleDocOrThrow(id, dto.workspaceId);
    const updated = await this.prisma.role.update({
      where: { id },
      data: {
        name: dto.name ?? undefined,
        description: dto.description ?? undefined,
        permissions: dto.permissions ?? undefined,
      },
    });

    const memberCounts = await this.getMemberCountsByRole(role.workspaceId);
    return this.toRoleDto(updated, memberCounts.get(updated.key) ?? 0);
  }

  private async upsertSystemRoleOverride(
    requesterAgentId: string,
    key: string,
    dto: UpdateRoleDto,
  ) {
    const def = SYSTEM_ROLES[key];
    const upserted = await this.prisma.role.upsert({
      where: { workspaceId_key: { workspaceId: dto.workspaceId, key } },
      create: {
        workspaceId: dto.workspaceId,
        key,
        name: dto.name ?? def.name,
        description: dto.description ?? def.description,
        baseRoleKey: key,
        permissions: dto.permissions ?? def.permissions,
        createdBy: requesterAgentId,
      },
      update: {
        name: dto.name ?? undefined,
        description: dto.description ?? undefined,
        permissions: dto.permissions ?? undefined,
      },
    });

    const memberCounts = await this.getMemberCountsByRole(dto.workspaceId);
    return this.toRoleDto(upserted, memberCounts.get(upserted.key) ?? 0);
  }

  // ---------------------------------------------------------------------------
  // DELETE /customer/roles/:id?workspaceId=
  // ---------------------------------------------------------------------------

  async deleteRole(id: string, workspaceId: string) {
    const role = await this.findCustomRoleOrThrow(id, workspaceId);

    const memberCounts = await this.getMemberCountsByRole(workspaceId);
    const memberCount = memberCounts.get(role.key) ?? 0;
    if (memberCount > 0) {
      throw new ConflictException(
        `${memberCount} member(s) still hold this role. Reassign them before deleting it.`,
      );
    }

    await this.prisma.role.delete({ where: { id } });
    return { message: 'Role deleted.' };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * Looks up a Role document by its Mongo _id, scoped to workspaceId. Used by
   * updateRole for the "already has an override" case, where the frontend
   * passes back the real _id from a previous edit — so this deliberately does
   * NOT reject a system-key row, unlike findCustomRoleOrThrow below (delete
   * still doesn't apply to system roles; edit does). A non-ObjectId `id` is
   * treated as "not found" rather than left to crash inside Prisma's Mongo
   * query with a raw 500.
   */
  private async findRoleDocOrThrow(
    id: string,
    workspaceId: string,
  ): Promise<Role> {
    if (!/^[0-9a-fA-F]{24}$/.test(id)) {
      throw new NotFoundException('Role not found.');
    }
    const role = await this.prisma.role.findUnique({ where: { id } });
    if (!role || role.workspaceId !== workspaceId) {
      throw new NotFoundException('Role not found.');
    }
    return role;
  }

  /**
   * Same lookup as findRoleDocOrThrow, but additionally rejects system-key
   * rows — deleting "Owner" or "Team Lead" isn't a supported operation, only
   * editing their permissions is.
   */
  private async findCustomRoleOrThrow(
    id: string,
    workspaceId: string,
  ): Promise<Role> {
    const role = await this.findRoleDocOrThrow(id, workspaceId);
    if (SYSTEM_ROLE_KEYS.includes(role.key)) {
      throw new ConflictException('System roles cannot be deleted.');
    }
    return role;
  }

  private async getMemberCountsByRole(
    workspaceId: string,
  ): Promise<Map<string, number>> {
    const members = await this.prisma.workspaceMember.findMany({
      where: { workspaceId, status: 'ACTIVE' },
      select: { role: true },
    });
    const counts = new Map<string, number>();
    for (const member of members) {
      const canonical = this.permissionsService.normalizeRoleKey(member.role);
      counts.set(canonical, (counts.get(canonical) ?? 0) + 1);
    }
    return counts;
  }

  private slugify(name: string): string {
    return name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
  }

  private toRoleDto(role: Role, memberCount: number) {
    return {
      id: role.id,
      key: role.key,
      name: role.name,
      description: role.description,
      baseRoleKey: role.baseRoleKey,
      permissions: role.permissions,
      isSystem: SYSTEM_ROLE_KEYS.includes(role.key),
      memberCount,
    };
  }
}
