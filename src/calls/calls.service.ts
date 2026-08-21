import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';

import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { PermissionsService } from '../permissions/permissions.service';
import { isValidPermission } from '../permissions/permission.constants';
import { AnalysisService, findEvidenceLine } from './analysis/analysis.service';
import { RubricsService } from './analysis/rubrics.service';
import { safeUnlink } from './analysis/audio.util';
import { DeleteCallsDto } from './dto/delete-calls.dto';
import {
  AcousticAnalysis,
  AnalyzeCallResponse,
  AnalyzeCallResult,
  DiscoveredQuestion,
  TeamQuestionInput,
  TopicItem,
  TranscriptSegment,
} from './analysis/types';
import { GeminiService } from './analysis/gemini.service';
import { CreateTeamQuestionDto } from './dto/create-team-question.dto';
import { UpdateTeamQuestionDto } from './dto/update-team-question.dto';
import { GenerateTeamQuestionsDto } from './dto/generate-team-questions.dto';
import { AnalyzeCallDto } from './dto/analyze-call.dto';
import { CreateTeamDto } from './dto/create-team.dto';
import { InviteMemberDto } from './dto/invite-member.dto';
import { UpdateTeamDto } from './dto/update-team.dto';
import { AddTeamMemberDto } from './dto/add-team-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import {
  CallDetailDto,
  StoredParameterScore,
  StoredTeamsJson,
} from './dto/call-detail.dto';
import {
  CallCardItemDto,
  CurrentUserDto,
  CustomerTeamDto,
  CustomerWorkspaceDto,
  ListCallsQueryDto,
  PaginatedResponseDto,
} from './dto/list-calls.dto';
import { AuditLogService } from '../audit-log/audit-log.service';

interface UploadedAudioFile {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
}

@Injectable()
export class CallsService {
  private readonly logger = new Logger(CallsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly analysis: AnalysisService,
    private readonly rubrics: RubricsService,
    private readonly emailService: EmailService,
    private readonly gemini: GeminiService,
    private readonly permissionsService: PermissionsService,
    private readonly auditLogService: AuditLogService,
  ) {}

  // ---------------------------------------------------------------------------
  // Membership / team resolution
  // ---------------------------------------------------------------------------

  /** Actor display info for audit logs — call sites only ever have the bare agentId. */
  private async getActor(
    agentId: string,
  ): Promise<{ name: string; email: string }> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { name: true, email: true },
    });
    return { name: agent?.name ?? 'Unknown', email: agent?.email ?? '' };
  }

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
   * Non-admin roles (anything but owner/team_lead) may only act on teams
   * they actually belong to — a flat `team:view`/`member:view` permission
   * grant says nothing about *which* team, so this is the only place that
   * scoping is enforced.
   */
  private async assertTeamAccess(
    member: { id: string; role: string },
    teamId: string,
  ) {
    const roleKey = this.permissionsService.normalizeRoleKey(member.role);
    if (roleKey === 'owner' || roleKey === 'team_lead') return;
    const membership = await this.prisma.teamMember.findFirst({
      where: { teamId, workspaceMemberId: member.id, isActive: true },
    });
    if (!membership) {
      throw new ForbiddenException('You do not have access to this team.');
    }
  }

  /**
   * TeamMember.roleInTeam only accepts AGENT | TEAM_LEAD | QA_REVIEWER. Used
   * when a workspace-level role (a system key or a custom Role.key) needs to
   * seed that field — anything that isn't team_lead maps to AGENT.
   */
  private workspaceRoleToTeamRole(roleKey: string): 'AGENT' | 'TEAM_LEAD' {
    return this.permissionsService.normalizeRoleKey(roleKey) === 'team_lead'
      ? 'TEAM_LEAD'
      : 'AGENT';
  }

  /** Display name for a role key, falling back to the raw key if the role (e.g. a deleted custom role) can no longer be resolved. */
  private async roleDisplayName(
    workspaceId: string,
    roleKey: string,
  ): Promise<string> {
    try {
      const role = await this.permissionsService.resolveRole(
        workspaceId,
        roleKey,
      );
      return role.name;
    } catch {
      return roleKey;
    }
  }

  /**
   * No implicit team assignment: a call analyzed without an explicit teamId
   * (e.g. uploaded from the "All Calls" tab) stays unassigned so it only shows
   * up in "All Calls", not in whichever team the agent last used or belongs to.
   */
  private resolveTeamId(explicitTeamId?: string | null): string | null {
    return explicitTeamId ?? null;
  }

  // ---------------------------------------------------------------------------
  // GET /customer/me
  // ---------------------------------------------------------------------------

  async getMe(agentId: string): Promise<CurrentUserDto> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });
    if (!agent) throw new NotFoundException('User not found');
    return {
      id: agent.id,
      name: agent.name,
      email: agent.email,
      role: agent.role,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/me/permissions
  // ---------------------------------------------------------------------------

  async getMyPermissions(agentId: string, workspaceId: string) {
    const { role, permissions } =
      await this.permissionsService.resolveEffectivePermissions(
        agentId,
        workspaceId,
      );
    return {
      role: { key: role.key, name: role.name, isSystem: role.isSystem },
      permissions: Array.from(permissions),
    };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/workspaces
  // ---------------------------------------------------------------------------

  async getMyWorkspaces(agentId: string): Promise<CustomerWorkspaceDto[]> {
    const memberships = await this.prisma.workspaceMember.findMany({
      where: { agentId, status: 'ACTIVE' },
      include: {
        workspace: {
          include: {
            teams: true,
            calls: { select: { teamId: true } },
          },
        },
      },
    });

    return Promise.all(
      memberships
        .filter((m) => m.workspace && m.workspace.status === 'ACTIVE')
        .map((m) =>
          this.buildCustomerWorkspaceDto(m.agentId, m.id, m.workspace),
        ),
    );
  }

  // Resolved here (rather than a second /me/permissions round-trip) so
  // switching workspace on the frontend doesn't need an extra request.
  private async buildCustomerWorkspaceDto(
    agentId: string,
    memberId: string,
    ws: {
      id: string;
      name: string;
      slug: string;
      teams: {
        id: string;
        name: string;
        teamType: string;
        isActive: boolean;
      }[];
      calls: { teamId: string | null }[];
    },
  ): Promise<CustomerWorkspaceDto> {
    // Legacy calls analyzed before Call.teamId existed have no reliable team
    // attribution (team_type collides across same-type teams), so they're
    // simply not counted per-team rather than risk assigning them to the wrong one.
    const callCountByTeamId = new Map<string, number>();
    for (const c of ws.calls) {
      if (!c.teamId) continue;
      callCountByTeamId.set(
        c.teamId,
        (callCountByTeamId.get(c.teamId) ?? 0) + 1,
      );
    }

    const { role, permissions } =
      await this.permissionsService.resolveEffectivePermissions(agentId, ws.id);

    // Non-admins only ever see teams they've actually been assigned to — a
    // flat `team:view` grant says nothing about *which* teams, so unlike
    // owner/team_lead (who manage the whole workspace), everyone else is
    // scoped down to their own TeamMember rows here.
    let allowedTeamIds: Set<string> | null = null;
    if (role.key !== 'owner' && role.key !== 'team_lead') {
      const myTeamMemberships = await this.prisma.teamMember.findMany({
        where: { workspaceMemberId: memberId, isActive: true },
        select: { teamId: true },
      });
      allowedTeamIds = new Set(myTeamMemberships.map((tm) => tm.teamId));
    }

    const teams: CustomerTeamDto[] = ws.teams
      .filter((t) => t.isActive)
      .filter((t) => allowedTeamIds === null || allowedTeamIds.has(t.id))
      .map((t) => ({
        id: t.id,
        name: t.name,
        teamType: t.teamType.toLowerCase(),
        totalCalls: callCountByTeamId.get(t.id) ?? 0,
      }));

    return {
      id: ws.id,
      name: ws.name,
      slug: ws.slug,
      role: role.key,
      permissions: Array.from(permissions),
      isOwner: role.isOwner,
      plan: 'free',
      teams,
    };
  }

  // ---------------------------------------------------------------------------
  // PATCH /customer/me/active-workspace
  // ---------------------------------------------------------------------------

  /**
   * Sets the agent's active workspace — the piece a workspace-switcher UI needs
   * on top of GET /customer/workspaces, which already lists workspaces the
   * agent belongs to as a member of another owner's workspace, not just ones
   * they own. lastTeamId is cleared since it points at a team in the previous
   * workspace.
   */
  async switchActiveWorkspace(
    agentId: string,
    workspaceId: string,
  ): Promise<CustomerWorkspaceDto> {
    const member = await this.resolveMembership(agentId, workspaceId);

    const workspace = await this.prisma.workspace.findFirst({
      where: { id: workspaceId, status: 'ACTIVE' },
      include: {
        teams: true,
        calls: { select: { teamId: true } },
      },
    });
    if (!workspace) {
      throw new NotFoundException('Workspace not found.');
    }

    await this.prisma.agent.update({
      where: { id: agentId },
      data: { lastWorkspaceId: workspaceId, lastTeamId: null },
    });

    return this.buildCustomerWorkspaceDto(agentId, member.id, workspace);
  }

  // ---------------------------------------------------------------------------
  // GET /customer/rubrics
  // ---------------------------------------------------------------------------

  getRubrics() {
    return { rubrics: this.rubrics.getAllRubrics() };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/teams/:teamId/questions
  // ---------------------------------------------------------------------------

  async getTeamQuestions(teamId: string) {
    return this.prisma.teamQuestion.findMany({
      where: { teamId, isActive: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  async createTeamQuestion(
    agentId: string,
    teamId: string,
    dto: CreateTeamQuestionDto,
  ) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) throw new NotFoundException('Team not found');

    const member = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId: team.workspaceId, agentId, status: 'ACTIVE' },
    });
    if (!member) throw new ForbiddenException('Not a member of this workspace');

    return this.prisma.teamQuestion.create({
      data: {
        teamId,
        text: dto.text,
        name: dto.name || null,
        description: dto.description || null,
        weight: dto.weight ?? 5.0,
        scoringGuide: dto.scoringGuide || undefined,
        addedById: member.id,
        isActive: true,
      },
    });
  }

  async updateTeamQuestion(
    agentId: string,
    teamId: string,
    questionId: string,
    dto: UpdateTeamQuestionDto,
  ) {
    const question = await this.prisma.teamQuestion.findFirst({
      where: { id: questionId, teamId, isActive: true },
    });
    if (!question) throw new NotFoundException('Question not found');

    return this.prisma.teamQuestion.update({
      where: { id: questionId },
      data: {
        ...(dto.text !== undefined ? { text: dto.text } : {}),
        ...(dto.name !== undefined ? { name: dto.name || null } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description || null }
          : {}),
        ...(dto.weight !== undefined ? { weight: dto.weight } : {}),
        ...(dto.scoringGuide !== undefined
          ? { scoringGuide: dto.scoringGuide }
          : {}),
      },
    });
  }

  async deleteTeamQuestion(
    agentId: string,
    teamId: string,
    questionId: string,
  ) {
    const question = await this.prisma.teamQuestion.findFirst({
      where: { id: questionId, teamId, isActive: true },
    });
    if (!question) throw new NotFoundException('Question not found');

    await this.prisma.teamQuestion.update({
      where: { id: questionId },
      data: { isActive: false },
    });
    return { message: 'Question deleted successfully' };
  }

  async generateTeamQuestions(teamId: string, dto: GenerateTeamQuestionsDto) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) throw new NotFoundException('Team not found');

    return this.gemini.generateTeamRubric(team.teamType, dto.customTopic);
  }

  async getSuggestedQuestions(teamId: string) {
    return this.prisma.suggestedQuestion.findMany({
      where: { teamId, status: 'pending' },
      orderBy: { createdAt: 'desc' },
    });
  }

  async approveSuggestedQuestion(
    agentId: string,
    teamId: string,
    suggestionId: string,
  ) {
    const suggestion = await this.prisma.suggestedQuestion.findFirst({
      where: { id: suggestionId, teamId, status: 'pending' },
    });
    if (!suggestion)
      throw new NotFoundException('Suggested question not found');

    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) throw new NotFoundException('Team not found');

    const member = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId: team.workspaceId, agentId, status: 'ACTIVE' },
    });
    if (!member) throw new ForbiddenException('Not a member of this workspace');

    // Mark suggestion added
    await this.prisma.suggestedQuestion.update({
      where: { id: suggestionId },
      data: { status: 'added' },
    });

    // Create TeamQuestion
    return this.prisma.teamQuestion.create({
      data: {
        teamId,
        text: suggestion.text,
        description: suggestion.context
          ? `Discovered context: "${suggestion.context}"`
          : null,
        weight: 5.0,
        addedById: member.id,
        isActive: true,
      },
    });
  }

  async dismissSuggestedQuestion(teamId: string, suggestionId: string) {
    const suggestion = await this.prisma.suggestedQuestion.findFirst({
      where: { id: suggestionId, teamId, status: 'pending' },
    });
    if (!suggestion)
      throw new NotFoundException('Suggested question not found');

    await this.prisma.suggestedQuestion.update({
      where: { id: suggestionId },
      data: { status: 'dismissed' },
    });
    return { message: 'Suggestion dismissed' };
  }

  // ---------------------------------------------------------------------------
  // Team Management: POST/PATCH/DELETE /customer/teams
  // ---------------------------------------------------------------------------

  async createTeam(agentId: string, dto: CreateTeamDto) {
    await this.permissionsService.assertPermission(
      agentId,
      dto.workspaceId,
      'team:create',
    );

    const existing = await this.prisma.team.findFirst({
      where: { workspaceId: dto.workspaceId, name: dto.name, isActive: true },
    });
    if (existing) {
      throw new BadRequestException('A team with this name already exists.');
    }

    const team = await this.prisma.team.create({
      data: {
        workspaceId: dto.workspaceId,
        name: dto.name,
        description: dto.description ?? null,
        color: dto.color ?? null,
        teamType: dto.teamType ?? 'CUSTOM',
        defaultLanguage: dto.defaultLanguage ?? 'en',
        createdBy: agentId,
      },
    });

    return {
      id: team.id,
      name: team.name,
      description: team.description,
      color: team.color,
      teamType: team.teamType.toLowerCase(),
      defaultLanguage: team.defaultLanguage,
      totalCalls: 0,
      createdAt: team.createdAt.toISOString(),
    };
  }

  async updateTeam(agentId: string, teamId: string, dto: UpdateTeamDto) {
    await this.permissionsService.assertPermission(
      agentId,
      dto.workspaceId,
      'team:update',
    );

    const team = await this.prisma.team.findFirst({
      where: { id: teamId, workspaceId: dto.workspaceId, isActive: true },
    });
    if (!team) {
      throw new NotFoundException('Team not found in this workspace.');
    }

    if (dto.name && dto.name !== team.name) {
      const duplicate = await this.prisma.team.findFirst({
        where: {
          workspaceId: dto.workspaceId,
          name: dto.name,
          isActive: true,
          id: { not: teamId },
        },
      });
      if (duplicate) {
        throw new BadRequestException('A team with this name already exists.');
      }
    }

    const updated = await this.prisma.team.update({
      where: { id: teamId },
      data: {
        ...(dto.name && { name: dto.name }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.color !== undefined && { color: dto.color }),
        ...(dto.teamType && { teamType: dto.teamType }),
        ...(dto.defaultLanguage && { defaultLanguage: dto.defaultLanguage }),
      },
    });

    return {
      id: updated.id,
      name: updated.name,
      description: updated.description,
      color: updated.color,
      teamType: updated.teamType.toLowerCase(),
      defaultLanguage: updated.defaultLanguage,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  async deleteTeam(agentId: string, teamId: string, workspaceId: string) {
    await this.permissionsService.assertPermission(
      agentId,
      workspaceId,
      'team:delete',
    );

    const team = await this.prisma.team.findFirst({
      where: { id: teamId, workspaceId, isActive: true },
    });
    if (!team) {
      throw new NotFoundException('Team not found in this workspace.');
    }

    await this.prisma.team.update({
      where: { id: teamId },
      data: { isActive: false },
    });

    return { message: 'Team deleted successfully' };
  }

  async addTeamMember(agentId: string, teamId: string, dto: AddTeamMemberDto) {
    await this.permissionsService.assertPermission(
      agentId,
      dto.workspaceId,
      'team:assign',
    );

    const team = await this.prisma.team.findFirst({
      where: { id: teamId, workspaceId: dto.workspaceId, isActive: true },
    });
    if (!team) {
      throw new NotFoundException('Team not found in this workspace.');
    }

    const targetWsMember = await this.prisma.workspaceMember.findFirst({
      where: {
        id: dto.workspaceMemberId,
        workspaceId: dto.workspaceId,
        status: 'ACTIVE',
      },
      include: { agent: true },
    });
    if (!targetWsMember) {
      throw new NotFoundException('Workspace member not found or inactive.');
    }

    const roleInTeam = dto.roleInTeam || 'AGENT';

    const existingTm = await this.prisma.teamMember.findFirst({
      where: { teamId, workspaceMemberId: targetWsMember.id },
    });

    let teamMemberRecord;
    if (existingTm) {
      teamMemberRecord = await this.prisma.teamMember.update({
        where: { id: existingTm.id },
        data: { isActive: true, roleInTeam },
      });
    } else {
      teamMemberRecord = await this.prisma.teamMember.create({
        data: {
          teamId,
          workspaceMemberId: targetWsMember.id,
          roleInTeam,
          isActive: true,
        },
      });
    }

    return {
      message: `${targetWsMember.agent.name} added to team successfully`,
      teamMember: {
        id: teamMemberRecord.id,
        teamId,
        workspaceMemberId: targetWsMember.id,
        agentId: targetWsMember.agentId,
        name: targetWsMember.agent.name,
        email: targetWsMember.agent.email,
        roleInTeam: teamMemberRecord.roleInTeam,
        joinedAt: teamMemberRecord.joinedAt.toISOString(),
      },
    };
  }

  async getTeamMembers(agentId: string, teamId: string, workspaceId: string) {
    const member = await this.resolveMembership(agentId, workspaceId);
    await this.assertTeamAccess(member, teamId);

    const teamMembers = await this.prisma.teamMember.findMany({
      where: { teamId, isActive: true },
      include: {
        workspaceMember: {
          include: {
            agent: {
              select: { id: true, name: true, email: true },
            },
          },
        },
      },
    });

    return teamMembers.map((tm) => ({
      workspaceMemberId: tm.workspaceMemberId,
      agentId: tm.workspaceMember.agentId,
      name: tm.workspaceMember.agent.name,
      email: tm.workspaceMember.agent.email,
      roleInTeam: tm.roleInTeam,
      joinedAt: tm.joinedAt.toISOString(),
    }));
  }

  private async autoHealAcceptedInvitations(workspaceId: string) {
    try {
      const acceptedInvites = await this.prisma.workspaceInvitation.findMany({
        where: { workspaceId, status: 'ACCEPTED' },
      });

      for (const invite of acceptedInvites) {
        const email = invite.invitedEmail.toLowerCase().trim();
        const agent = await this.prisma.agent.findFirst({
          where: { email: { equals: email, mode: 'insensitive' } },
        });
        if (!agent) continue;

        const existingMember = await this.prisma.workspaceMember.findFirst({
          where: { workspaceId, agentId: agent.id },
        });

        if (!existingMember) {
          // Same canonicalization respondToInvitation uses — no more collapsing
          // AGENT into the legacy MEMBER value, and overrides now come along too
          // instead of healed members silently landing on role-only defaults.
          const role = this.permissionsService.normalizeRoleKey(
            invite.role || 'agent',
          );
          await this.prisma.workspaceMember.create({
            data: {
              workspaceId,
              agentId: agent.id,
              role,
              grantedPermissions: invite.grantedPermissions,
              revokedPermissions: invite.revokedPermissions,
              status: 'ACTIVE',
              joinedAt: invite.createdAt,
            },
          });
        } else if (
          existingMember.status !== 'ACTIVE' &&
          existingMember.status !== 'REMOVED'
        ) {
          // Only heal members stuck in a transient/broken state — a member an
          // admin deliberately removed must stay REMOVED even if their
          // invitation is still marked ACCEPTED.
          await this.prisma.workspaceMember.update({
            where: { id: existingMember.id },
            data: { status: 'ACTIVE' },
          });
        }
      }
    } catch (exc) {
      this.logger.error(`Error auto-healing accepted invitations: ${exc}`);
    }
  }

  async getAvailableTeamMembers(
    agentId: string,
    teamId: string,
    workspaceId: string,
  ) {
    await this.resolveMembership(agentId, workspaceId);
    await this.autoHealAcceptedInvitations(workspaceId);

    const [allWorkspaceMembers, existingTeamMembers] = await Promise.all([
      this.prisma.workspaceMember.findMany({
        where: { workspaceId, status: 'ACTIVE' },
        include: {
          agent: {
            select: { id: true, name: true, email: true, status: true },
          },
        },
        orderBy: { joinedAt: 'asc' },
      }),
      this.prisma.teamMember.findMany({
        where: { teamId, isActive: true },
        select: {
          workspaceMemberId: true,
          workspaceMember: { select: { agentId: true } },
        },
      }),
    ]);

    const existingWmIds = new Set(
      existingTeamMembers.map((tm) => tm.workspaceMemberId),
    );
    const existingAgentIds = new Set(
      existingTeamMembers.map((tm) => tm.workspaceMember.agentId),
    );

    const nonOwnerWsMembers = allWorkspaceMembers.filter(
      (m) => m.role !== 'OWNER',
    );

    const available = nonOwnerWsMembers.filter(
      (m) => !existingWmIds.has(m.id) && !existingAgentIds.has(m.agentId),
    );

    return {
      members: available.map((m) => ({
        memberId: m.id,
        userId: m.agentId,
        name: m.agent.name,
        email: m.agent.email,
        role: this.permissionsService.normalizeRoleKey(m.role),
        status: m.agent.status,
        joinedAt: m.joinedAt.toISOString(),
      })),
      totalAcceptedNonOwnerMembers: nonOwnerWsMembers.length,
      totalWorkspaceMembers: allWorkspaceMembers.length,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/calls
  // ---------------------------------------------------------------------------

  async listCalls(
    agentId: string,
    query: ListCallsQueryDto,
  ): Promise<PaginatedResponseDto<CallCardItemDto>> {
    await this.resolveMembership(agentId, query.workspaceId);

    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 25);
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = { workspaceId: query.workspaceId };
    if (query.search) {
      where.external_call_id = { contains: query.search, mode: 'insensitive' };
    }

    if (query.teamId) {
      where.teamId = query.teamId;
    }

    const [calls, total, teams] = await Promise.all([
      this.prisma.call.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
        include: { agent: { select: { id: true, name: true } } },
      }),
      this.prisma.call.count({ where }),
      this.prisma.team.findMany({ where: { workspaceId: query.workspaceId } }),
    ]);

    const teamById = new Map(teams.map((t) => [t.id, t]));

    const data: CallCardItemDto[] = calls.map((call) => {
      // teamId is the source of truth going forward. Calls analyzed before this
      // field existed only have team_type, so fall back to that legacy string for
      // display purposes on old rows.
      const team = call.teamId ? teamById.get(call.teamId) : undefined;
      return {
        id: call.id,
        title: call.external_call_id || 'Untitled call',
        teamId: team?.id ?? '',
        teamName: team?.name ?? call.team_type ?? 'Unassigned',
        teamType: (call.team_type ?? 'custom').toLowerCase(),
        durationSec: call.duration_seconds ?? 0,
        status: this.mapStatus(call.processing_status),
        sentiment: null,
        participantName: call.agent?.name ?? 'Unknown',
        agentName: call.agent_name_override || call.agent?.name || 'Unknown',
        customerName: call.customer_name ?? null,
        createdAt: call.created_at.toISOString(),
        commentCount: 0,
      };
    });

    return { data, total, page, limit };
  }

  private mapStatus(status: string): 'processing' | 'ready' | 'failed' {
    if (status === 'completed') return 'ready';
    if (status === 'failed') return 'failed';
    return 'processing';
  }

  // ---------------------------------------------------------------------------
  // GET /customer/calls/:id/acoustic
  // ---------------------------------------------------------------------------

  /**
   * The cached acoustic analysis for a call, or null when it was never computed.
   *
   * Served separately from getCallDetail on purpose: this blob is O(segments) and
   * repeats each segment's text, so on a long call it runs to several MB. Bundling it
   * into the call-detail response would put that on every page load for a tab most
   * users never open. The `select` below fetches only the blob, not the whole
   * Call + Transcript + CallScore graph.
   *
   * Returns 200 with `null` rather than 404 when absent: acoustic analysis is
   * best-effort, so "not computed" is a normal steady state, and reusing 404 would make
   * it ambiguous with "call not found".
   */
  async getAcousticAnalysis(
    agentId: string,
    callId: string,
  ): Promise<{ acoustic_analysis: AcousticAnalysis | null }> {
    const call = await this.prisma.call.findUnique({
      where: { id: callId },
      select: {
        workspaceId: true,
        transcript: { select: { acoustic_analysis: true } },
      },
    });
    if (!call || !call.workspaceId) {
      throw new NotFoundException('Call not found');
    }
    await this.resolveMembership(agentId, call.workspaceId);

    return {
      acoustic_analysis:
        (call.transcript?.acoustic_analysis as unknown as AcousticAnalysis) ??
        null,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/calls/:id
  // ---------------------------------------------------------------------------

  async getCallDetail(agentId: string, callId: string): Promise<CallDetailDto> {
    const call = await this.prisma.call.findUnique({
      where: { id: callId },
      include: {
        agent: { select: { id: true, name: true } },
        // Explicit field list rather than `transcript: true`: that would now also pull
        // the acoustic_analysis blob (several MB on a long call) on every call-page
        // open, for data this response does not return. See CallDetailDto.
        transcript: {
          select: {
            raw_transcript: true,
            diarized_transcript: true,
            normalized_transcript: true,
            language_detected: true,
            executive_summary: true,
            ai_generated_suggestions: true,
          },
        },
        call_score: true,
      },
    });
    if (!call || !call.workspaceId) {
      throw new NotFoundException('Call not found');
    }
    await this.resolveMembership(agentId, call.workspaceId);

    const teamsJson = (call.call_score?.teams ??
      {}) as unknown as StoredTeamsJson;
    const topics: TopicItem[] = [];
    for (const params of Object.values(teamsJson)) {
      if (!Array.isArray(params)) continue;
      for (const p of params) {
        topics.push({
          id: p.parameter_id,
          name: p.parameter_name,
          text: p.text ?? p.parameter_name,
          language: 'en',
          source: p.source ?? 'custom',
          covered: Boolean(p.covered),
          evidence: p.evidence_quote,
          evidence_timestamp: p.evidence_timestamp,
          evidence_lines: p.evidence_lines ?? [],
          score: p.score,
          weight: p.weight ?? 0,
          scoring_guide: {},
        });
      }
    }

    const coveredCount = topics.filter((t) => t.covered).length;
    const totalCount = topics.length;
    const scoreOutOf10 = call.overall_score ?? null;
    const scoreOutOf5 =
      scoreOutOf10 != null
        ? Math.round((scoreOutOf10 / 2) * 10) / 10
        : totalCount > 0
          ? Math.round((coveredCount / totalCount) * 5 * 10) / 10
          : 0;

    const diarized = this.parseDiarizedTranscript(
      call.transcript?.diarized_transcript,
    );

    let suggestions: string[] = [];
    if (Array.isArray(call.coaching_suggestions)) {
      suggestions = (call.coaching_suggestions as unknown[]).map(String);
    } else if (Array.isArray(call.transcript?.ai_generated_suggestions)) {
      suggestions = (call.transcript.ai_generated_suggestions as unknown[]).map(
        String,
      );
    }

    return {
      id: call.id,
      agentName: call.agent_name_override || call.agent?.name || 'Unknown',
      customerName: call.customer_name ?? null,
      mobileNumber: call.customer_mobile ?? null,
      callDate: call.call_date.toISOString(),
      processingStatus: call.processing_status,
      flaggedForReview: call.flagged_for_review,
      suggestionLanguage: call.suggestion_language ?? null,
      detected_language: call.transcript?.language_detected ?? null,
      transcript: call.transcript?.raw_transcript ?? '',
      normalized_transcript: call.transcript?.normalized_transcript ?? null,
      diarized_transcript: diarized,
      audio_file_path: call.audio_file_path ?? null,
      topics,
      covered_count: coveredCount,
      total_count: totalCount,
      score_out_of_5: scoreOutOf5,
      score_out_of_10: scoreOutOf10,
      suggestions,
      summary: call.transcript?.executive_summary ?? null,
      discovered_questions: [],
    };
  }

  // ---------------------------------------------------------------------------
  // DELETE /customer/calls/:id & DELETE /customer/calls (bulk)
  // ---------------------------------------------------------------------------

  async deleteCall(agentId: string, callId: string, workspaceId?: string) {
    const call = await this.prisma.call.findUnique({
      where: { id: callId },
      select: { id: true, workspaceId: true, audio_file_path: true },
    });

    if (!call || !call.workspaceId) {
      throw new NotFoundException('Call not found');
    }

    const targetWorkspaceId = workspaceId || call.workspaceId;
    if (call.workspaceId !== targetWorkspaceId) {
      throw new NotFoundException('Call not found in specified workspace.');
    }

    await this.permissionsService.assertPermission(
      agentId,
      targetWorkspaceId,
      'call:delete',
    );

    if (call.audio_file_path) {
      await safeUnlink(call.audio_file_path);
    }

    await this.prisma.call.delete({
      where: { id: callId },
    });

    const actor = await this.getActor(agentId);
    await this.auditLogService.record({
      workspaceId: targetWorkspaceId,
      actorId: agentId,
      actorName: actor.name,
      actorEmail: actor.email,
      action: 'call.delete',
      resourceType: 'call',
      resourceId: callId,
    });

    return {
      message: 'Call deleted successfully',
      id: callId,
    };
  }

  async deleteCallsBatch(agentId: string, dto: DeleteCallsDto) {
    await this.permissionsService.assertPermission(
      agentId,
      dto.workspaceId,
      'call:delete',
    );

    const calls = await this.prisma.call.findMany({
      where: {
        id: { in: dto.callIds },
        workspaceId: dto.workspaceId,
      },
      select: { id: true, audio_file_path: true },
    });

    if (calls.length === 0) {
      return {
        message: 'No matching calls found to delete',
        deletedCount: 0,
      };
    }

    await Promise.all(
      calls.map((call) =>
        call.audio_file_path
          ? safeUnlink(call.audio_file_path)
          : Promise.resolve(),
      ),
    );

    const targetIds = calls.map((c) => c.id);

    const deleteResult = await this.prisma.call.deleteMany({
      where: {
        id: { in: targetIds },
        workspaceId: dto.workspaceId,
      },
    });

    const actor = await this.getActor(agentId);
    await this.auditLogService.record({
      workspaceId: dto.workspaceId,
      actorId: agentId,
      actorName: actor.name,
      actorEmail: actor.email,
      action: 'call.delete_batch',
      resourceType: 'call',
      metadata: { callIds: targetIds, deletedCount: deleteResult.count },
    });

    return {
      message: 'Calls deleted successfully',
      deletedCount: deleteResult.count,
    };
  }

  private parseDiarizedTranscript(raw: unknown): TranscriptSegment[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((s: any) => ({
      // Defaulting a missing speaker to 'Agent' would silently inject customer text
      // into the agent-only evaluator transcript; 'Customer' is the safer unknown.
      speaker: s.speaker ?? 'Customer',
      start_sec: Number(s.start_sec ?? 0),
      end_sec: Number(s.end_sec ?? 0),
      text: s.text ?? '',
      speaker_id: s.speaker_id ?? undefined,
      role_method: s.role_method ?? undefined,
    }));
  }

  // ---------------------------------------------------------------------------
  // POST /customer/calls/analyze
  // ---------------------------------------------------------------------------

  async analyzeAndPersist(
    agentId: string,
    dto: AnalyzeCallDto,
    file: UploadedAudioFile,
  ): Promise<AnalyzeCallResponse> {
    const member = await this.resolveMembership(agentId, dto.workspaceId);
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });

    const teamId = this.resolveTeamId(dto.teamId);

    let teamQuestionInputs: TeamQuestionInput[] = [];
    let resolvedTeamType: string | null = null;
    if (teamId) {
      const [tqs, team] = await Promise.all([
        this.prisma.teamQuestion.findMany({
          where: { teamId, isActive: true },
          orderBy: { createdAt: 'asc' },
        }),
        this.prisma.team.findUnique({ where: { id: teamId } }),
      ]);
      teamQuestionInputs = tqs.map((q) => ({
        id: q.id,
        text: q.text,
        name: q.name,
        description: q.description,
        weight: q.weight,
        scoringGuide: (q.scoringGuide as Record<string, string>) ?? null,
      }));
      resolvedTeamType = team?.teamType ?? null;
    }

    const audioHash = createHash('sha256').update(file.buffer).digest('hex');
    const suggestionLanguage = dto.suggestionLanguage ?? 'english';

    // Fingerprints the exact question set this analysis will be scored against.
    // Throws (400) here on an unknown rubricId, before any queued row or cache
    // lookup, so a bad rubric selection fails fast rather than silently falling
    // through to team questions. Included in the cache lookup below so that
    // re-uploading the same audio under a different rubric/team selection runs
    // a fresh analysis instead of returning another selection's cached topics.
    const resolvedRubricIds = this.rubrics.resolveRubricIds(dto.rubricIds);
    const questionSetHash = createHash('sha256')
      .update(
        JSON.stringify({
          rubricIds: [...resolvedRubricIds].sort(),
          customQuestions: [...dto.customQuestions].sort(),
          teamQuestionIds: teamQuestionInputs
            .map((q) => q.id)
            .filter((id): id is string => Boolean(id))
            .sort(),
        }),
      )
      .digest('hex');

    // --- Cache lookup ---
    const cached = await this.prisma.call.findFirst({
      where: {
        audio_hash: audioHash,
        suggestion_language: suggestionLanguage,
        processing_status: 'completed',
        workspaceId: dto.workspaceId,
        teamId: teamId ?? null,
        question_set_hash: questionSetHash,
      },
      include: { transcript: true, call_score: true },
    });

    if (cached) {
      this.logger.log(
        `CACHE HIT: Returning cached analysis results for hash: ${audioHash}`,
      );
      const backfilled = await this.backfillAcousticIfMissing(cached);
      return this.stripAcoustic(
        await this.cloneCachedCall(
          backfilled,
          agentId,
          dto,
          member.workspaceId,
          teamQuestionInputs,
          suggestionLanguage,
          teamId,
          resolvedTeamType,
          questionSetHash,
        ),
      );
    }

    // --- Pre-create queued row ---
    let queuedId: string | null = null;
    try {
      const queued = await this.prisma.call.create({
        data: {
          external_call_id: file.originalname || 'upload',
          agent: { connect: { id: agentId } },
          call_date: new Date(),
          duration_seconds: null,
          call_type: 'inbound',
          team_type: resolvedTeamType || agent?.team_type || 'sales',
          ...(teamId ? { team: { connect: { id: teamId } } } : {}),
          audio_url: file.originalname || 'upload',
          processing_status: 'queued',
          overall_score: null,
          flagged_for_review: false,
          suggestion_language: suggestionLanguage,
          audio_hash: audioHash,
          question_set_hash: questionSetHash,
          agent_name_override: dto.agentName ?? null,
          customer_name: dto.customerName ?? null,
          customer_mobile: dto.mobileNumber ?? null,
          workspace: { connect: { id: dto.workspaceId } },
        },
      });
      queuedId = queued.id;
    } catch (exc) {
      this.logger.error(
        `Failed to create queued DB record; continuing without persistence: ${exc}`,
      );
    }

    let result: AnalyzeCallResult;
    try {
      result = await this.analysis.analyzeCall({
        filename: file.originalname,
        contentType: file.mimetype,
        audioBytes: file.buffer,
        customQuestions: dto.customQuestions,
        suggestionLanguage,
        rubricIds: resolvedRubricIds,
        callContext: dto.callContext ?? null,
        teamQuestions: teamQuestionInputs,
        agentName: dto.agentName || agent?.name || null,
      });
    } catch (exc) {
      if (queuedId) {
        await this.prisma.call
          .update({
            where: { id: queuedId },
            data: { processing_status: 'failed' },
          })
          .catch(() => undefined);
      }
      throw exc;
    }

    if (queuedId) {
      await this.persistAnalysisResult(queuedId, result, suggestionLanguage);
      if (result.discovered_questions.length && teamId) {
        await this.saveDiscoveredQuestions(
          result.discovered_questions,
          teamId,
          queuedId,
        );
      }
    }

    await this.auditLogService.record({
      workspaceId: dto.workspaceId,
      actorId: agentId,
      actorName: agent?.name ?? 'Unknown',
      actorEmail: agent?.email ?? '',
      action: 'call.upload',
      resourceType: 'call',
      resourceId: queuedId,
      metadata: { filename: file.originalname },
    });

    return this.stripAcoustic({ ...result, call_id: queuedId });
  }

  /**
   * Drop the acoustic blob from an analyze response. It has already been persisted, and
   * the client fetches it lazily from GET /customer/calls/:id/acoustic when the acoustic
   * tab is opened. Also strips `llm_context` / `scoring_guide` off each topic — both are
   * documented as internal-only on TopicItem but were previously serialized verbatim into
   * the HTTP response because nothing ever omitted them.
   */
  private stripAcoustic(result: AnalyzeCallResult): AnalyzeCallResponse {
    const { acoustic_analysis: _omitted, ...rest } = result;
    return {
      ...rest,
      topics: rest.topics.map((topic) => {
        const {
          llm_context: _llmContext,
          scoring_guide: _scoringGuide,
          ...publicTopic
        } = topic;
        return publicTopic;
      }),
    };
  }

  private async persistAnalysisResult(
    callId: string,
    result: AnalyzeCallResult,
    suggestionLanguage: string,
  ): Promise<void> {
    // Duration, best source first.
    //
    // The byte heuristic below assumes 16kHz/16-bit PCM, which is wrong for every
    // compressed format: a 5-minute 128kbps MP3 (~4.8MB) came out as 150s instead of
    // 300s. It is kept only as a last resort. The acoustic sidecar reports the real
    // decoded length; failing that, the last diarized timestamp is already far closer
    // than the byte count, so durations improve even when acoustic data is unavailable.
    const lastDiarizedEnd = result.diarized_transcript.length
      ? Math.max(...result.diarized_transcript.map((s) => s.end_sec || 0))
      : 0;
    const duration =
      result.acoustic_analysis?.audio_duration_sec != null
        ? Math.round(result.acoustic_analysis.audio_duration_sec)
        : lastDiarizedEnd > 0
          ? Math.round(lastDiarizedEnd)
          : result.file_metadata.size_bytes > 0
            ? Math.floor(result.file_metadata.size_bytes / (16000 * 2))
            : null;

    await this.prisma.call.update({
      where: { id: callId },
      data: {
        duration_seconds: duration,
        processing_status: 'completed',
        overall_score: result.score_out_of_10,
        flagged_for_review:
          result.score_out_of_10 != null && result.score_out_of_10 < 6.0,
        suggestion_language: suggestionLanguage,
        audio_file_path: result.audio_file_path,
        coaching_suggestions: result.suggestions.length
          ? (result.suggestions as any)
          : undefined,
      },
    });

    const rawTurns = result.diarized_transcript.length
      ? result.diarized_transcript
      : [
          {
            speaker: 'Transcript',
            start_sec: 0,
            end_sec: 0,
            text: result.transcript || '',
          },
        ];

    const acousticForStorage = result.acoustic_analysis
      ? this.analysis.shrinkAcousticForStorage(result.acoustic_analysis)
      : null;

    const transcriptPayload = {
      raw_transcript: result.transcript || '',
      diarized_transcript: rawTurns as any,
      normalized_transcript: result.normalized_transcript,
      language_detected: result.detected_language,
      executive_summary: result.summary || '',
      ai_generated_suggestions: result.suggestions.length
        ? (result.suggestions as any)
        : undefined,
      // `undefined`, not `null`: on a re-run where acoustic analysis degraded we must
      // leave a previously good blob alone rather than wipe it. Same convention as
      // ai_generated_suggestions above.
      acoustic_analysis: acousticForStorage
        ? (acousticForStorage as any)
        : undefined,
    };

    const writeTranscript = async (
      payload: Partial<typeof transcriptPayload>,
    ): Promise<void> => {
      const existingTranscript = await this.prisma.transcript.findFirst({
        where: { call_id: callId },
      });
      if (existingTranscript) {
        await this.prisma.transcript.update({
          where: { id: existingTranscript.id },
          data: payload,
        });
      } else {
        await this.prisma.transcript.create({
          data: { call_id: callId, ...payload } as any,
        });
      }
    };

    try {
      await writeTranscript(transcriptPayload);
    } catch (exc) {
      if (!acousticForStorage) throw exc;
      // The acoustic blob is the only unbounded field on this row, and Mongo caps
      // documents at 16MB. persistAnalysisResult is awaited un-guarded by the caller,
      // so without this retry a blob problem would fail an analysis that otherwise
      // completed successfully.
      this.logger.error(
        `Failed to persist transcript with acoustic analysis; retrying without it: ${exc}`,
      );
      const { acoustic_analysis: _dropped, ...withoutAcoustic } =
        transcriptPayload;
      await writeTranscript(withoutAcoustic);
    }

    const teamsData = this.groupTopicsForStorage(result.topics);
    const existingScore = await this.prisma.callScore
      .findUnique({ where: { id: callId } })
      .catch(() => null);
    if (existingScore) {
      await this.prisma.callScore.update({
        where: { id: callId },
        data: { teams: teamsData as any, scored_at: new Date() },
      });
    } else {
      await this.prisma.callScore.create({
        data: { id: callId, teams: teamsData as any, scored_at: new Date() },
      });
    }
  }

  /** Groups scored topics by team, mirroring routes.py `normalize_and_group_topics` (with extra fields kept). */
  private groupTopicsForStorage(topics: TopicItem[]): StoredTeamsJson {
    const teams: StoredTeamsJson = {};

    topics.forEach((topic, idx) => {
      const tid = topic.id.toUpperCase();
      let teamKey: string;
      let normalizedId: string;

      if (topic.source === 'team_question' || topic.id.startsWith('team_q_')) {
        teamKey = 'team';
        normalizedId = topic.id.toLowerCase();
      } else if (tid.startsWith('P-SU') || tid.startsWith('P-T')) {
        // support_rubric.json parameters are ids "P-T1".."P-T10" (not "P-SU*"
        // as this check originally assumed), so they fell through to the
        // generic 'rubric' bucket below and never appeared under 'support'.
        teamKey = 'support';
        normalizedId = topic.id.toLowerCase();
      } else if (tid.startsWith('P-QA')) {
        teamKey = 'qa';
        normalizedId = topic.id.toLowerCase();
      } else if (tid.startsWith('P-S')) {
        teamKey = 'sales';
        normalizedId = topic.id.toLowerCase();
      } else if (topic.id.startsWith('custom_')) {
        teamKey = 'custom';
        const num = parseInt(topic.id.split('_')[1] ?? '', 10);
        normalizedId = `p-c${Number.isFinite(num) ? num + 1 : idx + 1}`;
      } else {
        teamKey = topic.source === 'rubric' ? 'rubric' : 'custom';
        normalizedId = topic.id.toLowerCase();
      }

      const entry: StoredParameterScore = {
        parameter_id: normalizedId,
        parameter_name: topic.name || topic.id,
        text: topic.text,
        source: topic.source,
        weight: topic.weight,
        covered: topic.covered,
        score: topic.score ?? null,
        evidence_quote: topic.evidence ?? null,
        evidence_timestamp: topic.evidence_timestamp ?? null,
        evidence_lines: topic.evidence_lines,
        coaching_note: null,
      };

      if (!teams[teamKey]) teams[teamKey] = [];
      teams[teamKey].push(entry);
    });

    return teams;
  }

  /** Fuzzy-dedupes discovered questions against existing team/suggested questions before persisting. */
  private async saveDiscoveredQuestions(
    discovered: DiscoveredQuestion[],
    teamId: string,
    callId: string,
  ): Promise<void> {
    try {
      const [existingTqs, existingSqs] = await Promise.all([
        this.prisma.teamQuestion.findMany({
          where: { teamId, isActive: true },
        }),
        this.prisma.suggestedQuestion.findMany({
          where: { teamId, status: 'pending' },
        }),
      ]);
      const existingTexts = [
        ...existingTqs.map((q) => q.text.toLowerCase()),
        ...existingSqs.map((s) => s.text.toLowerCase()),
      ];

      for (const item of discovered) {
        const qText = (item.text || '').trim();
        if (!qText) continue;
        const qLower = qText.toLowerCase();

        let isDup = false;
        for (const ex of existingTexts) {
          if (qLower.includes(ex) || ex.includes(qLower)) {
            isDup = true;
            break;
          }
          const qWords = new Set(qLower.split(/\s+/).filter(Boolean));
          const exWords = new Set(ex.split(/\s+/).filter(Boolean));
          if (qWords.size > 0 && exWords.size > 0) {
            const intersection = [...qWords].filter((w) =>
              exWords.has(w),
            ).length;
            const overlap = intersection / Math.max(qWords.size, exWords.size);
            if (overlap > 0.6) {
              isDup = true;
              break;
            }
          }
        }

        if (!isDup) {
          await this.prisma.suggestedQuestion.create({
            data: {
              teamId,
              callId,
              text: qText,
              context: item.context,
              status: 'pending',
            },
          });
          existingTexts.push(qLower);
        }
      }
      this.logger.log(
        `Saved discovered questions for teamId=${teamId} callId=${callId}`,
      );
    } catch (exc) {
      this.logger.error(`Failed to save discovered questions: ${exc}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Cache-hit path: rebuild the response from a prior completed Call and clone
  // a fresh Call/Transcript/CallScore for the current agent, mirroring routes.py.
  // ---------------------------------------------------------------------------

  /**
   * Cache hits reuse a previously-computed Transcript row verbatim, including
   * acoustic_analysis. If that row predates the sidecar coming up (or the sidecar was
   * briefly down), acoustic_analysis is stuck at null forever — a repeat upload of the
   * same audio never retries it. Best-effort and non-blocking-on-failure, same as the
   * rest of the acoustic pipeline; patches the ORIGINAL cached transcript row so every
   * future clone of this audio hash benefits, not just this one.
   */
  private async backfillAcousticIfMissing(cached: any): Promise<any> {
    if (
      cached.transcript?.acoustic_analysis ||
      !cached.audio_file_path ||
      !cached.transcript
    ) {
      return cached;
    }

    const segments = this.parseDiarizedTranscript(
      cached.transcript.diarized_transcript,
    );
    const acoustic = await this.analysis
      .computeAcousticBestEffort(cached.audio_file_path, segments, cached.id)
      .catch((exc) => {
        this.logger.warn(`Acoustic backfill failed for cache hit: ${exc}`);
        return null;
      });
    if (!acoustic) return cached;

    const shrunk = this.analysis.shrinkAcousticForStorage(acoustic);
    await this.prisma.transcript
      .update({
        where: { id: cached.transcript.id },
        data: { acoustic_analysis: shrunk as any },
      })
      .catch((exc) =>
        this.logger.warn(
          `Failed to persist backfilled acoustic analysis: ${exc}`,
        ),
      );

    return {
      ...cached,
      transcript: { ...cached.transcript, acoustic_analysis: shrunk },
    };
  }

  private async cloneCachedCall(
    cached: any,
    agentId: string,
    dto: AnalyzeCallDto,
    workspaceId: string,
    teamQuestionInputs: TeamQuestionInput[],
    suggestionLanguage: string,
    teamId: string | null,
    resolvedTeamType: string | null,
    questionSetHash: string,
  ): Promise<AnalyzeCallResult> {
    const diarizedSegments = this.parseDiarizedTranscript(
      cached.transcript?.diarized_transcript,
    );
    const detectedLanguage: string | null =
      cached.transcript?.language_detected ?? null;
    const normalizedTranscript: string | null =
      cached.transcript?.normalized_transcript ?? null;

    const isDiarized = diarizedSegments.length > 1;
    let transcriptText = '';
    const evalLines: string[] = [];

    if (diarizedSegments.length) {
      for (const seg of diarizedSegments) {
        transcriptText +=
          (isDiarized ? `[${seg.speaker}]: ${seg.text}` : seg.text) + '\n';
        if (isDiarized) {
          const mm = Math.floor(Math.round(seg.start_sec) / 60);
          const ss = Math.round(seg.start_sec) % 60;
          evalLines.push(
            `[${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}][${seg.speaker}]: ${seg.text}`,
          );
        } else {
          evalLines.push(seg.text);
        }
      }
      transcriptText = transcriptText.trim();
    } else {
      transcriptText = cached.transcript?.raw_transcript ?? '';
      if (transcriptText) {
        evalLines.push(...transcriptText.split('\n'));
      }
    }

    const [topicItems] = this.analysis.buildTopicList(
      dto.rubricIds,
      dto.customQuestions,
      teamQuestionInputs,
    );

    const scoreMap = new Map<string, StoredParameterScore>();
    const teamsJson = (cached.call_score?.teams ??
      {}) as unknown as StoredTeamsJson;
    for (const params of Object.values(teamsJson)) {
      if (!Array.isArray(params)) continue;
      for (const p of params) {
        if (p.parameter_id) scoreMap.set(p.parameter_id.toLowerCase(), p);
      }
    }

    for (const topic of topicItems) {
      const scoreObj = scoreMap.get(topic.id.toLowerCase());
      if (!scoreObj) {
        // No stored score for this topic (e.g. a newly-selected rubric param
        // that wasn't part of the original analysis). With the cache key now
        // including the question set, this should be unreachable in practice
        // — treat it as an explicit, logged "not scored" rather than skipping
        // the topic outright, which used to leave it silently absent from the
        // response.
        this.logger.warn(
          `cloneCachedCall: no stored score for topic "${topic.id}"; ` +
            `marking as unscored rather than dropping it.`,
        );
        topic.covered = false;
        topic.score = null;
        topic.evidence = null;
        topic.evidence_lines = [];
        continue;
      }

      let scoreValue: number | null = scoreObj.score;
      scoreValue =
        scoreValue != null
          ? Math.max(0, Math.min(10, Math.round(scoreValue)))
          : 0;

      // Prefer the already-verified evidence_lines persisted by the original
      // analysis (see applyCoverageResults / persistAnalysisResult). Only for
      // legacy rows that predate storing evidence_lines do we re-derive a
      // match here — and in that fallback case a failed match must NOT be
      // treated as verified: it used to fall back to `[String(evidence_quote)]`,
      // surfacing a hallucinated/untranslatable quote to the UI as if it were
      // a real transcript line, and `covered` below never checked whether the
      // evidence had actually been verified at all.
      let matchedLine: string | null = null;
      const hasStoredEvidenceLines =
        Boolean(scoreObj.evidence_lines) && scoreObj.evidence_lines.length > 0;
      const hasCandidateQuote =
        Boolean(scoreObj.evidence_quote) &&
        String(scoreObj.evidence_quote).toLowerCase() !== 'none';
      if (!hasStoredEvidenceLines && hasCandidateQuote) {
        matchedLine = findEvidenceLine(
          String(scoreObj.evidence_quote),
          evalLines,
        );
      }
      const evidenceOk = hasStoredEvidenceLines || Boolean(matchedLine);
      if (!evidenceOk) scoreValue = 0; // No proof = no credit, same gate as a fresh analysis.

      const isScored =
        (topic.source === 'rubric' || topic.source === 'team_question') &&
        topic.weight > 0;
      const covered =
        evidenceOk && (isScored ? scoreValue >= 5 : scoreValue > 0);

      topic.covered = covered;
      topic.score = isScored ? scoreValue : null;
      topic.evidence = evidenceOk ? scoreObj.evidence_quote : null;
      topic.evidence_timestamp = evidenceOk
        ? scoreObj.evidence_timestamp
        : null;

      if (hasStoredEvidenceLines) {
        topic.evidence_lines = scoreObj.evidence_lines;
      } else if (matchedLine) {
        topic.evidence_lines = [matchedLine];
        if (!topic.evidence_timestamp) {
          const tsMatch = matchedLine.match(/^\[(\d{2}:\d{2})\]/);
          if (tsMatch) {
            topic.evidence_timestamp = tsMatch[1];
          }
        }
      } else {
        topic.evidence_lines = [];
      }
    }

    const scoreOutOf10 = cached.overall_score ?? null;
    const scoreOutOf5 =
      scoreOutOf10 != null ? Math.round((scoreOutOf10 / 2) * 10) / 10 : 0.0;
    const coveredCount = topicItems.filter((t) => t.covered).length;
    const totalCount = topicItems.length;

    let suggestions: string[] = [];
    if (
      Array.isArray(cached.coaching_suggestions) &&
      cached.coaching_suggestions.length
    ) {
      suggestions = (cached.coaching_suggestions as unknown[]).map(String);
    } else if (Array.isArray(cached.transcript?.ai_generated_suggestions)) {
      suggestions = (
        cached.transcript.ai_generated_suggestions as unknown[]
      ).map(String);
    }

    const summary: string = cached.transcript?.executive_summary ?? '';

    // --- Persist copied call record for current user ---
    let savedCallId: string | null = null;
    try {
      const existing = await this.prisma.call.findFirst({
        where: {
          audio_hash: cached.audio_hash,
          agent_id: agentId,
          workspaceId,
          teamId: teamId ?? null,
          processing_status: 'completed',
          question_set_hash: questionSetHash,
        },
      });

      if (existing) {
        savedCallId = existing.id;
      } else {
        const agent = await this.prisma.agent.findUnique({
          where: { id: agentId },
        });
        const newCall = await this.prisma.call.create({
          data: {
            external_call_id: cached.external_call_id || 'upload',
            agent: { connect: { id: agentId } },
            call_date: new Date(),
            duration_seconds: cached.duration_seconds,
            call_type: cached.call_type || 'inbound',
            team_type: resolvedTeamType || agent?.team_type || 'sales',
            ...(teamId ? { team: { connect: { id: teamId } } } : {}),
            audio_url: cached.external_call_id || 'upload',
            processing_status: 'completed',
            overall_score: scoreOutOf10,
            flagged_for_review: scoreOutOf10 != null && scoreOutOf10 < 6.0,
            suggestion_language: suggestionLanguage,
            audio_hash: cached.audio_hash,
            question_set_hash: questionSetHash,
            // Pre-existing bug: this column was never written, so a cloned call had
            // audio_file_path: null in the database even though the response below
            // reported the cached path — leaving the clone permanently un-re-analyzable.
            audio_file_path: cached.audio_file_path ?? null,
            agent_name_override: dto.agentName ?? null,
            customer_name: dto.customerName ?? null,
            customer_mobile: dto.mobileNumber ?? null,
            coaching_suggestions: suggestions.length
              ? (suggestions as any)
              : undefined,
            workspace: { connect: { id: workspaceId } },
          },
        });
        savedCallId = newCall.id;

        const rawTurns = diarizedSegments.length
          ? diarizedSegments
          : [
              {
                speaker: 'Transcript',
                start_sec: 0,
                end_sec: 0,
                text: transcriptText,
              },
            ];

        await this.prisma.transcript.create({
          data: {
            call_id: savedCallId,
            raw_transcript: transcriptText,
            diarized_transcript: rawTurns as any,
            language_detected: detectedLanguage,
            normalized_transcript: normalizedTranscript,
            executive_summary: cached.transcript?.executive_summary ?? null,
            ai_generated_suggestions: suggestions.length
              ? (suggestions as any)
              : undefined,
            // This path bypasses AnalysisService entirely, so without copying the blob
            // across a cache hit would silently return no acoustic data for a call whose
            // audio has already been analyzed. Free to reuse: same audio, same features.
            acoustic_analysis:
              cached.transcript?.acoustic_analysis ?? undefined,
          },
        });

        const teamsData = this.groupTopicsForStorage(topicItems);
        await this.prisma.callScore.create({
          data: {
            id: savedCallId,
            teams: teamsData as any,
            scored_at: new Date(),
          },
        });
      }
    } catch (exc) {
      this.logger.error(`Failed to save cloned call to database: ${exc}`);
    }

    return {
      file_metadata: {
        filename: cached.external_call_id || 'upload',
        content_type: 'application/octet-stream',
        size_bytes: 0,
      },
      detected_language: detectedLanguage,
      transcript: transcriptText,
      normalized_transcript: normalizedTranscript,
      diarized_transcript: diarizedSegments,
      audio_file_path: cached.audio_file_path ?? null,
      acoustic_analysis: cached.transcript?.acoustic_analysis ?? null,
      topics: topicItems,
      covered_count: coveredCount,
      total_count: totalCount,
      score_out_of_5: scoreOutOf5,
      score_out_of_10: scoreOutOf10,
      suggestions,
      summary,
      discovered_questions: [],
      call_id: savedCallId ?? cached.id,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/members
  // ---------------------------------------------------------------------------

  async getWorkspaceMembers(
    agentId: string,
    workspaceId: string,
    teamId?: string,
  ) {
    const member = await this.resolveMembership(agentId, workspaceId);
    const roleKey = this.permissionsService.normalizeRoleKey(member.role);
    const isAdmin = roleKey === 'owner' || roleKey === 'team_lead';
    if (teamId) {
      await this.assertTeamAccess(member, teamId);
    } else if (!isAdmin) {
      throw new ForbiddenException('Select a team to view its members.');
    }
    await this.autoHealAcceptedInvitations(workspaceId);

    const members = await this.prisma.workspaceMember.findMany({
      where: { workspaceId, status: 'ACTIVE' },
      include: {
        agent: {
          select: {
            id: true,
            name: true,
            email: true,
            status: true,
            created_at: true,
          },
        },
        teamMemberships: {
          where: { isActive: true },
          include: { team: { select: { id: true, name: true } } },
        },
      },
      orderBy: { joinedAt: 'asc' },
    });

    let filtered = members.filter(
      (m) => this.permissionsService.normalizeRoleKey(m.role) !== 'owner',
    );
    if (teamId) {
      filtered = filtered.filter((m) =>
        m.teamMemberships.some((tm) => tm.teamId === teamId),
      );
    }

    const calls = await this.prisma.call.findMany({
      where: { workspaceId },
      select: { agent_id: true },
    });

    const callCountByAgent = new Map<string, number>();
    for (const c of calls) {
      callCountByAgent.set(
        c.agent_id,
        (callCountByAgent.get(c.agent_id) ?? 0) + 1,
      );
    }

    return filtered.map((m) => {
      const primaryTeam = m.teamMemberships[0]?.team;
      return {
        userId: m.agentId,
        memberId: m.id,
        name: m.agent.name,
        email: m.agent.email,
        role: this.permissionsService.normalizeRoleKey(m.role),
        status: m.agent.status,
        joinedAt: m.joinedAt.toISOString(),
        teamId: primaryTeam?.id ?? null,
        teamName: primaryTeam?.name ?? null,
        totalCalls: callCountByAgent.get(m.agentId) ?? 0,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // POST /customer/invite
  // ---------------------------------------------------------------------------

  async inviteMember(agentId: string, dto: InviteMemberDto) {
    await this.permissionsService.assertPermission(
      agentId,
      dto.workspaceId,
      'member:invite',
    );

    // Throws BadRequestException for an unknown key — validates the role
    // before anything is written.
    const role = await this.permissionsService.resolveRole(
      dto.workspaceId,
      dto.role || 'agent',
    );

    const grantedPermissions = dto.grantedPermissions ?? [];
    const revokedPermissions = dto.revokedPermissions ?? [];
    const invalidOverrides = [
      ...grantedPermissions,
      ...revokedPermissions,
    ].filter((p) => !isValidPermission(p));
    if (invalidOverrides.length > 0) {
      throw new BadRequestException(
        `Unknown permission(s): ${invalidOverrides.join(', ')}`,
      );
    }

    const email = dto.email.toLowerCase().trim();

    const existingAgent = await this.prisma.agent.findUnique({
      where: { email },
    });

    if (existingAgent) {
      const existingMember = await this.prisma.workspaceMember.findFirst({
        where: {
          workspaceId: dto.workspaceId,
          agentId: existingAgent.id,
          status: 'ACTIVE',
        },
      });
      if (existingMember) {
        throw new ForbiddenException(
          'User is already a member of this workspace.',
        );
      }
    }

    const workspace = await this.prisma.workspace.findUnique({
      where: { id: dto.workspaceId },
    });
    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }

    const inviter = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });

    const token = randomUUID().replace(/-/g, '');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await this.prisma.workspaceInvitation.create({
      data: {
        workspaceId: dto.workspaceId,
        invitedEmail: email,
        token,
        role: role.key,
        grantedPermissions,
        revokedPermissions,
        invitedById: agentId,
        teamId: dto.teamId || null,
        expiresAt,
        status: 'PENDING',
      },
    });

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const inviteLink = `${frontendUrl}/register?inviteToken=${token}&email=${encodeURIComponent(email)}`;

    await this.emailService.sendInvitationEmail(
      email,
      inviter?.name || 'A teammate',
      workspace.name,
      inviteLink,
      role.name,
    );

    await this.auditLogService.record({
      workspaceId: dto.workspaceId,
      actorId: agentId,
      actorName: inviter?.name ?? 'Unknown',
      actorEmail: inviter?.email ?? '',
      action: 'member.invite',
      resourceType: 'member',
      metadata: { invitedEmail: email, role: role.key },
    });

    return {
      message: `Invitation successfully sent to ${email}`,
      invitedEmail: email,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/invitations
  // ---------------------------------------------------------------------------

  async getWorkspaceInvitations(agentId: string, workspaceId: string) {
    await this.resolveMembership(agentId, workspaceId);

    const now = new Date();

    await this.prisma.workspaceInvitation.updateMany({
      where: {
        workspaceId,
        status: 'PENDING',
        expiresAt: { lt: now },
      },
      data: { status: 'EXPIRED' },
    });

    const invitations = await this.prisma.workspaceInvitation.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });

    const inviterIds = [...new Set(invitations.map((i) => i.invitedById))];
    const inviters = await this.prisma.agent.findMany({
      where: { id: { in: inviterIds } },
      select: { id: true, name: true },
    });
    const inviterMap = new Map(inviters.map((a) => [a.id, a.name]));

    const teamIds = [
      ...new Set(invitations.map((i) => i.teamId).filter(Boolean)),
    ] as string[];
    const teams = await this.prisma.team.findMany({
      where: { id: { in: teamIds } },
      select: { id: true, name: true },
    });
    const teamMap = new Map(teams.map((t) => [t.id, t.name]));

    return invitations.map((inv) => ({
      id: inv.id,
      workspaceId: inv.workspaceId,
      invitedEmail: inv.invitedEmail,
      role: inv.role,
      status: inv.status,
      teamId: inv.teamId ?? null,
      teamName: inv.teamId ? (teamMap.get(inv.teamId) ?? null) : null,
      expiresAt: inv.expiresAt.toISOString(),
      createdAt: inv.createdAt.toISOString(),
      inviterName: inviterMap.get(inv.invitedById) ?? 'Teammate',
    }));
  }

  // ---------------------------------------------------------------------------
  // POST /customer/invitations/:id/resend
  // ---------------------------------------------------------------------------

  async resendInvitation(agentId: string, invitationId: string) {
    const invitation = await this.prisma.workspaceInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    await this.permissionsService.assertPermission(
      agentId,
      invitation.workspaceId,
      'member:invite',
    );

    const workspace = await this.prisma.workspace.findUnique({
      where: { id: invitation.workspaceId },
    });
    const inviter = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });

    const newExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const updated = await this.prisma.workspaceInvitation.update({
      where: { id: invitationId },
      data: {
        expiresAt: newExpiresAt,
        status: 'PENDING',
      },
    });

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const inviteLink = `${frontendUrl}/register?inviteToken=${updated.token}&email=${encodeURIComponent(updated.invitedEmail)}`;

    const roleName = await this.roleDisplayName(
      invitation.workspaceId,
      updated.role,
    );

    await this.emailService.sendInvitationEmail(
      updated.invitedEmail,
      inviter?.name || 'A teammate',
      workspace?.name || 'Workspace',
      inviteLink,
      roleName,
    );

    return {
      message: `Invitation resent to ${updated.invitedEmail}`,
      invitedEmail: updated.invitedEmail,
    };
  }

  // ---------------------------------------------------------------------------
  // DELETE /customer/invitations/:id
  // ---------------------------------------------------------------------------

  async cancelInvitation(agentId: string, invitationId: string) {
    const invitation = await this.prisma.workspaceInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    await this.permissionsService.assertPermission(
      agentId,
      invitation.workspaceId,
      'member:invite',
    );

    if (invitation.status === 'PENDING') {
      await this.prisma.workspaceInvitation.update({
        where: { id: invitationId },
        data: { status: 'CANCELLED' },
      });
      return { message: 'Invitation cancelled successfully' };
    }

    await this.prisma.workspaceInvitation.delete({
      where: { id: invitationId },
    });

    return { message: 'Invitation deleted successfully' };
  }

  // ---------------------------------------------------------------------------
  // POST /customer/invitations/respond
  // ---------------------------------------------------------------------------

  async respondToInvitation(
    agentId: string,
    token: string,
    action: 'accept' | 'reject',
  ) {
    const invitation = await this.prisma.workspaceInvitation.findUnique({
      where: { token },
    });

    if (!invitation) {
      throw new NotFoundException('Invalid or expired invitation token');
    }

    if (invitation.status === 'CANCELLED') {
      throw new BadRequestException('This invitation was cancelled');
    }

    if (invitation.expiresAt < new Date()) {
      await this.prisma.workspaceInvitation.update({
        where: { id: invitation.id },
        data: { status: 'EXPIRED' },
      });
      throw new BadRequestException('This invitation has expired');
    }

    if (action === 'reject') {
      await this.prisma.workspaceInvitation.update({
        where: { id: invitation.id },
        data: { status: 'REJECTED' },
      });
      return { message: 'Invitation rejected' };
    }

    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });
    if (!agent) {
      throw new NotFoundException('User not found');
    }

    const existingMember = await this.prisma.workspaceMember.findFirst({
      where: {
        workspaceId: invitation.workspaceId,
        agentId: agent.id,
      },
    });

    // Canonical role key (system key or custom Role.key) — no more collapsing
    // AGENT into the legacy MEMBER value, `agent` now IS a real role.
    const targetRole = this.permissionsService.normalizeRoleKey(
      invitation.role,
    );

    let createdOrUpdatedMemberId: string;

    if (!existingMember) {
      const created = await this.prisma.workspaceMember.create({
        data: {
          workspaceId: invitation.workspaceId,
          agentId: agent.id,
          role: targetRole,
          grantedPermissions: invitation.grantedPermissions,
          revokedPermissions: invitation.revokedPermissions,
          status: 'ACTIVE',
        },
      });
      createdOrUpdatedMemberId = created.id;
    } else {
      if (existingMember.status !== 'ACTIVE') {
        await this.prisma.workspaceMember.update({
          where: { id: existingMember.id },
          data: {
            status: 'ACTIVE',
            role: targetRole,
            grantedPermissions: invitation.grantedPermissions,
            revokedPermissions: invitation.revokedPermissions,
          },
        });
      }
      createdOrUpdatedMemberId = existingMember.id;
    }

    if (invitation.teamId) {
      const existingTM = await this.prisma.teamMember.findFirst({
        where: {
          teamId: invitation.teamId,
          workspaceMemberId: createdOrUpdatedMemberId,
        },
      });
      if (!existingTM) {
        await this.prisma.teamMember.create({
          data: {
            teamId: invitation.teamId,
            workspaceMemberId: createdOrUpdatedMemberId,
            // TeamMember.roleInTeam only accepts AGENT | TEAM_LEAD | QA_REVIEWER —
            // writing the workspace role key here directly (as this used to do)
            // corrupted the field for anything other than those two values.
            roleInTeam: this.workspaceRoleToTeamRole(targetRole),
            isActive: true,
          },
        });
      }
    }

    await this.prisma.workspaceInvitation.update({
      where: { id: invitation.id },
      data: { status: 'ACCEPTED' },
    });

    await this.prisma.agent.update({
      where: { id: agent.id },
      data: { lastWorkspaceId: invitation.workspaceId },
    });

    return {
      message: 'Invitation accepted successfully',
      workspaceId: invitation.workspaceId,
    };
  }

  // ---------------------------------------------------------------------------
  // DELETE /customer/members/:targetUserId
  // ---------------------------------------------------------------------------

  async removeWorkspaceMember(
    requesterAgentId: string,
    targetUserId: string,
    workspaceId: string,
  ) {
    await this.permissionsService.assertPermission(
      requesterAgentId,
      workspaceId,
      'member:remove',
    );

    if (requesterAgentId === targetUserId) {
      throw new ForbiddenException(
        'Workspace owners cannot remove themselves from the workspace.',
      );
    }

    const targetMember = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId, agentId: targetUserId, status: 'ACTIVE' },
      include: { agent: true },
    });
    if (!targetMember) {
      throw new NotFoundException('Member not found in workspace.');
    }

    await this.prisma.workspaceMember.update({
      where: { id: targetMember.id },
      data: { status: 'REMOVED' },
    });

    await this.prisma.teamMember.updateMany({
      where: { workspaceMemberId: targetMember.id },
      data: { isActive: false },
    });

    // Cancel any ACCEPTED invitation for this email so autoHealAcceptedInvitations
    // doesn't reactivate the member it was just removed.
    await this.prisma.workspaceInvitation.updateMany({
      where: {
        workspaceId,
        status: 'ACCEPTED',
        invitedEmail: {
          equals: targetMember.agent.email,
          mode: 'insensitive',
        },
      },
      data: { status: 'CANCELLED' },
    });

    const actor = await this.getActor(requesterAgentId);
    await this.auditLogService.record({
      workspaceId,
      actorId: requesterAgentId,
      actorName: actor.name,
      actorEmail: actor.email,
      action: 'member.remove',
      resourceType: 'member',
      resourceId: targetUserId,
      metadata: { targetEmail: targetMember.agent.email },
    });

    return { message: 'Member removed from workspace successfully' };
  }

  // ---------------------------------------------------------------------------
  // DELETE /customer/members/:targetUserId/team
  // ---------------------------------------------------------------------------

  async removeTeamMember(
    requesterAgentId: string,
    targetUserId: string,
    workspaceId: string,
    teamId: string,
  ) {
    await this.permissionsService.assertPermission(
      requesterAgentId,
      workspaceId,
      'team:assign',
    );

    const targetMember = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId, agentId: targetUserId },
    });
    if (!targetMember) {
      throw new NotFoundException('Member not found in workspace.');
    }

    await this.prisma.teamMember.updateMany({
      where: { teamId, workspaceMemberId: targetMember.id },
      data: { isActive: false },
    });

    const actor = await this.getActor(requesterAgentId);
    await this.auditLogService.record({
      workspaceId,
      actorId: requesterAgentId,
      actorName: actor.name,
      actorEmail: actor.email,
      action: 'team.member_remove',
      resourceType: 'team',
      resourceId: teamId,
      metadata: { targetUserId },
    });

    return { message: 'Member removed from team successfully' };
  }

  // ---------------------------------------------------------------------------
  // PATCH /customer/members/:targetUserId/role
  // ---------------------------------------------------------------------------

  async updateMemberRole(
    requesterAgentId: string,
    targetUserId: string,
    dto: UpdateMemberRoleDto,
  ) {
    await this.permissionsService.assertPermission(
      requesterAgentId,
      dto.workspaceId,
      'member:update',
    );

    if (requesterAgentId === targetUserId) {
      throw new ForbiddenException('You cannot change your own role.');
    }

    const targetMember = await this.prisma.workspaceMember.findFirst({
      where: {
        workspaceId: dto.workspaceId,
        agentId: targetUserId,
        status: 'ACTIVE',
      },
    });
    if (!targetMember) {
      throw new NotFoundException('Member not found in workspace.');
    }

    // Throws BadRequestException for an unknown key.
    const role = await this.permissionsService.resolveRole(
      dto.workspaceId,
      dto.role,
    );

    const currentRoleKey = this.permissionsService.normalizeRoleKey(
      targetMember.role,
    );
    if (currentRoleKey === 'owner' && role.key !== 'owner') {
      const activeMembers = await this.prisma.workspaceMember.findMany({
        where: { workspaceId: dto.workspaceId, status: 'ACTIVE' },
        select: { role: true },
      });
      const ownerCount = activeMembers.filter(
        (m) => this.permissionsService.normalizeRoleKey(m.role) === 'owner',
      ).length;
      if (ownerCount <= 1) {
        throw new ForbiddenException(
          'Cannot demote the last remaining workspace owner.',
        );
      }
    }

    const overridesToValidate = [
      ...(dto.grantedPermissions ?? []),
      ...(dto.revokedPermissions ?? []),
    ];
    const invalidOverrides = overridesToValidate.filter(
      (p) => !isValidPermission(p),
    );
    if (invalidOverrides.length > 0) {
      throw new BadRequestException(
        `Unknown permission(s): ${invalidOverrides.join(', ')}`,
      );
    }

    const grantedPermissions =
      dto.grantedPermissions ?? targetMember.grantedPermissions;
    const revokedPermissions =
      dto.revokedPermissions ?? targetMember.revokedPermissions;

    await this.prisma.workspaceMember.update({
      where: { id: targetMember.id },
      data: { role: role.key, grantedPermissions, revokedPermissions },
    });

    const actor = await this.getActor(requesterAgentId);
    await this.auditLogService.record({
      workspaceId: dto.workspaceId,
      actorId: requesterAgentId,
      actorName: actor.name,
      actorEmail: actor.email,
      action: 'member.role_update',
      resourceType: 'member',
      resourceId: targetUserId,
      metadata: { previousRole: currentRoleKey, newRole: role.key },
    });

    return {
      message: 'Member role updated successfully',
      userId: targetUserId,
      role: role.key,
      roleName: role.name,
      grantedPermissions,
      revokedPermissions,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /customer/members/:targetUserId/detail
  // ---------------------------------------------------------------------------

  async getWorkspaceMemberDetail(
    requesterAgentId: string,
    targetUserId: string,
    workspaceId: string,
  ) {
    await this.resolveMembership(requesterAgentId, workspaceId);

    const targetAgent = await this.prisma.agent.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        name: true,
        email: true,
        status: true,
        created_at: true,
        last_login_at: true,
      },
    });

    if (!targetAgent) {
      throw new NotFoundException('User not found.');
    }

    const memberRecord = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId, agentId: targetUserId },
      include: {
        teamMemberships: {
          where: { isActive: true },
          include: { team: { select: { id: true, name: true } } },
        },
      },
    });

    if (!memberRecord) {
      throw new NotFoundException('Member record not found in workspace.');
    }

    const recentCalls = await this.prisma.call.findMany({
      where: { workspaceId, agent_id: targetUserId },
      orderBy: { created_at: 'desc' },
      take: 10,
      select: {
        id: true,
        duration_seconds: true,
        processing_status: true,
        overall_score: true,
        created_at: true,
        team_type: true,
      },
    });

    const totalCalls = await this.prisma.call.count({
      where: { workspaceId, agent_id: targetUserId },
    });

    return {
      userId: targetAgent.id,
      name: targetAgent.name,
      email: targetAgent.email,
      role: this.permissionsService.normalizeRoleKey(memberRecord.role),
      status: memberRecord.status,
      joinedAt: memberRecord.joinedAt.toISOString(),
      created_at: targetAgent.created_at.toISOString(),
      lastLoginAt: targetAgent.last_login_at
        ? targetAgent.last_login_at.toISOString()
        : null,
      totalCalls,
      teams: memberRecord.teamMemberships.map((tm) => ({
        id: tm.team.id,
        name: tm.team.name,
        roleInTeam: tm.roleInTeam,
      })),
      recentCalls: recentCalls.map((c) => ({
        id: c.id,
        title: `Call Analysis #${c.id.slice(-6)}`,
        durationSec: c.duration_seconds || 0,
        status: c.processing_status,
        sentiment:
          c.overall_score !== null && c.overall_score !== undefined
            ? c.overall_score >= 70
              ? 'positive'
              : c.overall_score >= 40
                ? 'neutral'
                : 'negative'
            : null,
        createdAt: c.created_at.toISOString(),
        teamName: c.team_type || null,
      })),
    };
  }
}
