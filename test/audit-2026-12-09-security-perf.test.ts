import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_UNIVERSAL_PARSER_CONFIG,
  runUniversalParserEngine,
  sanitizeUniversalParserRuleInput,
} from '../src/shared/universal-parser';
import { signAdminSession } from '../src/worker/crypto';
import {
  createAdminSessionRecord,
  createWebhook,
  invalidateBankAccountsCache,
  listBankAccounts,
  resolveRuntimeSecrets,
} from '../src/worker/db';
import type { Env } from '../src/worker/env';
import worker from '../src/worker/index';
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

async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  let bin = '';
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('Security Audit 2026-12-09 Remediations & Performance Optimizations', () => {
  let env: Env;
  let adminCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'true',
      APP_TITLE: 'Pay Personal Audit',
    };
    adminCookie = await loginAdmin(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: enforces Cloudflare Turnstile on /oauth/authorize password POST and Referer fallback on POST mutations', async () => {
    const regRes = await worker.fetch(
      new Request('https://pay.example.com/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
        body: JSON.stringify({
          client_name: 'Turnstile Audit Client',
          redirect_uris: ['http://127.0.0.1:5100/callback'],
        }),
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };
    const challenge = await pkceS256('verifier_for_turnstile_and_referer_checks_0123456789');

    // Without Turnstile configured, GET /oauth/authorize retains strict script-src 'none'
    const noTsGet = await worker.fetch(
      new Request(
        `https://pay.example.com/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('http://127.0.0.1:5100/callback')}&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      env,
    );
    expect(noTsGet.status).toBe(200);
    expect(noTsGet.headers.get('content-security-policy')).toContain("script-src 'none'");

    const tsEnv: Env = {
      ...env,
      TURNSTILE_SITE_KEY: '0x4AAAAAAATESTSITEKEY',
      TURNSTILE_SECRET_KEY: '0x4AAAAAAATESTSECRETKEY',
    };

    // With Turnstile configured, GET renders cf-turnstile and scopes CSP to challenges.cloudflare.com
    const tsGet = await worker.fetch(
      new Request(
        `https://pay.example.com/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('http://127.0.0.1:5100/callback')}&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      tsEnv,
    );
    expect(tsGet.status).toBe(200);
    expect(tsGet.headers.get('content-security-policy')).toContain('script-src https://challenges.cloudflare.com');
    const tsHtml = await tsGet.text();
    expect(tsHtml).toContain('cf-turnstile');
    expect(tsHtml).toContain('0x4AAAAAAATESTSITEKEY');

    // Deny: missing Turnstile token rejected with 401 even when ADMIN_PASSWORD is valid
    const missingTsPost = await worker.fetch(
      new Request('https://pay.example.com/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'https://pay.example.com',
          'CF-Connecting-IP': '198.51.100.11',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'http://127.0.0.1:5100/callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read',
          password: tsEnv.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      tsEnv,
    );
    expect(missingTsPost.status).toBe(401);

    // Deny: cross-origin Referer without Origin header is rejected on both /oauth/authorize and /api/parser/rules
    const evilRefOauth = await worker.fetch(
      new Request('https://pay.example.com/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://evil.example/phish.html',
          'CF-Connecting-IP': '198.51.100.12',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'http://127.0.0.1:5100/callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          password: tsEnv.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      tsEnv,
    );
    expect(evilRefOauth.status).toBe(403);

    const evilRefApi = await worker.fetch(
      new Request('https://pay.example.com/api/parser/rules', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
          Referer: 'https://evil.example/csrf',
        },
        body: JSON.stringify({
          name: 'Blocked CSRF Rule',
          mode: 'regex',
          regex_pattern: 'PAY (?<amount>\\d+)',
        }),
      }),
      env,
    );
    expect(evilRefApi.status).toBe(401);

    const evilRefLogin = await worker.fetch(
      new Request('https://pay.example.com/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Referer: 'https://evil.example/phish-login',
        },
        body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
      }),
      env,
    );
    expect(evilRefLogin.status).toBe(403);

    // Allow: verified Turnstile token + same-origin Referer issues authorization code
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (target === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
        return new Response(
          JSON.stringify({ success: true, action: 'login', hostname: 'pay.example.com' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return origFetch(input as RequestInfo | URL, init);
    });

    const okTsPost = await worker.fetch(
      new Request('https://pay.example.com/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://pay.example.com/oauth/authorize',
          'CF-Connecting-IP': '198.51.100.13',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'http://127.0.0.1:5100/callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read',
          password: tsEnv.ADMIN_PASSWORD!,
          'cf-turnstile-response': 'valid-turnstile-token',
          decision: 'allow',
        }),
      }),
      tsEnv,
    );
    expect(okTsPost.status).toBe(302);
    expect(new URL(okTsPost.headers.get('location')!).searchParams.get('code')).toMatch(/^mcp_code_/);
  });

  it('F-002: applies Universal Parser rules to multi-segment webhook batches and keeps SSO admins on shop default owner', async () => {
    // Enable Google Sign-In tracked session on 'default' shop namespace
    const secrets = await resolveRuntimeSecrets(env.DB, env);
    const ssoCookieToken = await signAdminSession(
      secrets.sessionSecret,
      3600,
      { email: 'owner@shop.vn', method: 'google', jti: 'sso-jti-1' },
    );
    await createAdminSessionRecord(env.DB, {
      sessionId: 'sso-jti-1',
      rawToken: ssoCookieToken,
      authMethod: 'google',
      userEmail: 'owner@shop.vn',
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    });
    const ssoCookie = `pp_session=${ssoCookieToken}`;

    const ssoCfgGet = await worker.fetch(
      new Request('http://localhost/api/parser/config', {
        headers: { Cookie: ssoCookie },
      }),
      env,
    );
    expect(ssoCfgGet.status).toBe(200);
    const ssoCfgJson = (await ssoCfgGet.json()) as { owner_id: string };
    expect(ssoCfgJson.owner_id).toBe('default');

    // SSO admin configures custom rule + disables legacy builtin fallback on default shop config
    const putCfgRes = await worker.fetch(
      new Request('http://localhost/api/parser/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: ssoCookie },
        body: JSON.stringify({
          builtin_fallback_enabled: false,
          rules: [
            {
              name: 'Strict Custom Alert Only',
              mode: 'regex',
              regex_pattern: String.raw`ACB:\s*TK\s*(?<account>\d+)\s*\+(?<amount>[0-9,]+)VND\s+ID:(?<transactionId>[A-Z0-9]+)\s+ND:(?<description>[^\n]+)`,
              sources: ['*'],
              priority: 500,
              required_fields: ['amount', 'transactionId'],
            },
          ],
        }),
      }),
      env,
    );
    expect(putCfgRes.status).toBe(200);

    // Send 2-segment webhook batch: segment 1 uses legacy bank format (must NOT fallback when disabled);
    // segment 2 matches strict custom rule and must succeed via custom rule.
    const batchRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          event_id: 'batch-uni-1',
          sender: 'MultiApp',
          message: [
            'Vietcombank: TK 0011223344 +150,000VND luc 10:00 ND: LEGACY100',
            'ACB: TK 10203040 +275,000VND ID:CUS9988 ND: DH8801 thanh toan',
          ].join('\n'),
        }),
      }),
      env,
    );
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as {
      status: string;
      batch_count: number;
      processed_count: number;
      results: Array<{ status: string; transaction?: { amount: number; reference_code: string | null; order_id: string | null } }>;
    };
    expect(batchBody.batch_count).toBe(2);
    expect(batchBody.processed_count).toBe(1);
    expect(batchBody.results[0].status).toBe('skipped');
    expect(batchBody.results[1].status).toBe('processed');
    expect(batchBody.results[1].transaction?.amount).toBe(275000);
    expect(batchBody.results[1].transaction?.reference_code).toBe('CUS9988');
    expect(batchBody.results[1].transaction?.order_id).toBe('DH8801');
  });

  it('F-004: escapes SQL LIKE wildcards in SePay transaction filters and MCP check_order_payment', async () => {
    await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 9001,
          gateway: 'ACB',
          accountNumber: '1111222233',
          transferType: 'in',
          transferAmount: 100000,
          content: 'DH1001 chuyen khoan',
          referenceCode: 'REF1',
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 9002,
          gateway: 'VCB',
          accountNumber: '9999888877',
          transferType: 'in',
          transferAmount: 200000,
          content: 'DH2002 chuyen khoan',
          referenceCode: 'REF2',
        }),
      }),
      env,
    );

    // Deny wildcard injection: '%' or '_' must return 0 rows, not dump all transactions
    for (const wild of ['%', '_', '%%']) {
      const wildRes = await worker.fetch(
        new Request(`http://localhost/api/sepay/transactions/list?account_number=${encodeURIComponent(wild)}`, {
          headers: { Authorization: 'Bearer pp_live_test_ingest_key' },
        }),
        env,
      );
      expect(wildRes.status).toBe(200);
      const wildJson = (await wildRes.json()) as { transactions: unknown[] };
      expect(wildJson.transactions).toHaveLength(0);
    }

    // Allow: valid suffix still matches exact owning account
    const suffixRes = await worker.fetch(
      new Request('http://localhost/api/sepay/transactions/list?account_number=222233', {
        headers: { Authorization: 'Bearer pp_live_test_ingest_key' },
      }),
      env,
    );
    expect(suffixRes.status).toBe(200);
    const suffixJson = (await suffixRes.json()) as {
      transactions: Array<{ account_number: string; code: string | null }>;
    };
    expect(suffixJson.transactions).toHaveLength(1);
    expect(suffixJson.transactions[0].account_number).toBe('1111222233');
    expect(suffixJson.transactions[0].code).toBe('DH1001');

    // MCP check_order_payment with '%' must not match unrelated descriptions
    const mcpRes = await worker.fetch(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
          Origin: 'http://localhost',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'check_order_payment', arguments: { order_code: '%' } },
        }),
      }),
      env,
    );
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as {
      result?: { structuredContent?: { paid: boolean; matched_transactions: unknown[] } };
    };
    expect(mcpJson.result?.structuredContent?.paid).toBe(false);
    expect(mcpJson.result?.structuredContent?.matched_transactions).toHaveLength(0);
  });

  it('F-005: returns HTTP 400 on malformed percent-encoded URLs and caps oversized webhook responses safely', async () => {
    const badUrls = [
      { path: '/api/parser/rules/%E0%A4%A/toggle', method: 'POST', body: { enabled: true } },
      { path: '/api/parser/rules/%ZZ', method: 'DELETE' },
      { path: '/api/parser/samples/%ZZ', method: 'DELETE' },
      { path: '/api/gpt/actions/%ZZ', method: 'POST', body: {} },
    ];
    for (const tc of badUrls) {
      const res = await worker.fetch(
        new Request(`http://localhost${tc.path}`, {
          method: tc.method,
          headers: {
            Cookie: adminCookie,
            ...(tc.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: tc.body ? JSON.stringify(tc.body) : undefined,
        }),
        env,
      );
      expect(res.status).toBe(400);
    }

    // Large upstream 200 response (>64KB) succeeds without throwing and truncates stored response_body cleanly
    const rule = await createWebhook(env.DB, {
      name: 'Oversized Body Hook',
      url: 'https://merchant.example/hook',
      payload_format: 'standard',
      auth_type: 'none',
      is_active: true,
    });

    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (target === 'https://merchant.example/hook') {
        const bigChunk = new TextEncoder().encode('X'.repeat(96 * 1024));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bigChunk);
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/plain' } });
      }
      return origFetch(input as RequestInfo | URL, init);
    });

    const ingestRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 9055,
          gateway: 'ACB',
          accountNumber: '10203040',
          transferType: 'in',
          transferAmount: 50000,
          content: 'BIG1 test oversized body',
          referenceCode: 'REFBIG1',
        }),
      }),
      env,
    );
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as { transaction: { id: number } };

    const detailRes = await worker.fetch(
      new Request(`http://localhost/api/transactions/${ingestJson.transaction.id}`, {
        headers: { Cookie: adminCookie },
      }),
      env,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      data: {
        deliveries?: Array<{ webhook_id: number; status: string; response_body: string | null }>;
      };
    };
    expect(detailJson.data.deliveries).toHaveLength(1);
    expect(detailJson.data.deliveries?.[0].webhook_id).toBe(rule.id);
    expect(detailJson.data.deliveries?.[0].status).toBe('success');
    expect(detailJson.data.deliveries?.[0].response_body?.length).toBe(1000);
  });

  it('Optimization: invalidates bank account cache on mutations and produces identical parser outputs on cache hits', async () => {
    const initial = await listBankAccounts(env.DB);
    expect(initial).toHaveLength(0);

    // Create via API -> invalidates cache immediately
    const postAcc = await worker.fetch(
      new Request('http://localhost/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          bank_code: 'ACB',
          account_number: '10203040',
          account_holder: 'NGUYEN VAN CACHE',
          is_default: true,
        }),
      }),
      env,
    );
    expect(postAcc.status).toBe(201);

    const afterCreate = await listBankAccounts(env.DB);
    expect(afterCreate).toHaveLength(1);
    expect(afterCreate[0].account_number).toBe('10203040');

    // Manual SQL write while cache is warm returns cached value until invalidated
    await env.DB.prepare(
      "INSERT INTO bank_accounts (bank_code, bank_bin, bank_name, account_number, account_holder, default_prefix, is_default, created_at) VALUES ('VCB', '970436', 'Vietcombank', '999888777', 'TEST', 'DH', 0, ?)",
    )
      .bind(new Date().toISOString())
      .run();
    expect(await listBankAccounts(env.DB)).toHaveLength(1);
    invalidateBankAccountsCache(env.DB);
    expect(await listBankAccounts(env.DB)).toHaveLength(2);

    // Universal Parser regex/template cache returns deterministic output across repeated evaluations
    const tplRule = sanitizeUniversalParserRuleInput(
      {
        name: 'Cache Perf Rule',
        mode: 'template',
        template_pattern: 'PAY {amount} {currency} ID:{transactionId} ND:{description}',
        sources: ['sms', 'webhook'],
        include_keywords: ['PAY'],
        exclude_keywords: ['CANCELLED'],
        priority: 300,
      },
      null,
      'perf_owner',
    ).rule!;
    const cfg = { ...DEFAULT_UNIVERSAL_PARSER_CONFIG, rules: [tplRule], builtin_fallback_enabled: false };

    const first = runUniversalParserEngine({
      payload: 'PAY 420,000 VND ID:TX100 ND:DH555',
      source: 'sms',
      ownerId: 'perf_owner',
      config: cfg,
    });
    const second = runUniversalParserEngine({
      payload: 'PAY 420,000 VND ID:TX100 ND:DH555',
      source: 'sms',
      ownerId: 'perf_owner',
      config: cfg,
    });
    expect(first.matched).toBe(true);
    expect(first.normalized.amount).toBe(420000);
    expect(second.normalized).toEqual(first.normalized);
    expect(second.matched_rule).toEqual(first.matched_rule);
  });
});
