/** `path` with the home folder `home` shortened to "~" (either separator: the view names Windows folders too). */
export function shortenHome(path: string, home: string): string {
	if (path === home) return "~";
	return path.startsWith(`${home}/`) || path.startsWith(`${home}\\`) ? `~${path.slice(home.length)}` : path;
}
