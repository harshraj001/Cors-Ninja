const PROXY = `${location.origin}/proxy?url=`;
const TIMEOUT_MS = 30_000;
const MAX_SIZE = 10_000_000;
const MAX_TEXT = 500_000;
const MAX_HIGHLIGHT = 100_000;

const EXAMPLES = {
	json: { url: 'https://xkcd.com/info.0.json' },
	image: { url: 'https://www.gstatic.com/webp/gallery/1.jpg' },
	video: { url: 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4' },
	page: { url: 'https://example.com/' },
	post: {
		method: 'POST',
		url: 'https://postman-echo.com/post',
		headers: 'Content-Type: application/json',
		body: '{ "name": "shuriken" }',
	},
	private: { url: 'http://192.168.1.1/' },
	missing: { url: 'https://no-such-site.example/' },
};

/** Named groups become the CSS class of each match. */
const JSON_TOKENS = /(?<name>"(?:\\.|[^"\\])*"(?=\s*:))|(?<string>"(?:\\.|[^"\\])*")|(?<literal>\b(?:true|false|null)\b|-?\d[\d.eE+-]*)/g;
const JS_TOKENS = /(?<string>"(?:\\.|[^"\\])*")|(?<literal>\b(?:const|await)\b)|(?<name>\b\w+(?=\())/g;

const TEXT_TYPE = /^text\/|[/+.-](?:json|ndjson|xml|javascript|ecmascript|yaml|toml|graphql|sql|urlencoded|mpegurl)$/;

const $ = (id) => document.getElementById(id);
const form = $('request');
const method = $('method');
const url = $('url');
const headers = $('headers');
const body = $('body');

/** How the response should be read in the code sample: json, text or blob. */
let responseType = 'json';
let library = 'fetch';
/** The request in progress. A newer one replaces it. */
let current = null;
/** Addresses of the preview and the file to save, released when the next response arrives. */
let objectUrls = [];

const sendsBody = (name) => name !== 'GET' && name !== 'HEAD';

// --- Reading the form ---

function parseHeaders(text) {
	const result = [];
	for (const line of text.split('\n').filter((item) => item.trim())) {
		const colon = line.indexOf(':');
		const name = line.slice(0, colon).trim();
		const value = line.slice(colon + 1).trim();
		try {
			if (colon < 1) throw new TypeError();
			new Headers([[name, value]]);
		} catch {
			throw new Error(`This header isn't valid: "${line.trim()}". Write it as Name: value.`);
		}
		result.push([name, value]);
	}
	return result;
}

function withScheme(text) {
	const trimmed = text.trim();
	return trimmed && !/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? `https://${trimmed}` : trimmed;
}

function readRequest() {
	const target = withScheme(url.value);
	if (!target) throw new Error('Enter a URL to call.');
	if (!URL.canParse(target)) throw new Error("That isn't a valid URL. Try something like https://api.example.com/data.");
	const request = { method: method.value, url: target, headers: parseHeaders(headers.value) };
	if (sendsBody(request.method) && body.value) request.body = body.value;
	return request;
}

function showFormError(message) {
	$('form-error').textContent = message;
	$('form-error').hidden = !message;
	url.setAttribute('aria-invalid', String(Boolean(message)));
}

// --- Showing the outcome ---

function setLane(id, state, text) {
	$(id).dataset.state = state;
	$(id).querySelector('.outcome').textContent = text;
	if (id === 'proxied') $('ninja').dataset.mood = { running: 'busy', passed: 'happy', blocked: 'stern' }[state] ?? '';
}

function formatSize(bytes) {
	if (bytes < 1000) return `${bytes} bytes`;
	return bytes < 1_000_000 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** Colours text by building elements, never HTML, because responses come from untrusted sites. */
function highlight(text, tokens) {
	const fragment = document.createDocumentFragment();
	let end = 0;
	for (const { 0: token, index, groups } of text.matchAll(tokens)) {
		const span = document.createElement('span');
		span.className = Object.keys(groups).find((name) => groups[name]);
		span.textContent = token;
		fragment.append(text.slice(end, index), span);
		end = index + token.length;
	}
	fragment.append(text.slice(end));
	return fragment;
}

function prettyJson(text) {
	// Reformatting would change numbers too long for JavaScript, so those are shown untouched
	if (/\d{16}/.test(text)) return null;
	try {
		return JSON.stringify(JSON.parse(text), null, 2);
	} catch {
		return null;
	}
}

function showText(text) {
	const pre = document.createElement('pre');
	const json = text.length > MAX_TEXT ? null : prettyJson(text);
	pre.append(json && json.length < MAX_HIGHLIGHT ? highlight(json, JSON_TOKENS) : (json ?? text.slice(0, MAX_TEXT)));
	$('view-body').replaceChildren(pre);
}

function paragraph(text) {
	const p = document.createElement('p');
	p.textContent = text;
	return p;
}

function showMessage(text) {
	$('view-body').replaceChildren(paragraph(text));
}

function showSummary(status, ...details) {
	const badge = document.createElement('b');
	badge.textContent = status;
	badge.classList.toggle('bad', status >= 400);
	$('summary').replaceChildren(badge, ` ${details.filter(Boolean).join(' · ')}`);
}

function showHeaders(response) {
	const dl = document.createElement('dl');
	for (const [name, value] of response.headers) {
		const dt = document.createElement('dt');
		const dd = document.createElement('dd');
		dt.textContent = name;
		dd.textContent = value;
		dl.append(dt, dd);
	}
	$('view-headers').replaceChildren(dl);
}

function clearResponse(summary) {
	objectUrls.forEach((item) => URL.revokeObjectURL(item));
	objectUrls = [];
	$('save').hidden = true;
	$('summary').textContent = summary;
	$('view-body').replaceChildren();
	$('view-headers').replaceChildren();
}

/** Reads the body until it ends, gets too big or stops arriving, so no response can freeze the page. */
async function readBody(response, onProgress) {
	const chunks = [];
	let size = 0;
	let missing = '';
	const reader = response.body?.getReader();
	try {
		while (reader && !missing) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			size += value.length;
			onProgress(size);
			if (size > MAX_SIZE) missing = `Only the first ${formatSize(MAX_SIZE)} was loaded.`;
		}
		if (missing) await reader.cancel();
	} catch (error) {
		if (!size) throw error;
		missing = 'The rest did not arrive in time.';
	}
	return { bytes: new Uint8Array(await new Blob(chunks).arrayBuffer()), missing };
}

/** Without a known size, the bar only shows that something is happening. */
function showProgress(size, total) {
	const bar = $('progress');
	bar.classList.toggle('unknown', !total);
	bar.style.setProperty('--done', total ? Math.min(1, size / total) : 0);
}

/** Returns null for binary data. */
function decode(bytes, type, charset) {
	const isUnlabelled = !type || type === 'application/octet-stream';
	if (!TEXT_TYPE.test(type) && !isUnlabelled) return null;
	try {
		const text = new TextDecoder(isUnlabelled ? 'utf-8' : charset, { fatal: isUnlabelled }).decode(bytes);
		return isUnlabelled && text.includes('\0') ? null : text;
	} catch {
		return isUnlabelled ? null : new TextDecoder().decode(bytes);
	}
}

function objectUrl(bytes, type) {
	const result = URL.createObjectURL(new Blob([bytes], { type }));
	objectUrls.push(result);
	return result;
}

function showMedia(tag, bytes, type, isCurrent) {
	const media = document.createElement(tag);
	media.onerror = () => isCurrent() && showMessage(`Your browser can't show this kind of file (${type}). You can still save it.`);
	if (tag === 'img') media.alt = 'The image that came back';
	else media.controls = true;
	media.src = objectUrl(bytes, type);
	$('view-body').replaceChildren(media);
}

/** The file's name, as given by the site or taken from the address. */
function fileName(response, address, type) {
	const given = /filename="?([^";]+)/i.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
	if (given) return given;
	const last = new URL(response.headers.get('X-CORS-Ninja-Final-URL') ?? address).pathname.split('/').pop() || 'response';
	const ending = { 'text/html': '.html', 'application/json': '.json' }[type];
	const name = ending && !last.includes('.') ? last + ending : last;
	try {
		return decodeURIComponent(name);
	} catch {
		return name;
	}
}

async function showResponse(response, address, isCurrent, startedAt) {
	const [type, ...parameters] = (response.headers.get('Content-Type') ?? '').split(';').map((part) => part.trim().toLowerCase());
	const charset = parameters.find((part) => part.startsWith('charset='))?.slice(8).replaceAll('"', '');
	// The length of a compressed response says nothing about its real size
	const total = response.headers.has('Content-Encoding') ? 0 : Number(response.headers.get('Content-Length'));
	const { bytes, missing } = await readBody(response, (size) => {
		if (!isCurrent()) return;
		showProgress(size, total);
		$('summary').textContent = `${formatSize(size)} so far`;
	});
	if (!isCurrent()) return;

	const time = Math.round(performance.now() - startedAt);
	const size = bytes.length;
	const tag = { image: 'img', video: 'video', audio: 'audio' }[type.split('/')[0]];
	const text = tag === 'img' ? null : decode(bytes, type, charset);
	showSummary(response.status, `${time} ms`, formatSize(size), type);
	showHeaders(response);

	if (!size) showMessage('The response has no body.');
	else if (text !== null) showText(text);
	else if (tag && !missing) showMedia(tag, bytes, type, isCurrent);
	else showMessage(tag ? 'This file is too large to preview here.' : "There's no preview for this kind of file. You can save it instead.");

	if (missing) $('view-body').append(paragraph(missing));
	else if (text?.length > MAX_TEXT) $('view-body').append(paragraph(`Only the first ${formatSize(MAX_TEXT)} is shown. Save the file to see all of it.`));
	if (size && !missing) {
		// Saved as plain data, so opening the link can't run a page from another site here
		$('save').href = objectUrl(bytes, 'application/octet-stream');
		$('save').download = fileName(response, address, type);
		$('save').hidden = false;
	}

	responseType = text === null && size ? 'blob' : /json/.test(type) || (text && prettyJson(text)) ? 'json' : 'text';
	showCode();
}

// --- Sending ---

/** Tries the same request without the proxy, to show whether it is needed. */
async function tryDirect(request, signal, isCurrent) {
	const { hostname, protocol } = new URL(request.url);
	if (sendsBody(request.method)) return setLane('direct', 'skipped', `Skipped, so your ${request.method} isn't sent twice`);
	try {
		const response = await fetch(request.url, { ...request, credentials: 'omit', referrerPolicy: 'no-referrer', signal });
		response.body?.cancel();
		if (isCurrent()) setLane('direct', 'passed', `Got through too. ${hostname} already allows this page, so you don't need a proxy.`);
	} catch {
		if (!isCurrent()) return;
		const mixed = protocol === 'http:' && location.protocol === 'https:';
		const reason = mixed ? "A secure page can't call an http:// address." : `${hostname} hasn't given this page permission.`;
		setLane('direct', 'blocked', `Blocked by your browser. ${reason}`);
	}
}

async function send() {
	let request;
	try {
		request = readRequest();
	} catch (error) {
		showFormError(error.message);
		return;
	}
	showFormError('');
	url.value = request.url;
	showCode();

	current?.abort();
	const controller = new AbortController();
	const isCurrent = () => current === controller;
	current = controller;
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	const startedAt = performance.now();
	$('send').textContent = 'Sending…';
	setLane('direct', 'idle', 'Waiting');
	setLane('proxied', 'running', 'Sending');
	clearResponse('Waiting for the response.');
	showProgress(0, 0);
	$('progress').classList.add('active');

	try {
		const response = await fetch(PROXY + encodeURIComponent(request.url), { ...request, signal: controller.signal });
		if (!isCurrent()) return;
		// Only responses that came from the target carry this header
		if (response.headers.has('X-CORS-Ninja-Version')) {
			setLane('proxied', 'passed', `Got through. ${new URL(request.url).hostname} answered with ${response.status}.`);
			setLane('direct', 'running', 'Sending');
			await Promise.all([showResponse(response, request.url, isCurrent, startedAt), tryDirect(request, controller.signal, isCurrent)]);
		} else {
			const details = await response
				.clone()
				.json()
				.catch(() => null);
			if (!isCurrent()) return;
			setLane('proxied', 'blocked', `Stopped. ${details?.error?.message ?? 'The proxy returned an error.'}`);
			setLane('direct', 'skipped', 'Not tried');
			await showResponse(response, request.url, isCurrent, startedAt);
		}
	} catch {
		if (!isCurrent()) return;
		const message = controller.signal.aborted ? 'No answer within 30 seconds.' : 'The connection failed. Check that you are online.';
		setLane('proxied', 'blocked', message);
		setLane('direct', 'skipped', 'Not tried');
		clearResponse(message);
	} finally {
		clearTimeout(timer);
		if (isCurrent()) {
			current = null;
			$('send').textContent = 'Send';
			$('progress').classList.remove('active');
		}
	}
}

// --- Code sample ---

function codeFor(request) {
	const options = [];
	if (request.method !== 'GET') options.push(`method: ${JSON.stringify(request.method)}`);
	if (request.headers.length) {
		const entries = request.headers.map(([name, value]) => `    ${JSON.stringify(name)}: ${JSON.stringify(value)}`);
		options.push(`headers: {\n${entries.join(',\n')}\n  }`);
	}
	if (request.body) options.push(`${library === 'axios' ? 'data' : 'body'}: ${JSON.stringify(request.body)}`);
	if (library === 'axios' && responseType !== 'json') options.push(`responseType: "${responseType}"`);

	const call = `${library}(url${options.length ? `, {\n  ${options.join(',\n  ')}\n}` : ''});`;
	const lines = [
		`const target = ${JSON.stringify(request.url)};`,
		`const proxy = ${JSON.stringify(PROXY)};`,
		'const url = proxy + encodeURIComponent(target);',
		'',
	];
	if (library === 'axios') lines.push(`const { data } = await ${call}`);
	else lines.push(`const response = await ${call}`);
	if (library === 'fetch' && request.method !== 'HEAD') lines.push(`const data = await response.${responseType}();`);
	return lines.join('\n');
}

function showCode() {
	try {
		$('code').replaceChildren(highlight(codeFor(readRequest()), JS_TOKENS));
	} catch {
		// Half-typed input: keep the last valid sample
	}
}

// --- Events ---

function choose(attribute, value) {
	for (const button of document.querySelectorAll(`[data-${attribute}]`)) {
		button.setAttribute('aria-pressed', String(button.dataset[attribute] === value));
	}
}

function fillExample(name) {
	const example = EXAMPLES[name];
	method.value = example.method ?? 'GET';
	url.value = example.url;
	headers.value = example.headers ?? '';
	body.value = example.body ?? '';
	updateForm();
	choose('example', name);
}

function updateForm() {
	$('header-count').textContent = headers.value.split('\n').filter((line) => line.trim()).length || '';
	responseType = 'json';
	showFormError('');
	showCode();
	choose('example', null);
}

function scrollToTool() {
	$('try').scrollIntoView();
}

form.addEventListener('input', updateForm);
form.addEventListener('submit', (event) => {
	event.preventDefault();
	if (!current) send();
});

$('try-now').addEventListener('click', () => {
	scrollToTool();
	// On a phone this would open the keyboard over the result
	if (matchMedia('(hover: hover)').matches) url.focus({ preventScroll: true });
	if (!current) send();
});

document.addEventListener('click', async (event) => {
	const button = event.target.closest('button');
	if (!button) return;
	const { example, option, view, library: name, copy } = button.dataset;
	if (example) {
		if (!form.contains(button)) scrollToTool();
		fillExample(example);
		send();
	} else if (option) {
		choose('option', option);
		for (const item of ['examples', 'headers', 'body']) $(`option-${item}`).hidden = item !== option;
	} else if (view) {
		choose('view', view);
		$('view-body').hidden = view !== 'body';
		$('view-headers').hidden = view !== 'headers';
	} else if (name) {
		library = name;
		choose('library', name);
		showCode();
	} else if (copy) {
		const label = button.textContent;
		try {
			await navigator.clipboard.writeText($(copy).textContent);
			button.textContent = 'Copied';
		} catch {
			button.textContent = 'Select the text to copy it';
		}
		button.disabled = true;
		setTimeout(() => {
			button.textContent = label;
			button.disabled = false;
		}, 1500);
	}
});

// --- Dark mode (see theme.js) ---

const themeButton = document.querySelector('.theme-button');

function updateThemeButton() {
	themeButton.setAttribute('aria-pressed', String(document.documentElement.dataset.theme === 'dark'));
}

themeButton.addEventListener('click', () => {
	const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
	try {
		localStorage.setItem('theme', theme);
	} catch {
		// The choice then lasts until the page is closed
	}
	const change = () => {
		showTheme(theme);
		updateThemeButton();
	};
	if (document.startViewTransition) document.startViewTransition(change);
	else change();
});
systemIsDark.addEventListener('change', updateThemeButton);
updateThemeButton();

// --- Top menu ---

const menu = $('menu');
const menuButton = document.querySelector('.menu-button');

function toggleMenu(open) {
	menu.classList.toggle('open', open);
	menuButton.setAttribute('aria-expanded', String(open));
}

menuButton.addEventListener('click', () => toggleMenu(!menu.classList.contains('open')));
document.addEventListener('click', (event) => {
	if (!menuButton.contains(event.target)) toggleMenu(false);
});
document.addEventListener('keydown', (event) => {
	if (event.key !== 'Escape' || !menu.classList.contains('open')) return;
	toggleMenu(false);
	menuButton.focus();
});

const sections = [...document.querySelectorAll('main > section[id]')];
let marked = null;

/** Marks the link of the section being read. The last one is too short to reach the top, so the end of the page counts too. */
function markSection() {
	const isAtEnd = innerHeight + scrollY >= document.documentElement.scrollHeight - 2;
	const current = isAtEnd ? sections.at(-1) : sections.findLast((section) => section.getBoundingClientRect().top < innerHeight * 0.3);
	const link = current ? menu.querySelector(`[href="#${current.id}"]`) : null;
	if (link === marked) return;
	marked?.removeAttribute('aria-current');
	link?.setAttribute('aria-current', 'true');
	marked = link;
}

/** Runs at most once per frame, so fast events can't make the page stutter. */
function oncePerFrame(run) {
	let latest = null;
	return (event) => {
		if (!latest) {
			requestAnimationFrame(() => {
				run(latest);
				latest = null;
			});
		}
		latest = event;
	};
}

addEventListener('scroll', oncePerFrame(markSection), { passive: true });
markSection();

// --- Movement ---

const ninja = $('ninja');
let ninjaIsVisible = true;

new IntersectionObserver(([{ isIntersecting }]) => {
	ninjaIsVisible = isIntersecting;
	ninja.classList.toggle('away', !isIntersecting);
}).observe(ninja);

/** The ninja watches the pointer. */
const lookAt = oncePerFrame(({ clientX, clientY }) => {
	const { left, top, width, height } = ninja.getBoundingClientRect();
	const limit = (distance) => Math.max(-1, Math.min(1, distance / 400));
	$('eyes').style.translate = `${limit(clientX - left - width / 2) * 14}px ${limit(clientY - top - height / 2) * 7}px`;
});
addEventListener('pointermove', (event) => {
	if (ninjaIsVisible && event.pointerType === 'mouse') lookAt(event);
});

const stepObserver = new IntersectionObserver(
	(entries) => {
		for (const { target, isIntersecting } of entries) {
			if (!isIntersecting) continue;
			target.classList.remove('waiting');
			stepObserver.unobserve(target);
		}
	},
	{ threshold: 0.7 },
);
for (const step of document.querySelectorAll('.steps > li')) {
	step.classList.add('waiting');
	stepObserver.observe(step);
}

fillExample('json');
