/**
 * Is this keydown part of an IME conversion (Japanese input and the like)?
 * The Enter that confirms a conversion must not also search, open or commit.
 * Chromium marks it with isComposing; WebKit (verTerm's WKWebView) may send it
 * after compositionend, with isComposing false but keyCode 229.
 */
export function composing(event: KeyboardEvent): boolean {
	return event.isComposing || event.keyCode === 229;
}
