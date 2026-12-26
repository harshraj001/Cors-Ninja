# CORS Ninja

![CORS Ninja Banner](./public/corsbanner.jpeg)

Your own CORS proxy on Cloudflare Workers. It lets your page read APIs that browsers would block, and it only calls the sites you choose.

[![CI](https://github.com/harshraj001/Cors-Ninja/actions/workflows/ci.yml/badge.svg)](https://github.com/harshraj001/Cors-Ninja/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/harshraj001/Cors-Ninja)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange)](https://workers.cloudflare.com)

> [!CAUTION]
> **Security incident, 26 December 2026.** Attackers abused the shared proxy at cors-ninja.project67.qzz.io to target other companies' systems. It is permanently closed. [Read the incident report](docs/security-incident-2026-12-26.md).
>
> - **Running a copy from before version 3.0.0?** It has the same weakness. [Update it now](proxy/README.md#update-from-version-2).
> - **Used the shared proxy?** [Deploy your own copy](#run-your-own), and replace any real password or key you sent through it.

## Run your own

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/harshraj001/Cors-Ninja/tree/main/proxy)

1. Press the button and sign in to Cloudflare. A free account is enough. It puts a copy of the code in your GitHub or GitLab account.
2. Next to `ALLOWED_TARGETS`, write the sites your page needs, such as `api.example.com`. The proxy refuses every other site.
3. Deploy. Your proxy gets its own address, which ends in `workers.dev`.

Prefer a terminal, or want your own domain? The [setup guide](proxy/README.md) covers that and all the settings.

## Usage

Put the address you want after `/proxy?url=`, encoded with `encodeURIComponent`:

```javascript
const proxy = 'https://cors-ninja-proxy.YOUR-NAME.workers.dev/proxy?url=';
const response = await fetch(proxy + encodeURIComponent('https://api.example.com/search?q=ninja&page=2'));
const data = await response.json();
```

An address that isn't encoded also works, but only if `url=` is the only parameter, because everything after it is taken as the target.

Methods, headers and bodies are passed on as they are:

```javascript
await fetch(proxy + encodeURIComponent('https://api.example.com/items'), {
	method: 'POST',
	headers: { 'Content-Type': 'application/json' },
	body: JSON.stringify({ name: 'shuriken' }),
});
```

## What it does for you

- **Only your sites:** it calls the sites in `ALLOWED_TARGETS` and nothing else, including when a site redirects somewhere new.
- **All methods:** GET, HEAD, POST, PUT, PATCH, DELETE and preflight OPTIONS. Your page can read every response header.
- **Any file type:** responses arrive byte for byte, including streams, large downloads and the partial requests video players make.
- **Redirects:** followed up to 20 times. The `X-CORS-Ninja-Final-URL` response header says where the request ended up.
- **Rate limit:** 60 requests a minute per visitor, enforced by Cloudflare's rate limiter. It counts per Cloudflare location, so treat it as approximate.
- **Safe caching:** follows the target's caching headers. If there are none, successful GETs are cached for 5 minutes in the visitor's browser only. Writes, and requests that carry credentials, are never stored.
- **No private addresses:** localhost, private networks and cloud metadata addresses are refused, even if you list them.
- **Privacy:** cookies are dropped in both directions, and the target doesn't see the visitor's IP address or the site they are on.
- **No phishing pages:** proxied web pages are sandboxed, so they cannot run scripts or submit forms on the proxy's domain.

Errors come back as JSON with CORS headers, so your page can read them:

| Status | Meaning |
|---|---|
| 400 | The `url` parameter is missing or invalid |
| 403 | The target isn't in `ALLOWED_TARGETS`, your page isn't in `ALLOWED_ORIGINS`, or the target is a private or IP address. The message says which |
| 429 | Rate limit reached |
| 502 | The target could not be reached. The message says why: for example not found, too slow or an invalid certificate |

What can't work: IP addresses as targets (Cloudflare refuses them), sites that need login cookies, and WebSockets.

## What's in this repository

| Folder | What it is |
|---|---|
| [`proxy/`](proxy) | The proxy you deploy. It stands on its own and has its own [guide](proxy/README.md). |
| [`public/`](public) | The website at [cors-ninja.project67.qzz.io](https://cors-ninja.project67.qzz.io). It's only files, with no code behind it. |
| [`docs/`](docs) | The [security incident report](docs/security-incident-2026-12-26.md) of 26 December 2026 |

```bash
npm install        # also installs what the proxy needs
npm start          # run the website at http://localhost:8787
npm test           # run the proxy's tests
npm run typecheck  # check the proxy's types
```

To run the proxy itself, use `npm start` in the `proxy` folder.

Every push to `main` deploys the website by itself: Cloudflare runs the type check and tests, and only deploys if they pass.

## License

MIT, see [LICENSE](LICENSE). Created by [Harsh Raj](https://github.com/harshraj001).
