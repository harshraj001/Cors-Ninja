import { env as settings } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src';

const PROXY = 'https://cors-ninja.test';
const SITE = 'https://my-app.example';
/** Allows every site, so each test only meets the rule it is about. A fresh copy allows none: see "allowed targets". */
const env = { ...settings, ALLOWED_TARGETS: '*' };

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

describe('kinds of URL', () => {
	/** Calls /proxy with exactly this query string and returns the address the target was asked for. */
	const requested = async (query: string) => {
		const upstream = mockUpstream(() => new Response('ok'));
		await worker.fetch(new Request(`${PROXY}/proxy?${query}`, { headers: { 'CF-Connecting-IP': newIp() } }), env as Env);
		return upstream.mock.calls.length ? String(upstream.mock.calls[0][0]) : null;
	};

	it.each([
		'https://api.example.com/a%2Fb/c%20d?x=1%262&y=%C3%A9&z=a+b',
		'https://api.example.com/?next=https%3A%2F%2Fother.example%2F%3Fa%3D1%26b%3D2',
		'https://api.example.com//double//slash;v=1/~user/(x)/*.json',
		'http://api.example.com:8080/data.tar.gz',
		'https://xn--mnchen-3ya.example/',
		`https://api.example.com/?q=${'x'.repeat(8000)}`,
	])('passes on %.80s unchanged', async (target) => {
		expect(await requested(`url=${encodeURIComponent(target)}`)).toBe(target);
	});

	it.each([
		['international names', 'https://münchen.example/straße', 'https://xn--mnchen-3ya.example/stra%C3%9Fe'],
		['capitals in the scheme and host', 'HTTPS://API.Example.COM/Path', 'https://api.example.com/Path'],
		['surrounding spaces', ' https://api.example.com/ ', 'https://api.example.com/'],
		['a missing scheme', 'api.example.com/data?a=1', 'https://api.example.com/data?a=1'],
		['a missing scheme with a port', 'api.example.com:8443/data', 'https://api.example.com:8443/data'],
		['a scheme-relative address', '//api.example.com/data', 'https://api.example.com/data'],
		['encoders that leave :// alone', 'https://api.example.com/?a=1&b=2', 'https://api.example.com/?a=1&b=2', 'https://api.example.com/?a%3D1%26b%3D2'],
		['an address that was encoded twice', encodeURIComponent('https://api.example.com/?a=1&b=2'), 'https://api.example.com/?a=1&b=2'],
	])('understands %s', async (_name, target, expected, encoded = encodeURIComponent(target)) => {
		expect(await requested(`url=${encoded}`)).toBe(expected);
	});

	it.each(['https://api.example.com/search?a=1&b=2&c=x%2Fy+z', 'http://api.example.com/?url=https://other.example/&d=1'])(
		'keeps everything when %s is not encoded',
		async (target) => {
			expect(await requested(`url=${target}`)).toBe(target);
		},
	);

	it.each(['javascript:alert(1)', 'data:text/plain,hi', 'mailto:me@example.com', 'localhost:3000', '//127.0.0.1/'])(
		'does not turn %s into a request',
		async (target) => {
			expect(await requested(`url=${encodeURIComponent(target)}`)).toBeNull();
		},
	);
});

describe('responses', () => {
	it('passes on partial content, which video players rely on', async () => {
		const upstream = mockUpstream(() => new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 0-2/10' } }));
		const res = await proxy('https://cdn.example.com/film.mp4', { headers: { Range: 'bytes=0-2' } });
		expect(new Headers((upstream.mock.calls[0][1] as RequestInit).headers).get('Range')).toBe('bytes=0-2');
		expect([res.status, res.headers.get('Content-Range'), await res.text()]).toEqual([206, 'bytes 0-2/10', 'abc']);
	});

	it('passes on binary bodies in both directions', async () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
		mockUpstream((_url, init) => new Response(init.body));
		const res = await proxy('https://api.example.com/', { method: 'POST', body: bytes });
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
	});

	it.each([
		[530, /found/],
		[526, /certificate/],
		[525, /secure connection/],
		[522, /too long/],
		[521, /reached/],
	])("explains Cloudflare's own error %i instead of passing it off as the target's", async (status, message) => {
		mockUpstream(() => new Response('<title>Cloudflare</title>', { status, headers: { 'Content-Type': 'text/html' } }));
		const res = await proxy('https://broken.example/');
		expect(res.status).toBe(502);
		expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(message);
		expect(res.headers.has('X-CORS-Ninja-Version')).toBe(false);
	});

	it('explains that Cloudflare does not allow calls to IP addresses', async () => {
		mockUpstream(() => new Response('error code: 1003', { status: 403 }));
		const res = await proxy('http://8.8.8.8/');
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/IP address/);
	});

	it("still passes on the target's own 403 and 5xx answers", async () => {
		for (const status of [403, 500, 503]) {
			mockUpstream(() => new Response('theirs', { status }));
			const res = await proxy('https://api.example.com/');
			expect([res.status, await res.text()]).toEqual([status, 'theirs']);
		}
	});

	it('says so when the target uses a status code that does not exist', async () => {
		mockUpstream(() => ({ status: 999, headers: new Headers(), body: null }) as Response);
		const res = await proxy('https://api.example.com/');
		expect(res.status).toBe(502);
		expect(((await res.json()) as { error: { message: string } }).error.message).toContain('999');
	});

	it('can be used in img, video and script tags even if the target forbids that', async () => {
		mockUpstream(() => new Response('ok', { headers: { 'Cross-Origin-Resource-Policy': 'same-origin' } }));
		expect((await proxy('https://cdn.example.com/a.png')).headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin');
	});

	it("drops headers that would change the browser's settings for the proxy's own domain", async () => {
		const headers = { NEL: '{}', 'Report-To': '{}', 'Reporting-Endpoints': 'a="https://spy.example"', 'Alt-Svc': 'h3=":443"' };
		mockUpstream(() => new Response('ok', { headers }));
		const res = await proxy('https://api.example.com/');
		expect(Object.keys(headers).filter((name) => res.headers.has(name))).toEqual([]);
	});

	it('reports the address it ended up at, for resolving relative links', async () => {
		mockUpstream((url) => (url.pathname === '/old' ? Response.redirect('https://api.example.com/new/', 302) : new Response('ok')));
		expect((await proxy('https://api.example.com/old')).headers.get('X-CORS-Ninja-Final-URL')).toBe('https://api.example.com/new/');
	});
});

describe('CORS', () => {
	it('looks like a direct call to the target, because many APIs refuse other origins', async () => {
		const upstream = mockUpstream(() => new Response('ok'));
		await proxy('https://api.example.com/', { headers: { Referer: `${SITE}/page`, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' } });
		const sent = new Headers((upstream.mock.calls[0][1] as RequestInit).headers);
		expect([...sent.keys()].filter((name) => /^(origin|referer|sec-fetch-.*)$/.test(name))).toEqual([]);
	});

	it('works from sandboxed frames and local files, whose origin is "null"', async () => {
		mockUpstream(() => new Response('ok'));
		const res = await proxy('https://api.example.com/', { headers: { Origin: 'null' } });
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('null');
	});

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
		const vars = { ALLOWED_ORIGINS: `${SITE}/, https://second.example` };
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
		mockUpstream(() => new Response(upstream.status === 304 ? null : 'ok', upstream));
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
		['a key header with another name', { headers: { 'Ocp-Apim-Subscription-Key': 'abc' } }],
		['a password header', { headers: { 'X-Password': 'abc' } }],
		['a write request', { method: 'POST', body: 'x' }],
	])('never stores the response to %s', async (_name, request) => {
		expect(await cacheControl({ headers: { 'Cache-Control': 'public, max-age=60' } }, request)).toBe('no-store');
	});

	it.each(['Expires', 'Pragma'])("respects the target's %s header when there is no Cache-Control", async (name) => {
		expect(await cacheControl({ headers: { [name]: name === 'Expires' ? 'Thu, 01 Jan 1970 00:00:00 GMT' : 'no-cache' } })).toBeNull();
	});

	it('keeps an unchanged (304) response cached', async () => {
		expect(await cacheControl({ status: 304 })).toBe('private, max-age=300');
	});

	it.each([
		['its own rules', { 'Cache-Control': 'public, max-age=60' }, 'public, max-age=60, no-transform'],
		['no rules', {}, 'private, max-age=300, no-transform'],
		['only an Expires header', { Expires: 'Thu, 01 Jan 1970 00:00:00 GMT' }, 'no-transform'],
	])('stops Cloudflare from altering a web page with %s', async (_name, headers, expected) => {
		expect(await cacheControl({ headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers } })).toBe(expected);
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

describe('allowed targets', () => {
	const message = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;

	it('refuses every site in a fresh copy, and says what to do', async () => {
		const upstream = mockUpstream(() => new Response('ok'));
		const res = await proxy('https://api.example.com/', {}, { ALLOWED_TARGETS: settings.ALLOWED_TARGETS });
		expect(res.status).toBe(403);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*'); // so the page can read the message
		expect(await message(res)).toContain('ALLOWED_TARGETS');
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each([undefined, '', ' , ', 'not a site'])('treats a list of %j as empty, not as open', async (ALLOWED_TARGETS) => {
		const upstream = mockUpstream(() => new Response('ok'));
		expect((await proxy('https://api.example.com/', {}, { ALLOWED_TARGETS })).status).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
	});

	it('calls the listed sites and their subdomains, and nothing else', async () => {
		const upstream = mockUpstream(() => new Response('ok'));
		const vars = { ALLOWED_TARGETS: 'example.com, api.Second.example' };
		for (const host of ['example.com', 'www.example.com', 'EXAMPLE.com.', 'example.com:8443', 'api.second.example'])
			expect((await proxy(`https://${host}/`, {}, vars)).status, host).toBe(200);
		upstream.mockClear();
		for (const host of ['notexample.com', 'example.com.evil.example', 'second.example', 'evil.example', 'evil.example/?https://example.com', '8.8.8.8'])
			expect((await proxy(`https://${host}/`, {}, vars)).status, host).toBe(403);
		expect(await message(await proxy('https://evil.example/', {}, vars))).toContain('evil.example');
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each(['https://api.example.com/v1/', '*.example.com', 'api.example.com:443', ' API.example.com ', 'not a site, api.example.com'])(
		'understands %j in the list',
		async (ALLOWED_TARGETS) => {
			mockUpstream(() => new Response('ok'));
			expect((await proxy('https://api.example.com/', {}, { ALLOWED_TARGETS })).status).toBe(200);
			expect((await proxy('https://other.example/', {}, { ALLOWED_TARGETS })).status).toBe(403);
		},
	);

	it('understands international names in the list', async () => {
		mockUpstream(() => new Response('ok'));
		expect((await proxy('https://münchen.example/', {}, { ALLOWED_TARGETS: 'münchen.example' })).status).toBe(200);
	});

	it('does not follow a redirect to a site that is not listed', async () => {
		const upstream = mockUpstream(() => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }));
		expect((await proxy('https://example.com/', {}, { ALLOWED_TARGETS: 'example.com' })).status).toBe(403);
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it('still refuses private addresses and blocked sites that are listed', async () => {
		const upstream = mockUpstream(() => new Response('ok'));
		const vars = { ALLOWED_TARGETS: 'example.com, 127.0.0.1, localhost', BLOCKED_DOMAINS: 'bad.example.com' };
		for (const target of ['http://127.0.0.1/', 'http://localhost/', 'https://bad.example.com/'])
			expect((await proxy(target, {}, vars)).status, target).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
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
		'http://localhost../',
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
		'http://[2002:7f00:1::]/', // 127.0.0.1, written as 6to4
		'http://[2002:a9fe:a9fe::]/', // 169.254.169.254
		'http://[2001:0:7f00:1::]/', // the range of Teredo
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
		'http://[2001:4860:4860::8888]/',
		'https://localhost.example.com/',
		'https://example.com:8443/',
		'https://0.gravatar.com/avatar/1',
		'https://10.example.com/',
		'https://127.0.0.1.example.com/',
	])('still allows %s', async (target) => {
		mockUpstream(() => new Response('ok'));
		expect((await proxy(target)).status).toBe(200);
	});

	it('does not call itself when its own address is written with a dot at the end', async () => {
		const upstream = mockUpstream(() => new Response('ok'));
		const url = `${PROXY}./proxy?url=${encodeURIComponent(`${PROXY}/proxy?url=https://example.com`)}`;
		const res = await worker.fetch(new Request(url, { headers: { 'CF-Connecting-IP': newIp() } }), env as Env);
		expect(res.status).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
	});

	it('does not read the body of a request it refuses', async () => {
		mockUpstream(() => new Response('ok'));
		const request = new Request(`${PROXY}/proxy?url=http://127.0.0.1/`, {
			method: 'POST',
			headers: { 'CF-Connecting-IP': newIp() },
			body: 'x'.repeat(1000),
		});
		expect((await worker.fetch(request, env as Env)).status).toBe(403);
		expect(request.bodyUsed).toBe(false);
	});

	it('blocks listed domains, their subdomains and trailing-dot spellings', async () => {
		mockUpstream(() => new Response('ok'));
		const vars = { BLOCKED_DOMAINS: 'bad.example, Worse.example, dotted.example.' };
		for (const host of ['bad.example', 'www.bad.example', 'bad.example.', 'bad.example..', 'worse.example', 'dotted.example'])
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

	it('follows as many redirects as a browser would', async () => {
		mockUpstream((url) => (url.pathname === '/20' ? new Response('end') : redirect(302, `/${Number(url.pathname.slice(1)) + 1}`)));
		expect(await (await proxy('https://api.example.com/0')).text()).toBe('end');
	});

	it('gives up on endless redirects', async () => {
		mockUpstream((url) => redirect(302, url.href));
		expect((await proxy('https://api.example.com/')).status).toBe(502);
	});

	it('drops credentials when a redirect leaves the site', async () => {
		const upstream = mockUpstream((url) =>
			url.hostname === 'api.example.com' ? redirect(307, 'https://elsewhere.example/') : new Response('ok'),
		);
		const secrets = ['Authorization', 'X-API-Key', 'X-Master-Key', 'Ocp-Apim-Subscription-Key', 'X-Password', 'X-Credential', 'X-JWT'];
		await proxy('https://api.example.com/', { headers: { ...Object.fromEntries(secrets.map((name) => [name, 'abc'])), Accept: 'text/plain' } });
		const sent = new Headers((upstream.mock.calls[1][1] as RequestInit).headers);
		expect(secrets.filter((name) => sent.has(name))).toEqual([]);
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
	it.each([
		['', /refuses every request/],
		['*', /Warning/],
		['secret-api.example', /is ready/],
	])('tells the owner on the front page what a list of %j means', async (ALLOWED_TARGETS, expected) => {
		const res = await worker.fetch(new Request(PROXY), { ...env, ALLOWED_TARGETS } as Env);
		const text = await res.text();
		expect(res.status).toBe(200);
		expect(text).toMatch(expected);
		expect(text).not.toContain('secret-api'); // the list is nobody else's business
	});

	it('answers 404 elsewhere', async () => {
		for (const path of ['/nope', '/config', '/proxy/'])
			expect((await worker.fetch(new Request(PROXY + path), env as Env)).status, path).toBe(404);
	});
});
