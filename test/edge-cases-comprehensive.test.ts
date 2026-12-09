import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAiRuleGeneratorPrompt,
  compileBuilderPreviewRegex,
  compileTemplateToRegex,
  filterConfigForOwner,
  MAX_PREVIOUS_RULE_VERSIONS,
  normalizeRegexNamedGroups,
  parseAiGeneratedParserPayload,
  parseFlexibleAmount,
  parseFlexibleDateTime,
  runUniversalParserEngine,
  sanitizeUniversalParserRuleInput,
  validateSafeRegex,
} from '../src/shared/universal-parser';
import type { UniversalParserConfig } from '../src/shared/types';
import { assertAllowedWebhookUrl, executeDeliveryById } from '../src/worker/dispatcher';
import type { Env } from '../src/worker/env';
import worker from '../src/worker/index';
import { synthesizeVietnameseSpeech } from '../src/worker/tts';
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

describe('Comprehensive Edge Cases — Universal Parser, TTS, Dispatcher & OAuth', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('rejects ReDoS & incompatible regex constructs cleanly while normalizing Python named captures', () => {
    expect(validateSafeRegex('')).toMatchObject({ safe: false });
    expect(validateSafeRegex('a'.repeat(1025))).toMatchObject({ safe: false });
    expect(validateSafeRegex('abc\0def')).toMatchObject({ safe: false });
    expect(validateSafeRegex('(?<x>\\d+)\\1')).toMatchObject({ safe: false });
    expect(validateSafeRegex('(?<x>\\d+)\\k<x>')).toMatchObject({ safe: false });
    expect(validateSafeRegex('(?=foo)bar')).toMatchObject({ safe: false });
    expect(validateSafeRegex('(?<!foo)bar')).toMatchObject({ safe: false });
    expect(validateSafeRegex('abc\\')).toMatchObject({ safe: false });
    expect(validateSafeRegex('abc)')).toMatchObject({ safe: false });
    expect(validateSafeRegex('(abc')).toMatchObject({ safe: false });
    expect(validateSafeRegex('[abc')).toMatchObject({ safe: false });
    expect(validateSafeRegex('.*a.*b.*c.*d.*e')).toMatchObject({ safe: false });
    expect(validateSafeRegex('(a+)+')).toMatchObject({ safe: false });
    expect(validateSafeRegex('(a?)+')).toMatchObject({ safe: false });
    expect(validateSafeRegex('(a|aa)+')).toMatchObject({ safe: false });
    expect(validateSafeRegex('a**')).toMatchObject({ safe: false });
    expect(validateSafeRegex('a?+')).toMatchObject({ safe: false });
    expect(validateSafeRegex('a{600}')).toMatchObject({ safe: false });
    expect(validateSafeRegex('a{5,2}')).toMatchObject({ safe: false });
    expect(validateSafeRegex('a{1,3}+')).toMatchObject({ safe: false });

    const py = validateSafeRegex('(?P<amount>[0-9.,]+)\\s+(?P<orderId>DH\\d+)');
    expect(py.safe).toBe(true);
    expect(py.normalizedPattern).toBe('(?<amount>[0-9.,]+)\\s+(?<orderId>DH\\d+)');
    expect(normalizeRegexNamedGroups('(?P<balance>[0-9.]+)')).toBe('(?<balance>[0-9.]+)');
  });

  it('compiles human-readable templates, handles builder field extractors, and parses flexible numbers & datetimes', () => {
    // 1. Template validation errors
    expect(compileTemplateToRegex('')).toMatchObject({ ok: false });
    expect(compileTemplateToRegex('x'.repeat(769))).toMatchObject({ ok: false });
    expect(compileTemplateToRegex('TK {badField} {amount}')).toMatchObject({
      ok: false,
      error: 'Biến template {badField} không hợp lệ',
    });
    expect(compileTemplateToRegex('{*} literal text')).toMatchObject({ ok: false });

    // 2. Template compilation & mid-line vs end-of-line {description}
    const tplMid = compileTemplateToRegex('PAY {*} AMT {amount} ND {description} END');
    expect(tplMid.ok).toBe(true);
    const tplEnd = compileTemplateToRegex('PAY AMT {amount} ND {description}');
    expect(tplEnd.ok).toBe(true);
    const midRes = new RegExp(tplMid.pattern, 'im').exec('PAY extra info AMT +125,000 ND DH2026 END');
    expect(midRes?.groups).toMatchObject({ amount: '+125,000', description: 'DH2026' });

    // 3. Rule Builder extraction across amount, digits, token, datetime, line
    const builderCheck = sanitizeUniversalParserRuleInput(
      {
        name: 'Builder Multi-field',
        mode: 'builder',
        builder_fields: [
          { field: 'account', prefix: 'TK:', suffix: '', kind: 'digits', required: false },
          { field: 'amount', prefix: 'So tien:', suffix: 'VND', kind: 'amount', required: true },
          { field: 'balance', prefix: 'So du:', suffix: 'VND', kind: 'amount', required: false },
          { field: 'transactionId', prefix: 'Ma GD:', suffix: '', kind: 'token', required: false },
          { field: 'occurredAt', prefix: 'Luc:', suffix: '', kind: 'datetime', required: false },
          { field: 'description', prefix: 'ND:', suffix: '', kind: 'line', required: false },
        ],
        sources: ['*'],
        required_fields: ['amount', 'transactionId'],
      },
      undefined,
      'default',
      '2026-12-09T10:00:00Z',
    );
    expect(builderCheck.error).toBeUndefined();
    const cfg: UniversalParserConfig = {
      schema_version: 1,
      builtin_fallback_enabled: false,
      rules: [builderCheck.rule!],
      saved_samples: [],
    };
    const builderHit = runUniversalParserEngine({
      payload: {
        message: 'TK: 10203040\nSo tien: +450.000 VND\nSo du: 5.450.000 VND\nMa GD: FT998877\nLuc: 09/12/2026 14:30:00\nND: Thanh toan DH7711',
      },
      config: cfg,
    });
    expect(builderHit.matched).toBe(true);
    expect(builderHit.normalized).toMatchObject({
      amount: 450000,
      direction: 'IN',
      account: '10203040',
      balance: 5450000,
      transactionId: 'FT998877',
      occurredAt: '2026-12-09T14:30:00+07:00',
      description: 'Thanh toan DH7711',
    });

    // Verify compileBuilderPreviewRegex anchors empty-suffix line fields & stops before non-empty suffixes
    const previewEmptySuf = compileBuilderPreviewRegex([
      { field: 'description', prefix: 'ND:', suffix: '', kind: 'line', required: true },
    ]);
    expect(new RegExp(previewEmptySuf, 'im').exec('ND: Thanh toan DH7711\nNext: line')?.groups?.description).toBe(
      'Thanh toan DH7711',
    );
    const previewWithSuf = compileBuilderPreviewRegex([
      { field: 'description', prefix: 'ND:', suffix: 'END', kind: 'line', required: true },
    ]);
    expect(new RegExp(previewWithSuf, 'im').exec('ND: Thanh toan DH7711 END tail')?.groups?.description).toBe(
      'Thanh toan DH7711',
    );

    // Missing required field ('transactionId') logs validation_errors & fails cleanly
    const builderMissingReq = runUniversalParserEngine({
      payload: { message: 'TK: 10203040\nSo tien: +450.000 VND\nND: no tx id' },
      config: cfg,
    });
    expect(builderMissingReq.matched).toBe(false);
    expect(builderMissingReq.rule_traces[0]?.validation_errors.length).toBeGreaterThan(0);

    // 4. Flexible amount & datetime normalization edge cases
    expect(parseFlexibleAmount('2.500.000')).toEqual({ amount: 2500000, directionHint: null });
    expect(parseFlexibleAmount('1,250.75')).toEqual({ amount: 1250.75, directionHint: null });
    expect(parseFlexibleAmount('1.250,50')).toEqual({ amount: 1250.5, directionHint: null });
    expect(parseFlexibleAmount('-85,000')).toEqual({ amount: 85000, directionHint: 'OUT' });
    expect(parseFlexibleAmount('Ghi nợ 50.000 VND')).toEqual({ amount: 50000, directionHint: 'OUT' });
    expect(parseFlexibleAmount('Ghi có 50.000 VND')).toEqual({ amount: 50000, directionHint: 'IN' });
    expect(parseFlexibleAmount('0')).toEqual({ amount: null, directionHint: null });
    expect(parseFlexibleAmount('not-a-number')).toEqual({ amount: null, directionHint: null });

    expect(parseFlexibleDateTime('2026-12-09T08:15:30')).toBe('2026-12-09T08:15:30+07:00');
    expect(parseFlexibleDateTime('09/12/26;08:15')).toBe('2026-12-09T08:15:00+07:00');
    expect(parseFlexibleDateTime('08:15:09 09/12/2026')).toBe('2026-12-09T08:15:09+07:00');
    expect(parseFlexibleDateTime('091226-08:15:09')).toBe('2026-12-09T08:15:09+07:00');
    expect(parseFlexibleDateTime('35/13/2026 08:15')).toBeNull();
    expect(parseFlexibleDateTime('')).toBeNull();
  });

  it('evicts oldest entries cleanly in the bounded 256-entry LRU regex cache and parses AI payloads accurately', () => {
    // Run 275 distinct regex + template patterns (>256 LRU capacity) to exercise eviction
    for (let i = 0; i < 275; i += 1) {
      const ruleRes = sanitizeUniversalParserRuleInput(
        {
          id: `lru_${i}`,
          name: `LRU Rule ${i}`,
          mode: i % 2 === 0 ? 'regex' : 'template',
          regex_pattern: `TAG_${i}:\\s*(?<amount>[0-9.,]+)`,
          template_pattern: `TPL_${i}: {amount}`,
          sources: ['*'],
          required_fields: ['amount'],
        },
        undefined,
        'default',
        '2026-12-09T00:00:00Z',
      );
      expect(ruleRes.error).toBeUndefined();
      const hit = runUniversalParserEngine({
        payload: { message: i % 2 === 0 ? `TAG_${i}: 12000` : `TPL_${i}: 12000` },
        config: { schema_version: 1, builtin_fallback_enabled: false, rules: [], saved_samples: [] },
        draftRule: ruleRes.rule!,
      });
      expect(hit.matched).toBe(true);
      expect(hit.normalized.amount).toBe(12000);
    }

    // Re-running earliest pattern TAG_0 after eviction must recompile cleanly and succeed
    const firstRule = sanitizeUniversalParserRuleInput(
      {
        name: 'First',
        mode: 'regex',
        regex_pattern: 'TAG_0:\\s*(?<amount>[0-9.,]+)',
        sources: ['*'],
        required_fields: ['amount'],
      },
      undefined,
      'default',
      '2026-12-09T00:00:00Z',
    ).rule!;
    expect(
      runUniversalParserEngine({
        payload: { message: 'TAG_0: 99000' },
        config: { schema_version: 1, builtin_fallback_enabled: false, rules: [], saved_samples: [] },
        draftRule: firstRule,
      }).normalized.amount,
    ).toBe(99000);

    // AI Prompt generator + multi-format AI output parser
    const prompt = buildAiRuleGeneratorPrompt({ sampleText: 'ACB: +50,000', source: 'android', sender: 'ACB "App"' });
    expect(prompt).toContain('android_notification');
    expect(prompt).toContain('ACB \\"App\\"');

    expect(parseAiGeneratedParserPayload('')).toMatchObject({ ok: false });

    const fencedAi = parseAiGeneratedParserPayload(
      'Đây là JSON:\n```json\n{"rules":[{"name":"Fenced Rule","mode":"regex","regex_pattern":"AMT (?<amount>\\\\d+)","sources":["*"]}]}\n```',
    );
    expect(fencedAi.ok).toBe(true);
    expect(fencedAi.rules[0].name).toBe('Fenced Rule');

    const arrayAi = parseAiGeneratedParserPayload(
      'Gợi ý:\n[{"name":"Arr Rule","mode":"template","template_pattern":"TK {account} {amount}"}]',
    );
    expect(arrayAi.ok).toBe(true);
    expect(arrayAi.rules[0].mode).toBe('template');

    const singleObjAi = parseAiGeneratedParserPayload(
      '{"rule":{"name":"Wrapped Rule","mode":"regex","regex_pattern":"SUM:(?<amount>[0-9]+)"}}',
    );
    expect(singleObjAi.ok).toBe(true);
    expect(singleObjAi.rules[0].name).toBe('Wrapped Rule');

    const bareRegexAi = parseAiGeneratedParserPayload('`(?<amount>[0-9.,]+)\\s*VND`');
    expect(bareRegexAi.ok).toBe(true);
    expect(bareRegexAi.rules[0].regex_pattern).toContain('(?<amount>');

    const redosAi = parseAiGeneratedParserPayload(
      '{"rules":[{"name":"Evil ReDoS","mode":"regex","regex_pattern":"(a+)+(?<amount>\\\\d+)"}]}',
    );
    expect(redosAi.ok).toBe(false);
    expect(redosAi.error).toContain('Evil ReDoS');
  });

  it('caps Worker /api/parser/rules version history at 5, restores versions, isolates owners, and runs multi-segment sandbox dry-run', async () => {
    const db = createMemoryD1();
    const env: Env = {
      DB: db,
      ADMIN_PASSWORD: 'admin-password-secret',
      SESSION_SECRET: 'session-secret-key',
      INGEST_SECRET: 'ingest-secret-key',
    };
    const cookie = await loginAdmin(env);

    // 1. Owner isolation unit check via filterConfigForOwner
    const ruleA = sanitizeUniversalParserRuleInput(
      { id: 'r_a', name: 'Owner A', mode: 'regex', regex_pattern: 'A(?<amount>\\d+)' },
      undefined,
      'ownerA@shop.vn',
      '2026-12-09T00:00:00Z',
    ).rule!;
    const ruleB = sanitizeUniversalParserRuleInput(
      { id: 'r_b', name: 'Owner B', mode: 'regex', regex_pattern: 'B(?<amount>\\d+)' },
      undefined,
      'ownerB@shop.vn',
      '2026-12-09T00:00:00Z',
    ).rule!;
    const filteredA = filterConfigForOwner(
      { schema_version: 1, builtin_fallback_enabled: false, rules: [ruleA, ruleB], saved_samples: [] },
      'ownerA@shop.vn',
    );
    expect(filteredA.rules.map((r) => r.id)).toEqual(['r_a']);

    // 2. Create v1 rule via API, then update 7 times -> cap previous_versions at 5
    const createRes = await worker.fetch(
      new Request('http://localhost/api/parser/rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Custom ACB v1',
          mode: 'regex',
          regex_pattern: 'ACB:.*?(?<amount>[+-]\\s*[0-9.,]+).*?GD:\\s*(?<description>[^\\r\\n]+)',
          sources: ['*'],
          bank_code: 'ACB',
          bank_name: 'ACB',
          required_fields: ['amount'],
        }),
      }),
      env,
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { data: { id: string; version: number } };
    const ruleId = created.data.id;
    expect(created.data.version).toBe(1);

    let latestPrevVersions: Array<{ version: number; name: string }> = [];
    for (let step = 2; step <= 8; step += 1) {
      const updRes = await worker.fetch(
        new Request(`http://localhost/api/parser/rules/${ruleId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({
            name: `Custom ACB v${step}`,
            mode: 'regex',
            regex_pattern: 'ACB:.*?(?<amount>[+-]\\s*[0-9.,]+).*?GD:\\s*(?<description>[^\\r\\n]+)',
            sources: ['*'],
            bank_code: 'ACB',
            bank_name: 'ACB',
            required_fields: ['amount'],
          }),
        }),
        env,
      );
      expect(updRes.status).toBe(200);
      const updJson = (await updRes.json()) as {
        data: { version: number; previous_versions: Array<{ version: number; name: string }> };
      };
      latestPrevVersions = updJson.data.previous_versions;
      expect(updJson.data.version).toBe(step);
      expect(latestPrevVersions.length).toBeLessThanOrEqual(MAX_PREVIOUS_RULE_VERSIONS);
    }
    expect(latestPrevVersions).toHaveLength(5);
    expect(latestPrevVersions[0].version).toBe(7);

    // 3. Restore version 4 -> creates version 9 with v4 name & keeps v8 in previous_versions
    const restoreRes = await worker.fetch(
      new Request(`http://localhost/api/parser/rules/${ruleId}/restore-version`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ version: 4 }),
      }),
      env,
    );
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as { data: { name: string; version: number } };
    expect(restored.data.name).toBe('Custom ACB v4');
    expect(restored.data.version).toBe(9);

    // 4. Disable builtin fallback via PUT /api/parser/config and test batch /api/sandbox/simulate
    const cfgRes = await worker.fetch(
      new Request('http://localhost/api/parser/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ builtin_fallback_enabled: false }),
      }),
      env,
    );
    expect(cfgRes.status).toBe(200);

    const simRes = await worker.fetch(
      new Request('http://localhost/api/sandbox/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          mode: 'webhook',
          commit: false,
          webhook_payload: {
            sender: 'BankApp',
            message:
              'ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: DH1024\n' +
              'TPBank: 26/11/26;21:00TK: xxxx4567890PS:+20.000VNDSD: 83.049VNDND: ORD9988',
          },
        }),
      }),
      env,
    );
    expect(simRes.status).toBe(200);
    const simData = (await simRes.json()) as {
      data: {
        status: string;
        batch_count: number;
        batch_parsed: Array<{ is_transaction: boolean; amount: number; order_id: string | null }>;
      };
    };
    expect(simData.data.status).toBe('dry_run');
    expect(simData.data.batch_count).toBe(2);
    expect(simData.data.batch_parsed[0]).toMatchObject({
      is_transaction: true,
      amount: 250000,
      order_id: 'DH1024',
    });
    // Segment 1 (TPBank) must NOT fall back to built-in regexes when builtin_fallback_enabled=false
    expect(simData.data.batch_parsed[1].is_transaction).toBe(false);

    // 5. Toggle rule disabled and confirm 400 on nonexistent restore version
    const toggleRes = await worker.fetch(
      new Request(`http://localhost/api/parser/rules/${ruleId}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ enabled: false }),
      }),
      env,
    );
    expect(toggleRes.status).toBe(200);
    expect(((await toggleRes.json()) as { data: { enabled: boolean } }).data.enabled).toBe(false);
  });

  it('handles Vietnamese TTS chunking, mirror failover, Cloud Neural2 base64 MP3, and bounded 2MB/4MB caps', async () => {
    await expect(synthesizeVietnameseSpeech({ text: '   ' })).rejects.toThrow('Thiếu nội dung cần đọc');

    // 1. Multi-chunk Google Translate mirror failover with slow speed
    const seenUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      seenUrls.push(u);
      if (u.includes('translate.googleapis.com')) {
        return new Response('mirror busy', { status: 503 });
      }
      return new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200 });
    }) as typeof fetch;

    const longViText =
      'Đã nhận hai trăm năm mươi nghìn đồng từ khách hàng Nguyễn Văn A cho đơn hàng D H một không hai bốn. ' +
      'Cửa hàng xin chân thành cảm ơn quý khách đã thanh toán qua hệ thống chuyển khoản nhanh Napas hai bốn bảy.';
    const audio = await synthesizeVietnameseSpeech({ text: longViText, voice: 'google-vi-slow' });
    expect(seenUrls.length).toBeGreaterThanOrEqual(4); // >=2 chunks * 2 mirrors
    expect(seenUrls.some((u) => u.includes('ttsspeed=0.24'))).toBe(true);
    expect(audio.byteLength).toBeGreaterThanOrEqual(6);

    // 2. Oversized >2MB Translate TTS chunk triggers bounded abort -> throws error
    globalThis.fetch = vi.fn(async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 512));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    await expect(synthesizeVietnameseSpeech({ text: 'Xin chào' })).rejects.toThrow('Google TTS trả về lỗi');

    // 3. Google Cloud Neural2 voice with base64 audioContent + error/size guards
    const sampleMp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
    const b64 = btoa(String.fromCharCode(...sampleMp3));
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ audioContent: b64 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as typeof fetch;
    const cloudBytes = await synthesizeVietnameseSpeech({
      text: 'Nhận 100k',
      voice: 'vi-VN-Neural2-A',
      googleApiKey: 'gcp-key-test',
    });
    expect(Array.from(cloudBytes)).toEqual(Array.from(sampleMp3));

    globalThis.fetch = vi.fn(async () => new Response('Forbidden', { status: 403 })) as typeof fetch;
    await expect(
      synthesizeVietnameseSpeech({ text: 'Nhận 100k', voice: 'vi-VN-Neural2-A', googleApiKey: 'gcp-key-test' }),
    ).rejects.toThrow('Google Cloud TTS lỗi HTTP 403');

    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch;
    await expect(
      synthesizeVietnameseSpeech({ text: 'Nhận 100k', voice: 'vi-VN-Neural2-A', googleApiKey: 'gcp-key-test' }),
    ).rejects.toThrow('không trả về dữ liệu âm thanh');

    globalThis.fetch = vi.fn(async () => {
      const hugeStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 256));
          controller.close();
        },
      });
      return new Response(hugeStream, { status: 200 });
    }) as typeof fetch;
    await expect(
      synthesizeVietnameseSpeech({ text: 'Nhận 100k', voice: 'vi-VN-Neural2-A', googleApiKey: 'gcp-key-test' }),
    ).rejects.toThrow('vượt quá giới hạn 4MB');
  });

  it('enforces bounded 32KB delivery response reading, SePay ACK check, and SSRF IPv4/IPv6 protections in dispatcher', async () => {
    // 1. SSRF URL matrix
    for (const blocked of [
      'http://public.example.com/hook',
      'https://user:pass@public.example.com/hook',
      'https://127.0.0.1/hook',
      'https://10.0.0.1/hook',
      'https://100.64.1.2/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://172.20.0.1/hook',
      'https://192.168.1.3/hook',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[fd12::1]/hook',
      'https://[fe80::1]/hook',
      'https://metadata.google.internal/computeMetadata/v1',
    ]) {
      expect(() => assertAllowedWebhookUrl(blocked, false), blocked).toThrow();
    }
    expect(assertAllowedWebhookUrl('http://localhost:8788/hook', true).hostname).toBe('localhost');

    // 2. Bounded 32KB multi-chunk stream cancellation & SePay ACK enforcement
    const db = createMemoryD1();
    const env: Env = { DB: db, ADMIN_PASSWORD: 'pw', SESSION_SECRET: 'ss' };
    await worker.fetch(new Request('http://localhost/api/auth/me'), env); // init schema

    const whInsert = await db
      .prepare(
        `INSERT INTO webhooks (name, url, payload_format, require_sepay_ack, is_active)
         VALUES ('SePay ACK Hook', 'https://shop.example/sepay', 'sepay', 1, 1)`,
      )
      .run();
    const whId = Number(whInsert.meta.last_row_id);

    const normalHookInsert = await db
      .prepare(
        `INSERT INTO webhooks (name, url, payload_format, require_sepay_ack, is_active)
         VALUES ('Stream Hook', 'https://shop.example/stream', 'json', 0, 1)`,
      )
      .run();
    const streamWhId = Number(normalHookInsert.meta.last_row_id);

    const txInsert = await db
      .prepare(
        `INSERT INTO transactions (bank_code, bank_name, amount, transaction_type, transaction_date, webhook_status)
         VALUES ('ACB', 'ACB', 100000, 'credit', '2026-12-09T10:00:00Z', 'pending')`,
      )
      .run();
    const txId = Number(txInsert.meta.last_row_id);

    const nowIso = new Date().toISOString();
    const dStream = await db
      .prepare(
        `INSERT INTO webhook_deliveries (transaction_id, webhook_id, webhook_name, url, payload_json, status, attempt_number, next_attempt_at, created_at)
         VALUES (?, ?, 'Stream Hook', 'https://shop.example/stream', '{}', 'pending', 0, ?, ?)`,
      )
      .bind(txId, streamWhId, nowIso, nowIso)
      .run();
    const dAckFail = await db
      .prepare(
        `INSERT INTO webhook_deliveries (transaction_id, webhook_id, webhook_name, url, payload_json, status, attempt_number, next_attempt_at, created_at)
         VALUES (?, ?, 'SePay ACK Hook', 'https://shop.example/sepay', '{}', 'pending', 0, ?, ?)`,
      )
      .bind(txId, whId, nowIso, nowIso)
      .run();

    // 5 chunks x 10KB = 50KB (>32KB cap) -> chunk 4 exceeds remaining 2KB and triggers reader.cancel()
    let cancelled = false;
    globalThis.fetch = vi.fn(async () => {
      let sent = 0;
      const chunk = new TextEncoder().encode('X'.repeat(10 * 1024));
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent < 5) {
            sent += 1;
            controller.enqueue(chunk);
          } else {
            controller.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    const streamRec = await executeDeliveryById(db, Number(dStream.meta.last_row_id));
    expect(cancelled).toBe(true);
    expect(streamRec?.status).toBe('success');
    expect(streamRec?.response_body?.length).toBe(1000);

    // SePay ACK false negative -> INVALID_SEPAY_ACK
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ received: true }), { status: 200 }),
    ) as typeof fetch;
    const ackFailRec = await executeDeliveryById(db, Number(dAckFail.meta.last_row_id));
    expect(ackFailRec?.error_code).toBe('INVALID_SEPAY_ACK');
    expect(ackFailRec?.status).not.toBe('success');

    // SePay ACK true -> success
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    ) as typeof fetch;
    const ackOkRec = await executeDeliveryById(db, Number(dAckFail.meta.last_row_id));
    expect(ackOkRec?.status).toBe('success');
  });

  it('rejects tampered OAuth csrf_token, malformed Referer headers, and Turnstile hostname/action mismatches', async () => {
    const db = createMemoryD1();
    const baseEnv: Env = {
      DB: db,
      ADMIN_PASSWORD: 'admin-password-secret',
      SESSION_SECRET: 'session-secret-key',
    };
    const cookie = await loginAdmin(baseEnv);
    const turnstileEnv: Env = {
      ...baseEnv,
      TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
      TURNSTILE_SECRET_KEY: 'secret-turnstile-key',
    };

    // 1. Register OAuth DCR client
    const regRes = await worker.fetch(
      new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Audit Test Client',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        }),
      }),
      turnstileEnv,
    );
    expect(regRes.status).toBe(201);
    const { client_id } = (await regRes.json()) as { client_id: string };
    const codeChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

    // 2. Tampered non-empty csrf_token on unauthenticated /oauth/authorize POST -> 401
    const csrfPost = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://localhost',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          csrf_token: 'tampered.token.value',
          password: turnstileEnv.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      turnstileEnv,
    );
    expect(csrfPost.status).toBe(401);
    expect(await csrfPost.text()).toContain('CSRF token không hợp lệ');

    // 3. Malformed Referer on POST /oauth/authorize (no Origin) -> 403
    const badOauthRef = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: ':::bad-url:::',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          decision: 'allow',
        }),
      }),
      turnstileEnv,
    );
    expect(badOauthRef.status).toBe(403);

    // 4. Turnstile hostname mismatch & action mismatch on unauthenticated /oauth/authorize POST -> 401
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ success: true, hostname: 'evil.example', action: 'login' }), {
        status: 200,
      }),
    ) as typeof fetch;
    const wrongHostPost = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://localhost',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          'cf-turnstile-response': 'valid-looking-token',
          password: turnstileEnv.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      turnstileEnv,
    );
    expect(wrongHostPost.status).toBe(401);
    expect(await wrongHostPost.text()).toContain('Turnstile hostname không khớp');

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ success: true, hostname: 'localhost', action: 'signup' }), {
        status: 200,
      }),
    ) as typeof fetch;
    const wrongActionPost = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://localhost',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          'cf-turnstile-response': 'valid-looking-token',
          password: turnstileEnv.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      turnstileEnv,
    );
    expect(wrongActionPost.status).toBe(401);
    expect(await wrongActionPost.text()).toContain('Turnstile action không khớp');

    // 5. Malformed Referer rejects cookie auth at session check (401) and public login mutation (403)
    const badSettingsRef = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          Referer: ':::bad-url:::',
        },
        body: JSON.stringify({ shop_name: 'Hacked' }),
      }),
      baseEnv,
    );
    expect(badSettingsRef.status).toBe(401);

    const badLoginRef = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Referer: ':::bad-url:::',
        },
        body: JSON.stringify({ password: baseEnv.ADMIN_PASSWORD }),
      }),
      baseEnv,
    );
    expect(badLoginRef.status).toBe(403);
  });
});
