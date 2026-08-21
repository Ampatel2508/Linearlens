import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter: nodemailer.Transporter;

  constructor(private readonly configService: ConfigService) {
    const host = this.configService.get<string>('SMTP_HOST', 'smtp.gmail.com');
    const port = parseInt(
      this.configService.get<string>('SMTP_PORT', '587'),
      10,
    );
    const user = this.configService.get<string>('SMTP_USER', '');
    const pass = this.configService.get<string>('SMTP_PASSWORD', '');

    if (user && pass) {
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });
    }
  }

  async sendEmail(
    to: string,
    subject: string,
    text: string,
    html?: string,
  ): Promise<boolean> {
    const from = this.configService.get<string>(
      'SMTP_FROM',
      'noreply@linearlens.io',
    );

    if (!this.transporter) {
      this.logger.warn(
        `\n=== [DEV ONLY] EMAIL NOT SENT (SMTP NOT CONFIGURED) ===\nTo: ${to}\nSubject: ${subject}\nText:\n${text}\n=======================================================\n`,
      );
      return true;
    }

    try {
      await this.transporter.sendMail({
        from,
        to,
        subject,
        text,
        html,
      });
      this.logger.log(
        `Successfully sent email to ${to} with subject "${subject}"`,
      );
      return true;
    } catch (error) {
      this.logger.error(`Failed to send email to ${to}: ${error.message}`);
      this.logger.warn(
        `\n=== [SMTP FALLBACK PRINT] ===\nTo: ${to}\nSubject: ${subject}\nText:\n${text}\n=============================\n`,
      );
      return false;
    }
  }

  async sendOtpEmail(
    toEmail: string,
    name: string,
    otp: string,
    purpose: 'email_verify' | 'password_reset',
  ): Promise<boolean> {
    if (purpose === 'email_verify') {
      const subject = 'Verify Your LinearLens Account';
      const text = `Hi ${name},\n\nThank you for registering on LinearLens.\nYour verification OTP code is: ${otp}\n\nThis code will expire in 10 minutes.\n\nIf you did not request this code, please ignore this email.`;
      const html = `
        <html>
          <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <h2>Welcome to LinearLens, ${name}!</h2>
            <p>Thank you for signing up. Please verify your email address using the code below:</p>
            <div style="background-color: #f4f4f5; padding: 15px; border-radius: 8px; text-align: center; margin: 20px 0;">
              <span style="font-size: 24px; font-weight: bold; letter-spacing: 4px; color: #4f46e5;">${otp}</span>
            </div>
            <p>This code will expire in 10 minutes.</p>
            <p>If you did not create a LinearLens account, you can safely ignore this email.</p>
          </body>
        </html>
      `;
      return this.sendEmail(toEmail, subject, text, html);
    } else if (purpose === 'password_reset') {
      const subject = 'Reset Your LinearLens Password';
      const text = `Hi ${name},\n\nWe received a request to reset your password on LinearLens.\nYour password reset OTP code is: ${otp}\n\nThis code will expire in 10 minutes.\n\nIf you did not request this, please secure your account immediately.`;
      const html = `
        <html>
          <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <h2>Reset Your Password</h2>
            <p>We received a request to reset your password. Use the verification code below to proceed:</p>
            <div style="background-color: #f4f4f5; padding: 15px; border-radius: 8px; text-align: center; margin: 20px 0;">
              <span style="font-size: 24px; font-weight: bold; letter-spacing: 4px; color: #ef4444;">${otp}</span>
            </div>
            <p>This code will expire in 10 minutes.</p>
            <p>If you did not request a password reset, please contact support or update your password if you suspect unauthorized access.</p>
          </body>
        </html>
      `;
      return this.sendEmail(toEmail, subject, text, html);
    }
    return false;
  }

  async sendInvitationEmail(
    toEmail: string,
    inviterName: string,
    workspaceName: string,
    inviteLink: string,
    role: string,
  ): Promise<boolean> {
    const subject = `You've been invited to join ${workspaceName} on LinearLens`;
    const text = `Hi,\n\n${inviterName} has invited you to join "${workspaceName}" as a ${role} on LinearLens.\n\nClick the link below to accept your invitation:\n${inviteLink}\n\nIf you did not expect this invitation, please ignore this email.`;
    const html = `
      <html>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
          <h2>Workspace Invitation</h2>
          <p>Hi there,</p>
          <p><strong>${inviterName}</strong> has invited you to join the workspace <strong>${workspaceName}</strong> as a <strong>${role}</strong> on LinearLens.</p>
          <div style="margin: 25px 0;">
            <a href="${inviteLink}" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Accept Invitation</a>
          </div>
          <p>Or copy and paste this link into your browser:</p>
          <p style="word-break: break-all;"><a href="${inviteLink}">${inviteLink}</a></p>
          <p style="color: #666; font-size: 13px; margin-top: 30px;">If you did not expect this invitation, you can safely ignore this email.</p>
        </body>
      </html>
    `;
    return this.sendEmail(toEmail, subject, text, html);
  }
}
