import { BadRequestException, ForbiddenException } from '@nestjs/common';

import { PermissionsService } from './permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import { ALL_PERMISSIONS, SYSTEM_ROLES } from './permission.constants';

/**
 * These tests pin the authorization math that replaced the old scattered
 * `['OWNER','TEAM_LEAD'].includes(member.role.toUpperCase())` checks in
 * CallsService: owner bypass, role ∪ granted − revoked, legacy UPPERCASE role
 * values resolving with no data migration, and custom-role lookups.
 */

interface FakeMember {
  id: string;
  agentId: string;
  workspaceId: string;
  role: string;
  status: string;
  grantedPermissions: string[];
  revokedPermissions: string[];
}

interface FakeCustomRole {
  id: string;
  workspaceId: string;
  key: string;
  name: string;
  description: string | null;
  permissions: string[];
}

function makeMember(overrides: Partial<FakeMember> = {}): FakeMember {
  return {
    id: 'member-1',
    agentId: 'agent-1',
    workspaceId: 'workspace-1',
    role: 'agent',
    status: 'ACTIVE',
    grantedPermissions: [],
    revokedPermissions: [],
    ...overrides,
  };
}

function makePrisma(
  opts: {
    member?: FakeMember | null;
    customRole?: FakeCustomRole | null;
  } = {},
): PrismaService {
  const member = opts.member === undefined ? makeMember() : opts.member;
  return {
    workspaceMember: {
      findFirst: () => Promise.resolve(member),
    },
    role: {
      findUnique: () => Promise.resolve(opts.customRole ?? null),
    },
    team: {
      findUnique: () => Promise.resolve(null),
    },
  } as unknown as PrismaService;
}

describe('PermissionsService', () => {
  // ── normalizeRoleKey ─────────────────────────────────────────────────────

  describe('normalizeRoleKey', () => {
    it('lower-cases and passes through a real key unchanged', () => {
      const service = new PermissionsService(makePrisma());
      expect(service.normalizeRoleKey('OWNER')).toBe('owner');
      expect(service.normalizeRoleKey('team_lead')).toBe('team_lead');
      expect(service.normalizeRoleKey('qa_reviewer')).toBe('qa_reviewer');
    });

    it('maps legacy UPPERCASE values with no data migration required', () => {
      const service = new PermissionsService(makePrisma());
      // Historical WorkspaceMember/WorkspaceInvitation rows predate this module.
      expect(service.normalizeRoleKey('MEMBER')).toBe('agent');
      expect(service.normalizeRoleKey('ADMIN')).toBe('team_lead');
    });
  });

  // ── resolveRole ──────────────────────────────────────────────────────────

  describe('resolveRole', () => {
    it('resolves a system role from code, not the database', async () => {
      const service = new PermissionsService(makePrisma());
      const role = await service.resolveRole('workspace-1', 'team_lead');

      expect(role.isSystem).toBe(true);
      expect(role.isOwner).toBe(false);
      expect(role.permissions).toEqual(SYSTEM_ROLES.team_lead.permissions);
    });

    it('resolves a legacy UPPERCASE role to its system equivalent', async () => {
      const service = new PermissionsService(makePrisma());
      const role = await service.resolveRole('workspace-1', 'OWNER');

      expect(role.key).toBe('owner');
      expect(role.isOwner).toBe(true);
    });

    it('looks up a custom role by workspace + key when not a system role', async () => {
      const customRole: FakeCustomRole = {
        id: 'role-1',
        workspaceId: 'workspace-1',
        key: 'qa_reviewer',
        name: 'QA Reviewer',
        description: 'Reviews calls',
        permissions: ['call:view', 'call:download'],
      };
      const service = new PermissionsService(makePrisma({ customRole }));

      const role = await service.resolveRole('workspace-1', 'qa_reviewer');

      expect(role.isSystem).toBe(false);
      expect(role.name).toBe('QA Reviewer');
      expect(role.permissions).toEqual(['call:view', 'call:download']);
    });

    it('throws BadRequestException for an unknown role key', async () => {
      const service = new PermissionsService(makePrisma({ customRole: null }));

      await expect(
        service.resolveRole('workspace-1', 'made_up_role'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── resolveEffectivePermissions ──────────────────────────────────────────

  describe('resolveEffectivePermissions', () => {
    it('gives the owner every permission regardless of overrides', async () => {
      const member = makeMember({
        role: 'owner',
        revokedPermissions: ['call:view'], // must be ignored for owners
      });
      const service = new PermissionsService(makePrisma({ member }));

      const { permissions, role } = await service.resolveEffectivePermissions(
        member.agentId,
        member.workspaceId,
      );

      expect(role.isOwner).toBe(true);
      expect(permissions.size).toBe(ALL_PERMISSIONS.length);
      expect(permissions.has('call:view')).toBe(true);
      expect(permissions.has('workspace:delete')).toBe(true);
    });

    it('computes role ∪ granted − revoked for a non-owner', async () => {
      const member = makeMember({
        role: 'agent',
        grantedPermissions: ['team:create'], // not part of the base agent set
        revokedPermissions: ['call:upload'], // part of the base agent set
      });
      const service = new PermissionsService(makePrisma({ member }));

      const { permissions } = await service.resolveEffectivePermissions(
        member.agentId,
        member.workspaceId,
      );

      expect(permissions.has('team:create')).toBe(true); // granted
      expect(permissions.has('call:upload')).toBe(false); // revoked
      expect(permissions.has('workspace:view')).toBe(true); // untouched base permission
    });

    it('throws ForbiddenException when the caller has no active membership', async () => {
      const service = new PermissionsService(makePrisma({ member: null }));

      await expect(
        service.resolveEffectivePermissions('agent-1', 'workspace-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ── assertPermission ─────────────────────────────────────────────────────

  describe('assertPermission', () => {
    it('resolves silently when the permission is present', async () => {
      const member = makeMember({ role: 'owner' });
      const service = new PermissionsService(makePrisma({ member }));

      await expect(
        service.assertPermission(
          member.agentId,
          member.workspaceId,
          'workspace:delete',
        ),
      ).resolves.toBeDefined();
    });

    it('throws ForbiddenException when the permission is missing', async () => {
      const member = makeMember({ role: 'viewer' });
      const service = new PermissionsService(makePrisma({ member }));

      await expect(
        service.assertPermission(
          member.agentId,
          member.workspaceId,
          'member:invite',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
