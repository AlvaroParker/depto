"use client";

import { useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { LocalDateTime } from "@/components/ui/local-date-time";
import { apiRequest } from "@/lib/api/client";
import type { OAuthGrantSummary } from "@/lib/types/oauth";

const scopeLabels: Record<string, string> = {
	"drafts:read": "Lectura de borradores",
	"drafts:write": "Cambios en borradores",
	"expenses:read": "Lectura de gastos",
	"expenses:write": "Cambios en gastos",
	"reimbursements:write": "Cambios en reembolsos",
	offline_access: "Conexión persistente",
};

const connectionStatusLabels: Record<OAuthGrantSummary["status"], string> = {
	active: "Conexión activa",
	refreshable: "Conexión disponible: la aplicación puede renovar el acceso",
	awaiting_exchange: "Esperando que la aplicación complete la conexión",
	expired: "Conexión vencida: vuelve a conectar desde la aplicación",
};

export function ConnectedApplications({
	initialGrants,
}: {
	initialGrants: OAuthGrantSummary[] | null;
}) {
	const [disconnected, setDisconnected] = useState<string[]>([]);
	// A list fetched here holds until the page brings a newer one. `null` when it could not be loaded.
	const [reloaded, setReloaded] = useState<{
		grants: OAuthGrantSummary[] | null;
		instead: OAuthGrantSummary[] | null;
	}>();
	const latestGrants =
		reloaded && reloaded.instead === initialGrants ? reloaded.grants : initialGrants;
	const grants = latestGrants?.filter((grant) => !disconnected.includes(grant.id));
	const [disconnectingGrant, setDisconnectingGrant] = useState<OAuthGrantSummary | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<{ done: boolean; text: string } | null>(null);
	const noticeRef = useRef<HTMLParagraphElement>(null);
	const [pending, startTransition] = useTransition();

	function disconnect() {
		if (!disconnectingGrant) return;
		const grant = disconnectingGrant;
		setError(null);
		startTransition(async () => {
			const result = await apiRequest<null>(`/api/oauth/grants/${encodeURIComponent(grant.id)}`, {
				method: "DELETE",
			});
			// This connection ended before: by an attempt whose answer was lost, or because the application
			// was connected again, which replaces it. Only the current list says whether it has access.
			const alreadyInactive = result.err && result.val.code === "GRANT_NOT_FOUND";
			if (result.err && !alreadyInactive) {
				setError(
					result.val.code === "NETWORK_ERROR"
						? `No pudimos desconectar ${grant.clientName}. Revisa tu conexión e inténtalo nuevamente.`
						: `No pudimos desconectar ${grant.clientName}. Inténtalo nuevamente.`,
				);
				return;
			}
			if (alreadyInactive) {
				const current = await apiRequest<{ grants: OAuthGrantSummary[] }>("/api/oauth/grants");
				setReloaded({ grants: current.ok ? current.val.grants : null, instead: initialGrants });
			}
			setDisconnected((current) => [...current, grant.id]);
			setDisconnectingGrant(null);
			setNotice(
				alreadyInactive
					? {
							done: false,
							text: `La conexión anterior de ${grant.clientName} con ${grant.householdName} ya no estaba activa. Revisa la lista de conexiones actuales.`,
						}
					: {
							done: true,
							text: `Se cerró esta conexión de ${grant.clientName} con ${grant.householdName}.`,
						},
			);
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
				</p>
			) : null}
			{!grants ? (
				<p className="text-danger mt-5 text-sm" role="alert">
					No pudimos cargar tus aplicaciones conectadas.{" "}
					<a className="underline underline-offset-2" href="">
						Volver a intentar
					</a>
				</p>
			) : grants.length === 0 ? (
				<p className="border-line bg-paper text-ink-muted mt-5 rounded-2xl border p-5 text-sm">
					No hay aplicaciones conectadas. Las aplicaciones que autorices aparecerán aquí.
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
									].join(" ")}
									aria-label={`Desconectar aplicación ${grant.clientName} de ${grant.householdName}`}
									disabled={pending}
									onClick={() => {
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
					<p className="text-ink-muted mb-4 text-sm break-words">
						Conectada el <LocalDateTime value={disconnectingGrant.createdAt} />.{" "}
						{disconnectingGrant.scopes.map((scope) => scopeLabels[scope] ?? scope).join(" · ")}
					</p>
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
					<Button disabled={pending} onClick={disconnect} variant="danger">
						{pending ? "Desconectando aplicación…" : "Desconectar aplicación"}
					</Button>
				</div>
			</Dialog>
		</section>
	);
}
