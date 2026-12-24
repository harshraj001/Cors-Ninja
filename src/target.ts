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
const LOCAL_NAME = /(^|\.)(localhost|local|internal)$/;

function isPrivateHost(host: string): boolean {
	// The URL parser has already turned forms like 2130706433 or 0x7f.1 into 127.0.0.1
	if (host.startsWith('[')) return !/^\[[23]/.test(host); // public IPv6 addresses all start with 2 or 3
	return LOCAL_NAME.test(host) || PRIVATE_IPV4.test(host);
}

export function parseTarget(raw: string): URL {
	try {
		return new URL(raw);
	} catch {
		throw new ProxyError(400, 'The url parameter is not a valid URL. Include https:// and encode it with encodeURIComponent().');
	}
}

/** Throws unless the URL is a public http(s) address that is not blocked. Runs again on every redirect. */
export function assertAllowed(target: URL, proxyHost: string, blockedDomains: string[]): void {
	const host = target.hostname.replace(/\.$/, '');
	if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new ProxyError(403, 'Only http and https URLs can be proxied.');
	if (target.username || target.password) throw new ProxyError(403, 'URLs containing a username or password are not allowed.');
	if (isPrivateHost(host)) throw new ProxyError(403, 'Private and local addresses cannot be proxied.');
	if (host === proxyHost) throw new ProxyError(403, 'The proxy cannot call itself.');
	if (blockedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))) throw new ProxyError(403, 'This domain is blocked.');
}
