import type { FastifyInstance, FastifyReply } from 'fastify';
import { ApiError } from '../errors';
import type { UserModel } from '../../models/user';
import type { EmailVerificationModel } from '../../models/email-verification';
import { signJwt } from '../../lib/jwt';
import { assertPasswordPolicy } from '../../lib/password-policy';
import { sessionCookie } from '../plugins/session-cookie';
import {
  generateOtp,
  hashOtp,
  looksLikeEmail,
  normalizeEmail,
  otpMatches,
  type OtpPolicy,
  DEFAULT_OTP_POLICY,
} from '../../lib/otp';
import { otpMail, passwordResetMail, type Mailer } from '../../lib/mailer';
import type { PasswordResetModel } from '../../models/password-reset';
import type { AuthRateLimitModel } from '../../models/auth-rate-limit';
import type { RegisterRequestType, LoginRequestType, RegenerateKeyRequestType } from '../schemas';

interface HttpError extends Error {
  statusCode?: number;
}

function conflictError(message: string): HttpError {
  const error = new Error(message) as HttpError;
  error.statusCode = 409;
  return error;
}

function requireNonEmpty(fields: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new ApiError('client', `${name} is required`);
    }
  }
}

/**
 * A JSON body of `null` parses successfully but cannot be destructured.
 * Reject it at the boundary so it becomes a 400, never a 500.
 */
function requireObjectBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ApiError('client', 'request body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

const USERNAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,31}$/;

export interface AuthRouteDeps {
  userStore: UserModel;
  jwtSecret?: string;
  nodeEnv: string;
  /** Parent domain for the session cookie when the frontend is a sibling subdomain. */
  cookieDomain?: string;
  /**
   * Email signup is only possible when both are wired. Absent (tests, minimal
   * builds) the register route reports 503 instead of silently creating an
   * unverified account.
   */
  verificationStore?: EmailVerificationModel;
  mailer?: Mailer;
  otpPolicy?: OtpPolicy;
  /** HMAC pepper for the stored code hash; required with `verificationStore`. */
  otpPepper?: string;
  appName?: string;
  /** Development only: return the code so the flow works without a mail server. */
  devReturnCode?: boolean;
  /** Reset-code storage; required by the /v1/auth/password/* routes. */
  passwordResetStore?: PasswordResetModel;
  /** Per-IP fixed-window limiter for the two unauthenticated password routes. */
  authRateLimit?: AuthRateLimitModel;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const policy = deps.otpPolicy ?? DEFAULT_OTP_POLICY;

  function requireVerificationDeps(): {
    verificationStore: EmailVerificationModel;
    mailer: Mailer;
    otpPepper: string;
  } {
    const { verificationStore, mailer, otpPepper } = deps;
    if (!verificationStore || !mailer || !otpPepper) {
      // 503, never a silent fallback: an unverified account must not be creatable.
      throw new ApiError('exhausted', 'email verification is not configured');
    }
    return { verificationStore, mailer, otpPepper };
  }

  /**
   * The reset flow needs the code store, a mailer and the pepper. Same rule as
   * registration: answer 503 rather than pretend a code was sent.
   */
  function requirePasswordResetDeps(): {
    passwordResetStore: PasswordResetModel;
    mailer: Mailer;
    otpPepper: string;
  } {
    const { passwordResetStore, mailer, otpPepper } = deps;
    if (!passwordResetStore || !mailer || !otpPepper) {
      throw new ApiError('exhausted', 'password reset is not configured');
    }
    return { passwordResetStore, mailer, otpPepper };
  }

  function requireAuthRateLimit(): AuthRateLimitModel {
    if (!deps.authRateLimit) {
      throw new ApiError('exhausted', 'rate limiting is not configured');
    }
    return deps.authRateLimit;
  }

  /** One identical failure for every unusable code, so nothing leaks by standing. */
  function invalidCode(): ApiError {
    return new ApiError('client', 'invalid or expired code', { param: 'code' });
  }

  /**
   * Step 1 of email signup. Stores a pending registration and mails a six-digit
   * code; no `users` row exists yet, so an unverified address cannot reserve a
   * username or an email.
   */
  async function startRegistration(body: unknown, reply: FastifyReply): Promise<unknown> {
    const {
      username,
      email: rawEmail,
      password,
    } = requireObjectBody(body) as unknown as RegisterRequestType;
    requireNonEmpty({ username, email: rawEmail, password });

    const email = normalizeEmail(rawEmail);
    if (!looksLikeEmail(email)) {
      throw new ApiError('client', 'email is not a valid address', { param: 'email' });
    }
    if (!USERNAME_PATTERN.test(username)) {
      throw new ApiError(
        'client',
        'username must be 3-32 characters and start with a letter or digit',
        { param: 'username' },
      );
    }
    // Shared with reset and change so the three routes cannot drift apart.
    assertPasswordPolicy(password);
    if (!deps.jwtSecret) {
      throw new ApiError('auth', 'jwt not configured');
    }

    const { verificationStore, mailer, otpPepper } = requireVerificationDeps();

    // Uniqueness is checked before sending mail so a taken name fails fast. The
    // authoritative guard is still the unique index at account creation, because
    // another request can win this check in between.
    const existing =
      (await deps.userStore.findByUsername(username)) ?? (await deps.userStore.findByEmail(email));
    if (existing !== null) {
      throw conflictError('username or email already exists');
    }

    const code = generateOtp();
    const passwordHash = await hashPasswordForPending(password);
    const started = await verificationStore.start({
      email,
      username,
      passwordHash,
      codeHash: hashOtp(code, email, otpPepper),
      ttlSeconds: policy.ttlSeconds,
      cooldownSeconds: policy.resendCooldownSeconds,
    });

    if (started === null) {
      // Atomic cooldown: another request already sent a code in this window.
      throw new ApiError('rate_limited', 'a verification code was just sent; please wait', {
        headers: { 'retry-after': String(policy.resendCooldownSeconds) },
      });
    }

    try {
      await mailer.send({
        to: email,
        ...otpMail({
          code,
          ttlMinutes: policy.ttlSeconds / 60,
          ...(deps.appName !== undefined ? { appName: deps.appName } : {}),
        }),
      });
    } catch (cause) {
      // Drop the pending row so a failed send does not burn the cooldown window
      // and the user can retry immediately.
      await verificationStore.remove(email).catch(() => undefined);
      throw new ApiError('upstream', 'could not send the verification email', { cause });
    }

    // Opportunistic housekeeping; a failure here must not fail the request.
    void verificationStore.purgeExpired().catch(() => undefined);

    return reply.status(202).send({
      otp_required: true,
      email,
      expires_in_seconds: policy.ttlSeconds,
      ...(deps.devReturnCode === true ? { dev_code: code } : {}),
    });
  }

  app.post('/v1/auth/register', async (request, reply) => startRegistration(request.body, reply));
  // Alias: makes the two-step flow self-documenting for clients.
  app.post('/v1/auth/register/start', async (request, reply) =>
    startRegistration(request.body, reply),
  );

  /**
   * Re-send the code for a pending registration without re-posting the password.
   * Anyone can trigger it for an address they know, which is exactly why the
   * cooldown is enforced in SQL and nothing but the address is echoed back.
   */
  app.post('/v1/auth/register/resend', async (request, reply) => {
    const body = requireObjectBody(request.body) as { email?: unknown };
    if (typeof body.email !== 'string' || body.email.length === 0) {
      throw new ApiError('client', 'email is required', { param: 'email' });
    }
    const email = normalizeEmail(body.email);
    const { verificationStore, mailer, otpPepper } = requireVerificationDeps();

    const pending = await verificationStore.find(email);
    if (pending === null) {
      throw new ApiError('client', 'no pending registration for this email', { param: 'email' });
    }

    const code = generateOtp();
    const refreshed = await verificationStore.resend({
      email,
      codeHash: hashOtp(code, email, otpPepper),
      ttlSeconds: policy.ttlSeconds,
      cooldownSeconds: policy.resendCooldownSeconds,
    });
    if (refreshed === null) {
      throw new ApiError('rate_limited', 'a verification code was just sent; please wait', {
        headers: { 'retry-after': String(policy.resendCooldownSeconds) },
      });
    }

    try {
      await mailer.send({
        to: email,
        ...otpMail({
          code,
          ttlMinutes: policy.ttlSeconds / 60,
          ...(deps.appName !== undefined ? { appName: deps.appName } : {}),
        }),
      });
    } catch (cause) {
      throw new ApiError('upstream', 'could not send the verification email', { cause });
    }

    return reply.status(202).send({
      otp_required: true,
      email,
      expires_in_seconds: policy.ttlSeconds,
      ...(deps.devReturnCode === true ? { dev_code: code } : {}),
    });
  });

  /**
   * Step 2: accept the code, create the account, issue the session and the
   * gateway key. The gateway key is returned exactly once, as at registration.
   */
  app.post('/v1/auth/register/verify', async (request, reply) => {
    const body = requireObjectBody(request.body) as { email?: unknown; code?: unknown };
    if (typeof body.email !== 'string' || body.email.length === 0) {
      throw new ApiError('client', 'email is required', { param: 'email' });
    }
    if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code.trim())) {
      throw new ApiError('client', 'code must be the 6-digit code from the email', {
        param: 'code',
      });
    }
    if (!deps.jwtSecret) {
      throw new ApiError('auth', 'jwt not configured');
    }

    const email = normalizeEmail(body.email);
    const code = body.code.trim();
    const { verificationStore, otpPepper } = requireVerificationDeps();

    const pending = await verificationStore.find(email);
    if (pending === null) {
      throw new ApiError('client', 'no verification is pending for this email; register again');
    }

    if (pending.expires_at.getTime() <= Date.now()) {
      await verificationStore.remove(email);
      throw new ApiError('client', 'verification code expired; register again');
    }

    if (pending.attempts >= policy.maxAttempts) {
      throw new ApiError('rate_limited', 'too many incorrect codes; register again');
    }

    if (!otpMatches(code, email, otpPepper, pending.code_hash)) {
      const attempts = await verificationStore.recordFailure(email);
      const remaining = Math.max(0, policy.maxAttempts - attempts);
      throw new ApiError(
        'client',
        remaining === 0
          ? 'too many incorrect codes; register again'
          : `invalid verification code (${remaining} attempts left)`,
        { param: 'code' },
      );
    }

    let created: Awaited<ReturnType<UserModel['createUserWithHash']>>;
    try {
      created = await deps.userStore.createUserWithHash({
        username: pending.username,
        email,
        passwordHash: pending.password_hash,
        emailVerified: true,
      });
    } catch (error) {
      // A parallel request could have claimed the username/email between the
      // pre-check and now; the row stays so the user can pick another name.
      if (isUniqueViolation(error)) {
        throw conflictError('username or email already exists');
      }
      throw error;
    }

    await verificationStore.remove(email);

    const token = signJwt(
      {
        userId: created.user.id,
        username: created.user.username,
        tv: created.user.token_version ?? 0,
      },
      deps.jwtSecret,
    );
    reply.header('Set-Cookie', sessionCookie.serialize(token, deps.nodeEnv, deps.cookieDomain));
    return reply.status(201).send({
      user: {
        id: created.user.id,
        username: created.user.username,
        email: created.user.email,
      },
      gateway_api_key: created.gatewayApiKeyPlaintext,
    });
  });

  app.post('/v1/auth/login', async (request, reply) => {
    const { username, password } = requireObjectBody(request.body) as unknown as LoginRequestType;
    requireNonEmpty({ username, password });
    // OAuth-only accounts have no password hash and land here as a plain mismatch.
    const user = await deps.userStore.verifyPassword(username, password);
    if (user === null) {
      throw new ApiError('auth', 'invalid username or password');
    }
    if (!deps.jwtSecret) {
      throw new ApiError('auth', 'jwt not configured');
    }

    // Hand back the same gateway key on every login. The server stores it
    // reversibly (AES-256-GCM), so signing out or switching devices never costs
    // the user their key. Legacy accounts (pre-encryption) have no recoverable
    // copy: the key is omitted, their current key keeps working, and one explicit
    // "Get New" makes persistence permanent.
    const gatewayApiKey = await deps.userStore.getGatewayApiKey(user.id);

    const token = signJwt(
      { userId: user.id, username: user.username, tv: user.token_version ?? 0 },
      deps.jwtSecret,
    );
    reply.header('Set-Cookie', sessionCookie.serialize(token, deps.nodeEnv, deps.cookieDomain));
    return reply.send({
      userId: user.id,
      username: user.username,
      ...(gatewayApiKey !== null ? { gateway_api_key: gatewayApiKey } : {}),
    });
  });

  app.post('/v1/auth/regenerate-key', async (request, reply) => {
    const { username, password } = requireObjectBody(
      request.body,
    ) as unknown as RegenerateKeyRequestType;
    requireNonEmpty({ username, password });
    const user = await deps.userStore.verifyPassword(username, password);
    if (user === null) {
      throw new ApiError('auth', 'invalid username or password');
    }
    const gatewayApiKey = await deps.userStore.setGatewayApiKeyHash(user.id);
    return reply.send({ gateway_api_key: gatewayApiKey });
  });

  app.post('/v1/auth/logout', async (_request, reply) => {
    reply.header('Set-Cookie', sessionCookie.clear(deps.nodeEnv, deps.cookieDomain));
    return reply.send({ ok: true });
  });

  /**
   * Password reset, step 1. Always answers the same 202 body whether or not the
   * address has an account, and whether or not the per-address cooldown
   * suppressed a second mail. The per-IP limiter is the only source of a 429,
   * because it applies to every caller equally and therefore reveals nothing.
   */
  app.post('/v1/auth/password/forgot', async (request, reply) => {
    const { email: rawEmail } = requireObjectBody(request.body) as { email?: unknown };
    if (typeof rawEmail !== 'string' || rawEmail.length === 0) {
      throw new ApiError('client', 'email is required', { param: 'email' });
    }
    const email = normalizeEmail(rawEmail);
    if (!looksLikeEmail(email)) {
      throw new ApiError('client', 'email is not a valid address', { param: 'email' });
    }

    const { passwordResetStore, mailer, otpPepper } = requirePasswordResetDeps();
    const gate = await requireAuthRateLimit().hit(`pw-forgot:ip:${request.ip}`);
    if (!gate.allowed) {
      throw new ApiError('rate_limited', 'too many reset requests; please wait', {
        headers: { 'retry-after': String(gate.retryAfterSeconds) },
      });
    }

    // Mint the code before looking the account up, so an unknown address pays the
    // same CSPRNG + HMAC cost as a real one. The response body is already
    // identical; this stops the two paths being distinguishable by timing too.
    const code = generateOtp();
    const codeHash = hashOtp(code, email, otpPepper);

    // Only a real account gets a code, but the response below is built outside
    // this branch so the two paths cannot drift apart by accident.
    let devCode: string | undefined;
    const user = await deps.userStore.findByEmail(email);
    if (user !== null) {
      const started = await passwordResetStore.start({
        email,
        codeHash,
        ttlSeconds: policy.ttlSeconds,
        cooldownSeconds: policy.resendCooldownSeconds,
      });
      // `null` means a code went out moments ago. Stay silent: answering 429
      // here would tell the caller that the account exists.
      if (started !== null) {
        try {
          await mailer.send({
            to: email,
            ...passwordResetMail({
              code,
              ttlMinutes: policy.ttlSeconds / 60,
              ...(deps.appName !== undefined ? { appName: deps.appName } : {}),
            }),
          });
        } catch (cause) {
          // Do not burn the cooldown window on a failed send.
          await passwordResetStore.consume(email).catch(() => undefined);
          throw new ApiError('upstream', 'could not send the reset email', { cause });
        }
        void passwordResetStore.purgeExpired().catch(() => undefined);
        devCode = code;
      }
    }

    return reply.status(202).send({
      otp_required: true,
      email,
      expires_in_seconds: policy.ttlSeconds,
      ...(deps.devReturnCode === true && devCode !== undefined ? { dev_code: devCode } : {}),
    });
  });

  /**
   * Password reset, step 2: consume the code, write the new hash and bump the
   * session counter so every existing device is signed out.
   */
  app.post('/v1/auth/password/reset', async (request, reply) => {
    const body = requireObjectBody(request.body) as {
      email?: unknown;
      code?: unknown;
      newPassword?: unknown;
    };
    if (typeof body.email !== 'string' || body.email.length === 0) {
      throw new ApiError('client', 'email is required', { param: 'email' });
    }
    if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code.trim())) {
      throw new ApiError('client', 'code must be the 6-digit code from the email', {
        param: 'code',
      });
    }
    const newPassword = body.newPassword;
    assertPasswordPolicy(newPassword, 'newPassword');

    const email = normalizeEmail(body.email);
    const code = body.code.trim();
    const { passwordResetStore, otpPepper } = requirePasswordResetDeps();

    const gate = await requireAuthRateLimit().hit(`pw-reset:ip:${request.ip}`);
    if (!gate.allowed) {
      throw new ApiError('rate_limited', 'too many reset attempts; please wait', {
        headers: { 'retry-after': String(gate.retryAfterSeconds) },
      });
    }

    const pending = await passwordResetStore.find(email);
    if (pending === null) {
      throw invalidCode();
    }
    if (pending.expires_at.getTime() <= Date.now() || pending.attempts >= policy.maxAttempts) {
      await passwordResetStore.consume(email).catch(() => undefined);
      throw invalidCode();
    }
    if (!otpMatches(code, email, otpPepper, pending.code_hash)) {
      // Bounded guessing: the row dies at maxAttempts, and every failure — wrong
      // digit, expired code, unknown address — answers with the same body. The
      // attempt counter is never something the caller can read.
      const attempts = await passwordResetStore.recordFailure(email);
      if (attempts >= policy.maxAttempts) {
        await passwordResetStore.consume(email).catch(() => undefined);
      }
      throw invalidCode();
    }

    const user = await deps.userStore.findByEmail(email);
    if (user === null) {
      await passwordResetStore.consume(email).catch(() => undefined);
      throw invalidCode();
    }

    const passwordHash = await hashPasswordForPending(newPassword);
    // Claim the code before writing, so two parallel requests cannot both spend
    // it. A failure after this point costs the user a fresh code, never a
    // second password write.
    if (!(await passwordResetStore.consume(email))) {
      throw invalidCode();
    }
    await deps.userStore.updatePassword(user.id, passwordHash);
    await deps.userStore.bumpTokenVersion(user.id);
    return reply.send({ ok: true });
  });

  /**
   * Authenticated password change. The session is resolved by the onRequest hook,
   * which treats this path like `/v1/user/*`. The current browser stays signed in:
   * a fresh cookie is minted at the bumped version, so only other devices die.
   */
  app.post('/v1/auth/password/change', async (request, reply) => {
    const session = request.user;
    if (session === undefined) {
      throw new ApiError('auth', 'a session is required to change a password');
    }
    const body = requireObjectBody(request.body) as {
      currentPassword?: unknown;
      newPassword?: unknown;
    };
    if (typeof body.currentPassword !== 'string' || body.currentPassword.length === 0) {
      throw new ApiError('client', 'currentPassword is required', { param: 'currentPassword' });
    }
    const newPassword = body.newPassword;
    assertPasswordPolicy(newPassword, 'newPassword');
    if (!deps.jwtSecret) {
      throw new ApiError('auth', 'jwt not configured');
    }

    const verified = await deps.userStore.verifyPassword(session.username, body.currentPassword);
    if (verified === null) {
      // 400, not 401: a 401 would read as "your session expired" and the UI
      // would bounce the user to the login page instead of fixing the field.
      throw new ApiError('client', 'current password is incorrect', { param: 'currentPassword' });
    }
    if (newPassword === body.currentPassword) {
      throw new ApiError('client', 'the new password must differ from the current one', {
        param: 'newPassword',
      });
    }

    const passwordHash = await hashPasswordForPending(newPassword);
    await deps.userStore.updatePassword(verified.id, passwordHash);
    await deps.userStore.bumpTokenVersion(verified.id);

    // Re-read so the cookie carries whatever the counter is now, even if
    // something else bumped it concurrently.
    const fresh = await deps.userStore.findById(verified.id);
    const token = signJwt(
      { userId: verified.id, username: session.username, tv: fresh?.token_version ?? 0 },
      deps.jwtSecret,
    );
    reply.header('Set-Cookie', sessionCookie.serialize(token, deps.nodeEnv, deps.cookieDomain));
    return reply.send({ ok: true });
  });
}

/** Local scrypt wrapper so this module does not import the whole crypto surface. */
async function hashPasswordForPending(password: string): Promise<string> {
  const { hashPassword } = await import('../../lib/crypto');
  return hashPassword(password);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}
