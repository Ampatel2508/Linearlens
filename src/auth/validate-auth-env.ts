const DEV_SECRET_PLACEHOLDERS = new Set([
  'dev_secret_key',
  'dev_secret_key_please_change_in_production',
]);

/**
 * Fails startup loudly instead of letting the two JWT secrets silently drift.
 * `adminLogin` signs with JWT_SECRET_KEY (see AuthService) and JwtAdminStrategy
 * verifies with the same var — if it's missing, or ADMIN_JWT_SECRET is set but
 * different, every token would start failing verification with no explanation
 * beyond a generic 401. Better to refuse to boot.
 */
export function validateAuthEnv(): void {
  const jwtSecret = process.env.JWT_SECRET_KEY;
  const adminSecret = process.env.ADMIN_JWT_SECRET;
  const isProduction = process.env.NODE_ENV === 'production';

  if (!jwtSecret) {
    throw new Error(
      'JWT_SECRET_KEY is not set. Refusing to start: signing and verification ' +
        'would silently fall back to a hardcoded dev secret.',
    );
  }

  if (adminSecret && adminSecret !== jwtSecret) {
    throw new Error(
      'ADMIN_JWT_SECRET and JWT_SECRET_KEY are both set but differ. ' +
        'The admin login path and the JWT verification strategy must share one ' +
        'secret, or admin tokens will fail every guarded request. Set them to ' +
        'the same value (or unset ADMIN_JWT_SECRET to use JWT_SECRET_KEY for both).',
    );
  }

  if (
    isProduction &&
    (DEV_SECRET_PLACEHOLDERS.has(jwtSecret) ||
      (adminSecret && DEV_SECRET_PLACEHOLDERS.has(adminSecret)))
  ) {
    throw new Error(
      'JWT_SECRET_KEY/ADMIN_JWT_SECRET is still set to the committed .env.example ' +
        'placeholder. Set a real secret before running in production.',
    );
  }
}
