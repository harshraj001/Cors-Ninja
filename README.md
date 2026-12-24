# CORS Ninja

![CORS Ninja Banner](./public/corsbanner.jpeg)

A CORS proxy on Cloudflare Workers. Call any public API from the browser, with rate limiting and safe defaults built in.

[![CI](https://github.com/harshraj001/Cors-Ninja/actions/workflows/ci.yml/badge.svg)](https://github.com/harshraj001/Cors-Ninja/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/harshraj001/Cors-Ninja)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange)](https://workers.cloudflare.com)

**Try it in your browser:** https://cors-ninja.project67.qzz.io

The site sends your request with and without the proxy, shows both results, and gives you the code to copy.

## Usage

Put the URL you want after `/proxy?url=`, encoded with `encodeURIComponent`:

```javascript
const target = 'https://api.example.com/search?q=ninja&page=2';
const response = await fetch(`https://cors-ninja.project67.qzz.io/proxy?url=${encodeURIComponent(target)}`);
const data = await response.json();
```

An unencoded URL also works, but only if `url=` is the only parameter, because everything after it is taken as the target.

Methods, headers and bodies are passed on as they are:

```javascript
await fetch(`https://cors-ninja.project67.qzz.io/proxy?url=${encodeURIComponent('https://api.example.com/items')}`, {
	method: 'POST',
	headers: { 'Content-Type': 'application/json' },
	body: JSON.stringify({ name: 'shuriken' }),
});
```

| Endpoint | What it does |
|---|---|
| `/` | Website with the try-it tool |
| `/proxy?url=<encoded-url>` | Fetches the URL and adds CORS headers |
| `/config` | Shows the active configuration |

## What it does for you

- **All methods:** GET, HEAD, POST, PUT, PATCH, DELETE and preflight OPTIONS. Your page can read every response header.
- **Any file type:** responses arrive byte for byte, including streams, large downloads and the partial requests video players make.
- **Redirects:** followed up to 20 times. The `X-CORS-Ninja-Final-URL` response header says where the request ended up.
- **Rate limit:** 60 requests a minute per visitor, enforced by Cloudflare's rate limiter. It counts per Cloudflare location, so treat it as approximate.
- **Safe caching:** follows the target's caching headers. If there are none, successful GETs are cached for 5 minutes in the visitor's browser only. Writes, and requests that carry credentials, are never stored.
- **No private addresses:** localhost, private networks and cloud metadata addresses are refused, including when a redirect leads to one.
- **Privacy:** cookies are dropped in both directions, and the target doesn't see the visitor's IP address or the site they are on.
- **No phishing pages:** proxied web pages are sandboxed, so they cannot run scripts or submit forms on the proxy's domain.

Errors come back as JSON with CORS headers, so your page can read them:

| Status | Meaning |
|---|---|
| 400 | The `url` parameter is missing or invalid |
| 403 | The target or your origin is not allowed, or the target is an IP address |
| 429 | Rate limit reached |
| 502 | The target could not be reached. The message says why: for example not found, too slow or an invalid certificate |

What can't work: IP addresses as targets (Cloudflare refuses them), sites that need login cookies, and WebSockets.

> **Don't send real secrets through a proxy you don't run.** Whoever runs it could read them. For anything beyond testing, deploy your own.

## Deploy your own

You need [Node.js](https://nodejs.org) 22.19 or newer and a free Cloudflare account.

```bash
git clone https://github.com/harshraj001/Cors-Ninja.git
cd Cors-Ninja
npm install
npx wrangler login
```

Then choose your address in [`wrangler.jsonc`](wrangler.jsonc), because it still holds the one of this site:

- **Free `workers.dev` address:** delete the `routes` line and set `workers_dev` to `true`.
- **Your own domain on Cloudflare:** replace `cors-ninja.project67.qzz.io` in `routes`.

Now deploy it:

```bash
npm run deploy
```

The other settings are in the same file:

| Setting | Example | Purpose |
|---|---|---|
| `ALLOWED_ORIGINS` | `https://my-app.com, https://staging.my-app.com` | Sites that may use the proxy. `*` means everyone. |
| `BLOCKED_DOMAINS` | `example.com` | Domains, with their subdomains, that must not be called |
| `ratelimits` | `{ "limit": 60, "period": 60 }` | Requests per visitor. The period must be 10 or 60 seconds. |

If you run your own copy, set `ALLOWED_ORIGINS` to your site. Browsers enforce it, but other programs can fake their origin, so it is not a login.

## Development

```bash
npm start          # run locally at http://localhost:8787
npm test           # run the tests
npm run typecheck  # check the types
```

After changing `wrangler.jsonc`, run `npm run cf-typegen`.

Every push to `main` deploys by itself: Cloudflare runs the type check and tests, and only deploys if they pass. Other branches are built and tested, but not published.

## License

MIT, see [LICENSE](LICENSE). Created by [Harsh Raj](https://github.com/harshraj001).
