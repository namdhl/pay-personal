import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { maskCustomerName } from '../src/worker/db';
import { createMemoryD1 } from './helpers/d1-sqlite';

async function loginAndGetCookie(env: Env): Promise<string> {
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

describe('VN Self-Host Legal Compliance & Public Privacy Helpers', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Shop',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  it('masks customer names safely across 1, 2, 3+ words and empty values', () => {
    expect(maskCustomerName(null)).toBeNull();
    expect(maskCustomerName('')).toBeNull();
    expect(maskCustomerName('   ')).toBeNull();
    expect(maskCustomerName('An')).toBe('A*');
    expect(maskCustomerName('Minh')).toBe('M***');
    expect(maskCustomerName('Anh Minh')).toBe('A*** Minh');
    expect(maskCustomerName('Nguyễn Văn An')).toBe('Nguyễn *** An');
    expect(maskCustomerName('Phạm Thị Thu Hà')).toBe('Phạm *** Hà');
  });

  it('exposes /api/public/legal without leaking secrets and reflects feature flags', async () => {
    const updateRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          shop_name: 'Tiệm Trà Mộc',
          shop_phone: '0909123456',
          shop_address: '12 Nguyễn Huệ, Q.1, TP.HCM',
          shop_email: 'hotro@tramoc.vn',
          shop_tax_id: '0312345678',
          shop_refund_policy: 'Hoàn tiền chuyển dư trong 24h.',
          checkout_tax_note: 'Giá đã gồm VAT.',
          telegram_enabled: true,
          telegram_bot_token: '123456:SECRET-BOT-TOKEN-0123456789',
          telegram_chat_id: '-100999888',
          mcp_enabled: true,
        }),
      }),
      env,
    );
    expect(updateRes.status).toBe(200);

    const legalRes = await worker.fetch(new Request('http://localhost/api/public/legal'), env);
    expect(legalRes.status).toBe(200);

    const rawText = await legalRes.text();
    expect(rawText).not.toContain('SECRET-BOT-TOKEN-0123456789');
    expect(rawText).not.toContain('pp_live_test_ingest_key');
    expect(rawText).not.toContain('test-admin-password-2026');

    const parsed = JSON.parse(rawText) as {
      data: {
        app_title: string;
        shop_name: string;
        shop_tax_id: string;
        shop_address: string;
        shop_phone: string;
        shop_email: string;
        shop_refund_policy: string;
        checkout_tax_note: string;
        policy_version: string;
        features: {
          ai_enabled: boolean;
          ai_custom_provider: boolean;
          telegram_enabled: boolean;
          google_auth_enabled: boolean;
          mcp_enabled: boolean;
          turnstile_enabled: boolean;
        };
      };
    };

    expect(parsed.data.app_title).toBe('Tiệm Trà Mộc');
    expect(parsed.data.shop_name).toBe('Tiệm Trà Mộc');
    expect(parsed.data.shop_tax_id).toBe('0312345678');
    expect(parsed.data.shop_email).toBe('hotro@tramoc.vn');
    expect(parsed.data.shop_refund_policy).toBe('Hoàn tiền chuyển dư trong 24h.');
    expect(parsed.data.checkout_tax_note).toBe('Giá đã gồm VAT.');
    expect(parsed.data.policy_version).toBe('1.0');
    expect(parsed.data.features.telegram_enabled).toBe(true);
    expect(parsed.data.features.mcp_enabled).toBe(true);
    expect(parsed.data.features.turnstile_enabled).toBe(false);
  });

  it('persists legal fields and respects public_mask_customer_name on /api/public/pay/:slug while keeping full name for admin', async () => {
    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          shop_name: 'Shop Hoa Tươi',
          shop_email: 'cskh@hoatuoi.vn',
          shop_tax_id: '0109998887',
          shop_refund_policy: 'Đổi trả trong 24 giờ nếu hoa héo.',
          checkout_tax_note: 'Đã bao gồm VAT, chưa gồm phí giao hàng.',
          public_mask_customer_name: true,
        }),
      }),
      env,
    );

    const createRes = await worker.fetch(
      new Request('http://localhost/api/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          title: 'Bó hoa hướng dương',
          order_code: 'DH7788',
          customer_name: 'Nguyễn Văn An',
          expected_amount: 350000,
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
        }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { data: { slug: string; customer_name: string } };
    expect(created.data.customer_name).toBe('Nguyễn Văn An');

    // Public checkout masks customer_name by default and includes legal metadata
    const pubMaskedRes = await worker.fetch(
      new Request(`http://localhost/api/public/pay/${created.data.slug}`),
      env,
    );
    expect(pubMaskedRes.status).toBe(200);
    const pubMasked = (await pubMaskedRes.json()) as {
      data: {
        customer_name: string | null;
        shop_email?: string;
        shop_tax_id?: string;
        shop_refund_policy?: string;
        checkout_tax_note?: string;
      };
    };
    expect(pubMasked.data.customer_name).toBe('Nguyễn *** An');
    expect(pubMasked.data.shop_email).toBe('cskh@hoatuoi.vn');
    expect(pubMasked.data.shop_tax_id).toBe('0109998887');
    expect(pubMasked.data.shop_refund_policy).toBe('Đổi trả trong 24 giờ nếu hoa héo.');
    expect(pubMasked.data.checkout_tax_note).toBe('Đã bao gồm VAT, chưa gồm phí giao hàng.');

    // Admin list still retains the unmasked customer_name
    const adminListRes = await worker.fetch(
      new Request('http://localhost/api/payment-links', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(adminListRes.status).toBe(200);
    const adminList = (await adminListRes.json()) as {
      data: Array<{ slug: string; customer_name: string | null }>;
    };
    const found = adminList.data.find((x) => x.slug === created.data.slug);
    expect(found?.customer_name).toBe('Nguyễn Văn An');

    // Turning off masking exposes full name on public checkout
    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ public_mask_customer_name: false }),
      }),
      env,
    );

    const pubUnmaskedRes = await worker.fetch(
      new Request(`http://localhost/api/public/pay/${created.data.slug}`),
      env,
    );
    const pubUnmasked = (await pubUnmaskedRes.json()) as { data: { customer_name: string | null } };
    expect(pubUnmasked.data.customer_name).toBe('Nguyễn Văn An');
  });
});
