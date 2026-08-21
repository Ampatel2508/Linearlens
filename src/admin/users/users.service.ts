import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  UserListItemDto,
  UserListResponseDto,
  UserListQueryDto,
} from './dto/user-list.dto';
import {
  UserDetailDto,
  ActivityLogDto,
  UserWorkspaceDto,
} from './dto/user-detail.dto';

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── List Users ──────────────────────────────────────────────────────────────

  async findAll(query: UserListQueryDto): Promise<UserListResponseDto> {
    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 25);
    const skip = (page - 1) * limit;

    // Build where clause for search (excluding admin users)
    const agentWhere: any = {
      role: { not: 'admin' },
    };
    if (query.search) {
      agentWhere.AND = [
        {
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { email: { contains: query.search, mode: 'insensitive' } },
          ],
        },
      ];
    }

    // Determine orderBy for agents
    const orderBy = this.buildUserOrderBy(query.sortBy, query.sortOrder);

    const agents = await this.prisma.agent.findMany({
      where: agentWhere,
      orderBy,
      include: {
        calls: { select: { id: true, created_at: true } },
        workspaceMemberships: { select: { id: true } },
      },
    });

    // Map agents to DTOs. Status reflects the platform account only —
    // anything other than 'active' cannot log in (see auth.service.ts),
    // so it is surfaced as 'suspended'.
    const agentItems: UserListItemDto[] = agents.map((agent) => {
      const sortedCalls = agent.calls.sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );

      return {
        id: agent.id,
        name: agent.name,
        email: agent.email,
        role: agent.role,
        status: agent.status === 'active' ? 'active' : 'suspended',
        createdAt: agent.created_at.toISOString(),
        lastLoginAt: agent.last_login_at
          ? agent.last_login_at.toISOString()
          : null,
        lastActivityAt:
          sortedCalls.length > 0
            ? sortedCalls[0].created_at.toISOString()
            : null,
        totalCalls: agent.calls.length,
        workspaceCount: agent.workspaceMemberships.length,
      };
    });

    const total = agentItems.length;
    const paginatedData = agentItems.slice(skip, skip + limit);

    return { data: paginatedData, total, page, limit };
  }

  // ─── Get User Detail ─────────────────────────────────────────────────────────

  async findOne(id: string): Promise<UserDetailDto> {
    const agent = await this.prisma.agent.findUnique({
      where: { id },
      include: {
        calls: {
          select: {
            id: true,
            created_at: true,
            workspaceId: true,
          },
          orderBy: { created_at: 'desc' },
        },
        workspaceMemberships: {
          include: {
            workspace: { select: { id: true, name: true, status: true } },
            teamMemberships: {
              where: { isActive: true },
              include: {
                team: { select: { id: true, name: true } },
              },
              take: 1,
            },
          },
        },
      },
    });

    if (agent) {
      const status: 'active' | 'suspended' =
        agent.status === 'active' ? 'active' : 'suspended';

      const workspaces: UserWorkspaceDto[] = agent.workspaceMemberships.map(
        (membership) => {
          const callsInWs = agent.calls.filter(
            (c) => c.workspaceId === membership.workspaceId,
          );
          const team =
            membership.teamMemberships.length > 0
              ? membership.teamMemberships[0].team
              : null;

          return {
            workspaceId: membership.workspaceId,
            workspaceName: membership.workspace.name,
            workspaceStatus: membership.workspace.status,
            joinedAt: membership.joinedAt.toISOString(),
            workspaceRole: this.normalizeRole(membership.role),
            teamName: team ? team.name : null,
            totalCalls: callsInWs.length,
          };
        },
      );

      const activityLogs = this.buildUserActivityLogs(agent);

      return {
        id: agent.id,
        name: agent.name,
        email: agent.email,
        role: agent.role,
        status,
        createdAt: agent.created_at.toISOString(),
        lastLoginAt: agent.last_login_at
          ? agent.last_login_at.toISOString()
          : null,
        isEmailVerified: agent.isEmailVerified,
        workspaces,
        activityLogs,
      };
    }

    throw new NotFoundException(`User with ID ${id} not found`);
  }

  // ─── Suspend / Activate User ────────────────────────────────────────────────

  async updateStatus(id: string, status: 'active' | 'suspended') {
    const agent = await this.prisma.agent.findUnique({ where: { id } });
    if (!agent) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    if (agent.role === 'admin') {
      throw new ForbiddenException('Admin accounts cannot be suspended.');
    }

    await this.prisma.agent.update({
      where: { id },
      data: {
        status,
        ...(status === 'suspended' ? { is_logged_in: false } : {}),
      },
    });

    if (status === 'suspended') {
      // Kill active sessions so the suspension takes effect immediately,
      // rather than waiting for the current access token to expire.
      await this.prisma.refreshToken.deleteMany({ where: { agentId: id } });
    }

    return {
      message: status === 'suspended' ? 'User suspended' : 'User activated',
      status,
    };
  }

  // ─── Delete User or Invitation ─────────────────────────────────────────────

  async remove(id: string) {
    const agent = await this.prisma.agent.findUnique({ where: { id } });
    if (agent) {
      await this.prisma.refreshToken.deleteMany({ where: { agentId: id } });
      await this.prisma.emailOTP.deleteMany({ where: { agentId: id } });
      await this.prisma.teamMember.deleteMany({
        where: { workspaceMember: { agentId: id } },
      });
      await this.prisma.workspaceMember.deleteMany({ where: { agentId: id } });
      await this.prisma.call.deleteMany({ where: { agent_id: id } });
      await this.prisma.agent.delete({ where: { id } });
      await this.prisma.workspaceInvitation.deleteMany({
        where: { invitedEmail: agent.email },
      });

      return { message: 'User deleted successfully' };
    }

    const invitation = await this.prisma.workspaceInvitation.findUnique({
      where: { id },
    });
    if (invitation) {
      await this.prisma.workspaceInvitation.delete({ where: { id } });
      return { message: 'Invitation deleted successfully' };
    }

    throw new NotFoundException(`User or invitation with ID ${id} not found`);
  }

  // ─── Get User Workspaces ─────────────────────────────────────────────────────

  async findUserWorkspaces(id: string): Promise<UserWorkspaceDto[]> {
    const agent = await this.prisma.agent.findUnique({
      where: { id },
      include: {
        calls: { select: { id: true, workspaceId: true } },
        workspaceMemberships: {
          include: {
            workspace: { select: { id: true, name: true, status: true } },
            teamMemberships: {
              where: { isActive: true },
              include: { team: { select: { id: true, name: true } } },
              take: 1,
            },
          },
        },
      },
    });

    if (!agent) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return agent.workspaceMemberships.map((membership) => {
      const callsInWs = agent.calls.filter(
        (c) => c.workspaceId === membership.workspaceId,
      );
      const team =
        membership.teamMemberships.length > 0
          ? membership.teamMemberships[0].team
          : null;

      return {
        workspaceId: membership.workspaceId,
        workspaceName: membership.workspace.name,
        workspaceStatus: membership.workspace.status,
        joinedAt: membership.joinedAt.toISOString(),
        workspaceRole: this.normalizeRole(membership.role),
        teamName: team ? team.name : null,
        totalCalls: callsInWs.length,
      };
    });
  }

  // ─── Get User Activity Logs ──────────────────────────────────────────────────

  async findUserActivity(id: string): Promise<ActivityLogDto[]> {
    const agent = await this.prisma.agent.findUnique({
      where: { id },
      include: {
        calls: {
          select: { id: true, created_at: true },
          orderBy: { created_at: 'desc' },
        },
        workspaceMemberships: {
          include: {
            workspace: { select: { id: true, name: true } },
          },
        },
      },
    });

    if (!agent) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return this.buildUserActivityLogs(agent);
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────────

  private buildUserActivityLogs(agent: any): ActivityLogDto[] {
    const logs: ActivityLogDto[] = [];

    // Signup event
    logs.push({
      activity: `${agent.name} signed up`,
      timestamp: agent.created_at.toISOString(),
    });

    // Last login event
    if (agent.last_login_at) {
      logs.push({
        activity: `${agent.name} logged in`,
        timestamp: agent.last_login_at.toISOString(),
      });
    }

    // Workspace join events
    if (agent.workspaceMemberships) {
      for (const membership of agent.workspaceMemberships) {
        const wsName = membership.workspace?.name ?? 'a workspace';
        if (membership.role === 'OWNER') {
          logs.push({
            activity: `${agent.name} created workspace "${wsName}"`,
            timestamp: membership.joinedAt.toISOString(),
          });
        } else {
          logs.push({
            activity: `${agent.name} joined workspace "${wsName}"`,
            timestamp: membership.joinedAt.toISOString(),
          });
        }
      }
    }

    // Call upload events
    if (agent.calls) {
      for (const call of agent.calls) {
        logs.push({
          activity: `${agent.name} uploaded a call`,
          timestamp: call.created_at.toISOString(),
        });
      }
    }

    // Sort newest first
    logs.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    );

    return logs;
  }

  private buildUserOrderBy(sortBy?: string, sortOrder: string = 'desc'): any {
    const order = sortOrder === 'asc' ? 'asc' : 'desc';
    switch (sortBy) {
      case 'name':
        return { name: order };
      case 'lastLogin':
        return { last_login_at: order };
      case 'signupDate':
      default:
        return { created_at: order };
    }
  }

  private normalizeRole(role: string): string {
    switch (role.toUpperCase()) {
      case 'OWNER':
        return 'owner';
      case 'TEAM_LEAD':
        return 'team_lead';
      default:
        return 'member';
    }
  }
}
