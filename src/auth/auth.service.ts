import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AdminLoginDto } from './dto/admin-login.dto';
import { RegisterDto } from './dto/register.dto';
import {
  VerifyEmailDto,
  ResendVerificationDto,
  LoginDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  RefreshDto,
  ChangePasswordDto,
} from './dto/auth-actions.dto';

@Injectable()
export class AuthService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly auditLogService: AuditLogService,
  ) {}

  // ---------------------------------------------------------------------------
  // Helper functions
  // ---------------------------------------------------------------------------
  private async generateAndSendOtp(
    agent: any,
    purpose: 'email_verify' | 'password_reset',
  ) {
    // Generate 6-digit numeric OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = await bcrypt.hash(otp, 10);

    // Deactivate previous unused OTPs of the same purpose for this user
    await this.prisma.emailOTP.updateMany({
      where: {
        agentId: agent.id,
        purpose,
        isUsed: false,
      },
      data: { isUsed: true },
    });

    // Create database entry (10 min expiry)
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await this.prisma.emailOTP.create({
      data: {
        agentId: agent.id,
        otpHash,
        purpose,
        expiresAt,
        isUsed: false,
      },
    });

    // Asynchronously send email
    await this.emailService.sendOtpEmail(agent.email, agent.name, otp, purpose);
  }

  private createAccessToken(agentId: string, email: string, role: string) {
    const payload = { sub: agentId, email, role };
    // validateAuthEnv() guarantees this is set; see jwt.strategy.ts for why there's
    // no fallback here anymore.
    const secret = this.configService.get<string>('JWT_SECRET_KEY') as string;
    const expiresIn: any = `${this.configService.get<string>('ACCESS_TOKEN_EXPIRE_MINUTES', '15')}m`;
    return this.jwtService.sign(payload, {
      secret,
      expiresIn,
      algorithm: 'HS256',
    });
  }

  private async createRefreshToken(
    agentId: string,
    device?: string,
    ip?: string,
  ) {
    // A CSPRNG, not Math.random()+Date.now() — the old value was guessable and
    // partly time-derived, which is a bad property for a bearer credential.
    const tokenSecret = randomBytes(32).toString('base64url');
    const tokenHash = await bcrypt.hash(tokenSecret, 10);

    const expireDays = parseInt(
      this.configService.get<string>('REFRESH_TOKEN_EXPIRE_DAYS', '30'),
      10,
    );
    const expiresAt = new Date(Date.now() + expireDays * 24 * 60 * 60 * 1000);

    const record = await this.prisma.refreshToken.create({
      data: {
        agentId,
        tokenHash,
        expiresAt,
        device: device || 'Unknown Device',
        ip: ip || null,
        isRevoked: false,
      },
    });

    return `${record.id}.${tokenSecret}`;
  }

  // ---------------------------------------------------------------------------
  // Super Admin Login (Legacy)
  // ---------------------------------------------------------------------------
  async adminLogin(dto: AdminLoginDto): Promise<{ access_token: string }> {
    const email = dto.email.toLowerCase().trim();
    const agent = await this.prisma.agent.findUnique({
      where: { email },
    });

    if (!agent || !agent.hashed_password) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isPasswordValid = await bcrypt.compare(
      dto.password,
      agent.hashed_password,
    );
    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (agent.role !== 'admin') {
      throw new UnauthorizedException('Invalid credentials');
    }

    const payload = { sub: agent.id, email: agent.email, role: agent.role };
    // Signed with the same secret JwtAdminStrategy verifies with — see
    // validateAuthEnv(), which now refuses to boot if ADMIN_JWT_SECRET and
    // JWT_SECRET_KEY are both set but differ.
    const secret = this.configService.get<string>('JWT_SECRET_KEY') as string;

    const access_token = this.jwtService.sign(payload, {
      secret,
      expiresIn: '8h',
      algorithm: 'HS256',
    });

    return { access_token };
  }

  // ---------------------------------------------------------------------------
  // Public Auth Endpoints matching audiomind flow
  // ---------------------------------------------------------------------------
  async register(dto: RegisterDto) {
    const email = dto.email.toLowerCase().trim();
    const existingUser = await this.prisma.agent.findUnique({
      where: { email },
    });

    if (existingUser) {
      throw new ConflictException('An account with this email already exists');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const userRole = dto.role === 'manager' ? 'manager' : 'agent';

    const newAgent = await this.prisma.agent.create({
      data: {
        name: dto.name,
        email,
        hashed_password: hashedPassword,
        team_type: dto.team_type || '',
        role: userRole,
        isEmailVerified: false,
        status: 'active',
        is_logged_in: false,
      },
    });

    try {
      await this.generateAndSendOtp(newAgent, 'email_verify');
    } catch (error) {
      // Don't block registration flow in dev environment
    }

    return {
      message: 'User registered successfully. Verification email sent.',
      user_id: newAgent.id,
      email: newAgent.email,
      name: newAgent.name,
    };
  }

  async verifyEmail(dto: VerifyEmailDto) {
    const email = dto.email.toLowerCase().trim();
    const agent = await this.prisma.agent.findUnique({
      where: { email },
    });

    if (!agent) {
      throw new NotFoundException('User not found');
    }

    const otps = await this.prisma.emailOTP.findMany({
      where: {
        agentId: agent.id,
        purpose: 'email_verify',
        isUsed: false,
        expiresAt: { gt: new Date() },
      },
    });

    let matchedOtp: any = null;
    for (const record of otps) {
      const isMatch = await bcrypt.compare(dto.otp, record.otpHash);
      if (isMatch) {
        matchedOtp = record;
        break;
      }
    }

    if (!matchedOtp) {
      throw new BadRequestException('Invalid or expired OTP code');
    }

    await this.prisma.emailOTP.update({
      where: { id: matchedOtp.id },
      data: { isUsed: true },
    });

    await this.prisma.agent.update({
      where: { id: agent.id },
      data: { isEmailVerified: true },
    });

    return { message: 'Email verified successfully' };
  }

  async resendVerification(dto: ResendVerificationDto) {
    const email = dto.email.toLowerCase().trim();
    const agent = await this.prisma.agent.findUnique({
      where: { email },
    });

    if (!agent) {
      throw new NotFoundException('User not found');
    }

    if (agent.isEmailVerified) {
      return { message: 'Email is already verified' };
    }

    await this.generateAndSendOtp(agent, 'email_verify');
    return { message: 'Verification code resent successfully' };
  }

  private async ensureDefaultWorkspace(agent: {
    id: string;
    name: string;
    email: string;
    team_type?: string;
    lastWorkspaceId?: string | null;
  }) {
    let memberships = await this.prisma.workspaceMember.findMany({
      where: { agentId: agent.id, status: 'ACTIVE' },
      include: { workspace: true },
    });

    if (memberships.length > 0) {
      return memberships;
    }

    // Auto-create workspace with role OWNER for new users
    const workspaceName = `${agent.name}'s Workspace`;
    const baseSlug =
      agent.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '') || 'workspace';
    const uniqueSlug = `${baseSlug}-${agent.id.slice(-6)}`;

    const workspace = await this.prisma.workspace.create({
      data: {
        name: workspaceName,
        slug: uniqueSlug,
        status: 'ACTIVE',
        members: {
          create: {
            agentId: agent.id,
            role: 'OWNER',
            status: 'ACTIVE',
          },
        },
      },
      include: { members: true },
    });

    const teamTypeName = agent.team_type || 'sales';
    const team = await this.prisma.team.create({
      data: {
        workspaceId: workspace.id,
        name: `${teamTypeName.charAt(0).toUpperCase() + teamTypeName.slice(1).toLowerCase()} Team`,
        teamType: teamTypeName.toUpperCase(),
        createdBy: agent.id,
      },
    });

    const member = workspace.members[0];
    if (member) {
      await this.prisma.teamMember.create({
        data: {
          teamId: team.id,
          workspaceMemberId: member.id,
          roleInTeam: 'TEAM_LEAD',
        },
      });
    }

    await this.prisma.agent.update({
      where: { id: agent.id },
      data: {
        lastWorkspaceId: workspace.id,
        lastTeamId: team.id,
      },
    });

    memberships = await this.prisma.workspaceMember.findMany({
      where: { agentId: agent.id, status: 'ACTIVE' },
      include: { workspace: true },
    });

    return memberships;
  }

  async login(dto: LoginDto, device?: string, ip?: string) {
    const email = dto.email.toLowerCase().trim();
    const agent = await this.prisma.agent.findUnique({
      where: { email },
    });

    if (!agent || !agent.hashed_password) {
      throw new UnauthorizedException('Incorrect email or password');
    }

    const isValid = await bcrypt.compare(dto.password, agent.hashed_password);
    if (!isValid) {
      throw new UnauthorizedException('Incorrect email or password');
    }

    if (!agent.isEmailVerified) {
      throw new ForbiddenException(
        'Please verify your email before logging in.',
      );
    }

    if (agent.status !== 'active') {
      throw new ForbiddenException(
        'Your account is suspended. Please contact support.',
      );
    }

    const accessToken = this.createAccessToken(
      agent.id,
      agent.email,
      agent.role,
    );
    const refreshToken = await this.createRefreshToken(agent.id, device, ip);

    await this.prisma.agent.update({
      where: { id: agent.id },
      data: {
        is_logged_in: true,
        last_login_at: new Date(),
      },
    });

    const memberships = await this.ensureDefaultWorkspace(agent);

    const workspaces = memberships
      .filter((m) => m.workspace && m.workspace.status === 'ACTIVE')
      .map((m) => ({
        id: m.workspace.id,
        name: m.workspace.name,
        slug: m.workspace.slug,
        description: m.workspace.description,
        logoUrl: m.workspace.logoUrl,
        status: m.workspace.status,
        role: m.role,
      }));

    let currentLastWorkspaceId = agent.lastWorkspaceId;
    if (!currentLastWorkspaceId && workspaces.length > 0) {
      currentLastWorkspaceId = workspaces[0].id;
    }

    let myWorkspaceRole: string | null = null;
    if (currentLastWorkspaceId) {
      const match = workspaces.find((w) => w.id === currentLastWorkspaceId);
      if (match) myWorkspaceRole = match.role;
    }

    await this.auditLogService.record({
      workspaceId: currentLastWorkspaceId,
      actorId: agent.id,
      actorName: agent.name,
      actorEmail: agent.email,
      action: 'auth.login',
      resourceType: 'auth',
      resourceId: agent.id,
      ip,
    });

    return {
      accessToken,
      refreshToken,
      user: {
        id: agent.id,
        name: agent.name,
        email: agent.email,
        role: agent.role,
        team_type: agent.team_type,
        isEmailVerified: agent.isEmailVerified,
      },
      lastWorkspaceId: currentLastWorkspaceId,
      myWorkspaceRole,
      workspaces,
    };
  }

  async refreshToken(dto: RefreshDto, device?: string, ip?: string) {
    const parts = dto.refresh_token.split('.');
    if (parts.length !== 2) {
      throw new BadRequestException('Invalid refresh token format');
    }
    const [tokenId, tokenSecret] = parts;

    const tokenRecord = await this.prisma.refreshToken.findUnique({
      where: { id: tokenId },
    });

    if (!tokenRecord || tokenRecord.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token is expired or revoked');
    }

    const isValid = await bcrypt.compare(tokenSecret, tokenRecord.tokenHash);
    if (!isValid) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (tokenRecord.isRevoked) {
      // A dashboard page fires several requests at once; if they all 401 together,
      // the first refresh call wins the rotation race and the rest would otherwise
      // hit this branch and get force-logged-out. Within a short grace window we
      // treat a revoked-but-still-fresh reuse as that race, not an attack, and let
      // it through without re-revoking (it's already revoked).
      const graceSeconds = parseInt(
        this.configService.get<string>('REFRESH_REUSE_GRACE_SECONDS', '60'),
        10,
      );
      const revokedAt = tokenRecord.revokedAt ?? tokenRecord.createdAt;
      const withinGrace =
        Date.now() - revokedAt.getTime() <= graceSeconds * 1000;

      if (!withinGrace) {
        // Outside the grace window, reuse of an already-rotated token means the
        // token was stolen/replayed — kill the whole family, not just this token.
        await this.prisma.refreshToken.updateMany({
          where: { agentId: tokenRecord.agentId, isRevoked: false },
          data: { isRevoked: true, revokedAt: new Date() },
        });
        throw new UnauthorizedException('Refresh token is expired or revoked');
      }
    }

    const agent = await this.prisma.agent.findUnique({
      where: { id: tokenRecord.agentId },
    });

    if (!agent || agent.status !== 'active') {
      throw new UnauthorizedException('User account is invalid or suspended');
    }

    if (!tokenRecord.isRevoked) {
      await this.prisma.refreshToken.update({
        where: { id: tokenId },
        data: { isRevoked: true, revokedAt: new Date() },
      });
    }

    const newAccessToken = this.createAccessToken(
      agent.id,
      agent.email,
      agent.role,
    );
    const newRefreshToken = await this.createRefreshToken(agent.id, device, ip);

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    };
  }

  async logout(agentId: string, refreshTokenStr?: string) {
    if (!agentId) {
      // Route is @UseGuards(JwtAdminGuard)-protected, so this should be unreachable
      // in practice — but without this check a falsy agentId used to make Prisma
      // silently drop the `agentId` filter below and let anyone revoke any token.
      throw new BadRequestException('Not authenticated');
    }

    if (refreshTokenStr) {
      const parts = refreshTokenStr.split('.');
      if (parts.length === 2) {
        const tokenId = parts[0];
        await this.prisma.refreshToken.updateMany({
          where: { id: tokenId, agentId },
          data: { isRevoked: true, revokedAt: new Date() },
        });
      }
    }

    await this.prisma.agent.update({
      where: { id: agentId },
      data: { is_logged_in: false },
    });

    return { message: 'Logged out successfully' };
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const email = dto.email.toLowerCase().trim();
    const agent = await this.prisma.agent.findUnique({
      where: { email },
    });

    if (agent) {
      await this.generateAndSendOtp(agent, 'password_reset');
    }

    return {
      message:
        'If this email is registered, a password reset code has been sent.',
    };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const email = dto.email.toLowerCase().trim();
    const agent = await this.prisma.agent.findUnique({
      where: { email },
    });

    if (!agent) {
      throw new NotFoundException('User not found');
    }

    const otps = await this.prisma.emailOTP.findMany({
      where: {
        agentId: agent.id,
        purpose: 'password_reset',
        isUsed: false,
        expiresAt: { gt: new Date() },
      },
    });

    let matchedOtp: any = null;
    for (const record of otps) {
      const isMatch = await bcrypt.compare(dto.otp, record.otpHash);
      if (isMatch) {
        matchedOtp = record;
        break;
      }
    }

    if (!matchedOtp) {
      throw new BadRequestException('Invalid or expired OTP code');
    }

    await this.prisma.emailOTP.update({
      where: { id: matchedOtp.id },
      data: { isUsed: true },
    });

    const hashedPassword = await bcrypt.hash(dto.new_password, 10);
    await this.prisma.agent.update({
      where: { id: agent.id },
      data: { hashed_password: hashedPassword },
    });

    await this.prisma.refreshToken.updateMany({
      where: { agentId: agent.id },
      data: { isRevoked: true, revokedAt: new Date() },
    });

    return {
      message:
        'Password reset successfully. Please login with your new password.',
    };
  }

  async changePassword(agentId: string, dto: ChangePasswordDto) {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });

    if (!agent || !agent.hashed_password) {
      throw new BadRequestException('User not found');
    }

    const isValid = await bcrypt.compare(
      dto.current_password,
      agent.hashed_password,
    );
    if (!isValid) {
      throw new BadRequestException('Incorrect current password');
    }

    const hashedPassword = await bcrypt.hash(dto.new_password, 10);
    await this.prisma.agent.update({
      where: { id: agentId },
      data: { hashed_password: hashedPassword },
    });

    return { message: 'Password changed successfully' };
  }

  async getMe(agentId: string) {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });

    if (!agent) {
      throw new NotFoundException('User not found');
    }

    const memberships = await this.ensureDefaultWorkspace(agent);

    const workspaces = memberships
      .filter((m) => m.workspace && m.workspace.status === 'ACTIVE')
      .map((m) => ({
        id: m.workspace.id,
        name: m.workspace.name,
        slug: m.workspace.slug,
        description: m.workspace.description,
        logoUrl: m.workspace.logoUrl,
        status: m.workspace.status,
        role: m.role,
      }));

    let currentLastWorkspaceId = agent.lastWorkspaceId;
    if (!currentLastWorkspaceId && workspaces.length > 0) {
      currentLastWorkspaceId = workspaces[0].id;
    }

    let myWorkspaceRole: string | null = null;
    if (currentLastWorkspaceId) {
      const match = workspaces.find((w) => w.id === currentLastWorkspaceId);
      if (match) myWorkspaceRole = match.role;
    }

    return {
      id: agent.id,
      name: agent.name,
      email: agent.email,
      role: agent.role,
      team_type: agent.team_type,
      isEmailVerified: agent.isEmailVerified,
      status: agent.status,
      is_logged_in: agent.is_logged_in,
      last_login_at: agent.last_login_at,
      lastWorkspaceId: currentLastWorkspaceId,
      myWorkspaceRole,
      workspaces,
    };
  }
}
