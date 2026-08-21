import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { JwtAdminGuard } from '../auth/jwt-admin.guard';
import { PermissionsGuard } from '../permissions/permissions.guard';
import { RequirePermissions } from '../permissions/require-permissions.decorator';
import { AuditLogService } from './audit-log.service';
import { ListAuditLogsQueryDto } from './dto/list-audit-logs.dto';

@Controller('customer/audit-logs')
@UseGuards(JwtAdminGuard, PermissionsGuard)
export class AuditLogController {
  constructor(private readonly auditLogService: AuditLogService) {}

  @Get()
  @RequirePermissions('audit:view')
  list(@Query() query: ListAuditLogsQueryDto) {
    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 50);
    return this.auditLogService.listForWorkspace(query.workspaceId, page, limit);
  }
}
