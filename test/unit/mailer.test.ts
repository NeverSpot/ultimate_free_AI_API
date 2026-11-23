import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createMailer, type MailMessage, type NodemailerFactory } from '../../src/lib/mailer';

const message: MailMessage = {
  to: 'ada@example.com',
  subject: '123456 is your code',
  text: 'Your code is 123456.',
  html: '<p>Your code is 123456.</p>',
};

describe('createMailer: console transport', () => {
  test('logs the recipient, subject and body so local signup needs no mail server', async () => {
    const lines: string[] = [];
    const mailer = createMailer({
      transport: 'console',
      from: 'no-reply@example.com',
      logger: (line) => lines.push(line),
    });

    await mailer.send(message);

    assert.equal(mailer.transport, 'console');
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /to=ada@example\.com/);
    assert.match(lines[0] ?? '', /123456 is your code/);
    assert.match(lines[0] ?? '', /Your code is 123456\./);
  });

  test('omits the body when logBodies is false, keeping the code out of shared logs', async () => {
    const lines: string[] = [];
    const mailer = createMailer({
      transport: 'console',
      from: 'no-reply@example.com',
      logBodies: false,
      logger: (line) => lines.push(line),
    });

    await mailer.send(message);

    assert.doesNotMatch(lines[0] ?? '', /Your code is 123456\./);
  });
});

describe('createMailer: resend transport', () => {
  test('posts the message to the Resend API with the key in the Authorization header', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response('{"id":"mail_1"}', { status: 200 });
    }) as typeof fetch;

    const mailer = createMailer({
      transport: 'resend',
      from: 'Ultimate Free AI <no-reply@example.com>',
      resendApiKey: 're_test_key',
      fetchImpl,
    });

    await mailer.send(message);

    assert.equal(mailer.transport, 'resend');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'https://api.resend.com/emails');
    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer re_test_key');
    assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
      from: 'Ultimate Free AI <no-reply@example.com>',
      to: ['ada@example.com'],
      subject: '123456 is your code',
      text: 'Your code is 123456.',
      html: '<p>Your code is 123456.</p>',
    });
  });

  test('throws on a non-2xx response without echoing the provider body', async () => {
    const fetchImpl = (async () =>
      new Response('{"message":"invalid api key re_test_key"}', { status: 401 })) as typeof fetch;

    const mailer = createMailer({
      transport: 'resend',
      from: 'no-reply@example.com',
      resendApiKey: 're_test_key',
      fetchImpl,
    });

    await assert.rejects(mailer.send(message), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 401/);
      assert.doesNotMatch(error.message, /re_test_key/);
      return true;
    });
  });

  test('refuses to construct without an API key', () => {
    assert.throws(
      () => createMailer({ transport: 'resend', from: 'no-reply@example.com' }),
      /RESEND_API_KEY/,
    );
  });
});

describe('createMailer: smtp transport', () => {
  test('refuses to construct without a host instead of failing on the first signup', () => {
    assert.throws(
      () => createMailer({ transport: 'smtp', from: 'no-reply@example.com' }),
      /SMTP_HOST/,
    );
  });

  test('accepts a complete configuration and loads the transport lazily', () => {
    const mailer = createMailer({
      transport: 'smtp',
      from: 'no-reply@example.com',
      smtp: { host: 'smtp.invalid', port: 587, secure: false },
    });

    // Construction alone must not dial the network or import nodemailer.
    assert.equal(mailer.transport, 'smtp');
    assert.equal(typeof mailer.send, 'function');
  });
});

/**
 * Captures what `createMailer` hands to nodemailer, without touching the network.
 * `smtp.invalid` is used because `.invalid` is reserved and never resolves.
 */
function captureSmtp() {
  const options: Array<Record<string, unknown>> = [];
  const sent: Array<Record<string, unknown>> = [];
  let verifications = 0;

  const factory: NodemailerFactory = (transportOptions) => {
    options.push(transportOptions);
    return {
      async sendMail(message) {
        sent.push(message);
        return { accepted: [message.to] };
      },
      async verify() {
        verifications += 1;
        return true;
      },
    };
  };

  return { factory, options, sent, verifications: () => verifications };
}

const SMTP = { host: 'smtp.invalid', port: 587, secure: false, user: 'u', pass: 'p' };

describe('createMailer: smtp send path', () => {
  test('hands the full message to nodemailer', async () => {
    const capture = captureSmtp();
    const mailer = createMailer({
      transport: 'smtp',
      from: 'Ultimate Free AI <no-reply@example.com>',
      smtp: SMTP,
      nodemailerFactory: capture.factory,
    });

    await mailer.send({
      to: 'alice@example.com',
      subject: '123456 is your code',
      text: 'plain',
      html: '<p>rich</p>',
    });

    assert.equal(capture.sent.length, 1);
    assert.deepEqual(capture.sent[0], {
      from: 'Ultimate Free AI <no-reply@example.com>',
      to: 'alice@example.com',
      subject: '123456 is your code',
      text: 'plain',
      html: '<p>rich</p>',
    });
  });

  test('omits html when the message has none', async () => {
    const capture = captureSmtp();
    const mailer = createMailer({
      transport: 'smtp',
      from: 'no-reply@example.com',
      smtp: SMTP,
      nodemailerFactory: capture.factory,
    });

    await mailer.send({ to: 'alice@example.com', subject: 's', text: 't' });

    assert.equal('html' in capture.sent[0]!, false);
  });

  test('passes auth only when both user and password are set', async () => {
    const withAuth = captureSmtp();
    await createMailer({
      transport: 'smtp',
      from: 'f@example.com',
      smtp: SMTP,
      nodemailerFactory: withAuth.factory,
    }).send({ to: 'a@example.com', subject: 's', text: 't' });
    assert.deepEqual(withAuth.options[0]!.auth, { user: 'u', pass: 'p' });

    const withoutAuth = captureSmtp();
    await createMailer({
      transport: 'smtp',
      from: 'f@example.com',
      smtp: { host: 'smtp.invalid', port: 25, secure: false },
      nodemailerFactory: withoutAuth.factory,
    }).send({ to: 'a@example.com', subject: 's', text: 't' });
    assert.equal(
      'auth' in withoutAuth.options[0]!,
      false,
      'a missing password must mean no auth block, not an empty one',
    );
  });

  test('applies the 10 second timeouts to the transport', async () => {
    const capture = captureSmtp();
    await createMailer({
      transport: 'smtp',
      from: 'f@example.com',
      smtp: SMTP,
      nodemailerFactory: capture.factory,
    }).send({ to: 'a@example.com', subject: 's', text: 't' });

    assert.equal(capture.options[0]!.connectionTimeout, 10_000);
    assert.equal(capture.options[0]!.greetingTimeout, 10_000);
    assert.equal(capture.options[0]!.socketTimeout, 10_000);
  });
});

describe('createMailer: verify', () => {
  test('smtp verify opens the connection once and reuses the memoised transport', async () => {
    const capture = captureSmtp();
    const mailer = createMailer({
      transport: 'smtp',
      from: 'f@example.com',
      smtp: SMTP,
      nodemailerFactory: capture.factory,
    });

    await mailer.verify();

    assert.equal(capture.verifications(), 1);
    assert.equal(capture.options.length, 1, 'verify must not create a second transporter');
  });

  test('smtp verify surfaces a rejection so mail:check can exit non-zero', async () => {
    const mailer = createMailer({
      transport: 'smtp',
      from: 'f@example.com',
      smtp: SMTP,
      nodemailerFactory: () => ({
        async sendMail() {
          return {};
        },
        async verify() {
          throw new Error('Invalid login: 535 5.7.8 auth failed');
        },
      }),
    });

    await assert.rejects(() => mailer.verify(), /535/);
  });

  test('console verify resolves and says there is nothing to check', async () => {
    const lines: string[] = [];
    const mailer = createMailer({
      transport: 'console',
      from: 'f@example.com',
      logger: (line) => lines.push(line),
    });

    await mailer.verify();

    assert.match(lines.join('\n'), /verify: no transport/i);
  });

  test('resend verify resolves once an API key is present', async () => {
    const lines: string[] = [];
    const mailer = createMailer({
      transport: 'resend',
      from: 'f@example.com',
      resendApiKey: 're_test_key',
      logger: (line) => lines.push(line),
    });

    await mailer.verify();

    assert.match(lines.join('\n'), /verify: API key present/i);
  });
});
