import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';

import { JwtAdminGuard } from '../auth/jwt-admin.guard';
import { PermissionsGuard } from '../permissions/permissions.guard';
import { RequirePermissions } from '../permissions/require-permissions.decorator';
import { AnalysisExceptionFilter } from './analysis/analysis-exception.filter';
import { MultipartExceptionFilter } from './multipart-exception.filter';
import { CallsService } from './calls.service';
import { AnalyzeCallDto } from './dto/analyze-call.dto';
import { CreateTeamDto } from './dto/create-team.dto';
import { InviteMemberDto } from './dto/invite-member.dto';
import { ListCallsQueryDto } from './dto/list-calls.dto';
import { UpdateTeamDto } from './dto/update-team.dto';
import { AddTeamMemberDto } from './dto/add-team-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { MePermissionsQueryDto } from './dto/me-permissions-query.dto';
import { SwitchWorkspaceDto } from './dto/switch-workspace.dto';
import { DeleteCallsDto } from './dto/delete-calls.dto';

import { CreateTeamQuestionDto } from './dto/create-team-question.dto';
import { UpdateTeamQuestionDto } from './dto/update-team-question.dto';
import { GenerateTeamQuestionsDto } from './dto/generate-team-questions.dto';

const MAX_UPLOAD_BYTES = 75 * 1024 * 1024;

@Controller('customer')
@UseGuards(JwtAdminGuard, PermissionsGuard)
@UseFilters(AnalysisExceptionFilter, MultipartExceptionFilter)
export class CallsController {
  constructor(private readonly callsService: CallsService) {}

  @Get('me')
  getMe(@Req() req: any) {
    return this.callsService.getMe(req.user.sub);
  }

  @Get('workspaces')
  getMyWorkspaces(@Req() req: any) {
    return this.callsService.getMyWorkspaces(req.user.sub);
  }

  @Patch('me/active-workspace')
  switchActiveWorkspace(@Req() req: any, @Body() dto: SwitchWorkspaceDto) {
    return this.callsService.switchActiveWorkspace(
      req.user.sub,
      dto.workspaceId,
    );
  }

  @Get('me/permissions')
  getMyPermissions(@Req() req: any, @Query() query: MePermissionsQueryDto) {
    return this.callsService.getMyPermissions(req.user.sub, query.workspaceId);
  }

  @Get('rubrics')
  getRubrics() {
    return this.callsService.getRubrics();
  }

  // Previously had zero ownership check — any authenticated agent could read
  // or write any team's questions by guessing a teamId. Now resolved to the
  // owning workspace and gated like every other team-scoped route.
  @Get('teams/:teamId/questions')
  @RequirePermissions('team:view', 'team')
  getTeamQuestions(@Param('teamId') teamId: string) {
    return this.callsService.getTeamQuestions(teamId);
  }

  @Post('teams/:teamId/questions')
  @RequirePermissions('team:update', 'team')
  createTeamQuestion(
    @Req() req: any,
    @Param('teamId') teamId: string,
    @Body() dto: CreateTeamQuestionDto,
  ) {
    return this.callsService.createTeamQuestion(req.user.sub, teamId, dto);
  }

  @Patch('teams/:teamId/questions/:questionId')
  @RequirePermissions('team:update', 'team')
  updateTeamQuestion(
    @Req() req: any,
    @Param('teamId') teamId: string,
    @Param('questionId') questionId: string,
    @Body() dto: UpdateTeamQuestionDto,
  ) {
    return this.callsService.updateTeamQuestion(
      req.user.sub,
      teamId,
      questionId,
      dto,
    );
  }

  @Delete('teams/:teamId/questions/:questionId')
  @RequirePermissions('team:update', 'team')
  deleteTeamQuestion(
    @Req() req: any,
    @Param('teamId') teamId: string,
    @Param('questionId') questionId: string,
  ) {
    return this.callsService.deleteTeamQuestion(
      req.user.sub,
      teamId,
      questionId,
    );
  }

  @Post('teams/:teamId/generate-questions')
  @RequirePermissions('team:update', 'team')
  generateTeamQuestions(
    @Param('teamId') teamId: string,
    @Body() dto: GenerateTeamQuestionsDto,
  ) {
    return this.callsService.generateTeamQuestions(teamId, dto);
  }

  @Get('teams/:teamId/suggested-questions')
  @RequirePermissions('team:view', 'team')
  getSuggestedQuestions(@Param('teamId') teamId: string) {
    return this.callsService.getSuggestedQuestions(teamId);
  }

  @Post('teams/:teamId/suggested-questions/:id/add')
  @RequirePermissions('team:update', 'team')
  approveSuggestedQuestion(
    @Req() req: any,
    @Param('teamId') teamId: string,
    @Param('id') id: string,
  ) {
    return this.callsService.approveSuggestedQuestion(req.user.sub, teamId, id);
  }

  @Post('teams/:teamId/suggested-questions/:id/dismiss')
  @RequirePermissions('team:update', 'team')
  dismissSuggestedQuestion(
    @Param('teamId') teamId: string,
    @Param('id') id: string,
  ) {
    return this.callsService.dismissSuggestedQuestion(teamId, id);
  }

  @Get('teams/:teamId/members')
  getTeamMembers(
    @Req() req: any,
    @Param('teamId') teamId: string,
    @Query('workspaceId') workspaceId: string,
  ) {
    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }
    return this.callsService.getTeamMembers(req.user.sub, teamId, workspaceId);
  }

  @Get('teams/:teamId/available-members')
  getAvailableTeamMembers(
    @Req() req: any,
    @Param('teamId') teamId: string,
    @Query('workspaceId') workspaceId: string,
  ) {
    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }
    return this.callsService.getAvailableTeamMembers(
      req.user.sub,
      teamId,
      workspaceId,
    );
  }

  @Post('teams/:teamId/members')
  addTeamMember(
    @Req() req: any,
    @Param('teamId') teamId: string,
    @Body() dto: AddTeamMemberDto,
  ) {
    return this.callsService.addTeamMember(req.user.sub, teamId, dto);
  }

  @Post('teams')
  createTeam(@Req() req: any, @Body() dto: CreateTeamDto) {
    return this.callsService.createTeam(req.user.sub, dto);
  }

  @Patch('teams/:id')
  updateTeam(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateTeamDto,
  ) {
    return this.callsService.updateTeam(req.user.sub, id, dto);
  }

  @Delete('teams/:id')
  deleteTeam(
    @Req() req: any,
    @Param('id') id: string,
    @Query('workspaceId') workspaceId: string,
  ) {
    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }
    return this.callsService.deleteTeam(req.user.sub, id, workspaceId);
  }

  @Get('members')
  @RequirePermissions('member:view')
  getWorkspaceMembers(
    @Req() req: any,
    @Query('workspaceId') workspaceId: string,
    @Query('teamId') teamId?: string,
  ) {
    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }
    return this.callsService.getWorkspaceMembers(
      req.user.sub,
      workspaceId,
      teamId,
    );
  }

  @Delete('members/:targetUserId/team')
  removeTeamMember(
    @Req() req: any,
    @Param('targetUserId') targetUserId: string,
    @Query('workspaceId') workspaceId: string,
    @Query('teamId') teamId: string,
  ) {
    if (!workspaceId || !teamId) {
      throw new BadRequestException('workspaceId and teamId are required.');
    }
    return this.callsService.removeTeamMember(
      req.user.sub,
      targetUserId,
      workspaceId,
      teamId,
    );
  }

  @Delete('members/:targetUserId')
  removeWorkspaceMember(
    @Req() req: any,
    @Param('targetUserId') targetUserId: string,
    @Query('workspaceId') workspaceId: string,
  ) {
    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }
    return this.callsService.removeWorkspaceMember(
      req.user.sub,
      targetUserId,
      workspaceId,
    );
  }

  @Patch('members/:targetUserId/role')
  updateMemberRole(
    @Req() req: any,
    @Param('targetUserId') targetUserId: string,
    @Body() dto: UpdateMemberRoleDto,
  ) {
    return this.callsService.updateMemberRole(req.user.sub, targetUserId, dto);
  }

  @Get('members/:targetUserId/detail')
  @RequirePermissions('member:view')
  getWorkspaceMemberDetail(
    @Req() req: any,
    @Param('targetUserId') targetUserId: string,
    @Query('workspaceId') workspaceId: string,
  ) {
    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }
    return this.callsService.getWorkspaceMemberDetail(
      req.user.sub,
      targetUserId,
      workspaceId,
    );
  }

  @Post('invite')
  inviteMember(@Req() req: any, @Body() dto: InviteMemberDto) {
    return this.callsService.inviteMember(req.user.sub, dto);
  }

  @Get('invitations')
  getWorkspaceInvitations(
    @Req() req: any,
    @Query('workspaceId') workspaceId: string,
  ) {
    if (!workspaceId) {
      throw new BadRequestException('workspaceId is required.');
    }
    return this.callsService.getWorkspaceInvitations(req.user.sub, workspaceId);
  }

  @Post('invitations/:id/resend')
  resendInvitation(@Req() req: any, @Param('id') id: string) {
    return this.callsService.resendInvitation(req.user.sub, id);
  }

  @Delete('invitations/:id')
  cancelInvitation(@Req() req: any, @Param('id') id: string) {
    return this.callsService.cancelInvitation(req.user.sub, id);
  }

  @Post('invitations/respond')
  respondToInvitation(
    @Req() req: any,
    @Body('token') token: string,
    @Body('action') action: 'accept' | 'reject',
  ) {
    if (!token || !action) {
      throw new BadRequestException('token and action are required.');
    }
    return this.callsService.respondToInvitation(req.user.sub, token, action);
  }

  @Get('calls')
  listCalls(@Req() req: any, @Query() query: ListCallsQueryDto) {
    return this.callsService.listCalls(req.user.sub, query);
  }

  @Get('calls/:id')
  getCallDetail(@Req() req: any, @Param('id') id: string) {
    return this.callsService.getCallDetail(req.user.sub, id);
  }

  /**
   * Lazy-loaded acoustic analysis. Kept off the call-detail response because the blob
   * grows with segment count. Returns `{ acoustic_analysis: null }` when it was never
   * computed — that is a normal state, not an error.
   *
   * No DTO needed: no body, no query params. If a projection param is ever added
   * (e.g. ?segments=false) it MUST get a DTO, or the global forbidNonWhitelisted
   * ValidationPipe will reject the request.
   */
  @Get('calls/:id/acoustic')
  getAcousticAnalysis(@Req() req: any, @Param('id') id: string) {
    return this.callsService.getAcousticAnalysis(req.user.sub, id);
  }

  @Delete('calls/:id')
  @RequirePermissions('call:delete')
  deleteCall(
    @Req() req: any,
    @Param('id') id: string,
    @Query('workspaceId') workspaceId?: string,
  ) {
    return this.callsService.deleteCall(req.user.sub, id, workspaceId);
  }

  @Delete('calls')
  @RequirePermissions('call:delete')
  deleteCallsBatch(@Req() req: any, @Body() dto: DeleteCallsDto) {
    return this.callsService.deleteCallsBatch(req.user.sub, dto);
  }

  @Post('calls/analyze')
  @UseInterceptors(
    FileInterceptor('audio', { limits: { fileSize: MAX_UPLOAD_BYTES } }),
  )
  analyzeCall(
    @Req() req: any,
    @UploadedFile() audio: Express.Multer.File,
    @Body() dto: AnalyzeCallDto,
  ) {
    if (!audio) {
      throw new BadRequestException('An audio file is required.');
    }
    return this.callsService.analyzeAndPersist(req.user.sub, dto, audio);
  }
}
