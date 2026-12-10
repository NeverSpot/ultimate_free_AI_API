import { loadConfig } from './config/env';
import { createDbClient } from './db/client';
import { runMigrations } from './db/migrate';
import { createGatewayKeyAuth } from './http/middleware/gateway-key-auth';
import { buildServer } from './http/server';
import { createUserModel } from './models/user';
import { createUserProviderKeyModel } from './models/user-provider-key';
import { createEmailVerificationModel } from './models/email-verification';
import { createPasswordResetModel } from './models/password-reset';
import { createAuthRateLimitModel } from './models/auth-rate-limit';
import { createOAuthAccountModel } from './models/oauth-account';
import { createMailer } from './lib/mailer';
import { createUsageModel } from './models/usage';
import { AccountingStore } from './telemetry/store';
import { createLedgerClient } from './limits/redis';
import { MockProviderAdapter } from './providers/mock';
import { defaultAdapters } from './providers/defaults';
import type { Credential } from './providers/types';

async function main(): Promise<void> {
  const config = loadConfig(process.env);

  // Phase A wiring: one deterministic mock credential until Block 3 lands the pool.
  const provider = new MockProviderAdapter({ id: 'mock', model: 'mock-model' });
  const credential: Credential = {
    id: 'mock-credential',
    provider: provider.id,
    secret: 'mock-secret',
  };

  // Netlify Database injects its read-write connection string as NETLIFY_DB_URL;
  // DATABASE_URL stays the local/dev override. Prefer the platform value so a
  // stale DATABASE_URL in the site environment cannot point at a dead database.
  const databaseUrl = process.env.NETLIFY_DB_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }
  const db = createDbClient(databaseUrl);
  // Netlify Database provisions an empty cluster; apply the migrations this build
  // ships with before serving traffic. The ledger makes a cold start a no-op and
  // the advisory lock serialises concurrent boots, so this is safe to repeat.
  if (process.env.NETLIFY_DB_URL !== undefined) {
    const migrated = await runMigrations(db);
    console.log(`db: ${migrated.applied.length} applied, ${migrated.skipped.length} skipped`);
  }
  // Reversible storage of the gateway key: lets login re-issue the same key
  // instead of forcing a "Get New" + password re-entry.
  const userStore = createUserModel(db, config.encryptionKey);
  const providerKeyStore = createUserProviderKeyModel(db, config.encryptionKey);
  const emailVerificationStore = createEmailVerificationModel(db);
  const passwordResetStore = createPasswordResetModel(db);
  // Fixed windows for the two unauthenticated password routes. Literals, not new
  // env vars: the beta has no ops knob for these, and reusing the OTP policy would
  // tie two unrelated lifetimes together. 10 hits / 15 min per IP.
  const authRateLimit = createAuthRateLimitModel(db, { windowSeconds: 900, maxPerWindow: 10 });
  const oauthAccounts = createOAuthAccountModel(db, config.encryptionKey);
  // Request accounting feeds the keys dashboard's usage strip. Batched so a
  // chat response never waits on an insert; flushed and closed on shutdown.
  const usageStore = createUsageModel(db);
  const accountingStore = new AccountingStore(db, {
    batchSize: 25,
    flushIntervalMs: 2_000,
  });
  const mailer = createMailer({
    transport: config.mailTransport ?? 'console',
    from: config.mailFrom ?? 'Ultimate Free AI <no-reply@localhost>',
    ...(config.smtpHost !== undefined
      ? {
          smtp: {
            host: config.smtpHost,
            port: config.smtpPort ?? 587,
            secure: config.smtpSecure ?? false,
            ...(config.smtpUser !== undefined && config.smtpPass !== undefined
              ? { user: config.smtpUser, pass: config.smtpPass }
              : {}),
          },
        }
      : {}),
    ...(config.resendApiKey !== undefined ? { resendApiKey: config.resendApiKey } : {}),
  });
  const gatewayKeyAuth = createGatewayKeyAuth({
    adminToken: config.adminToken,
    findUserByGatewayKey: (hash) => userStore.findByGatewayApiKeyHash(hash),
  });

  // Redis is optional, and the switch is purely data-driven: with REDIS_URL set the
  // ledger/budget/breaker run against that server, so limits are actually enforced;
  // without it the router keeps its hermetic pass-through fallback.
  const redisUrl = process.env.REDIS_URL?.trim() ?? '';
  const redisClient = redisUrl === '' ? undefined : createLedgerClient(redisUrl);

  const app = buildServer({
    config,
    provider,
    credential,
    // Real provider adapters so BYOK credentials (openrouter/nvidia/tokenharbor)
    // resolve in the router. Without these, every real provider is silently
    // skipped and chat fails with "All routing attempts failed".
    adapters: defaultAdapters(),
    logger: true,
    userStore,
    usageStore,
    accountingStore,
    providerKeyStore,
    emailVerificationStore,
    passwordResetStore,
    authRateLimit,
    oauthAccounts,
    mailer,
    gatewayKeyAuth,
    ...(redisClient === undefined
      ? {}
      : {
          ledgerClient: redisClient,
          breakerClient: redisClient,
        }),
    // Both dependencies are fatal: without the ledger the pool is over-served, and
    // without Postgres nothing can be stored. `/healthz` answers 503 when either is
    // down, so a managed database that silently stopped resolving cannot look healthy.
    probes: {
      postgres: async (): Promise<'ok' | 'down'> => {
        try {
          return (await db.query('select 1 as ok')).rowCount === 1 ? 'ok' : 'down';
        } catch {
          return 'down';
        }
      },
      ...(redisClient === undefined
        ? {}
        : {
            redis: async (): Promise<'ok' | 'down'> =>
              (await redisClient.ping?.()) === 'PONG' ? 'ok' : 'down',
          }),
    },
  });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    // The router only auto-closes a client it created itself; this one is ours.
    redisClient?.disconnect();
    await accountingStore.close();
    await db.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ port: config.port, host: '0.0.0.0' });
  } catch (error) {
    app.log.error(error);
    process.exitCode = 1;
  }
}

void main();
