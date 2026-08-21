import { NotFoundException } from '@nestjs/common';
import { CallsService } from './calls.service';

describe('CallsService - Delete Calls', () => {
  let service: CallsService;
  let mockPrisma: any;
  let mockPermissionsService: any;
  let mockAuditLogService: any;

  beforeEach(() => {
    mockPrisma = {
      call: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      agent: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Test Agent', email: 'agent@test.com' }),
      },
    };

    mockPermissionsService = {
      assertPermission: jest.fn().mockResolvedValue(true),
    };

    mockAuditLogService = {
      record: jest.fn().mockResolvedValue(undefined),
    };

    service = new CallsService(
      mockPrisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      mockPermissionsService,
      mockAuditLogService,
    );
  });

  describe('deleteCall', () => {
    it('should throw NotFoundException if call is not found', async () => {
      mockPrisma.call.findUnique.mockResolvedValue(null);

      await expect(service.deleteCall('agent-1', 'call-999')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw NotFoundException if call workspaceId does not match provided workspaceId', async () => {
      mockPrisma.call.findUnique.mockResolvedValue({
        id: 'call-1',
        workspaceId: 'ws-1',
      });

      await expect(
        service.deleteCall('agent-1', 'call-1', 'ws-2'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should assert call:delete permission and delete the call', async () => {
      mockPrisma.call.findUnique.mockResolvedValue({
        id: 'call-1',
        workspaceId: 'ws-1',
        audio_file_path: null,
      });
      mockPrisma.call.delete.mockResolvedValue({ id: 'call-1' });

      const result = await service.deleteCall('agent-1', 'call-1', 'ws-1');

      expect(mockPermissionsService.assertPermission).toHaveBeenCalledWith(
        'agent-1',
        'ws-1',
        'call:delete',
      );
      expect(mockPrisma.call.delete).toHaveBeenCalledWith({
        where: { id: 'call-1' },
      });
      expect(result).toEqual({
        message: 'Call deleted successfully',
        id: 'call-1',
      });
    });
  });

  describe('deleteCallsBatch', () => {
    it('should return deletedCount 0 when no matching calls found', async () => {
      mockPrisma.call.findMany.mockResolvedValue([]);

      const result = await service.deleteCallsBatch('agent-1', {
        workspaceId: 'ws-1',
        callIds: ['call-1', 'call-2'],
      });

      expect(mockPermissionsService.assertPermission).toHaveBeenCalledWith(
        'agent-1',
        'ws-1',
        'call:delete',
      );
      expect(result).toEqual({
        message: 'No matching calls found to delete',
        deletedCount: 0,
      });
    });

    it('should delete matching calls in batch', async () => {
      mockPrisma.call.findMany.mockResolvedValue([
        { id: 'call-1', audio_file_path: null },
        { id: 'call-2', audio_file_path: null },
      ]);
      mockPrisma.call.deleteMany.mockResolvedValue({ count: 2 });

      const result = await service.deleteCallsBatch('agent-1', {
        workspaceId: 'ws-1',
        callIds: ['call-1', 'call-2'],
      });

      expect(mockPermissionsService.assertPermission).toHaveBeenCalledWith(
        'agent-1',
        'ws-1',
        'call:delete',
      );
      expect(mockPrisma.call.deleteMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['call-1', 'call-2'] },
          workspaceId: 'ws-1',
        },
      });
      expect(result).toEqual({
        message: 'Calls deleted successfully',
        deletedCount: 2,
      });
    });
  });
});
