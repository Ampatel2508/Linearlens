import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface RecordAuditLogParams {
  workspaceId?: string | null;
  actorId: string;
  actorName: string;
  actorEmail: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown> | null;
  ip?: string | null;
}

export interface AuditLogListItemDto {
  id: string;
  actorId: string;
  actorName: string;
  actorEmail: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: Record<string, unknown> | null;
  ip: string | null;
  createdAt: string;
}

export interface PaginatedAuditLogsDto {
  data: AuditLogListItemDto[];
  total: number;
  page: number;
  limit: number;
}

/**
 * Records audit events and serves them back paginated. `record()` is fire-and-forget
 * from the caller's perspective — a failed audit write must never break the action it
 * is describing, so failures are logged and swallowed here rather than thrown.
 */
@Injectable()
export class AuditLogService {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(params: RecordAuditLogParams): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          workspaceId: params.workspaceId ?? undefined,
          actorId: params.actorId,
          actorName: params.actorName,
          actorEmail: params.actorEmail,
          action: params.action,
          resourceType: params.resourceType,
          resourceId: params.resourceId ?? undefined,
          metadata: (params.metadata ?? undefined) as any,
          ip: params.ip ?? undefined,
        },
      });
    } catch (err) {
      this.logger.error(
        `Failed to record audit log for action "${params.action}": ${err}`,
      );
    }
  }

  async listForWorkspace(
    workspaceId: string,
    page = 1,
    limit = 50,
  ): Promise<PaginatedAuditLogsDto> {
    const skip = (page - 1) * limit;

    const [logs, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: { workspaceId },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.auditLog.count({ where: { workspaceId } }),
    ]);

    return {
      data: logs.map((log) => ({
        id: log.id,
        actorId: log.actorId,
        actorName: log.actorName,
        actorEmail: log.actorEmail,
        action: log.action,
        resourceType: log.resourceType,
        resourceId: log.resourceId ?? null,
        metadata: (log.metadata as Record<string, unknown> | null) ?? null,
        ip: log.ip ?? null,
        createdAt: log.createdAt.toISOString(),
      })),
      total,
      page,
      limit,
    };
  }
}
