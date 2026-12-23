"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { LocalDateTime } from "@/components/ui/local-date-time";
import { useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { apiRequest } from "@/lib/api/client";
import type { OAuthGrantSummary } from "@/lib/types/oauth";

const scopeLabels: Record<string, string> = {
	"drafts:read": "Lectura de borradores",
	"drafts:write": "Cambios en borradores",
	"bills:observe": "Envío de avisos de boletas para revisión",
	"bills:read": "Lectura de las cuentas del mes",
	"budgets:read": "Lectura de presupuestos y proyecciones",
	"expenses:read": "Lectura de gastos, productos y precios",
	"expenses:write": "Cambios en gastos",
	"reimbursements:preview": "Cálculo previo de tus pagos",
	"reimbursements:write": "Cambios en reembolsos",
	"settlements:read": "Lectura de deudas de la casa y cómo simplificarlas",
	"statements:read": "Lectura de tus estados de cuenta",
	offline_access: "Conexión persistente",
};

const connectionStatusLabels: Record<OAuthGrantSummary["status"], string> = {
	active: "Conexión activa",
	refreshable: "Conexión disponible: la aplicación puede renovar el acceso",
	awaiting_exchange: "Esperando que la aplicación complete la conexión",
	expired: "Conexión vencida: vuelve a conectar desde la aplicación",
};

interface GrantList {
	grants: OAuthGrantSummary[] | null;
	/** The last list that came with the page, whether or not it is the one shown. */
	page: OAuthGrantSummary[] | null;
	/**
	 * Where the shown grants come from. `checking` and `unchecked` keep them after a page brought a
	 * list that could be older or newer: the first is reading again, the second could not.
	 */
	source: "page" | "read" | "checking" | "unchecked";
}

/** Returns `null` when the list could not be read. */
async function fetchGrants(): Promise<OAuthGrantSummary[] | null> {
	const result = await apiRequest<{ grants: OAuthGrantSummary[] }>("/api/oauth/grants", {
		cache: "no-store",
		signal: AbortSignal.timeout(8000),
	});
	return result.ok && Array.isArray(result.val?.grants) ? result.val.grants : null;
}

export function ConnectedApplications({
	initialGrants,
}: {
	initialGrants: OAuthGrantSummary[] | null;
}) {
	const [disconnected, setDisconnected] = useState<string[]>([]);
	const [list, setList] = useState<GrantList>({
		grants: initialGrants,
		page: initialGrants,
		source: "page",
	});
	if (list.page !== initialGrants) {
		if (list.source === "page") {
			setList({ grants: initialGrants, page: initialGrants, source: "page" });
		} else {
			// A page still showing a closed grant predates the disconnect, and so the list read after
			// it. Any other page could be older or newer than that list.
			const stale = initialGrants?.some(({ id }) => disconnected.includes(id));
			setList({ ...list, page: initialGrants, source: stale ? list.source : "checking" });
		}
	}
	const grants = list.grants?.filter((grant) => !disconnected.includes(grant.id));
	const pageShowsGrants = initialGrants?.some(({ id }) => !disconnected.includes(id));
	const [disconnectingGrant, setDisconnectingGrant] = useState<OAuthGrantSummary | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<{ done: boolean; text: string; clientId?: string } | null>(
		null,
	);
	const noticeRef = useRef<HTMLParagraphElement>(null);
	const [pending, startTransition] = useTransition();
	const gesture = useConfirmationGesture();
	const detailsId = useId();
	const pageGrants = useRef(initialGrants);
	useEffect(() => {
		pageGrants.current = initialGrants;
	}, [initialGrants]);

	// A read that starts after the page arrived is newer than both lists. Another page, or the list
	// read after a disconnect, replaces it.
	useEffect(() => {
		if (list.source !== "checking") return;
		void fetchGrants().then((grants) => {
			setList((shown) => {
				if (shown !== list) return shown;
				return grants ? { ...shown, grants, source: "read" } : { ...shown, source: "unchecked" };
			});
		});
	}, [list]);

	/** Reads again if the page brought its own list meanwhile: either of the two could be older. */
	async function readGrants(): Promise<GrantList> {
		for (;;) {
			const page = pageGrants.current;
			const grants = await fetchGrants();
			if (pageGrants.current === page) return { grants, page, source: "read" };
		}
	}

	function disconnect() {
		if (!disconnectingGrant) return;
		const grant = disconnectingGrant;
		setError(null);
		startTransition(async () => {
			const result = await apiRequest<null>(`/api/oauth/grants/${encodeURIComponent(grant.id)}`, {
				method: "DELETE",
				signal: AbortSignal.timeout(8000),
			});
			const failure = result.err ? result.val : null;
			const alreadyInactive = failure?.code === "GRANT_NOT_FOUND";
			const { httpStatus = 0 } = failure ?? {};
			if (failure && !alreadyInactive && httpStatus >= 400 && httpStatus < 500) {
				// Only this attempt is known to have changed nothing. An earlier one may have worked.
				const reason =
					httpStatus === 401
						? "Tu sesión terminó o cambió de cuenta. Vuelve a cargar la página para ingresar."
						: failure.message;
				setError(`Este intento no desconectó ${grant.clientName}. ${reason}`);
				return;
			}

			// The application may have been connected again before any answer arrived, even a successful
			// one. Only a list read now says what has access.
			const uncertain = Boolean(failure) && !alreadyInactive;
			const current = await readGrants();
			setList(current);
			if (current.grants?.some(({ id }) => id === grant.id)) {
				setNotice(null);
				setError(
					`No pudimos confirmar la desconexión de ${grant.clientName}. Esta conexión sigue en tu lista. Inténtalo nuevamente.`,
				);
				return;
			}
			if (uncertain && !current.grants) {
				const unknown = `No pudimos confirmar si se cerró esta conexión de ${grant.clientName} con ${grant.householdName}.`;
				// Stays on the page if the person closes the dialog without retrying.
				setNotice({ done: false, text: unknown });
				setError(
					`${unknown} ${failure?.code === "NETWORK_ERROR" ? "Revisa tu conexión a internet e inténtalo" : "Inténtalo"} nuevamente.`,
				);
				return;
			}
			setDisconnected((ids) => [...ids, grant.id]);
			setDisconnectingGrant(null);
			if (failure) {
				setNotice({
					done: false,
					text: `La conexión anterior de ${grant.clientName} con ${grant.householdName} ya no está activa.${current.grants ? " Revisa la lista de conexiones actuales." : ""}`,
				});
				return;
			}
			setNotice({
				clientId: grant.clientId,
				done: true,
				text: `Se cerró esta conexión de ${grant.clientName} con ${grant.householdName}.`,
			});
		});
	}

	function closeDialog() {
		if (pending) return;
		setDisconnectingGrant(null);
		setError(null);
	}

	return (
		<section aria-labelledby="connected-apps-title" className="mt-10">
			<h2 id="connected-apps-title" className="font-display text-2xl font-semibold">
				Aplicaciones conectadas
			</h2>
			<p className="text-ink-muted mt-2 text-sm">
				Estas aplicaciones pueden acceder a tu información según los permisos que aprobaste.
			</p>
			{notice ? (
				<p
					className={`mt-4 text-sm break-words ${notice.done ? "text-positive-strong" : "text-ink"}`}
					role="status"
					ref={noticeRef}
					tabIndex={-1}
				>
					{notice.text}
					{notice.clientId && grants?.some(({ clientId }) => clientId === notice.clientId)
						? " La aplicación tiene otra conexión, que sigue en la lista."
						: null}
				</p>
			) : null}
			{!grants || (grants.length === 0 && list.source === "unchecked") ? (
				<p className="text-danger mt-5 text-sm" role="alert">
					No pudimos cargar tus aplicaciones conectadas.{" "}
					<a className="underline underline-offset-2" href="">
						Volver a intentar
					</a>
				</p>
			) : grants.length === 0 ? (
				<p className="border-line bg-paper text-ink-muted mt-5 rounded-2xl border p-5 text-sm">
					{list.source === "checking" && pageShowsGrants
						? "Comprobando tus aplicaciones conectadas…"
						: "No hay aplicaciones conectadas. Las aplicaciones que autorices aparecerán aquí."}
				</p>
			) : (
				<ul className="mt-5 space-y-4">
					{grants.map((grant) => (
						<li className="border-line bg-paper rounded-2xl border p-5" key={grant.id}>
							<div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
								<div className="min-w-0 flex-1">
									<h3 className="font-bold break-words">{grant.clientName}</h3>
									<p className="text-ink-muted mt-1 text-sm break-words">
										Casa: {grant.householdName}
									</p>
									<p className="text-ink-muted mt-1 text-xs" id={`registration-${grant.id}`}>
										Registro de la aplicación:{" "}
										<code className="text-ink font-mono break-all" translate="no">
											{grant.clientId}
										</code>
									</p>
									<p className="mt-2 text-sm">{connectionStatusLabels[grant.status]}</p>
									{grant.refreshReuseDetected ? (
										<p className="text-ink-muted mt-1 text-sm">
											La aplicación reutilizó una credencial anterior. Por seguridad, debes volver a
											conectarla.
										</p>
									) : null}
									{grant.refreshExpiresAt ? (
										<p className="text-ink-muted mt-1 text-xs">
											Puede renovar el acceso hasta el{" "}
											<LocalDateTime value={grant.refreshExpiresAt} />.
										</p>
									) : grant.status === "active" && grant.accessExpiresAt ? (
										<p className="text-ink-muted mt-1 text-xs">
											Acceso hasta el <LocalDateTime value={grant.accessExpiresAt} />. Esta conexión
											no tiene renovación automática.
										</p>
									) : null}
									<p className="text-ink-muted mt-1 text-xs" id={`connected-${grant.id}`}>
										Conectada el <LocalDateTime value={grant.createdAt} />
									</p>
									<p className="text-ink-muted mt-1 text-xs">
										Último uso:{" "}
										{grant.lastUsedAt ? (
											<LocalDateTime value={grant.lastUsedAt} />
										) : (
											"Aún no utilizada"
										)}
									</p>
									<ul aria-label="Permisos concedidos" className="mt-3 flex flex-wrap gap-2">
										{grant.scopes.map((scope) => (
											<li
												className="bg-accent/10 text-accent-strong rounded-full px-3 py-1 text-xs"
												id={`permission-${grant.id}-${scope}`}
												key={scope}
											>
												{scopeLabels[scope] ?? scope}
											</li>
										))}
									</ul>
								</div>
								<Button
									aria-describedby={[
										`connected-${grant.id}`,
										...grant.scopes.map((scope) => `permission-${grant.id}-${scope}`),
										`registration-${grant.id}`,
									].join(" ")}
									aria-label={`Desconectar aplicación ${grant.clientName} de ${grant.householdName}`}
									disabled={pending}
									onClick={(event) => {
										gesture.remember(event);
										setError(null);
										setNotice(null);
										setDisconnectingGrant(grant);
									}}
									type="button"
									variant="secondary"
								>
									Desconectar aplicación
								</Button>
							</div>
						</li>
					))}
				</ul>
			)}
			{grants?.length && list.source === "unchecked" ? (
				<p className="text-ink mt-4 text-sm" role="status">
					No pudimos comprobar si esta lista sigue al día.{" "}
					<a className="underline underline-offset-2" href="">
						Volver a intentar
					</a>
				</p>
			) : null}
			<Dialog
				fallbackFocus={noticeRef}
				description={
					disconnectingGrant
						? `Esta conexión de ${disconnectingGrant.clientName} ya no podrá consultar tus datos ni actuar en tu nombre en ${disconnectingGrant.householdName}. Esto no afecta a otras conexiones.`
						: undefined
				}
				onClose={closeDialog}
				open={Boolean(disconnectingGrant)}
				title="Desconectar aplicación"
			>
				{disconnectingGrant ? (
					<div className="text-ink-muted mb-4 space-y-2 text-sm break-words" id={detailsId}>
						<p>
							Conectada el <LocalDateTime value={disconnectingGrant.createdAt} />.{" "}
							{disconnectingGrant.scopes.map((scope) => scopeLabels[scope] ?? scope).join(" · ")}
						</p>
						<p>
							Registro de la aplicación:{" "}
							<code className="text-ink font-mono break-all" translate="no">
								{disconnectingGrant.clientId}
							</code>
						</p>
					</div>
				) : null}
				{error ? (
					<p className="text-danger mb-4 text-sm" role="alert">
						{error}
					</p>
				) : null}
				<div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
					<Button disabled={pending} onClick={closeDialog} variant="secondary">
						Cancelar
					</Button>
					<Button
						aria-describedby={detailsId}
						disabled={pending}
						variant="danger"
						onPointerDown={gesture.onPointerDown}
						onClick={(event) => {
							if (gesture.accept(event)) disconnect();
						}}
					>
						{pending ? "Desconectando aplicación…" : "Desconectar aplicación"}
					</Button>
				</div>
			</Dialog>
		</section>
	);
}
