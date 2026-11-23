import { loadConfig } from '../src/config/env';
import { createMailer } from '../src/lib/mailer';

/**
 * Operator check: does this box actually deliver mail?
 *
 *   npm run mail:check                 # verify only
 *   npm run mail:check -- you@example.com   # verify, then send a real message
 *
 * Exits non-zero on any failure, so it is safe to use as a deploy gate.
 */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const recipient = process.argv[2];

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

  console.log(
    `mail:check transport=${mailer.transport} from=${mailer.transport === 'console' ? '(log only)' : String(config.mailFrom ?? '(default)')}`,
  );

  try {
    await mailer.verify();
    console.log('mail:check verify: OK');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`mail:check verify: FAILED ${message}`);
    process.exit(1);
  }

  if (recipient === undefined) {
    console.log(
      'mail:check send: skipped (pass a recipient: npm run mail:check -- you@example.com)',
    );
    return;
  }

  try {
    const appName = config.appName ?? 'Ultimate Free AI';
    const sentAt = new Date().toISOString();
    // Deliberately not an OTP or reset template: a probe must never look like a real
    // code, or an operator cannot tell a delivery test from live traffic.
    await mailer.send({
      to: recipient,
      subject: `${appName} mail:check delivery test (${sentAt})`,
      text: [
        `This is a delivery test from ${appName}'s mail:check script.`,
        '',
        'If you received it, SMTP delivery works.',
        'It contains no code and requires no action.',
      ].join('\n'),
      html: [
        `<p>This is a delivery test from ${appName}'s <code>mail:check</code> script.</p>`,
        '<p>If you received it, SMTP delivery works. It contains no code and requires no action.</p>',
      ].join('\n'),
    });
    console.log(`mail:check send: OK → ${recipient}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`mail:check send: FAILED ${message}`);
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error('mail:check: unexpected failure', error);
  process.exit(1);
});
