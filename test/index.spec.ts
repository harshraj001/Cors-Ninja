import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src';

const PROXY = 'https://cors-ninja.test';
const SITE = 'https://my-app.example';

type Upstream = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** Replaces the network, so tests never leave the machine. */
function mockUpstream(handler: Upstream) {
	return vi
		.spyOn(globalThis, 'fetch')
		.mockImplementation(async (input, init) => handler(new URL(String(input)), (init ?? {}) as RequestInit));
}

let lastIp = 0;
/** A new visitor for every test, so one test cannot use up another's rate limit. */
const newIp = () => `203.0.113.${++lastIp}`;

function proxy(target: string, init: RequestInit = {}, vars: Partial<Env> = {}) {
	const headers = new Headers(init.headers);
	if (!headers.has('Origin')) headers.set('Origin', SITE);
	if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', newIp());
	const request = new Request(`${PROXY}/proxy?url=${encodeURIComponent(target)}`, { ...init, headers });
	return worker.fetch(request, { ...env, ...vars } as Env);
}

afterEach(() => vi.restoreAllMocks());

describe('forwarding', () => {
	it('returns the upstream status and body with CORS headers', async () => {
		mockUpstream(() => Response.json({ ok: true }, { status: 201, headers: { 'X-Total': '7' } }));
		const res = await proxy('https://api.example.com/things');
		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({ ok: true });
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe(SITE);
		expect(res.headers.get('Access-Control-Expose-Headers')?.toLowerCase()).toContain('x-total');
	});

	it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('forwards the method, body and headers of a %s', async (method) => {
		const upstream = mockUpstream(async (_url, init) => new Response(await new Response(init.body).text()));
		const res = await proxy('https://api.example.com/things', {
			method,
			headers: { 'Content-Type': 'application/json', Authorization: 'Bearer abc' },
			body: '{"a":1}',
		});
		expect(await res.text()).toBe('{"a":1}');
		const init = upstream.mock.calls[0][1] as RequestInit;
		expect(init.method).toBe(method);
		expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
		expect(new Headers(init.headers).get('Authorization')).toBe('Bearer abc');
	});

	it('handles HEAD and empty 204 responses', async () => {
		mockUpstream(() => new Response(null, { status: 204 }));
		expect((await proxy('https://api.example.com/', { method: 'HEAD' })).status).toBe(204);
		expect((await proxy('https://api.example.com/', { method: 'DELETE' })).status).toBe(204);
	});

	it('keeps the query string of the target', async () => {
		const upstream = mockUpstream(() => new Response('ok'));
		await proxy('https://api.example.com/search?q=a%20b&page=2');
		expect(String(upstream.mock.calls[0][0])).toBe('https://api.example.com/search?q=a%20b&page=2');
	});

	it('answers 502 when the target cannot be reached', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mockUpstream(() => {
			throw new Error('connection refused');
		});
		expect((await proxy('https://down.example.com/')).status).toBe(502);
	});
});

describe('CORS', () => {
	it('answers preflight requests without contacting the target', async () => {
		const upstream = mockUpstream(() => new Response('ok'));
		const res = await proxy('https://api.example.com/', {
			method: 'OPTIONS',
			headers: { 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'x-api-key' },
		});
		expect(res.ok).toBe(true);
		expect(res.headers.get('Access-Control-Allow-Headers')).toBe('x-api-key');
		expect(res.headers.get('Access-Control-Allow-Methods')).toContain('PUT');
		expect(upstream).not.toHaveBeenCalled();
	});

	it("supports credentials: 'include', which needs an exact origin", async () => {
		mockUpstream(() => new Response('ok', { headers: { 'Access-Control-Allow-Origin': 'https://other.example' } }));
		const res = await proxy('https://api.example.com/');
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe(SITE);
		expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
	});

	it('never combines a wildcard origin with credentials', async () => {
		mockUpstream(() => new Response('ok', { headers: { 'Access-Control-Allow-Credentials': 'true' } }));
		const request = new Request(`${PROXY}/proxy?url=https://api.example.com/`, {
			headers: { 'CF-Connecting-IP': newIp() },
		});
		const res = await worker.fetch(request, env as Env);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
	});

	it('only serves the allowed origins once a list is set', async () => {
		mockUpstream(() => new Response('ok'));
		const vars = { ALLOWED_ORIGINS: `${SITE}, https://second.example` };
		expect((await proxy('https://api.example.com/', {}, vars)).status).toBe(200);
		expect((await proxy('https://api.example.com/', { headers: { Origin: 'https://evil.example' } }, vars)).status).toBe(403);
		const noOrigin = new Request(`${PROXY}/proxy?url=https://api.example.com/`, { headers: { 'CF-Connecting-IP': newIp() } });
		expect((await worker.fetch(noOrigin, { ...env, ...vars } as Env)).status).toBe(403);
	});
});

describe('rate limit', () => {
	it('allows 60 requests a minute per visitor, then answers 429', async () => {
		mockUpstream(() => new Response('ok'));
		const headers = { 'CF-Connecting-IP': newIp() };
		const statuses: number[] = [];
		// 121 requests touch two one-minute windows at most, so one window must overflow
		for (let i = 0; i < 121; i++) statuses.push((await proxy('https://api.example.com/', { headers })).status);
		expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
		expect(statuses).toContain(429);
		expect((await proxy('https://api.example.com/')).status).toBe(200); // someone else is unaffected
	});

	it('counts a whole IPv6 /64 as one visitor', async () => {
		mockUpstream(() => new Response('ok'));
		const keys: string[] = [];
		const RATE_LIMITER = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) } as RateLimit;
		for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8::1', '198.51.100.7'])
			await proxy('https://api.example.com/', { headers: { 'CF-Connecting-IP': ip } }, { RATE_LIMITER });
		expect(keys).toEqual(['2001:db8:1:2', '2001:db8:1:2', '2001:db8:0:0', '198.51.100.7']);
	});

	it('refuses to run without a limiter instead of silently allowing everything', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const upstream = mockUpstream(() => new Response('ok'));
		expect((await proxy('https://api.example.com/', {}, { RATE_LIMITER: undefined })).status).toBe(503);
		expect(upstream).not.toHaveBeenCalled();
	});
});

describe('caching', () => {
	const cacheControl = async (upstream: ResponseInit, request: RequestInit = {}) => {
		mockUpstream(() => new Response('ok', upstream));
		return (await proxy('https://api.example.com/', request)).headers.get('Cache-Control');
	};

	it("respects the target's own rules", async () => {
		expect(await cacheControl({ headers: { 'Cache-Control': 'private, no-store' } })).toBe('private, no-store');
		expect(await cacheControl({ headers: { 'Cache-Control': 'public, max-age=60' } })).toBe('public, max-age=60');
	});

	it('caches anonymous GETs briefly, in the browser only, when the target sets no rule', async () => {
		expect(await cacheControl({})).toBe('private, max-age=300');
	});

	it.each([
		['an Authorization header', { headers: { Authorization: 'Bearer abc' } }],
		['an API key header', { headers: { 'X-API-Key': 'abc' } }],
		['a write request', { method: 'POST', body: 'x' }],
	])('never stores the response to %s', async (_name, request) => {
		expect(await cacheControl({ headers: { 'Cache-Control': 'public, max-age=60' } }, request)).toBe('no-store');
	});

	it('never stores errors by default', async () => {
		expect(await cacheControl({ status: 500 })).toBe('no-store');
	});
});

describe('privacy', () => {
	it('does not pass cookies between the visitor and the target', async () => {
		const upstream = mockUpstream(() => new Response('ok', { headers: { 'Set-Cookie': 'session=1' } }));
		const res = await proxy('https://api.example.com/', { headers: { Cookie: 'other-site=secret' } });
		expect(new Headers((upstream.mock.calls[0][1] as RequestInit).headers).get('Cookie')).toBeNull();
		expect(res.headers.get('Set-Cookie')).toBeNull();
	});

	it("does not reveal the visitor's IP address to the target", async () => {
		const upstream = mockUpstream(() => new Response('ok'));
		await proxy('https://api.example.com/', { headers: { 'X-Real-IP': '198.51.100.9', 'X-Forwarded-For': '198.51.100.9' } });
		const sent = [...new Headers((upstream.mock.calls[0][1] as RequestInit).headers).values()].join(' ');
		expect(sent).not.toMatch(/198\.51\.100\.9|203\.0\.113\./);
	});

	it('sandboxes proxied pages so the proxy domain cannot host phishing forms', async () => {
		mockUpstream(
			() => new Response('<form>', { headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'" } }),
		);
		expect((await proxy('https://api.example.com/')).headers.get('Content-Security-Policy')).toBe('sandbox');
	});
});

describe('blocked targets', () => {
	it('explains a missing or malformed url', async () => {
		const missing = await worker.fetch(new Request(`${PROXY}/proxy`, { headers: { 'CF-Connecting-IP': newIp() } }), env as Env);
		expect(missing.status).toBe(400);
		expect((await proxy('not a url')).status).toBe(400);
	});

	it.each([
		'ftp://example.com/',
		'file:///etc/passwd',
		'https://user:pass@example.com/',
		'http://localhost:3000/',
		'http://localhost./',
		'http://app.localhost/',
		'http://db.internal/',
		'http://printer.local/',
		'http://127.0.0.1/',
		'http://2130706433/',
		'http://0x7f.1/',
		'http://10.1.2.3/',
		'http://100.64.0.1/',
		'http://172.16.0.1/',
		'http://172.31.255.255/',
		'http://192.168.1.1/',
		'http://169.254.169.254/latest/meta-data/',
		'http://0.0.0.0/',
		'http://[::1]/',
		'http://[::ffff:127.0.0.1]/',
		'http://[fd00::1]/',
		'http://[fe80::1]/',
		`${PROXY}/proxy?url=https://example.com`,
	])('refuses %s', async (target) => {
		const upstream = mockUpstream(() => new Response('ok'));
		expect((await proxy(target)).status).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each([
		'http://172.32.0.1/',
		'http://8.8.8.8/',
		'http://[2606:4700:4700::1111]/',
		'https://localhost.example.com/',
		'https://example.com:8443/',
	])('still allows %s', async (target) => {
		mockUpstream(() => new Response('ok'));
		expect((await proxy(target)).status).toBe(200);
	});

	it('blocks listed domains, their subdomains and trailing-dot spellings', async () => {
		mockUpstream(() => new Response('ok'));
		const vars = { BLOCKED_DOMAINS: 'bad.example, Worse.example' };
		for (const host of ['bad.example', 'www.bad.example', 'bad.example.', 'worse.example'])
			expect((await proxy(`https://${host}/`, {}, vars)).status, host).toBe(403);
		expect((await proxy('https://notbad.example/', {}, vars)).status).toBe(200);
	});
});

describe('redirects', () => {
	const redirect = (status: number, location: string) => new Response(null, { status, headers: { Location: location } });

	it('follows redirects, including relative ones', async () => {
		mockUpstream((url) => (url.pathname === '/old' ? redirect(301, '/new') : new Response(url.href)));
		expect(await (await proxy('https://api.example.com/old')).text()).toBe('https://api.example.com/new');
	});

	it('does not follow a redirect to a blocked address', async () => {
		const upstream = mockUpstream(() => redirect(302, 'http://169.254.169.254/'));
		expect((await proxy('https://api.example.com/')).status).toBe(403);
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it('gives up on endless redirects', async () => {
		mockUpstream((url) => redirect(302, url.href));
		expect((await proxy('https://api.example.com/')).status).toBe(502);
	});

	it('drops credentials when a redirect leaves the site', async () => {
		const upstream = mockUpstream((url) =>
			url.hostname === 'api.example.com' ? redirect(307, 'https://elsewhere.example/') : new Response('ok'),
		);
		await proxy('https://api.example.com/', { headers: { Authorization: 'Bearer abc', 'X-API-Key': 'abc', Accept: 'text/plain' } });
		const sent = new Headers((upstream.mock.calls[1][1] as RequestInit).headers);
		expect(sent.get('Authorization')).toBeNull();
		expect(sent.get('X-API-Key')).toBeNull();
		expect(sent.get('Accept')).toBe('text/plain');
	});

	it.each([
		[302, 'GET', ''],
		[303, 'GET', ''],
		[307, 'POST', 'hello'],
		[308, 'POST', 'hello'],
	])('turns a POST redirected with %i into a %s, as browsers do', async (status, method, body) => {
		const upstream = mockUpstream((url) => (url.pathname === '/a' ? redirect(status, '/b') : new Response('ok')));
		await proxy('https://api.example.com/a', { method: 'POST', body: 'hello', headers: { 'Content-Type': 'text/plain' } });
		const init = upstream.mock.calls[1][1] as RequestInit;
		expect(init.method).toBe(method);
		expect(await new Response(init.body).text()).toBe(body);
		expect(new Headers(init.headers).has('Content-Type')).toBe(method === 'POST');
	});
});

describe('other endpoints', () => {
	it('shows the active configuration', async () => {
		const res = await worker.fetch(new Request(`${PROXY}/config`), { ...env, BLOCKED_DOMAINS: 'bad.example' } as Env);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			config: { rateLimit: { requestsPerMinute: 60 }, security: { allowedOrigins: ['*'], blockedDomains: ['bad.example'] } },
		});
	});

	it('answers 404 elsewhere', async () => {
		expect((await worker.fetch(new Request(`${PROXY}/nope`), env as Env)).status).toBe(404);
	});
});
