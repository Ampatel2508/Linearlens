import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  WorkspaceListItemDto,
  WorkspaceListResponseDto,
  WorkspaceListQueryDto,
} from './dto/workspace-list.dto';
import {
  WorkspaceDetailDto,
  WorkspaceTeamDto,
  WorkspaceMemberDto,
  WorkspaceActivityLogDto,
} from './dto/workspace-detail.dto';

@Injectable()
export class WorkspacesService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── List Workspaces ─────────────────────────────────────────────────────────

  async findAll(
    query: WorkspaceListQueryDto,
  ): Promise<WorkspaceListResponseDto> {
    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 25);
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { slug: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [workspaces, total] = await Promise.all([
      this.prisma.workspace.findMany({
        where,
        skip,
        take: limit,
        orderBy: this.buildWorkspaceOrderBy(query.sortBy, query.sortOrder),
        include: {
          members: {
            include: {
              agent: { select: { id: true, name: true, email: true } },
            },
          },
          teams: { select: { id: true } },
          calls: {
            select: { id: true, created_at: true },
            orderBy: { created_at: 'desc' },
          },
        },
      }),
      this.prisma.workspace.count({ where }),
    ]);

    const data: WorkspaceListItemDto[] = workspaces.map((ws) => {
      const owner = ws.members.find((m) => m.role === 'OWNER');
      const lastCall = ws.calls[0] ?? null;

      return {
        id: ws.id,
        name: ws.name,
        status: ws.status,
        createdAt: ws.createdAt.toISOString(),
        lastActivityAt: lastCall ? lastCall.created_at.toISOString() : null,
        ownerName: owner?.agent.name ?? 'Unknown',
        ownerEmail: owner?.agent.email ?? '',
        totalTeams: ws.teams.length,
        totalMembers: ws.members.length,
        totalCalls: ws.calls.length,
      };
    });

    return { data, total, page, limit };
  }

  // ─── Get Workspace Detail ─────────────────────────────────────────────────────

  async findOne(id: string): Promise<WorkspaceDetailDto> {
    const ws = await this.prisma.workspace.findUnique({
      where: { id },
      include: {
        members: {
          include: {
            agent: {
              select: {
                id: true,
                name: true,
                email: true,
                status: true,
                created_at: true,
                last_login_at: true,
              },
            },
            teamMemberships: {
              where: { isActive: true },
              include: { team: { select: { id: true, name: true } } },
              take: 1,
            },
          },
        },
        teams: {
          include: {
            members: { select: { id: true } },
          },
        },
        calls: {
          select: {
            id: true,
            created_at: true,
            agent_id: true,
          },
          orderBy: { created_at: 'desc' },
        },
      },
    });

    if (!ws) {
      throw new NotFoundException(`Workspace with ID ${id} not found`);
    }

    const owner = ws.members.find((m) => m.role === 'OWNER');
    const lastCall = ws.calls[0] ?? null;

    // Build teams section
    const teams: WorkspaceTeamDto[] = ws.teams.map((team) => {
      const teamCalls = ws.calls.filter((c) =>
        team.members.some(
          (tm: any) => tm.workspaceMember?.agentId === c.agent_id,
        ),
      );
      return {
        id: team.id,
        name: team.name,
        teamType: team.teamType,
        createdAt: team.createdAt.toISOString(),
        totalMembers: team.members.length,
        totalCalls: teamCalls.length,
      };
    });

    // Build members section
    const members: WorkspaceMemberDto[] = ws.members.map((membership) => {
      const memberCalls = ws.calls.filter(
        (c) => c.agent_id === membership.agentId,
      );
      return {
        userId: membership.agentId,
        name: membership.agent.name,
        email: membership.agent.email,
        workspaceRole: this.normalizeRole(membership.role),
        joinedAt: membership.joinedAt.toISOString(),
        status: membership.agent.status,
        totalCalls: memberCalls.length,
      };
    });

    // Build activity logs
    const activityLogs = this.buildWorkspaceActivityLogs(ws, owner);

    return {
      id: ws.id,
      name: ws.name,
      slug: ws.slug,
      status: ws.status,
      createdAt: ws.createdAt.toISOString(),
      updatedAt: ws.updatedAt.toISOString(),
      lastActivityAt: lastCall ? lastCall.created_at.toISOString() : null,
      ownerName: owner?.agent.name ?? 'Unknown',
      ownerEmail: owner?.agent.email ?? '',
      totalTeams: ws.teams.length,
      totalMembers: ws.members.length,
      totalCalls: ws.calls.length,
      teams,
      members,
      activityLogs,
    };
  }

  // ─── Get Workspace Teams ──────────────────────────────────────────────────────

  async findWorkspaceTeams(id: string): Promise<WorkspaceTeamDto[]> {
    const ws = await this.prisma.workspace.findUnique({
      where: { id },
      include: {
        teams: {
          include: {
            members: { select: { id: true } },
          },
        },
        calls: { select: { id: true, agent_id: true } },
      },
    });

    if (!ws) {
      throw new NotFoundException(`Workspace with ID ${id} not found`);
    }

    return ws.teams.map((team) => ({
      id: team.id,
      name: team.name,
      teamType: team.teamType,
      createdAt: team.createdAt.toISOString(),
      totalMembers: team.members.length,
      totalCalls: ws.calls.length,
    }));
  }

  // ─── Get Workspace Members ────────────────────────────────────────────────────

  async findWorkspaceMembers(id: string): Promise<WorkspaceMemberDto[]> {
    const ws = await this.prisma.workspace.findUnique({
      where: { id },
      include: {
        members: {
          include: {
            agent: {
              select: {
                id: true,
                name: true,
                email: true,
                status: true,
                created_at: true,
                last_login_at: true,
              },
            },
          },
        },
        calls: { select: { id: true, agent_id: true } },
      },
    });

    if (!ws) {
      throw new NotFoundException(`Workspace with ID ${id} not found`);
    }

    return ws.members.map((membership) => {
      const memberCalls = ws.calls.filter(
        (c) => c.agent_id === membership.agentId,
      );
      return {
        userId: membership.agentId,
        name: membership.agent.name,
        email: membership.agent.email,
        workspaceRole: this.normalizeRole(membership.role),
        joinedAt: membership.joinedAt.toISOString(),
        status: membership.agent.status,
        totalCalls: memberCalls.length,
      };
    });
  }

  // ─── Get Workspace Activity ───────────────────────────────────────────────────

  async findWorkspaceActivity(id: string): Promise<WorkspaceActivityLogDto[]> {
    const ws = await this.prisma.workspace.findUnique({
      where: { id },
      include: {
        members: {
          include: {
            agent: { select: { id: true, name: true } },
          },
        },
        teams: {
          select: { id: true, name: true, createdAt: true },
        },
        calls: {
          select: { id: true, created_at: true, agent_id: true },
          orderBy: { created_at: 'desc' },
        },
      },
    });

    if (!ws) {
      throw new NotFoundException(`Workspace with ID ${id} not found`);
    }

    const owner = ws.members.find((m) => m.role === 'OWNER');
    return this.buildWorkspaceActivityLogs(ws, owner);
  }

  // ─── Private Helpers ──────────────────────────────────────────────────────────

  private buildWorkspaceActivityLogs(
    ws: any,
    owner: any,
  ): WorkspaceActivityLogDto[] {
    const logs: WorkspaceActivityLogDto[] = [];

    // Workspace creation
    const ownerName = owner?.agent?.name ?? 'Unknown';
    logs.push({
      activity: `${ownerName} created workspace "${ws.name}"`,
      timestamp: ws.createdAt.toISOString(),
    });

    // Member join events
    for (const membership of ws.members ?? []) {
      if (membership.role !== 'OWNER') {
        logs.push({
          activity: `${membership.agent?.name ?? 'A user'} joined the workspace`,
          timestamp: membership.joinedAt.toISOString(),
        });
      }
    }

    // Team creation events
    for (const team of ws.teams ?? []) {
      logs.push({
        activity: `Team "${team.name}" was created`,
        timestamp: team.createdAt.toISOString(),
      });
    }

    // Call upload events
    for (const call of ws.calls ?? []) {
      const agent = ws.members?.find((m: any) => m.agentId === call.agent_id);
      const agentName = agent?.agent?.name ?? 'A user';
      logs.push({
        activity: `${agentName} uploaded a call`,
        timestamp: call.created_at.toISOString(),
      });
    }

    // Sort newest first
    logs.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    );

    return logs;
  }

  private buildWorkspaceOrderBy(
    sortBy?: string,
    sortOrder: string = 'desc',
  ): any {
    const order = sortOrder === 'asc' ? 'asc' : 'desc';
    switch (sortBy) {
      case 'name':
        return { name: order };
      case 'createdAt':
      default:
        return { createdAt: order };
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
