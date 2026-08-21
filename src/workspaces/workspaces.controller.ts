import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAdminGuard } from '../auth/jwt-admin.guard';
import { CreateWorkspaceDto } from './dto/create-workspace.dto';
import { WorkspacesService } from './workspaces.service';

@Controller('workspaces')
@UseGuards(JwtAdminGuard)
export class WorkspacesController {
  constructor(private readonly workspacesService: WorkspacesService) {}

  /**
   * POST /workspaces
   * Create a new workspace where authenticated caller is default OWNER
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createWorkspace(@Req() req: any, @Body() dto: CreateWorkspaceDto) {
    const agentId = req.user.sub;
    return this.workspacesService.createWorkspace(agentId, dto);
  }
}
