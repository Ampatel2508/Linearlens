import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateWorkspaceDto } from './dto/create-workspace.dto';

@Injectable()
export class WorkspacesService {
  constructor(private readonly prisma: PrismaService) {}

  async createWorkspace(agentId: string, dto: CreateWorkspaceDto) {
    const existingSlug = await this.prisma.workspace.findUnique({
      where: { slug: dto.slug },
    });

    if (existingSlug) {
      throw new ConflictException('A workspace with this slug already exists');
    }

    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });

    if (!agent) {
      throw new NotFoundException('User not found');
    }

    const workspace = await this.prisma.workspace.create({
      data: {
        name: dto.name,
        slug: dto.slug,
        description: dto.description || null,
        logoUrl: dto.logoUrl || null,
        status: 'ACTIVE',
        members: {
          create: {
            agentId,
            role: 'OWNER',
            status: 'ACTIVE',
          },
        },
      },
    });

    await this.prisma.agent.update({
      where: { id: agentId },
      data: { lastWorkspaceId: workspace.id },
    });

    return {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      description: workspace.description,
      logoUrl: workspace.logoUrl,
      status: workspace.status,
      role: 'OWNER',
    };
  }
}
