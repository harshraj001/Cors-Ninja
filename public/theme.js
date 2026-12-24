// Runs before the page is drawn, so it never flashes in the wrong colours

const systemIsDark = matchMedia('(prefers-color-scheme: dark)');

function showTheme(theme) {
	document.documentElement.dataset.theme = theme;
	document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#1d1f2a' : '#ffffff';
}

/** Null until the visitor uses the switch, or when the browser blocks storage. */
function savedTheme() {
	try {
		return localStorage.getItem('theme');
	} catch {
		return null;
	}
}

function followSystem() {
	showTheme(savedTheme() ?? (systemIsDark.matches ? 'dark' : 'light'));
}

systemIsDark.addEventListener('change', followSystem);
followSystem();
