/**
 * CORS Ninja: a CORS proxy on Cloudflare Workers that only calls the sites its owner lists.
 *
 * @author Harsh Raj
 * @license MIT
 * @link https://github.com/harshraj001/Cors-Ninja
 */
import { assertAllowed, isIpAddress, parseTarget, ProxyError, siteName, type TargetRules } from './target';

const VERSION = '3.0.0';
const METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';
/** The same limit as browsers. */
const MAX_REDIRECTS = 20;
const CACHE_SECONDS = 300;
/** Must match `ratelimits` in wrangler.jsonc, which is what enforces it. */
const REQUESTS_PER_MINUTE = 60;

/**
 * Never sent to the target: connection details, the visitor's IP address, cookies, and the headers that say which site
 * the request came from, because many APIs refuse sites they don't know.
 */
const DROPPED_REQUEST_HEADERS =
	/^(host|connection|upgrade|expect|cookie|origin|referer|sec-fetch-.*|cdn-loop|forwarded|true-client-ip|x-real-ip|x-forwarded-.*|cf-.*)$/;
/** Never sent to the visitor: these would apply to the proxy's own domain rather than the target's. */
const DROPPED_RESPONSE_HEADERS =
	/^(set-cookie|clear-site-data|strict-transport-security|content-security-policy.*|access-control-.*|alt-svc|nel|report-to|reporting-endpoints)$/;
/** Request headers that suggest the response is personal, such as Authorization, X-API-Key or X-Master-Key. */
const CREDENTIAL_HEADER = /auth|token|secret|session|key|passw|credential|jwt/;

/** Cloudflare's own answers when it can't reach a target. Passed on as they are, they would look like the target's. */
const UNREACHABLE: Record<number, string> = {
	520: 'The target sent an answer that makes no sense.',
	521: 'The target could not be reached.',
	522: 'The target took too long to answer.',
	523: 'The target could not be reached.',
	524: 'The target took too long to answer.',
	525: 'A secure connection to the target could not be made.',
	526: "The target's security certificate is not valid.",
	530: 'The target could not be found. Check the address, or try again if the site is offline.',
};

interface Config extends TargetRules {
	allowedOrigins: string[];
}

const list = (value: string | undefined) =>
	(value ?? '')
		.split(',')
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);

/** Reads domains however people write them: api.example.com, *.example.com, https://api.example.com/v1 or münchen.example. */
const domainList = (value: string | undefined) =>
	list(value).flatMap((item) => {
		if (item === '*') return item;
		const address = `https://${item.replace(/^[a-z]+:\/\//, '').replace(/^\*\./, '')}`;
		return URL.canParse(address) ? siteName(new URL(address)) : [];
	});

function readConfig(env: Env): Config {
	const allowedOrigins = list(env.ALLOWED_ORIGINS).map((origin) => origin.replace(/\/$/, ''));
	return {
		allowedOrigins: allowedOrigins.length ? allowedOrigins : ['*'],
		allowedTargets: domainList(env.ALLOWED_TARGETS),
		blockedDomains: domainList(env.BLOCKED_DOMAINS),
	};
}

function filterHeaders(headers: Headers, dropped: RegExp): Headers {
	return new Headers([...headers].filter(([name]) => !dropped.test(name)));
}

function hasCredentials(headers: Headers): boolean {
	return [...headers.keys()].some((name) => CREDENTIAL_HEADER.test(name));
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
}

function errorResponse(message: string, status: number): Response {
	return json({ error: { message, status, timestamp: new Date().toISOString() } }, status);
}

function setCorsHeaders(headers: Headers, request: Request): void {
	const origin = request.headers.get('Origin');
	headers.set('Access-Control-Allow-Origin', origin ?? '*');
	// Lets pages use credentials: 'include'. Cookies are still dropped in both directions.
	if (origin) headers.set('Access-Control-Allow-Credentials', 'true');
	headers.append('Vary', 'Origin');
}

function preflight(request: Request): Response {
	const headers = new Headers({
		'Access-Control-Allow-Methods': METHODS,
		'Access-Control-Allow-Headers':
			request.headers.get('Access-Control-Request-Headers') ?? 'Content-Type, Authorization, X-Requested-With',
		'Access-Control-Max-Age': '86400',
	});
	setCorsHeaders(headers, request);
	return new Response(null, { status: 204, headers });
}

/** An IPv6 visitor controls a whole /64, so the first four groups identify them. */
function visitorKey(ip: string): string {
	if (!ip.includes(':')) return ip;
	const [start, end = ''] = ip.split('::');
	const left = start.split(':').filter(Boolean);
	const right = end.split(':').filter(Boolean);
	const zeros = ip.includes('::') ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
	return [...left, ...zeros, ...right].slice(0, 4).join(':');
}

async function assertWithinRateLimit(request: Request, env: Env): Promise<void> {
	if (!env.RATE_LIMITER) {
		console.error('RATE_LIMITER is not bound. Add it under "ratelimits" in wrangler.jsonc.');
		throw new ProxyError(503, 'The proxy is not configured correctly.');
	}
	const { success } = await env.RATE_LIMITER.limit({ key: visitorKey(request.headers.get('CF-Connecting-IP') ?? 'unknown') });
	if (!success) throw new ProxyError(429, `Rate limit exceeded: ${REQUESTS_PER_MINUTE} requests per minute. Try again shortly.`);
}

/** Throws if the answer came from Cloudflare instead of the target, or can't be passed on. */
async function assertUsable(response: Response, url: URL): Promise<void> {
	const { status } = response;
	if (UNREACHABLE[status]) throw new ProxyError(502, UNREACHABLE[status]);
	if (status < 200 || status > 599) throw new ProxyError(502, `The target answered with status ${status}, which can't be passed on.`);
	if (status === 403 && isIpAddress(url.hostname) && (await response.clone().text()).trim() === 'error code: 1003')
		throw new ProxyError(403, "Cloudflare doesn't let the proxy call IP addresses. Use the site's name instead.");
}

/** Follows redirects by hand, because each new address has to pass the same checks as the first. */
async function fetchTarget(target: URL, request: Request, proxyHost: string, config: Config): Promise<{ response: Response; finalUrl: URL }> {
	assertAllowed(target, proxyHost, config); // before the body is read, or refused uploads could still fill the memory
	let url = target;
	let method = request.method;
	let headers = filterHeaders(request.headers, DROPPED_REQUEST_HEADERS);
	let body = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();

	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const response = await fetch(url.href, { method, headers, body, redirect: 'manual' });
		const location = response.headers.get('Location');
		if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
			await assertUsable(response, url);
			return { response, finalUrl: url };
		}

		await response.body?.cancel();
		const next = new URL(location, url);
		assertAllowed(next, proxyHost, config);
		if (next.origin !== url.origin) headers = filterHeaders(headers, CREDENTIAL_HEADER);
		const becomesGet = response.status === 303 ? method !== 'HEAD' : response.status < 303 && method === 'POST';
		if (becomesGet) {
			method = 'GET';
			body = undefined;
			headers = filterHeaders(headers, /^content-/);
		}
		url = next;
	}
	throw new ProxyError(502, `The target redirected more than ${MAX_REDIRECTS} times.`);
}

/** Returns null to leave the target's older style of caching headers in charge. */
function cacheControl(request: Request, response: Response): string | null {
	const isRead = request.method === 'GET' || request.method === 'HEAD';
	if (!isRead || hasCredentials(request.headers)) return 'no-store';
	const { headers, ok, status } = response;
	if (headers.has('Cache-Control')) return headers.get('Cache-Control');
	if (headers.has('Expires') || headers.has('Pragma')) return null;
	return ok || status === 304 ? `private, max-age=${CACHE_SECONDS}` : 'no-store';
}

/** On a custom domain, Cloudflare adds scripts to web pages and rewrites email addresses unless they say no-transform. */
const isWebPage = (headers: Headers) => /^\s*text\/html/i.test(headers.get('Content-Type') ?? '');

async function handleProxy(request: Request, url: URL, env: Env, config: Config): Promise<Response> {
	const startTime = Date.now();
	const origin = request.headers.get('Origin');
	if (!config.allowedOrigins.includes('*') && !config.allowedOrigins.includes(origin ?? '')) {
		throw new ProxyError(403, 'This origin is not allowed to use the proxy.');
	}
	await assertWithinRateLimit(request, env);

	const { response, finalUrl } = await fetchTarget(parseTarget(url.search), request, siteName(url), config);

	const headers = filterHeaders(response.headers, DROPPED_RESPONSE_HEADERS);
	const caching = [cacheControl(request, response), isWebPage(headers) && 'no-transform'].filter(Boolean).join(', ');
	if (caching) headers.set('Cache-Control', caching);
	headers.set('Content-Security-Policy', 'sandbox'); // no scripts or forms if opened as a page on this domain
	headers.set('Cross-Origin-Resource-Policy', 'cross-origin'); // lets img, video and script tags use the response
	headers.set('X-CORS-Ninja-Version', VERSION);
	headers.set('X-CORS-Ninja-Final-URL', finalUrl.href);
	headers.set('X-CORS-Ninja-Processing-Time', `${Date.now() - startTime}ms`);
	headers.set('Access-Control-Expose-Headers', [...headers.keys()].join(', '));
	setCorsHeaders(headers, request);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Tells the owner whether the proxy is ready. Doesn't show the list of sites, because anyone can open this page. */
function statusPage({ origin }: URL, { allowedTargets }: Config): Response {
	const state = !allowedTargets.length
		? 'It refuses every request until you list the sites it may call. Set ALLOWED_TARGETS in wrangler.jsonc, then deploy again.'
		: allowedTargets.includes('*')
			? 'Warning: ALLOWED_TARGETS is *, so strangers can use this proxy to attack other sites. List only the sites you need.'
			: 'It is ready, and only calls the sites on its list.';
	const text = [
		`CORS Ninja ${VERSION} is running.`,
		state,
		`Use it like this: ${origin}/proxy?url=https%3A%2F%2Fapi.example.com%2Fdata`,
		'Help: https://github.com/harshraj001/Cors-Ninja/tree/main/proxy',
	].join('\n\n');
	return new Response(`${text}\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const config = readConfig(env);

		if (request.method === 'OPTIONS') return preflight(request);
		if (url.pathname === '/') return statusPage(url, config);
		if (url.pathname !== '/proxy') return errorResponse('Not found. Use /proxy?url= followed by an encoded address.', 404);

		try {
			return await handleProxy(request, url, env, config);
		} catch (error) {
			if (error instanceof ProxyError) return errorResponse(error.message, error.status);
			console.error('Proxy request failed:', error);
			return errorResponse('The target could not be reached.', 502);
		}
	},
} satisfies ExportedHandler<Env>;
