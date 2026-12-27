/** Decides which URLs the proxy is willing to fetch. */

export class ProxyError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** Private, loopback, link-local and other ranges that are not on the public internet. */
const PRIVATE_IPV4 =
	/^(0|10|127)\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.0\.0\.|^192\.168\.|^198\.1[89]\.|^(22[4-9]|2[345]\d)\./;
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;
const LOCAL_NAME = /(^|\.)(localhost|local|internal)$/;
/** Public IPv6 addresses all start with 2 or 3. Two old ranges there, 6to4 and Teredo, hold an IPv4 address that can be a private one. */
const PUBLIC_IPV6 = /^\[(?!2002:|2001:(0:|:))[23]/;

/** The name of a site, without the dot that may end it: "example.com." is the same place as "example.com". */
export const siteName = ({ hostname }: URL): string => hostname.replace(/\.+$/, '');

function isPrivateHost(host: string): boolean {
	// The URL parser has already turned forms like 2130706433 or 0x7f.1 into 127.0.0.1
	if (host.startsWith('[')) return !PUBLIC_IPV6.test(host);
	return LOCAL_NAME.test(host) || (IPV4.test(host) && PRIVATE_IPV4.test(host));
}

export function isIpAddress(host: string): boolean {
	return host.startsWith('[') || IPV4.test(host);
}

/**
 * Everything after ?url= when the URL was not encoded. Encoding escapes "://", so finding it means the rest of the query,
 * including any "&", belongs to the target. Some encoders leave "://" alone, but they always escape "=" and "&".
 */
function unencodedTarget(search: string): string | undefined {
	const rest = /^\?url=(https?:\/\/.*)$/i.exec(search)?.[1];
	const isEncoded = rest && /%(3d|26)/i.test(rest) && !/[=&]/.test(rest);
	return isEncoded ? undefined : rest;
}

/** Finds the target in the query string, forgiving a missing scheme and a URL that was encoded twice or not at all. */
export function parseTarget(search: string): URL {
	let target = unencodedTarget(search) ?? new URLSearchParams(search).get('url')?.trim();
	if (!target) throw new ProxyError(400, 'Missing target URL. Use /proxy?url=https://example.com');
	try {
		if (/^https?%3a/i.test(target)) target = decodeURIComponent(target);
		if (!/^(https?:|[a-z][a-z\d+.-]*:\/\/)/i.test(target)) target = `https://${target.replace(/^\/\//, '')}`;
		return new URL(target);
	} catch {
		throw new ProxyError(400, 'The url parameter is not a valid URL. Encode it with encodeURIComponent().');
	}
}

export interface TargetRules {
	/** Domains the proxy may call, or * for all. Empty until the owner fills it in, and then nothing is allowed. */
	allowedTargets: string[];
	blockedDomains: string[];
}

/** Whether the host is one of the domains, or a subdomain of one. */
const isListed = (host: string, domains: string[]) => domains.some((domain) => host === domain || host.endsWith(`.${domain}`));

/** Throws unless the URL is a public http(s) address that the owner allows. Runs again on every redirect. */
export function assertAllowed(target: URL, proxyHost: string, { allowedTargets, blockedDomains }: TargetRules): void {
	const host = siteName(target);
	if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new ProxyError(403, 'Only http and https URLs can be proxied.');
	if (target.username || target.password) throw new ProxyError(403, 'URLs containing a username or password are not allowed.');
	if (isPrivateHost(host)) throw new ProxyError(403, 'Private and local addresses cannot be proxied.');
	if (host === proxyHost) throw new ProxyError(403, 'The proxy cannot call itself.');
	if (isListed(host, blockedDomains)) throw new ProxyError(403, 'This domain is blocked.');
	if (!allowedTargets.length)
		throw new ProxyError(403, 'This proxy is not set up yet. Its owner has to list the sites it may call in ALLOWED_TARGETS.');
	if (!allowedTargets.includes('*') && !isListed(host, allowedTargets))
		throw new ProxyError(403, `This proxy may not call ${host}. Its owner can add it to ALLOWED_TARGETS.`);
}
