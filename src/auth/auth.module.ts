import { Module, OnModuleInit } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { JwtAdminStrategy } from './jwt.strategy';
import { EmailModule } from '../email/email.module';
import { validateAuthEnv } from './validate-auth-env';
import { AuditLogModule } from '../audit-log/audit-log.module';

@Module({
  imports: [
    PassportModule,
    // JwtModule registered without secret here — secret is passed per-call in AuthService
    JwtModule.register({}),
    EmailModule,
    AuditLogModule,
  ],
  providers: [AuthService, JwtAdminStrategy],
  controllers: [AuthController],
  exports: [JwtAdminStrategy],
})
export class AuthModule implements OnModuleInit {
  // Runs after ConfigModule has loaded .env into process.env (module-load-time
  // would run before that, since imports resolve before ConfigModule.forRoot()
  // is evaluated in AppModule).
  onModuleInit() {
    validateAuthEnv();
  }
}
