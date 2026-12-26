# Your own CORS Ninja

A CORS proxy that runs on your Cloudflare account and only calls the sites you list. It comes from [harshraj001/Cors-Ninja](https://github.com/harshraj001/Cors-Ninja), where you can read [what it does](https://github.com/harshraj001/Cors-Ninja#what-it-does-for-you) and report problems.

## Set it up

**In your browser:** open the deploy page, sign in to Cloudflare, and write the sites your page needs next to `ALLOWED_TARGETS`.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/harshraj001/Cors-Ninja/tree/main/proxy)

**In a terminal:** you need [Node.js](https://nodejs.org) 22.19 or newer and a free Cloudflare account.

```bash
git clone https://github.com/harshraj001/Cors-Ninja.git
cd Cors-Ninja/proxy
npm install
npx wrangler login
```

Write your sites in `ALLOWED_TARGETS` in [`wrangler.jsonc`](wrangler.jsonc), then deploy:

```bash
npm run deploy
```

Open the address it prints. The page says whether your proxy is ready.

## Use it

Put the address you want after `/proxy?url=`, encoded with `encodeURIComponent`:

```javascript
const proxy = 'https://cors-ninja-proxy.YOUR-NAME.workers.dev/proxy?url=';
const response = await fetch(proxy + encodeURIComponent('https://api.example.com/search?q=ninja&page=2'));
const data = await response.json();
```

## Settings

They are all in [`wrangler.jsonc`](wrangler.jsonc). Deploy again after a change.

| Setting | Example | What it does |
|---|---|---|
| `ALLOWED_TARGETS` | `api.example.com, example.org` | The sites the proxy may call, with their subdomains. While it's empty, every request is refused. |
| `ALLOWED_ORIGINS` | `https://my-app.com, https://staging.my-app.com` | The pages that may use the proxy. `*` means all of them. |
| `BLOCKED_DOMAINS` | `private.example.com` | Sites the proxy must never call, even if the first list allows them. |
| `ratelimits` | `{ "limit": 60, "period": 60 }` | Requests per visitor. The period must be 10 or 60 seconds. Change `REQUESTS_PER_MINUTE` in `src/index.ts` too, so the error message stays right. |

`ALLOWED_TARGETS: "*"` allows every site. Don't use it on a proxy that others can reach: [attackers abused the shared CORS Ninja that way](https://github.com/harshraj001/Cors-Ninja/blob/main/docs/security-incident-2026-12-26.md) to target other companies.

## Keep it safe

- **Set both lists.** Browsers enforce `ALLOWED_ORIGINS`, but scripts can fake it. `ALLOWED_TARGETS` always applies.
- **Don't put an API key in the proxy's code.** Anyone who finds the proxy's address could then use your key on the sites you list.
- **Watch the free limit.** Cloudflare's free plan stops all your Workers after 100,000 requests a day, and refused requests count too.
- **On your own domain, add a [rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/).** It stops a flood before it counts towards that limit. Rules don't work on `workers.dev` addresses.

To use your own domain, set `workers_dev` to `false` in `wrangler.jsonc` and add `"routes": [{ "pattern": "proxy.your-site.com", "custom_domain": true }]`.

## Update from version 2

Version 2 calls any site for anyone, which led to a [security incident](https://github.com/harshraj001/Cors-Ninja/blob/main/docs/security-incident-2026-12-26.md). To update a copy you already run:

1. Get the new code. The Worker now lives in the `proxy` folder, without the website.
2. In `proxy/wrangler.jsonc`, change `name` to the name of your Worker, and copy over your own `routes`, `ALLOWED_ORIGINS` and `BLOCKED_DOMAINS`.
3. Fill in `ALLOWED_TARGETS`, then run `npm install` and `npm run deploy` in the `proxy` folder.

The `/config` page is gone, because it would show your lists to everyone.

## Work on the code

```bash
npm start          # run it at http://localhost:8787
npm test           # run the tests
npm run typecheck  # check the types
```

After changing `wrangler.jsonc`, run `npm run cf-typegen`.

MIT licence, see [LICENSE](LICENSE). Created by [Harsh Raj](https://github.com/harshraj001).
