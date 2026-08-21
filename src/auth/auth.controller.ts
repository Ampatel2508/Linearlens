import {
  Controller,
  Post,
  Get,
  Body,
  HttpCode,
  HttpStatus,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { JwtAdminGuard } from './jwt-admin.guard';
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

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /**
   * POST /auth/admin/login
   * Authenticates super-admin and returns a JWT access token
   */
  @Post('admin/login')
  @HttpCode(HttpStatus.OK)
  async adminLogin(@Body() dto: AdminLoginDto) {
    return this.authService.adminLogin(dto);
  }

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  async verifyEmail(@Body() dto: VerifyEmailDto) {
    return this.authService.verifyEmail(dto);
  }

  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  async resendVerification(@Body() dto: ResendVerificationDto) {
    return this.authService.resendVerification(dto);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @Req() req: any) {
    const ip = req.ip || req.socket?.remoteAddress;
    const device = req.headers ? req.headers['user-agent'] : undefined;
    return this.authService.login(dto, device, ip);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refreshToken(@Body() dto: RefreshDto, @Req() req: any) {
    const ip = req.ip || req.socket?.remoteAddress;
    const device = req.headers ? req.headers['user-agent'] : undefined;
    return this.authService.refreshToken(dto, device, ip);
  }

  @Post('logout')
  @UseGuards(JwtAdminGuard)
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: any, @Body('refresh_token') refreshToken?: string) {
    const agentId = req.user?.sub;
    return this.authService.logout(agentId, refreshToken);
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @Post('change-password')
  @UseGuards(JwtAdminGuard)
  @HttpCode(HttpStatus.OK)
  async changePassword(@Req() req: any, @Body() dto: ChangePasswordDto) {
    const agentId = req.user?.sub;
    return this.authService.changePassword(agentId, dto);
  }

  @Get('me')
  @UseGuards(JwtAdminGuard)
  async getMe(@Req() req: any) {
    const agentId = req.user?.sub;
    return this.authService.getMe(agentId);
  }
}
