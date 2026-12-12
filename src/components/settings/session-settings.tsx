"use client";

import { LoaderCircle, LogOut, Monitor, MonitorSmartphone, Smartphone } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { LocalDateTime } from "@/components/ui/local-date-time";
import { endOtherSessions, endSession } from "@/lib/api/account-access";
import type { SessionPolicy } from "@/lib/auth/session-policy";
import type { AccountSession } from "@/lib/types/account-session";
import { formatCount } from "@/lib/util/format";

/** Enough to spot something odd at a glance; the rest are one press away. */
const COLLAPSED_COUNT = 5;

interface SessionSettingsProps {
	policy: SessionPolicy;
	/** Null when the list could not be loaded. */
	sessions: AccountSession[] | null;
}

export function SessionSettings({ policy, sessions }: SessionSettingsProps) {
	const router = useRouter();
	const [endedIds, setEndedIds] = useState<ReadonlySet<string>>(new Set());
	const [endingId, setEndingId] = useState<string | null>(null);
	const [confirmingAll, setConfirmingAll] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState<ReactNode>(null);
	const [pending, startTransition] = useTransition();
	const noticeRef = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (notice) noticeRef.current?.focus();
	}, [notice]);

	const open = (sessions ?? []).filter(({ id }) => !endedIds.has(id));
	const others = open.filter(({ current }) => !current);
	const visible = expanded ? open : open.slice(0, COLLAPSED_COUNT);

	function finish(ended: AccountSession[], message: ReactNode) {
		setEndedIds((current) => new Set([...current, ...ended.map(({ id }) => id)]));
		setNotice(message);
		router.refresh();
	}

	function end(session: AccountSession) {
		setError("");
		setNotice("");
		setEndingId(session.id);
		startTransition(async () => {
			const result = await endSession(session.id);
			if (result.err) setError(result.val.message);
			else
				finish(
					[session],
					<>
						Cerraste la sesión en {session.deviceLabel} iniciada el{" "}
						<LocalDateTime value={session.createdAt} />.
					</>,
				);
			setEndingId(null);
		});
	}

	function endOthers() {
		setError("");
		startTransition(async () => {
			const result = await endOtherSessions();
			if (result.err) {
				setError(result.val.message);
				return;
			}
			setConfirmingAll(false);
			finish(others, "Cerraste las demás sesiones. Solo queda abierta la de este dispositivo.");
		});
	}

	function closeDialog() {
		if (pending) return;
		setConfirmingAll(false);
		setError("");
	}

	return (
		<section
			aria-labelledby="session-settings-title"
			className="border-line bg-paper/85 shadow-card mt-8 max-w-full min-w-0 rounded-3xl border p-4 sm:p-7"
		>
			<div className="flex min-w-0 flex-wrap items-start gap-4">
				<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
					<MonitorSmartphone aria-hidden size={21} />
				</span>
				<div className="min-w-0 flex-1 basis-32">
					<h2 className="font-display text-2xl font-semibold" id="session-settings-title">
						Sesiones abiertas
					</h2>
					<p className="text-ink-muted mt-1 text-sm leading-6">
						Un dispositivo recordado sigue conectado{" "}
						{formatCount(policy.rememberedDays, "día", "días")}. Los demás se desconectan tras{" "}
						{formatCount(policy.idleHours, "hora", "horas")} sin uso, o un día después de ingresar.
						Si no reconoces una sesión, ciérrala y cambia tu contraseña.
					</p>
				</div>
			</div>

			{sessions === null ? (
				<p className="text-danger mt-5 text-sm" role="alert">
					No pudimos cargar tus sesiones. Recarga la página para intentarlo de nuevo.
				</p>
			) : (
				<>
					<div className="mt-4 min-h-10 sm:min-h-5">
						{notice ? (
							<p
								className="text-positive-strong text-sm outline-none"
								ref={noticeRef}
								role="status"
								tabIndex={-1}
							>
								{notice}
							</p>
						) : error && !confirmingAll ? (
							<p className="text-danger text-sm" role="alert">
								{error}
							</p>
						) : null}
					</div>
					<ul className="divide-line border-line mt-2 divide-y border-y">
						{visible.map((session) => {
							const Icon = /iPhone|iPad|Android/.test(session.deviceLabel) ? Smartphone : Monitor;
							const ending = pending && endingId === session.id;
							return (
								<li
									className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
									key={session.id}
								>
									<div className="flex min-w-0 items-start gap-3">
										<Icon aria-hidden className="text-ink-muted mt-0.5 shrink-0" size={18} />
										<div className="min-w-0">
											<div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
												<h3 className="text-sm font-semibold [overflow-wrap:anywhere]">
													{session.deviceLabel}
												</h3>
												{session.current ? <Badge tone="paid">Este dispositivo</Badge> : null}
												{session.remembered ? <Badge>Recordado</Badge> : null}
											</div>
											<p
												className="text-ink-muted mt-1 text-xs leading-5"
												id={`session-info-${session.id}`}
											>
												<span className="sr-only">
													{session.remembered
														? "Dispositivo recordado. "
														: "Dispositivo sin recordar. "}
												</span>
												{session.current ? null : (
													<>
														Última actividad: <LocalDateTime value={session.lastSeenAt} />
														<br />
													</>
												)}
												Ingreso: <LocalDateTime value={session.createdAt} />
												<br />
												{session.remembered ? "Se cierra el " : "Sin uso, se cierra el "}
												<LocalDateTime value={session.expiresAt} />
											</p>
										</div>
									</div>
									{session.current ? null : (
										<Button
											aria-describedby={`session-info-${session.id}`}
											aria-label={`Cerrar sesión en ${session.deviceLabel}`}
											className="w-full shrink-0 sm:w-auto"
											disabled={pending}
											onClick={() => end(session)}
											variant="secondary"
										>
											{ending ? (
												<LoaderCircle aria-hidden className="animate-spin" size={16} />
											) : (
												<LogOut aria-hidden size={16} />
											)}
											{ending ? "Cerrando…" : "Cerrar sesión"}
										</Button>
									)}
								</li>
							);
						})}
					</ul>
					<div className="mt-5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
						{open.length > COLLAPSED_COUNT ? (
							<Button
								aria-expanded={expanded}
								onClick={() => setExpanded((value) => !value)}
								variant="ghost"
							>
								{expanded ? "Mostrar menos" : `Mostrar las ${open.length} sesiones`}
							</Button>
						) : others.length === 0 ? (
							<p className="text-ink-muted text-sm">No hay otras sesiones abiertas.</p>
						) : (
							<span />
						)}
						{others.length > 0 ? (
							<Button
								disabled={pending}
								onClick={() => {
									setError("");
									setNotice("");
									setConfirmingAll(true);
								}}
								variant="secondary"
							>
								Cerrar las demás sesiones
							</Button>
						) : null}
					</div>
				</>
			)}

			<Dialog
				description="Este dispositivo y tus aplicaciones conectadas no cambian."
				fallbackFocus={noticeRef}
				onClose={closeDialog}
				open={confirmingAll}
				title="Cerrar las demás sesiones"
			>
				<p className="text-sm leading-6">
					{others.length === 1
						? "Se cerrará 1 sesión. Habrá que ingresar de nuevo en ese dispositivo."
						: `Se cerrarán ${others.length} sesiones. Habrá que ingresar de nuevo en esos dispositivos.`}
				</p>
				{error ? (
					<p className="text-danger mt-4 text-sm" role="alert">
						{error}
					</p>
				) : null}
				<div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
					<Button disabled={pending} onClick={closeDialog} variant="secondary">
						Cancelar
					</Button>
					<Button disabled={pending} onClick={endOthers} variant="danger">
						{pending ? "Cerrando sesiones…" : "Cerrar las demás sesiones"}
					</Button>
				</div>
			</Dialog>
		</section>
	);
}
