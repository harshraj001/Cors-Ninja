const $ = (id) => document.getElementById(id);
/** Only on the home page. */
const ninja = $('ninja');

// --- Copy buttons ---

for (const button of document.querySelectorAll('[data-copy]')) {
	const label = button.textContent;
	button.addEventListener('click', async () => {
		try {
			await navigator.clipboard.writeText($(button.dataset.copy).textContent);
			button.textContent = 'Copied';
			cheer(true);
		} catch {
			button.textContent = 'Select the text to copy it';
		}
		button.disabled = true;
		setTimeout(() => {
			button.textContent = label;
			button.disabled = false;
			cheer(false);
		}, 1500);
	});
}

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

function cheer(isHappy) {
	if (ninja) ninja.dataset.mood = isHappy ? 'happy' : '';
}

if (ninja) {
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

	const deployButton = document.querySelector('.pitch .button');
	for (const event of ['pointerenter', 'focus']) deployButton.addEventListener(event, () => cheer(true));
	for (const event of ['pointerleave', 'blur']) deployButton.addEventListener(event, () => cheer(false));
}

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
