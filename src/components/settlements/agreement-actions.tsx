"use client";

import { LoaderCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState, useTransition } from "react";
import { Err } from "ts-results";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { type ApiResult, apiRequest } from "@/lib/api/client";
import { formatMoney } from "@/lib/util/format";
import { AgreementTerms, listNames, type Term } from "./agreement-terms";

type Saved = { id: string; replayed: boolean };
type Failure = { message: string; uncertain: boolean };
export type Decision = "agree" | "withdraw" | "decline" | "close";

const UNCERTAIN =
	"No sabemos si tu respuesta llegó. Vuelve a intentarlo: no se registrará dos veces.";

export async function post(url: string, body: object): Promise<ApiResult<Saved>> {
	const result = await apiRequest<Saved>(url, { body: JSON.stringify(body), method: "POST" });
	if (result.ok && (typeof result.val?.id !== "string" || !result.val.id))
		return Err({ code: "INVALID_RESPONSE", message: UNCERTAIN });
	return result;
}

export const agreementUrl = ({ id, replayed }: Saved) =>
	`/settlements/${encodeURIComponent(id)}?aviso=${replayed ? "repetido" : "guardado"}`;

/**
 * Sends one request at a time. A lost answer can be retried as is: the server recognizes it.
 * A refusal means nothing changed and the review cannot be sent. Closing it shows the current page.
 */
export function useAgreementRequest() {
	const router = useRouter();
	const [pending, startTransition] = useTransition();
	const busy = useRef(false);
	const [failure, setFailure] = useState<Failure | null>(null);

	function send(
		request: () => Promise<ApiResult<Saved>>,
		finish: (saved: Saved) => { url: string; replace?: boolean },
		close: () => void,
		settled?: (uncertain: boolean) => void,
	) {
		if (busy.current) return;
		busy.current = true;
		setFailure(null);
		startTransition(async () => {
			const result = await request();
			busy.current = false;
			if (result.ok) {
				const { url, replace } = finish(result.val);
				// Close together with the fresh page, so the review never shows outdated terms.
				startTransition(() => {
					close();
					if (!replace) return router.push(url);
					router.replace(url, { scroll: false });
					router.refresh();
				});
				return;
			}
			const { httpStatus, message } = result.val;
			const uncertain = !httpStatus || httpStatus >= 500;
			settled?.(uncertain);
			setFailure({ message: uncertain ? UNCERTAIN : message, uncertain });
		});
	}

	/** Close the review. After a refusal, close it together with the current page. */
	function dismiss(close: () => void) {
		if (busy.current || pending) return;
		if (!failure || failure.uncertain) {
			setFailure(null);
			close();
			return;
		}
		startTransition(() => {
			setFailure(null);
			close();
			router.refresh();
		});
	}

	return { dismiss, failure, pending, reset: () => setFailure(null), send };
}

export function ConfirmDialog({
	children,
	confirmLabel,
	description,
	failure,
	onClose,
	onConfirm,
	open,
	pending,
	stale,
	title,
	variant = "primary",
}: {
	children: ReactNode;
	confirmLabel: string;
	description: string;
	failure: Failure | null;
	onClose: () => void;
	onConfirm: () => void;
	open: boolean;
	pending: boolean;
	/** The page behind changed after the review opened. */
	stale: boolean;
	title: string;
	variant?: "primary" | "danger";
}) {
	const gesture = useConfirmationGesture();
	const refused = (!!failure && !failure.uncertain) || (stale && !pending && !failure);
	const actions = useRef<HTMLDivElement>(null);
	// The confirmation disappears once it cannot be sent, so keep the focus on the way out.
	useEffect(() => {
		if (refused && open) actions.current?.querySelector("button")?.focus();
	}, [open, refused]);
	return (
		<Dialog description={description} onClose={onClose} open={open} scrollableReview title={title}>
			<div className="grid gap-4 text-sm leading-6">
				{children}
				<div aria-live="polite" className="empty:hidden">
					{failure ? (
						<p className="text-danger leading-5" role="alert">
							{failure.message}
							{failure.uncertain ? "" : " Cierra para ver la versión actual."}
						</p>
					) : stale && !pending ? (
						<p className="text-danger leading-5" role="alert">
							Esto cambió mientras lo revisabas. Cierra para ver la versión actual.
						</p>
					) : null}
				</div>
				<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end" ref={actions}>
					<Button disabled={pending} onClick={onClose} variant="ghost">
						{refused ? "Cerrar" : "Cancelar"}
					</Button>
					{refused ? null : (
						<Button
							disabled={pending}
							onClick={(event) => {
								if (gesture.accept(event)) onConfirm();
							}}
							onPointerDown={gesture.onPointerDown}
							variant={variant}
						>
							{pending ? (
								<LoaderCircle aria-hidden className="motion-safe:animate-spin" size={16} />
							) : null}
							{confirmLabel}
						</Button>
					)}
				</div>
			</div>
		</Dialog>
	);
}

function Consequences({ items }: { items: (string | null | false | undefined)[] }) {
	return (
		<div className="text-ink-muted grid gap-2 leading-5">
			{items.filter(Boolean).map((text) => (
				<p key={text as string}>{text}</p>
			))}
		</div>
	);
}

interface Review {
	amountMinor: number;
	recipient?: string;
	terms: Term[];
	/** Display names, the reader first as "tú". */
	participants: string[];
	/** The other people whose acceptance the proposal still needs. */
	others: string[];
}

/** Propose and accept one agreement. A proposed payment never records money. */
export function ProposeAgreement({
	context,
	kind,
	reversesId,
	token,
	...review
}: Review & {
	/** Tells apart repeated buttons for screen readers. */
	context?: string;
	kind: "offset" | "redirect" | "reversal";
	reversesId?: string;
	token: string;
}) {
	const [reviewed, setReviewed] = useState<(Review & { token: string }) | null>(null);
	const intention = useRef<{ token: string; key: string } | null>(null);
	const { dismiss, failure, pending, reset, send } = useAgreementRequest();
	const offset = kind === "offset";
	const redirect = kind === "redirect";
	const reversal = kind === "reversal";
	const shown = reviewed ?? { ...review, token };
	const money = formatMoney(shown.amountMinor);

	const close = () => dismiss(() => setReviewed(null));

	function confirm() {
		if (!reviewed) return;
		// One key per proposal the person reviewed. The same key repeats an unanswered attempt.
		if (intention.current?.token !== reviewed.token)
			intention.current = { token: reviewed.token, key: crypto.randomUUID() };
		const idempotencyKey = intention.current.key;
		send(
			() =>
				post(
					"/api/settlements",
					!reversal
						? { kind, token: reviewed.token, idempotencyKey }
						: { kind, reversesId, token: reviewed.token, idempotencyKey },
				),
			(saved) => ({ url: agreementUrl(saved) }),
			() => setReviewed(null),
			(uncertain) => {
				if (!uncertain) intention.current = null;
			},
		);
	}

	const waiting = redirect
		? "Cuando todos acepten, vuelve a este acuerdo para confirmar si transferiste. Solo entonces se descontará el pago."
		: `Se ${offset ? "aplicará" : "deshará"} automáticamente cuando ${shown.others.length === 1 ? "acepte" : "acepten"} ${listNames(shown.others)}.`;
	const title = redirect
		? "Proponer pago"
		: offset
			? "Proponer compensación"
			: "Deshacer el acuerdo";

	return (
		<>
			<Button
				onClick={() => {
					reset();
					setReviewed({ ...review, token });
				}}
				variant="secondary"
			>
				{!reversal ? title : review.recipient ? "Proponer deshacerlo" : "Proponer deshacerla"}
				{context ? <span className="sr-only"> {context}</span> : null}
			</Button>
			<ConfirmDialog
				confirmLabel="Proponer y aceptar"
				description={
					redirect
						? `Propones transferir ${money} a ${shown.recipient}. Espera a que todos acepten antes de pagar.`
						: offset
							? `Se descontarán ${money} de cada deuda, sin transferir dinero.`
							: `Cada deuda volverá a aumentar ${money}, sin transferir dinero.`
				}
				failure={failure}
				onClose={close}
				onConfirm={confirm}
				open={!!reviewed}
				pending={pending}
				stale={!!reviewed && reviewed.token !== token}
				title={title}
			>
				<AgreementTerms
					label={reversal ? "Deudas que volverían a aumentar" : "Deudas que bajarían"}
					terms={shown.terms}
				/>
				<p>
					Participan {listNames(shown.participants)}. Cada persona tiene que aceptar por separado.
				</p>
				<Consequences
					items={[
						offset && "Lo que debes y lo que te deben bajan por igual. Tu saldo neto no cambia.",
						waiting,
						reversal
							? shown.recipient
								? "La transferencia seguirá registrada sin pagar estas deudas. No se devuelve el dinero."
								: "Los pagos reales registrados se mantienen."
							: "Para deshacer el acuerdo, todos tendrán que volver a aceptar.",
					]}
				/>
			</ConfirmDialog>
		</>
	);
}

const triggers: Record<Decision, { label: string; variant: "primary" | "secondary" }> = {
	agree: { label: "Revisar y aceptar", variant: "primary" },
	decline: { label: "Rechazar", variant: "secondary" },
	withdraw: { label: "Retirar propuesta", variant: "secondary" },
	close: { label: "Cerrar propuesta", variant: "secondary" },
};

/** Answer an open proposal. Every answer is confirmed against the terms the person saw. */
export function AgreementResponse({
	agreementId,
	amountMinor,
	decisions,
	kind,
	payment,
	staleReason,
	terms,
	version,
	waiting,
}: {
	agreementId: string;
	amountMinor: number;
	decisions: Decision[];
	kind: "offset" | "reversal";
	payment?: string;
	/** Why the proposal can no longer be accepted, when it is outdated. */
	staleReason?: string;
	terms: Term[];
	/** Changes whenever anything this review depends on changes. */
	version: string;
	/** Other people who have not accepted yet. */
	waiting: string[];
}) {
	const [open, setOpen] = useState<{ decision: Decision; version: string } | null>(null);
	const { dismiss, failure, pending, reset, send } = useAgreementRequest();
	const offset = kind === "offset";
	const money = formatMoney(amountMinor);

	const close = () => dismiss(() => setOpen(null));

	function confirm() {
		if (!open) return;
		const { decision } = open;
		send(
			() =>
				post(`/api/settlements/${encodeURIComponent(agreementId)}/decisions`, {
					decision,
				}),
			(saved) => ({
				url: agreementUrl(saved),
				replace: true,
			}),
			() => setOpen(null),
		);
	}

	const last = !waiting.length;
	const dialogs: Record<
		Decision,
		{
			title: string;
			description: string;
			confirmLabel: string;
			variant?: "danger";
			body: ReactNode;
		}
	> = {
		agree: {
			title: !offset
				? "Aceptar deshacer el acuerdo"
				: payment
					? "Aceptar pago por acuerdo"
					: "Aceptar compensación",
			description:
				payment && offset
					? payment
					: offset
						? `Se descontarán ${money} de cada deuda, sin transferir dinero.`
						: `Cada deuda volverá a aumentar ${money}, sin transferir dinero.`,
			confirmLabel: !offset
				? payment
					? "Aceptar deshacerlo"
					: "Aceptar deshacerla"
				: payment
					? "Aceptar propuesta"
					: "Aceptar compensación",
			body: (
				<>
					<AgreementTerms
						label={offset ? "Deudas que bajarían" : "Deudas que volverían a aumentar"}
						terms={terms}
					/>
					<Consequences
						items={[
							payment && offset
								? "Tu respuesta no registra una transferencia. Después de que todos acepten, quien paga tiene que confirmar el envío del dinero."
								: last
									? `Eres la última persona en responder: al aceptar, la compensación se ${offset ? "aplicará" : "deshará"} de inmediato.`
									: `Se ${offset ? "aplicará" : "deshará"} automáticamente cuando ${waiting.length === 1 ? "acepte" : "acepten"} ${listNames(waiting)}.`,
							payment && !offset
								? "La transferencia queda registrada sin aplicar a estas deudas. No se devuelve el dinero."
								: offset
									? "Para deshacer este acuerdo, todos tendrán que volver a aceptar."
									: "Los pagos reales registrados se mantienen.",
						]}
					/>
				</>
			),
		},
		decline: {
			title: "Rechazar propuesta",
			description: "La propuesta se cerrará para todas las personas. Ningún saldo cambia.",
			confirmLabel: "Rechazar propuesta",
			variant: "danger",
			body: (
				<Consequences
					items={[
						offset
							? "Si después quieren hacer este acuerdo, tendrán que proponerlo de nuevo."
							: "El acuerdo seguirá aplicado.",
					]}
				/>
			),
		},
		withdraw: {
			title: "Retirar propuesta",
			description:
				"La propuesta se cerrará para todas las personas, también para quienes ya aceptaron. Ningún saldo cambia.",
			confirmLabel: "Retirar propuesta",
			variant: "danger",
			body: offset ? null : <Consequences items={["El acuerdo seguirá aplicado."]} />,
		},
		close: {
			title: "Cerrar propuesta desactualizada",
			description: `${staleReason ?? "Las deudas cambiaron después de la propuesta."} Ya no se puede aceptar.`,
			confirmLabel: "Cerrar propuesta",
			body: (
				<Consequences
					items={[
						"Cerrarla no cambia ningún saldo.",
						offset && "Si todavía quieren hacerlo, revisen las deudas actuales.",
					]}
				/>
			),
		},
	};
	const shown = open ? dialogs[open.decision] : dialogs[decisions[0] ?? "agree"];

	if (!decisions.length) return null;
	return (
		<>
			<div className="mt-4 flex flex-wrap gap-2">
				{decisions.map((decision) => (
					<Button
						key={decision}
						onClick={() => {
							reset();
							setOpen({ decision, version });
						}}
						variant={triggers[decision].variant}
					>
						{triggers[decision].label}
					</Button>
				))}
			</div>
			<ConfirmDialog
				confirmLabel={shown.confirmLabel}
				description={shown.description}
				failure={failure}
				onClose={close}
				onConfirm={confirm}
				open={!!open}
				pending={pending}
				stale={!!open && open.version !== version}
				title={shown.title}
				variant={shown.variant}
			>
				{shown.body}
			</ConfirmDialog>
		</>
	);
}
