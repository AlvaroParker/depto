/** A browser navigation needs recovery guidance even when the page itself cannot render. */
export function unavailablePageResponse(
	message = "No pudimos comprobar tu sesión. Vuelve a cargar la página en unos segundos.",
) {
	return new Response(message, {
		headers: { "Cache-Control": "no-store", "Retry-After": "5" },
		status: 503,
	});
}
