// Order matters: most browsers also claim to be Chrome or Safari.
const BROWSERS: ReadonlyArray<[RegExp, string]> = [
	[/Edg(?:e|A|iOS)?\//, "Edge"],
	[/OPR\/|Opera/, "Opera"],
	[/SamsungBrowser\//, "Samsung Internet"],
	[/Firefox\/|FxiOS\//, "Firefox"],
	[/Chrome\/|CriOS\//, "Chrome"],
	[/Safari\//, "Safari"],
];

const DEVICES: ReadonlyArray<[RegExp, string]> = [
	[/iPhone/, "iPhone"],
	[/iPad/, "iPad"],
	[/Android/, "Android"],
	[/CrOS/, "ChromeOS"],
	[/Windows/, "Windows"],
	[/Macintosh|Mac OS X/, "Mac"],
	[/Linux/, "Linux"],
];

/** A short name people can recognize in their session list. The full user agent is not kept. */
export function describeDevice(userAgent: string | null): string {
	const match = (entries: ReadonlyArray<[RegExp, string]>) =>
		entries.find(([pattern]) => pattern.test(userAgent ?? ""))?.[1];
	const browser = match(BROWSERS);
	const device = match(DEVICES);
	if (browser && device) return `${browser} en ${device}`;
	if (device) return `Navegador en ${device}`;
	return browser ?? "Dispositivo no identificado";
}
