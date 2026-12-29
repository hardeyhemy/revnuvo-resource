// src/index.ts
// Revnuvo Resource Worker — migrated from custom quote/verify/settle over a
// Cloudflare service binding to revnuvo-gateway, to the official @x402/hono
// + xpay pattern (proven working on dns-intelligence and revnuvo-assess).
//
// Migration scope:
//   - Payment layer REPLACED with @x402/hono@2.17.0 + HTTPFacilitatorClient
//     pointed at https://facilitator.xpay.sh over plain HTTPS (no service
//     binding — xpay is an external third-party facilitator).
//   - All three priced endpoints PRESERVED with their current paths and
//     prices: /domain/verify ($0.001), /domain/dns ($0.002), /domain/assess ($0.005).
//   - Business logic (dnsLookup, extractRecords, validateDomain, assessDomain,
//     and the three route handlers) PRESERVED UNCHANGED — only the payment
//     middleware wrapping them was replaced.
//   - The c.env.FACILITATOR service binding is no longer used. The
//     `services` block in wrangler.jsonc is removed in this PR.
//
// Proven pattern source: revnuvo-assess/src/index.ts (migrated version, v4.0.0)
// with settled tx 0x0c263f26e0a289d38daa9fc064c8444a5e4e21e668404a01b3e830797a32b9a3
// on Basescan.

import { Hono } from "hono";
import { cors } from "hono/cors";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";

interface Env {
  PAY_TO: string;
  NETWORK: string;
  FACILITATOR_URL?: string;
  // Per-endpoint prices in dollar-prefixed string format (e.g. "$0.001").
  // Default to the current production prices if not set via wrangler vars.
  PRICE_VERIFY_USDC?: string;
  PRICE_DNS_USDC?: string;
  PRICE_ASSESS_USDC?: string;
}

let app: Hono | null = null;
let initializing: Promise<void> | null = null;

async function initializeApp(env: Env): Promise<void> {
  if (app) return;

  const newApp = new Hono();

  newApp.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "PAYMENT-SIGNATURE", "PAYMENT-REQUIRED"],
      exposeHeaders: ["PAYMENT-RESPONSE"],
    })
  );

  // ── x402 v2 + xpay facilitator setup (matches revnuvo-assess v4.0.0) ─────
  const PAYEE_ADDRESS = env.PAY_TO;
  const FACILITATOR_URL = env.FACILITATOR_URL || "https://facilitator.xpay.sh";

  // Per-endpoint prices — dollar-prefixed strings per @x402/hono convention.
  // Defaults match the current production prices in the pre-migration code
  // (/domain/verify = 1000 atomic = $0.001, etc.) so billing behavior is
  // preserved across the migration.
  const PRICE_VERIFY = env.PRICE_VERIFY_USDC || "$0.001";
  const PRICE_DNS = env.PRICE_DNS_USDC || "$0.002";
  const PRICE_ASSESS = env.PRICE_ASSESS_USDC || "$0.005";

  const networkMap: Record<string, `${string}:${string}`> = {
    base: "eip155:8453",
    "base-sepolia": "eip155:84532",
  };
  const NETWORK_ID: `${string}:${string}` = networkMap[env.NETWORK?.toLowerCase()] || "eip155:8453";

  const facilitatorClient = new HTTPFacilitatorClient({ url: FACILITATOR_URL, timeoutMs: 8000 });
  const resourceServer = new x402ResourceServer(facilitatorClient).register(
    NETWORK_ID,
    new ExactEvmScheme()
  );

  await (resourceServer as any).initialize();

  // Routes map — one entry per priced endpoint. The middleware handles the
  // 402 challenge, payment verification, and settlement automatically.
  // Business logic in the route handlers below runs only after a valid
  // payment has been settled.
  const routes = {
    "* /domain/verify": {
      accepts: {
        scheme: "exact" as const,
        price: PRICE_VERIFY,
        network: NETWORK_ID,
        payTo: PAYEE_ADDRESS,
        extra: { name: "USD Coin", version: "2" },
      },
      description: "Domain existence and basic DNS verification",
    },
    "* /domain/dns": {
      accepts: {
        scheme: "exact" as const,
        price: PRICE_DNS,
        network: NETWORK_ID,
        payTo: PAYEE_ADDRESS,
        extra: { name: "USD Coin", version: "2" },
      },
      description: "Full DNS record lookup (A, AAAA, MX, TXT, NS, CNAME)",
    },
    "* /domain/assess": {
      accepts: {
        scheme: "exact" as const,
        price: PRICE_ASSESS,
        network: NETWORK_ID,
        payTo: PAYEE_ADDRESS,
        extra: { name: "USD Coin", version: "2" },
      },
      description: "Domain trust and risk assessment with scoring",
    },
  };

  newApp.use(paymentMiddleware(routes, resourceServer));

  // ── DNS Engine (UNCHANGED from pre-migration code) ──────────────────────
  async function dnsLookup(domain: string, type: string): Promise<any> {
    try {
      const res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
        { headers: { Accept: "application/dns-json" } }
      );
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
    if (!domain || typeof domain !== "string") return false;
    return /^[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?(\.[a-z]{2,})+$/.test(
      domain.trim().toLowerCase()
    );
  }

  function assessDomain(dns: any) {
    const signals: Record<string, boolean> = {};
    const risk_flags: string[] = [];
    let trust = 0;
    let risk = 0;

    signals.domain_exists = dns.exists === true;
    if (signals.domain_exists) {
      trust += 25;
    } else {
      risk += 40;
      risk_flags.push("DOMAIN_NOT_FOUND");
    }

    signals.has_web_presence = dns.has_a === true;
    if (signals.has_web_presence) {
      trust += 15;
    } else {
      risk += 10;
      risk_flags.push("NO_WEB_PRESENCE");
    }

    signals.has_email = dns.has_mx === true;
    if (signals.has_email) {
      trust += 15;
    } else {
      risk += 10;
      risk_flags.push("NO_EMAIL_RECORDS");
    }

    signals.dnssec_enabled = dns.dnssec === true;
    if (signals.dnssec_enabled) {
      trust += 20;
    } else {
      risk += 5;
      risk_flags.push("NO_DNSSEC");
    }

    signals.has_nameservers = (dns.ns ?? []).length > 0;
    if (signals.has_nameservers) {
      trust += 10;
    } else {
      risk += 15;
      risk_flags.push("NO_NAMESERVERS");
    }

    const spf = (dns.txt ?? []).some((t: string) => t.toLowerCase().includes("v=spf1"));
    signals.has_spf = spf;
    if (spf) {
      trust += 10;
    } else {
      risk += 5;
      risk_flags.push("NO_SPF_RECORD");
    }

    const dmarc = (dns.dmarc_txt ?? []).some((t: string) =>
      t.toLowerCase().includes("v=dmarc1")
    );
    signals.has_dmarc = dmarc;
    if (dmarc) {
      trust += 10;
    } else {
      risk += 5;
      risk_flags.push("NO_DMARC_RECORD");
    }

    signals.has_redundancy = (dns.a ?? []).length > 1;
    if (signals.has_redundancy) trust += 5;

    const trust_score = Math.min(100, Math.round((trust / 110) * 100));
    const risk_score = Math.min(100, Math.round((risk / 90) * 100));

    const grade =
      trust_score >= 85
        ? "A"
        : trust_score >= 70
        ? "B"
        : trust_score >= 55
        ? "C"
        : trust_score >= 40
        ? "D"
        : "F";
    const recommendation =
      trust_score >= 70 && risk_score <= 30
        ? "TRUSTED"
        : trust_score >= 40 && risk_score <= 60
        ? "REVIEW"
        : "RISKY";

    return { trust_score, risk_score, grade, signals, risk_flags, recommendation };
  }

  // ── Unpriced utility routes (UNCHANGED) ─────────────────────────────────
  newApp.get("/robots.txt", (c) => c.text("User-agent: *\nAllow: /\n"));
  // Serve a real favicon (SVG) so x402scan can display an icon.
  // Returns 200 with image/svg+xml content type.
  newApp.get("/favicon.ico", (c) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="#0B1426"/><text x="50" y="68" font-size="52" font-weight="bold" text-anchor="middle" fill="#06B6D4" font-family="sans-serif">R</text></svg>`;
    return new Response(svg, {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" },
    });
  });
  // Public x402 resource discovery manifest (resource-server role).
  newApp.get("/.well-known/x402", (c) => {
    return c.json({
      x402Version: 2,
      kind: "resource-server",
      name: "Revnuvo Resource API",
      description: "Pay-per-request domain verification, DNS intelligence, and domain trust assessment. USDC on Base.",
      resources: [
        {
          url: "https://revnuvo-resource.revnuvo.workers.dev/domain/verify",
          method: "POST",
          description: "Verify domain existence and basic DNS records. JSON input: { domain }. Price: 0.001 USD in USDC on Base (eip155:8453)."
        },
        {
          url: "https://revnuvo-resource.revnuvo.workers.dev/domain/dns",
          method: "POST",
          description: "Retrieve A, AAAA, MX, TXT, NS, and CNAME records. JSON input: { domain }. Price: 0.002 USD in USDC on Base (eip155:8453)."
        },
        {
          url: "https://revnuvo-resource.revnuvo.workers.dev/domain/assess",
          method: "POST",
          description: "Assess domain trust and security posture with trust/risk scores and signals. JSON input: { domain }. Price: 0.005 USD in USDC on Base (eip155:8453)."
        }
      ],
      attestation: { type: "none" },
      docs: "https://developers.revnuvo.site",
      contact: "hello@revnuvo.site",
      updated: "2026-12-29T00:00:00Z"
    }, 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "Access-Control-Allow-Origin": "*"
    });
  });
  newApp.get("/health", (c) => c.json({ status: "ok" }));

  newApp.get("/", (c) => {
    return c.json({
      status: "ok",
      service: "revnuvo-resource",
      version: "2.0.0",
      pricing: {
        domain_verify: `${PRICE_VERIFY} USDC`,
        domain_dns: `${PRICE_DNS} USDC`,
        domain_assess: `${PRICE_ASSESS} USDC`,
        network: "Base",
      },
      facilitator: FACILITATOR_URL,
      discovery: `${new URL(c.req.url).origin}/openapi.json`,
    });
  });

  newApp.get("/openapi.json", (c) => {
    const baseUrl = new URL(c.req.url).origin;
    return c.json({
      openapi: "3.1.0",
      info: {
        title: "Revnuvo Resource API",
        description:
          "Domain verification, DNS lookup, and trust assessment for AI agents and developers. x402 USDC payments on Base.",
        version: "2.2.0",
        "x-guidance": "Use POST /domain/verify to check if a domain exists and has basic DNS records. Use POST /domain/dns for full DNS record lookup (A, AAAA, MX, TXT, NS, CNAME). Use POST /domain/assess for a trust and risk assessment with a letter grade. All endpoints require x402 payment. For POST, send JSON body {\"domain\": \"example.com\"}. For GET, add ?domain=example.com as a query parameter. Handle the 402 challenge using the @revnuvo/x402 SDK or any x402-compatible client.",
        contact: {
          email: "hello@revnuvo.site",
        },
      },
      servers: [{ url: baseUrl }],
      paths: {
        "/domain/verify": {
          post: {
            operationId: "verifyDomain",
            summary: "Verify a domain's existence and basic DNS records",
            security: [{ x402: [] }],
            "x-payment-info": {
              price: { mode: "fixed", currency: "USD", amount: "0.001000" },
              protocols: [{ x402: {} }],
            },
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["domain"],
                    properties: {
                      domain: { type: "string", examples: ["example.com"] },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "Domain verification result",
                headers: { "PAYMENT-RESPONSE": { schema: { type: "string" } } },
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        domain: { type: "string" },
                        exists: { type: "boolean" },
                        has_a: { type: "boolean" },
                        has_mx: { type: "boolean" },
                        dnssec: { type: "boolean" },
                        checked_at: { type: "string", format: "date-time" },
                      },
                    },
                  },
                },
              },
              "402": {
                description: "Payment required",
                headers: {
                  "WWW-Authenticate": { schema: { type: "string", enum: ["x402"] } },
                },
              },
              "400": { description: "Invalid or missing domain" },
            },
          },
        },
        "/domain/dns": {
          post: {
            operationId: "dnsLookup",
            summary: "Full DNS record lookup (A, AAAA, MX, TXT, NS, CNAME)",
            security: [{ x402: [] }],
            "x-payment-info": {
              price: { mode: "fixed", currency: "USD", amount: "0.002000" },
              protocols: [{ x402: {} }],
            },
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["domain"],
                    properties: {
                      domain: { type: "string", examples: ["example.com"] },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "DNS records",
                headers: { "PAYMENT-RESPONSE": { schema: { type: "string" } } },
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        domain: { type: "string" },
                        a: { type: "array", items: { type: "string" } },
                        aaaa: { type: "array", items: { type: "string" } },
                        mx: { type: "array", items: { type: "string" } },
                        txt: { type: "array", items: { type: "string" } },
                        ns: { type: "array", items: { type: "string" } },
                        cname: { type: "array", items: { type: "string" } },
                        resolved_at: { type: "string", format: "date-time" },
                      },
                    },
                  },
                },
              },
              "402": { description: "Payment required" },
              "400": { description: "Invalid or missing domain" },
            },
          },
        },
        "/domain/assess": {
          post: {
            operationId: "assessDomain",
            summary: "Assess a domain's trust and security posture",
            security: [{ x402: [] }],
            "x-payment-info": {
              price: { mode: "fixed", currency: "USD", amount: "0.005000" },
              protocols: [{ x402: {} }],
            },
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["domain"],
                    properties: {
                      domain: { type: "string", examples: ["example.com"] },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "Domain assessment result",
                headers: { "PAYMENT-RESPONSE": { schema: { type: "string" } } },
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        domain: { type: "string" },
                        trust_score: { type: "integer", minimum: 0, maximum: 100 },
                        risk_score: { type: "integer", minimum: 0, maximum: 100 },
                        grade: { type: "string", enum: ["A", "B", "C", "D", "F"] },
                        recommendation: { type: "string", enum: ["TRUSTED", "REVIEW", "RISKY"] },
                        risk_flags: { type: "array", items: { type: "string" } },
                        signals: { type: "object" },
                        assessed_at: { type: "string", format: "date-time" },
                      },
                    },
                  },
                },
              },
              "402": { description: "Payment required" },
              "400": { description: "Invalid or missing domain" },
            },
          },
        },
      },
      components: {
        securitySchemes: {
          x402: {
            type: "apiKey",
            in: "header",
            name: "PAYMENT-SIGNATURE",
            description: "x402 v2 payment signature header",
          },
        },
      },
    });
  });

  // ── Priced business-logic routes (UNCHANGED logic, payment handled by middleware) ──
  newApp.all("/domain/verify", async (c) => {
    let domain: string;
    if (c.req.method === "GET") {
      domain = c.req.query("domain") || "";
    } else {
      let body: any;
      try { body = await c.req.json(); } catch {
        return c.json({ error: "Invalid or missing JSON body" }, 400);
      }
      domain = typeof body.domain === "string" ? body.domain : "";
    }
    domain = domain.trim().toLowerCase();
    if (!validateDomain(domain)) return c.json({ error: "Invalid or missing domain. For POST, send JSON body {\"domain\": \"example.com\"}. For GET, add ?domain=example.com query parameter." }, 400);

    const [a, mx] = await Promise.all([dnsLookup(domain, "A"), dnsLookup(domain, "MX")]);
    return c.json({
      domain,
      exists: a?.Status === 0,
      has_a: extractRecords(a).length > 0,
      has_mx: extractRecords(mx).length > 0,
      dnssec: Boolean(a?.AD),
      checked_at: new Date().toISOString(),
    });
  });

  newApp.all("/domain/dns", async (c) => {
    let domain: string;
    if (c.req.method === "GET") {
      domain = c.req.query("domain") || "";
    } else {
      let body: any;
      try { body = await c.req.json(); } catch {
        return c.json({ error: "Invalid or missing JSON body" }, 400);
      }
      domain = typeof body.domain === "string" ? body.domain : "";
    }
    domain = domain.trim().toLowerCase();
    if (!validateDomain(domain)) return c.json({ error: "Invalid or missing domain. For POST, send JSON body {\"domain\": \"example.com\"}. For GET, add ?domain=example.com query parameter." }, 400);

    const [a, aaaa, mx, txt, ns, cname] = await Promise.all([
      dnsLookup(domain, "A"),
      dnsLookup(domain, "AAAA"),
      dnsLookup(domain, "MX"),
      dnsLookup(domain, "TXT"),
      dnsLookup(domain, "NS"),
      dnsLookup(domain, "CNAME"),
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

  newApp.all("/domain/assess", async (c) => {
    let domain: string;
    if (c.req.method === "GET") {
      domain = c.req.query("domain") || "";
    } else {
      let body: any;
      try { body = await c.req.json(); } catch {
        return c.json({ error: "Invalid or missing JSON body" }, 400);
      }
      domain = typeof body.domain === "string" ? body.domain : "";
    }
    domain = domain.trim().toLowerCase();
    if (!validateDomain(domain)) return c.json({ error: "Invalid or missing domain. For POST, send JSON body {\"domain\": \"example.com\"}. For GET, add ?domain=example.com query parameter." }, 400);

    const [a, mx, txt, ns, aaaa, dmarcTxt] = await Promise.all([
      dnsLookup(domain, "A"),
      dnsLookup(domain, "MX"),
      dnsLookup(domain, "TXT"),
      dnsLookup(domain, "NS"),
      dnsLookup(domain, "AAAA"),
      dnsLookup(`_dmarc.${domain}`, "TXT"),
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
    return c.json({
      domain,
      trust_score,
      risk_score,
      grade,
      recommendation,
      risk_flags,
      signals,
      assessed_at: new Date().toISOString(),
    });
  });

  app = newApp;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Keep public discovery and health checks independent of facilitator uptime.
    // Paid routes still pass through the initialized x402 payment middleware.
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      const facilitatorUrl = env.FACILITATOR_URL || "https://facilitator.xpay.sh";
      try {
        const signal = AbortSignal.timeout(5000);
        const [healthResponse, supportedResponse] = await Promise.all([
          fetch(new URL("/health", facilitatorUrl), { signal }),
          fetch(new URL("/supported", facilitatorUrl), { signal })
        ]);
        let supported: any = null;
        try { supported = await supportedResponse.json(); } catch {}
        const networks = Array.isArray(supported?.supportedNetworks)
          ? supported.supportedNetworks.map((item: any) => item?.networkId)
          : [];
        const baseReady = healthResponse.ok && supportedResponse.ok &&
          (networks.includes("eip155:8453") || networks.includes("base"));
        return Response.json({
          status: baseReady ? "ok" : "degraded",
          service: "revnuvo-resource",
          payment: baseReady ? "available" : "temporarily_unavailable",
          facilitator: "xpay",
          facilitatorHealth: healthResponse.status,
          facilitatorSupported: supportedResponse.status,
          network: "eip155:8453"
        }, {
          status: baseReady ? 200 : 503,
          headers: { "Cache-Control": "no-store", "Retry-After": "30" }
        });
      } catch (error: any) {
        return Response.json({
          status: "degraded",
          service: "revnuvo-resource",
          payment: "temporarily_unavailable",
          facilitator: "xpay",
          error: error?.name === "TimeoutError" ? "facilitator_timeout" : "facilitator_unreachable",
          network: "eip155:8453"
        }, {
          status: 503,
          headers: { "Cache-Control": "no-store", "Retry-After": "30" }
        });
      }
    }
    if (request.method === "GET" && url.pathname === "/") {
      return Response.json({
        service: "revnuvo-resource",
        status: "online",
        payment: "x402",
        facilitator: env.FACILITATOR_URL || "https://facilitator.xpay.sh",
        network: "eip155:8453",
        discovery: "https://resource.revnuvo.site/.well-known/x402"
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (request.method === "GET" && url.pathname === "/.well-known/x402") {
      return Response.json({
        x402Version: 2,
        kind: "resource-server",
        name: "Revnuvo Resource API",
        description: "Pay-per-request domain verification, DNS intelligence, and domain trust assessment. USDC on Base.",
        resources: [
          { url: "https://resource.revnuvo.site/domain/verify", method: "POST", description: "Domain existence and basic DNS verification. JSON input: { domain }. Price: 0.001 USD in USDC on Base (eip155:8453)." },
          { url: "https://resource.revnuvo.site/domain/dns", method: "POST", description: "Full DNS record lookup. JSON input: { domain }. Price: 0.002 USD in USDC on Base (eip155:8453)." },
          { url: "https://resource.revnuvo.site/domain/assess", method: "POST", description: "Domain trust and risk assessment. JSON input: { domain }. Price: 0.005 USD in USDC on Base (eip155:8453)." }
        ],
        attestation: { type: "none" },
        docs: "https://developers.revnuvo.site",
        contact: "hello@revnuvo.site",
        updated: new Date().toISOString()
      }, { headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" } });
    }
    if (!app && !initializing) {
      initializing = initializeApp(env);
    }
    try {
      await initializing;
      if (!app) throw new Error("App initialization failed unexpectedly.");
      return app.fetch(request, env, ctx);
    } catch (error: any) {
      app = null;
      initializing = null;
      console.error("INITIALIZATION ERROR", error, error?.stack);
      const message = String(error?.message || error);
      const facilitatorUnavailable =
        /getSupported failed|no supported payment kinds|facilitator.*(503|unavailable|timeout)/i.test(message);
      return new Response(
        JSON.stringify({
          error: facilitatorUnavailable ? "Payment facilitator is temporarily unavailable." : "Resource API initialization failed.",
          code: facilitatorUnavailable ? "FACILITATOR_UNAVAILABLE" : "RESOURCE_INITIALIZATION_FAILED",
          retryable: true
        }),
        {
          status: facilitatorUnavailable ? 503 : 500,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            ...(facilitatorUnavailable ? { "Retry-After": "30" } : {})
          }
        }
      );
    }
  },
};
