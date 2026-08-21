import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAdminGuard } from '../auth/jwt-admin.guard';
import { PermissionsGuard } from '../permissions/permissions.guard';
import { RequirePermissions } from '../permissions/require-permissions.decorator';
import { RolesService } from './roles.service';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { RoleQueryDto } from './dto/role-query.dto';

@Controller('customer/roles')
@UseGuards(JwtAdminGuard, PermissionsGuard)
export class RolesController {
  constructor(private readonly rolesService: RolesService) {}

  /**
   * GET /customer/roles/catalog
   * Resources, actions, and the full permission matrix — drives the UI table.
   * No @RequirePermissions: any authenticated member can read the catalog.
   */
  @Get('catalog')
  getCatalog() {
    return this.rolesService.getCatalog();
  }

  @Get()
  @RequirePermissions('member:view')
  listRoles(@Query() query: RoleQueryDto) {
    return this.rolesService.listRoles(query.workspaceId);
  }

  @Get(':key')
  @RequirePermissions('member:view')
  getRoleDetail(@Param('key') key: string, @Query() query: RoleQueryDto) {
    return this.rolesService.getRoleDetail(query.workspaceId, key);
  }

  @Post()
  @RequirePermissions('member:update')
  createRole(@Req() req: any, @Body() dto: CreateRoleDto) {
    return this.rolesService.createRole(req.user.sub, dto);
  }

  @Patch(':id')
  @RequirePermissions('member:update')
  updateRole(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateRoleDto,
  ) {
    return this.rolesService.updateRole(req.user.sub, id, dto);
  }

  @Delete(':id')
  @RequirePermissions('member:update')
  deleteRole(@Param('id') id: string, @Query() query: RoleQueryDto) {
    return this.rolesService.deleteRole(id, query.workspaceId);
  }
}
