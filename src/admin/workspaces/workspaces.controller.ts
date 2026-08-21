import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { WorkspacesService } from './workspaces.service';
import { JwtAdminGuard } from '../../auth/jwt-admin.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../auth/roles.decorator';
import { WorkspaceListQueryDto } from './dto/workspace-list.dto';

@Controller('admin/workspaces')
@UseGuards(JwtAdminGuard, RolesGuard)
@Roles('admin')
export class WorkspacesController {
  constructor(private readonly workspacesService: WorkspacesService) {}

  /**
   * GET /admin/workspaces
   * Paginated, searchable, sortable list of all workspaces
   */
  @Get()
  findAll(@Query() query: WorkspaceListQueryDto) {
    return this.workspacesService.findAll(query);
  }

  /**
   * GET /admin/workspaces/:id
   * Full workspace details with teams, members, activity logs
   */
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.workspacesService.findOne(id);
  }

  /**
   * GET /admin/workspaces/:id/teams
   * Teams in the workspace
   */
  @Get(':id/teams')
  findWorkspaceTeams(@Param('id') id: string) {
    return this.workspacesService.findWorkspaceTeams(id);
  }

  /**
   * GET /admin/workspaces/:id/members
   * All members of the workspace
   */
  @Get(':id/members')
  findWorkspaceMembers(@Param('id') id: string) {
    return this.workspacesService.findWorkspaceMembers(id);
  }

  /**
   * GET /admin/workspaces/:id/activity
   * Derived activity logs for the workspace
   */
  @Get(':id/activity')
  findWorkspaceActivity(@Param('id') id: string) {
    return this.workspacesService.findWorkspaceActivity(id);
  }
}
