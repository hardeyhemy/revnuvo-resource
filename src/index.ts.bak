// src/index.ts
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { Context, MiddlewareHandler } from 'hono';

interface Env {
  PAY_TO: string;
  NETWORK: string;
  FACILITATOR: Fetcher; // service binding to the facilitator Worker, configured in wrangler.jsonc
}

// ── Types ───────────────────────────────────────────────────────────────────
interface ResourceConfig {
  amount: string; // atomic units (e.g., 1000 = 0.001 USDC at 6 decimals... confirm against your asset's decimals)
  description: string;
}

interface SignedQuote {
  quoteId: string;
  resource: string;
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  maxAmountRequired: string;
  issuedAt: number;
  expiresAt: number;
  sig: string;
}

interface FacilitatorQuoteResponse {
  x402Version: number;
  scheme: string;
  network: string;
  payTo: string;
  maxAmountRequired: string;
  asset: string;
  resource: string;
  description: string;
  maxTimeoutSeconds: number;
  quote: SignedQuote;
}

interface FacilitatorVerifyResponse {
  valid: boolean;
  receipt?: string;
  network?: string;
  payee?: string;
  amount?: string;
  asset?: string;
  resource?: string;
  error?: string;
}

// ── Configuration ───────────────────────────────────────────────────────────
const EXPECTED_NETWORK = 'eip155:8453';
const EXPECTED_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'; // USDC on Base

const PROTECTED_RESOURCES: Record<string, ResourceConfig> = {
  '/domain/verify': { amount: '1000', description: 'Domain verification' }, // $0.001
  '/domain/dns': { amount: '2000', description: 'DNS lookup' }, // $0.002
  '/domain/assess': { amount: '5000', description: 'Domain trust' }, // $0.005
};

let app: Hono<{ Bindings: Env }> | null = null;
let initializing: Promise<void> | null = null;

// ── Custom x402 Payment Middleware (quote-bound, atomically-reserved) ───────
// All calls to the facilitator go through c.env.FACILITATOR, a Cloudflare
// service binding configured in wrangler.jsonc -- not a public URL. This
// routes the request directly between the two Workers inside Cloudflare's
// network (no DNS lookup, no public TLS hop), and only works if the
// binding name here ("FACILITATOR") matches the binding name in
// wrangler.jsonc exactly.
export const x402PaymentMiddleware = (payTo: string): MiddlewareHandler<{ Bindings: Env }> => {
  return async (c: Context<{ Bindings: Env }>, next: () => Promise<void>): Promise<Response | void> => {
    const method = c.req.method;
    const path = c.req.path;

    const config = PROTECTED_RESOURCES[path];
    if (method !== 'POST' || !config) {
      return next();
    }

    const paymentSignature = c.req.header('PAYMENT-SIGNATURE');
    const quoteHeader = c.req.header('PAYMENT-QUOTE'); // client echoes back the quote it received

    // 1. Quote phase (no signature yet) -- issue a fresh, signed, resource-bound quote
    if (!paymentSignature) {
      const quotePayload = {
        method,
        path,
        network: EXPECTED_NETWORK,
        asset: EXPECTED_ASSET,
        payTo,
        maxAmountRequired: config.amount,
        description: config.description,
      };

      // TEMP DEBUG -- remove once the quote-field issue is resolved
      console.log('QUOTE PAYLOAD BEING SENT:', JSON.stringify(quotePayload));

      try {
        const quoteRes = await c.env.FACILITATOR.fetch('https://facilitator/quote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(quotePayload),
        });

        if (!quoteRes.ok) {
          const errText = await quoteRes.text();
          console.error(`QUOTE ERROR [${quoteRes.status}]:`, errText);
          return c.json({ error: 'Facilitator quote failed', details: errText }, 502);
        }

        const quoteResponse: FacilitatorQuoteResponse = await quoteRes.json();
        c.header('WWW-Authenticate', 'x402');
        return c.json(quoteResponse, 402);
      } catch (err) {
        console.error('QUOTE FETCH EXCEPTION:', err);
        return c.json({ error: 'Facilitator unreachable' }, 503);
      }
    }

    // 2. Payment present -- the client must also echo back the quote it was
    // issued. Without this, /verify has nothing to bind the payment to.
    if (!quoteHeader) {
      return c.json({ error: 'Missing PAYMENT-QUOTE header; request a quote first' }, 400);
    }

    let quote: SignedQuote;
    try {
      quote = JSON.parse(quoteHeader);
    } catch {
      return c.json({ error: 'Malformed PAYMENT-QUOTE header' }, 400);
    }

    // 3. Verify phase -- atomically reserves the nonce inside the facilitator
    // if (and only if) everything checks out. No separate consuming step
    // happens later; /settle only finalizes what /verify already reserved.
    let verifyResult: FacilitatorVerifyResponse | null = null;
    try {
      const verifyRes = await c.env.FACILITATOR.fetch('https://facilitator/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payment: paymentSignature, quote }),
      });

      verifyResult = await verifyRes.json().catch(() => null) as FacilitatorVerifyResponse | null;

      if (!verifyRes.ok || !verifyResult) {
        console.error(`VERIFY ERROR [${verifyRes.status}]:`, JSON.stringify(verifyResult));
        c.header('WWW-Authenticate', 'x402');
        return c.json({ error: 'Payment verification failed', details: verifyResult?.error }, 402);
      }
    } catch (err) {
      console.error('VERIFY FETCH EXCEPTION:', err);
      return c.json({ error: 'Facilitator unreachable' }, 503);
    }

    // 4. Strict receipt validation against what THIS route expects, not just
    // whatever the facilitator happened to say was valid.
    if (
      verifyResult.valid === true &&
      verifyResult.receipt &&
      verifyResult.network === EXPECTED_NETWORK &&
      verifyResult.payee?.toLowerCase() === payTo.toLowerCase() &&
      verifyResult.resource === path &&
      BigInt(verifyResult.amount ?? '0') >= BigInt(config.amount)
    ) {
      await next();

      // 5. Settle (finalize) phase. Nonce was already reserved during verify,
      // so a settlement failure here means "finalization/on-chain step
      // failed," not "replay went unchecked" -- those are now decoupled.
      if (c.res.status < 500) {
        const settlementPromise = c.env.FACILITATOR.fetch('https://facilitator/settle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ receipt: verifyResult.receipt, resource: path }),
        }).then(async (res) => {
          if (!res.ok) {
            const details = await res.text().catch(() => '');
            console.error(`SETTLE FAILED [${res.status}] receipt=${verifyResult!.receipt}:`, details);
            // TODO: push to a dead-letter queue / retry mechanism once
            // settlement infra (relayer, RPC) is decided. Logged for now so
            // failures are at least visible rather than silent.
          }
        }).catch((err) => {
          console.error(`SETTLE FETCH EXCEPTION receipt=${verifyResult!.receipt}:`, err);
        });
        c.executionCtx.waitUntil(settlementPromise);
      }

      c.res.headers.set('PAYMENT-RESPONSE', verifyResult.receipt);
      return;
    }

    console.error('VERIFICATION REJECTED:', JSON.stringify(verifyResult));
    c.header('WWW-Authenticate', 'x402');
    return c.json({ error: 'Invalid or insufficient payment' }, 402);
  };
};

async function initializeApp(env: Env): Promise<void> {
  if (app) return;

  const newApp = new Hono<{ Bindings: Env }>();

  newApp.onError((err, c) => {
    console.error('UNHANDLED ROUTE ERROR:', err);
    return c.json({ error: 'Internal error' }, 500);
  });

  newApp.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'PAYMENT-SIGNATURE', 'PAYMENT-QUOTE', 'PAYMENT-REQUIRED'],
      exposeHeaders: ['PAYMENT-RESPONSE'],
    })
  );

  newApp.use('*', x402PaymentMiddleware(env.PAY_TO));

  // ── DNS Engine ──────────────────────────────────────────────────────────
  async function dnsLookup(domain: string, type: string): Promise<any> {
    try {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`, {
        headers: { Accept: 'application/dns-json' },
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  function extractRecords(payload: any): string[] {
    if (!payload?.Answer || !Array.isArray(payload.Answer)) return [];
    return payload.Answer.map((r: any) => r.data);
  }

  function validateDomain(domain: string): boolean {
    if (!domain || typeof domain !== 'string') return false;
    return /^[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?(\.[a-z]{2,})+$/.test(domain.trim().toLowerCase());
  }

  function assessDomain(dns: any) {
    const signals: Record<string, boolean> = {};
    const risk_flags: string[] = [];
    let trust = 0;
    let risk = 0;

    signals.domain_exists = dns.exists === true;
    if (signals.domain_exists) trust += 25; else { risk += 40; risk_flags.push('DOMAIN_NOT_FOUND'); }

    signals.has_web_presence = dns.has_a === true;
    if (signals.has_web_presence) trust += 15; else { risk += 10; risk_flags.push('NO_WEB_PRESENCE'); }

    signals.has_email = dns.has_mx === true;
    if (signals.has_email) trust += 15; else { risk += 10; risk_flags.push('NO_EMAIL_RECORDS'); }

    signals.dnssec_enabled = dns.dnssec === true;
    if (signals.dnssec_enabled) trust += 20; else { risk += 5; risk_flags.push('NO_DNSSEC'); }

    signals.has_nameservers = (dns.ns ?? []).length > 0;
    if (signals.has_nameservers) trust += 10; else { risk += 15; risk_flags.push('NO_NAMESERVERS'); }

    const spf = (dns.txt ?? []).some((t: string) => t.toLowerCase().includes('v=spf1'));
    signals.has_spf = spf;
    if (spf) trust += 10; else { risk += 5; risk_flags.push('NO_SPF_RECORD'); }

    const dmarc = (dns.dmarc_txt ?? []).some((t: string) => t.toLowerCase().includes('v=dmarc1'));
    signals.has_dmarc = dmarc;
    if (dmarc) trust += 10; else { risk += 5; risk_flags.push('NO_DMARC_RECORD'); }

    signals.has_redundancy = (dns.a ?? []).length > 1;
    if (signals.has_redundancy) trust += 5;

    const trust_score = Math.min(100, Math.round((trust / 110) * 100));
    const risk_score = Math.min(100, Math.round((risk / 90) * 100));
    const grade = trust_score >= 85 ? 'A' : trust_score >= 70 ? 'B' : trust_score >= 55 ? 'C' : trust_score >= 40 ? 'D' : 'F';
    const recommendation =
      trust_score >= 70 && risk_score <= 30 ? 'TRUSTED' : trust_score >= 40 && risk_score <= 60 ? 'REVIEW' : 'RISKY';

    return { trust_score, risk_score, grade, signals, risk_flags, recommendation };
  }

  newApp.get('/robots.txt', (c) => c.text('User-agent: *\nAllow: /\n'));
  newApp.get('/favicon.ico', (c) => c.body(null, 204));
  newApp.get('/health', (c) => c.json({ status: 'ok' }));

  newApp.post('/domain/verify', async (c) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid or missing JSON body' }, 400);
    }
    const domain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : '';
    if (!validateDomain(domain)) return c.json({ error: 'Invalid domain format' }, 400);

    const [a, mx] = await Promise.all([dnsLookup(domain, 'A'), dnsLookup(domain, 'MX')]);
    return c.json({
      domain,
      exists: a?.Status === 0,
      has_a: extractRecords(a).length > 0,
      has_mx: extractRecords(mx).length > 0,
      dnssec: Boolean(a?.AD),
      checked_at: new Date().toISOString(),
    });
  });

  newApp.post('/domain/dns', async (c) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid or missing JSON body' }, 400);
    }
    const domain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : '';
    if (!validateDomain(domain)) return c.json({ error: 'Invalid domain format' }, 400);

    const [a, aaaa, mx, txt, ns, cname] = await Promise.all([
      dnsLookup(domain, 'A'),
      dnsLookup(domain, 'AAAA'),
      dnsLookup(domain, 'MX'),
      dnsLookup(domain, 'TXT'),
      dnsLookup(domain, 'NS'),
      dnsLookup(domain, 'CNAME'),
    ]);
    return c.json({
      domain,
      a: extractRecords(a),
      aaaa: extractRecords(aaaa),
      mx: extractRecords(mx),
      txt: extractRecords(txt),
      ns: extractRecords(ns),
      cname: extractRecords(cname),
      resolved_at: new Date().toISOString(),
    });
  });

  newApp.post('/domain/assess', async (c) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid or missing JSON body' }, 400);
    }
    const domain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : '';
    if (!validateDomain(domain)) return c.json({ error: 'Invalid domain format' }, 400);

    const [a, mx, txt, ns, aaaa, dmarcTxt] = await Promise.all([
      dnsLookup(domain, 'A'),
      dnsLookup(domain, 'MX'),
      dnsLookup(domain, 'TXT'),
      dnsLookup(domain, 'NS'),
      dnsLookup(domain, 'AAAA'),
      dnsLookup(`_dmarc.${domain}`, 'TXT'),
    ]);
    const dns = {
      exists: a?.Status === 0,
      has_a: extractRecords(a).length > 0,
      has_mx: extractRecords(mx).length > 0,
      dnssec: Boolean(a?.AD),
      a: extractRecords(a),
      aaaa: extractRecords(aaaa),
      mx: extractRecords(mx),
      txt: extractRecords(txt),
      ns: extractRecords(ns),
      dmarc_txt: extractRecords(dmarcTxt),
    };
    const { trust_score, risk_score, grade, signals, risk_flags, recommendation } = assessDomain(dns);
    return c.json({ domain, trust_score, risk_score, grade, recommendation, risk_flags, signals, assessed_at: new Date().toISOString() });
  });

  app = newApp;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!app && !initializing) {
      initializing = initializeApp(env);
    }

    try {
      await initializing;
      if (!app) throw new Error('App initialization failed unexpectedly.');
      return app.fetch(request, env, ctx);
    } catch (error: any) {
      app = null;
      initializing = null;
      console.error('INITIALIZATION ERROR', error, error?.stack);
      return new Response(
        JSON.stringify({ error: String(error?.message || error) }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }
  },
};
