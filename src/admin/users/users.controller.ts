import {
  Controller,
  Get,
  Delete,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  ParseIntPipe,
  DefaultValuePipe,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { JwtAdminGuard } from '../../auth/jwt-admin.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../auth/roles.decorator';
import { UserListQueryDto } from './dto/user-list.dto';
import { UpdateUserStatusDto } from './dto/update-user-status.dto';

@Controller('admin/users')
@UseGuards(JwtAdminGuard, RolesGuard)
@Roles('admin')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * GET /admin/users
   * Paginated, searchable, sortable list of all users
   */
  @Get()
  findAll(@Query() query: UserListQueryDto) {
    return this.usersService.findAll(query);
  }

  /**
   * GET /admin/users/:id
   * Full user profile with workspaces + activity logs
   */
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.usersService.findOne(id);
  }

  /**
   * DELETE /admin/users/:id
   * Delete user or workspace invitation
   */
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.usersService.remove(id);
  }

  /**
   * PATCH /admin/users/:id/status
   * Suspend or reactivate a user account
   */
  @Patch(':id/status')
  updateStatus(@Param('id') id: string, @Body() dto: UpdateUserStatusDto) {
    return this.usersService.updateStatus(id, dto.status);
  }

  /**
   * GET /admin/users/:id/workspaces
   * Workspaces the user belongs to
   */
  @Get(':id/workspaces')
  findUserWorkspaces(@Param('id') id: string) {
    return this.usersService.findUserWorkspaces(id);
  }

  /**
   * GET /admin/users/:id/activity
   * Derived activity logs for the user
   */
  @Get(':id/activity')
  findUserActivity(@Param('id') id: string) {
    return this.usersService.findUserActivity(id);
  }
}
