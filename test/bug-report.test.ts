import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildBugReportMarkdown,
  buildGitHubIssueSubmission,
  MAX_GITHUB_ISSUE_URL_CHARS,
  redactSensitiveText,
} from '../src/shared/bug-report';
import {
  clearRecentClientErrors,
  consumeRecentSystemErrorFlag,
  getRecentClientErrors,
  recordClientError,
} from '../src/client/error-tracker';
import type { Env } from '../src/worker/env';
import worker from '../src/worker/index';
import { parseBankNotification } from '../src/worker/parser';
import { createMemoryD1 } from './helpers/d1-sqlite';

async function loginAdmin(env: Env): Promise<string> {
  const res = await worker.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env,
  );
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${match[1]}`;
}

describe('Bug Reporting & Structure-Preserving PII Redaction', () => {
  beforeEach(() => {
    clearRecentClientErrors();
  });

  it('strips hardcoded credentials, headers, cookies, staff tokens, Telegram tokens, and emails completely', () => {
    const dirty = [
      'X-Api-Key: pp_live_secret_9876543210',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig',
      'Cookie: pp_session=hmac_cookie_secret_value_here; theme=dark',
      'URL: https://pay.example.com/staff/staff_tok_secret_123456',
      'Telegram: 1234567890:AAH_SecretTelegramBotToken12345',
      'Webhook API secret: mcp_sec_9988776655',
      'Email: chushop@gmail.com',
      'password="SuperSecretPassword!99"',
    ].join('\n');

    const cleaned = redactSensitiveText(dirty);
    expect(cleaned).not.toContain('pp_live_secret_9876543210');
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleaned).not.toContain('hmac_cookie_secret_value_here');
    expect(cleaned).not.toContain('staff_tok_secret_123456');
    expect(cleaned).not.toContain('AAH_SecretTelegramBotToken12345');
    expect(cleaned).not.toContain('mcp_sec_9988776655');
    expect(cleaned).not.toContain('chushop@gmail.com');
    expect(cleaned).not.toContain('SuperSecretPassword!99');
    expect(cleaned).toContain('c***@gmail.com');
  });

  it('masks real bank PII while preserving regex structure across ACB, TPBank, and Agribank notifications', () => {
    const samples = [
      {
        sender: 'ACB',
        text: 'ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: NGUYEN VAN A CHUYEN TIEN DH1024',
        expectedAmount: 250000,
        expectedOrder: 'DH1024',
        forbidden: ['10203040', '15,250,000', 'NGUYEN VAN A'],
      },
      {
        sender: 'TPBank',
        text: '(TPBank): 26/11/26;21:00TK: xxxx4567890PS:+20.000VNDSD: 83.049VNDND: TRAN THI B CK ORD9988SO GD: 667ITC1260000011',
        expectedAmount: 20000,
        expectedOrder: 'ORD9988',
        forbidden: ['4567890', '83.049', 'TRAN THI B'],
      },
      {
        sender: 'Agribank',
        text: 'Agribank: 21:00 26/11/2026 Tài khoản 1900123456789: +120,000VND. Nội dung giao dịch: LE HOANG NAM SDT 0912345678 thanh toan PAY5566. Số dư cuối: 56,056,789VND',
        expectedAmount: 120000,
        expectedOrder: 'PAY5566',
        forbidden: ['1900123456789', '56,056,789', '0912345678', 'LE HOANG NAM'],
      },
    ];

    for (const s of samples) {
      const redacted = redactSensitiveText(s.text);
      for (const secretFragment of s.forbidden) {
        expect(redacted).not.toContain(secretFragment);
      }
      const parsed = parseBankNotification({ sender: s.sender, text: redacted });
      expect(parsed.is_transaction).toBe(true);
      expect(parsed.transaction_type).toBe('credit');
      expect(parsed.amount).toBe(s.expectedAmount);
      expect(parsed.order_id).toBe(s.expectedOrder);
    }

    // Optional strict masking hides amounts and order codes too
    const strictMasked = redactSensitiveText(samples[0].text, { maskAmountsAndOrders: true });
    expect(strictMasked).not.toContain('250,000');
    expect(strictMasked).not.toContain('DH1024');
    expect(strictMasked).toContain('DH0000');
  });

  it('builds sanitized Markdown reports and safe GitHub Issue URLs with length fallback', () => {
    const md = buildBugReportMarkdown({
      category: 'parser_mismatch',
      title: 'ACB notification mismatch',
      description: 'Token X-Api-Key: pp_live_hidden_abc123 failed on TK 10203040',
      includeSample: true,
      maskAmountsAndOrders: false,
      sampleText: 'ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: DH1024',
      sourceChannel: 'android_notification',
      sender: 'ACB ONE',
      includeDiagnostics: true,
      activeTab: 'inbound',
      online: true,
      realtimeStatus: 'live',
      recentErrors: [
        recordClientError({
          kind: 'api_5xx',
          status: 502,
          source: '/api/webhooks',
          message: 'Upstream failed with Bearer secret_abc_999999',
        }),
      ],
    });

    expect(md).toContain('# [Parser] ACB notification mismatch');
    expect(md).not.toContain('pp_live_hidden_abc123');
    expect(md).not.toContain('secret_abc_999999');
    expect(md).not.toContain('10203040');
    expect(md).not.toContain('15,250,000');

    // Rejects malicious upstreamRepo & falls back to ptn1411/pay-personal
    const safeSub = buildGitHubIssueSubmission({
      upstreamRepo: 'https://evil.example/owner/repo',
      category: 'ui_crash',
      title: 'Drawer error',
      markdownBody: md,
    });
    expect(safeSub.repo).toBe('ptn1411/pay-personal');
    expect(safeSub.url.startsWith('https://github.com/ptn1411/pay-personal/issues/new?')).toBe(true);
    expect(new URL(safeSub.url).searchParams.get('labels')).toBe('bug,ui');
    expect(safeSub.truncatedForUrl).toBe(false);

    // Oversized body triggers bounded URL + clipboard prompt notice
    const hugeMd = `${md}\n${'A'.repeat(9000)}`;
    const truncSub = buildGitHubIssueSubmission({
      upstreamRepo: 'ptn1411/pay-personal',
      category: 'api_webhook',
      title: 'Big trace',
      markdownBody: hugeMd,
    });
    expect(truncSub.truncatedForUrl).toBe(true);
    expect(truncSub.url.length).toBeLessThanOrEqual(MAX_GITHUB_ISSUE_URL_CHARS);
    expect(truncSub.fullMarkdown).toBe(hugeMd.trim());
  });

  it('caps client error tracker ring buffer at 10 entries and manages system toast flag', () => {
    for (let i = 1; i <= 14; i += 1) {
      recordClientError({
        kind: 'runtime',
        message: `Err #${i} X-Api-Key=pp_live_secret_${i}99999`,
      });
    }
    const logs = getRecentClientErrors();
    expect(logs).toHaveLength(10);
    expect(logs[0].message).toContain('Err #14');
    expect(logs[0].message).not.toContain('pp_live_secret_1499999');
    expect(logs[9].message).toContain('Err #5');

    expect(consumeRecentSystemErrorFlag()).toBe(true);
    expect(consumeRecentSystemErrorFlag()).toBe(false);
  });

  it('serves authenticated read-only GET /api/system/diagnostics without exposing secrets or PII', async () => {
    const db = createMemoryD1();
    const env: Env = {
      DB: db,
      ADMIN_PASSWORD: 'super-secret-admin-password',
      SESSION_SECRET: 'super-secret-session-signing-key',
      INGEST_SECRET: 'pp_live_ingest_secret_key_777',
      APP_TITLE: 'Pay Personal Diag Test',
    };

    const unauth = await worker.fetch(new Request('http://localhost/api/system/diagnostics'), env);
    expect(unauth.status).toBe(401);

    const cookie = await loginAdmin(env);

    // Seed 1 bank account & 1 active webhook & 1 skipped inbound event
    await worker.fetch(
      new Request('http://localhost/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          bank_code: 'ACB',
          account_number: '1020304050',
          account_holder: 'NGUYEN VAN SHOP',
          is_default: true,
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Shop Hook',
          url: 'https://shop.example/hook',
          api_key: 'hook_secret_xyz_12345',
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': env.INGEST_SECRET! },
        body: JSON.stringify({ sender: 'UnknownApp', message: 'Not a payment notice' }),
      }),
      env,
    );

    const diagRes = await worker.fetch(
      new Request('http://localhost/api/system/diagnostics', {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(diagRes.status).toBe(200);
    const rawText = await diagRes.text();
    expect(rawText).not.toContain(env.ADMIN_PASSWORD!);
    expect(rawText).not.toContain(env.SESSION_SECRET!);
    expect(rawText).not.toContain(env.INGEST_SECRET!);
    expect(rawText).not.toContain('1020304050');
    expect(rawText).not.toContain('hook_secret_xyz_12345');

    const body = JSON.parse(rawText) as {
      data: {
        app_version: string;
        upstream_repo: string;
        bank_accounts_count: number;
        active_webhooks_count: number;
        skipped_inbound_24h: number;
        strict_email_whitelist: boolean;
      };
    };
    expect(body.data.app_version).toBeTruthy();
    expect(body.data.upstream_repo).toBe('ptn1411/pay-personal');
    expect(body.data.bank_accounts_count).toBe(1);
    expect(body.data.active_webhooks_count).toBe(1);
    expect(body.data.skipped_inbound_24h).toBe(1);
    expect(typeof body.data.strict_email_whitelist).toBe('boolean');
  });
});
