# revnuvo-resource

> Domain verification, DNS record lookup, and risk assessment API — monetized per request with x402 v2 on Base USDC.

`hardeyhemy/revnuvo-resource` is a Cloudflare Workers service that exposes three paid endpoints covering the full Revnuvo domain-intelligence surface: deliverability verification, raw DNS inspection, and a composite risk assessment. Every call is gated by **x402 v2** — clients pay in USDC on Base with a single signed header, no API keys, no subscriptions, no rate limits, no accounts.

[![x402 v2 Powered](https://img.shields.io/badge/x402%20v2-Powered-06B6D4?style=flat-square&logo=cloudflare&logoColor=white)](https://x402scan.com)
[![Base Network](https://img.shields.io/badge/Network-Base%20%28eip155%3A8453%29-0052FF?style=flat-square&logo=base&logoColor=white)](https://base.org)
[![USDC Payments](https://img.shields.io/badge/Payments-USDC-2775CA?style=flat-square&logo=usdc&logoColor=white)](https://www.circle.com/en/usdc)

---

## Quick Start

```bash
# 1) Send the request once — the server responds with HTTP 402 and the x402 payment requirements.
curl -i -X POST https://revnuvo-resource.revnuvo.workers.dev/domain/verify \
  -H "Content-Type: application/json" \
  -d '{"domain":"example.com"}'

# HTTP/1.1 402 Payment Required
# WWW-Authenticate: x402 requirements=...
# Content-Type: application/json
#
# {
#   "x402Version": 2,
#   "error": "payment_required",
#   "accepts": [{
#     "scheme": "exact",
#     "network": "base",
#     "asset":   "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
#     "amount":  "0.001",
#     "payTo":   "0x2aaD494F3f2f3f30E464cB84442924d764f19CE7"
#   }]
# }

# 2) Sign the payment and retry with the X-PAYMENT header.
curl -X POST https://revnuvo-resource.revnuvo.workers.dev/domain/verify \
  -H "Content-Type: application/json" \
  -H "X-PAYMENT: <base64-encoded-signed-payment>" \
  -d '{"domain":"example.com"}'

# HTTP/1.1 200 OK
# Content-Type: application/json
# X-PAYMENT-RESPONSE: <base64-encoded-settlement-receipt>
#
# { "domain": "example.com", "verified": true, "mx": [...], ... }
```

The `X-PAYMENT` value is an EIP-3009-style signed authorization that the x402 facilitator settles on Base. No API key, no signup, no rate limit — every call is paid at the wall.

---

## Endpoints

| Path | Method | Price | Description |
|------|--------|-------|-------------|
| `/domain/verify` | `POST` | **$0.001** | Verify a domain's deliverability — MX/SPF/DKIM/DMARC presence, mail-exchange reachability, and a basic spoofing-risk flag. |
| `/domain/dns` | `POST` | **$0.002** | Return the full resolved DNS record set (A, AAAA, MX, TXT, NS, SOA, CAA) for the supplied domain, with TTLs. |
| `/domain/assess` | `POST` | **$0.005** | Composite risk assessment combining verify + dns intelligence with reputation signals — returns a 0–100 risk score plus breakdown. |

All endpoints accept a JSON body `{"domain": "example.com"}` and return a JSON envelope. See the **OpenAPI Discovery** section below for the exact schema.

---

## Payment

`revnuvo-resource` is monetized with **x402 v2**, the HTTP-native payment protocol. There is no billing portal, no API key, and no metering database. The flow is:

1. **Challenge.** The server returns `HTTP 402` with a `WWW-Authenticate: x402` header describing the exact payment requirements (asset = Base-native USDC, scheme = `exact`, recipient = `payTo`).
2. **Sign.** The client signs a payment authorization with their EOA private key — usually automatically via the `@revnuvo/x402` SDK.
3. **Settle.** The client retries the request with the `X-PAYMENT` header. The server forwards the payment to the [xpay facilitator](https://facilitator.xpay.sh), which verifies and settles the transfer on-chain, then releases the response.

**Network:** Base (chain ID `8453`, EIP-155 `eip155:8453`)
**Asset:** USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`)
**Recipient (`payTo`):** `0x2aaD494F3f2f3f30E464cB84442924d764f19CE7`
**Facilitator:** [`https://facilitator.xpay.sh`](https://facilitator.xpay.sh)

### Proven settlement transactions

Each endpoint below has a verified, on-chain settlement transaction on Base. Inspect them directly on Basescan:

| Endpoint | Settled transaction |
|----------|---------------------|
| `/domain/verify` | [`0x450cb5d2b40473180e1e3c19a74839ca0b1bef3bd1b02e7e34103f20c20f3a87`](https://basescan.org/tx/0x450cb5d2b40473180e1e3c19a74839ca0b1bef3bd1b02e7e34103f20c20f3a87) |
| `/domain/dns` | [`0x10ec8feac785197a2844ba0ff4c2bc72655558ff1405992c0349516e76075a86`](https://basescan.org/tx/0x10ec8feac785197a2844ba0ff4c2bc72655558ff1405992c0349516e76075a86) |
| `/domain/assess` | [`0x410ab11bd7b7fbdb6795792f87a34fe5c57cc2261c3c4ea8849fd2e51c193154`](https://basescan.org/tx/0x410ab11bd7b7fbdb6795792f87a34fe5c57cc2261c3c4ea8849fd2e51c193154) |

---

## Code Examples

### TypeScript (`@revnuvo/x402`)

```typescript
import { wrapFetchWithPayment } from "@revnuvo/x402/fetch";

// Private key for the EOA that holds USDC on Base.
const fetchWithPayment = wrapFetchWithPayment(fetch, {
  privateKey: process.env.WALLET_PRIVATE_KEY!,
});

const res = await fetchWithPayment(
  "https://revnuvo-resource.revnuvo.workers.dev/domain/assess",
  {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ domain: "example.com" }),
  },
);

const report = await res.json();
console.log(report);
// { domain: "example.com", score: 12, signals: { ... } }
```

The SDK intercepts the initial `402`, signs the payment, retries with `X-PAYMENT`, and surfaces the final `200` to your code — payment is transparent.

### Python (`requests`)

```python
import os
import requests
from revnuvo_x402 import sign_payment, parse_challenge

URL = "https://revnuvo-resource.revnuvo.workers.dev/domain/assess"
PAYLOAD = {"domain": "example.com"}

# 1) Receive the 402 challenge.
challenge = requests.post(URL, json=PAYLOAD)
assert challenge.status_code == 402

# 2) Sign the payment requirement with your Base EOA.
requirements = parse_challenge(challenge.headers["WWW-Authenticate"])
payment = sign_payment(
    requirements,
    private_key=os.environ["WALLET_PRIVATE_KEY"],
)

# 3) Retry with the signed payment header.
final = requests.post(
    URL,
    json=PAYLOAD,
    headers={"X-PAYMENT": payment.to_header()},
)
final.raise_for_status()
print(final.json())
```

> The `revnuvo-x402` PyPI package wraps the same EIP-3009 signing logic as the TypeScript SDK — keep your private key in an environment variable, never in source.

---

## OpenAPI Discovery

The full OpenAPI 3.x schema is served live at the worker root and is itself free to fetch:

- **OpenAPI JSON:** [`https://revnuvo-resource.revnuvo.workers.dev/openapi.json`](https://revnuvo-resource.revnuvo.workers.dev/openapi.json)

Use it to generate client bindings, validate request shapes, or introspect the exact response schema for each endpoint. The schema is kept in sync with the deployed worker — there is no separate spec file to drift out of date.

---

## Architecture

```
┌──────────────┐      HTTPS       ┌─────────────────────────────────┐
│   Client     │ ───────────────▶ │  Cloudflare Worker              │
│  (browser /  │  POST + JSON     │  ┌───────────────────────────┐  │
│   CLI / SDK) │                  │  │  Hono router              │  │
│              │  ◀─────────────  │  │  ┌─ @x402/hono@2.17.0     │  │
│              │  402 challenge   │  │  │  • ExactEvmScheme       │  │
│              │                  │  │  │  • payTo checksum       │  │
│              │ ───────────────▶ │  │  └─ payment middleware    │  │
│              │  POST + X-PAYMENT│  │     │ verify() settle()   │  │
│              │                  │  └─────┼─────────────────────┘  │
│              │  ◀─────────────  │        │                        │
│              │  200 + body      │        ▼                        │
└──────────────┘                  │  ┌──────────────────────────┐   │
                                  │  │  HTTPFacilitatorClient   │   │
                                  │  │  → https://facilitator.  │   │
                                  │  │       xpay.sh            │   │
                                  │  └──────────────────────────┘   │
                                  └────────────────┬────────────────┘
                                                   │ settle on Base
                                                   ▼
                                          ┌─────────────────┐
                                          │  Base L2 (8453) │
                                          │  USDC transfer  │
                                          └─────────────────┘
```

**Stack**

- **Runtime:** Cloudflare Workers (edge, sub-50ms cold start globally).
- **Framework:** [Hono](https://hono.dev) — ultra-light HTTP router, native Workers support.
- **Payment middleware:** [`@x402/hono@2.17.0`](https://www.npmjs.com/package/@x402/hono) — wires the `WWW-Authenticate: x402` challenge, parses the `X-PAYMENT` header, and verifies the signature on every paid route.
- **Facilitator client:** `HTTPFacilitatorClient` — talks to [`facilitator.xpay.sh`](https://facilitator.xpay.sh) for `verify()` + `settle()`. No on-chain logic lives in the worker itself, keeping the WASM bundle small.
- **Payment scheme:** `ExactEvmScheme` — exact-amount EVM transfers, deterministic and replay-safe.
- **DNS resolution:** Workers-native `fetch()` against DoH providers; no external billing dependency.

---

## Links

| What | Link |
|------|------|
| Live service | https://revnuvo-resource.revnuvo.workers.dev |
| OpenAPI schema | https://revnuvo-resource.revnuvo.workers.dev/openapi.json |
| x402scan listing | https://x402scan.com |
| Basescan (verify endpoint settlement) | https://basescan.org/tx/0x450cb5d2b40473180e1e3c19a74839ca0b1bef3bd1b02e7e34103f20c20f3a87 |
| Basescan (dns endpoint settlement) | https://basescan.org/tx/0x10ec8feac785197a2844ba0ff4c2bc72655558ff1405992c0349516e76075a86 |
| Basescan (assess endpoint settlement) | https://basescan.org/tx/0x410ab11bd7b7fbdb6795792f87a34fe5c57cc2261c3c4ea8849fd2e51c193154 |
| Revnuvo developers | https://developers.revnuvo.site |
| Contact | hello@revnuvo.site |

---

## License

MIT © Revnuvo Technologies Ltd. See [`LICENSE`](./LICENSE) for the full text.
