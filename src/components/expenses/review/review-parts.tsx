import { ArrowRight, LoaderCircle, TriangleAlert, Undo2 } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { PersonImpact } from "@/lib/types/expense-review";
import { cn } from "@/lib/util/cn";
import type { FactChange } from "@/lib/util/expense-review";
import { formatMoney } from "@/lib/util/format";

function ChangeRow({ after, before, label }: { after: string; before?: string; label: string }) {
	const changed = before !== undefined && before !== after;
	return (
		<div className="flex min-w-0 flex-wrap justify-between gap-x-2 gap-y-0.5">
			<dt className="text-ink-muted min-w-0 [overflow-wrap:anywhere]">{label}</dt>
			<dd className="ml-auto min-w-0 text-right [overflow-wrap:anywhere] tabular-nums">
				{changed ? (
					<>
						<span className="sr-only">Antes: </span>
						<span className="text-ink-muted">{before}</span>
						<ArrowRight
							aria-hidden
							className="text-ink-faint mx-1.5 inline-block align-[-0.125em]"
							size={14}
						/>
						<span className="sr-only">. Después: </span>
					</>
				) : null}
				<strong className="font-semibold">{after}</strong>
			</dd>
		</div>
	);
}

export function FieldChanges({ changes }: { changes: FactChange[] }) {
	return (
		<dl className="grid min-w-0 gap-2 text-sm leading-6">
			{changes.map((change) => (
				<ChangeRow key={change.label} {...change} />
			))}
		</dl>
	);
}

function formatBalance(amountMinor: number, currency: string): string {
	if (amountMinor === 0) return formatMoney(0, currency);
	return `${amountMinor > 0 ? "A favor" : "Debe"} ${formatMoney(Math.abs(amountMinor), currency)}`;
}

/** What happens to the payments someone had already recorded on this expense. */
function PaymentConsequence({
	action,
	currency,
	person,
}: {
	action: "correct" | "delete";
	currency: string;
	person: PersonImpact;
}) {
	if (person.paymentMinor === 0 && !person.proofRemoved) return null;
	const amount = formatMoney(person.paymentMinor, currency);
	const whose = person.isViewer ? "tu" : "su";
	return (
		<p className="text-warning-strong mt-2 flex gap-2 text-sm leading-5">
			<Undo2 aria-hidden className="mt-0.5 shrink-0" size={16} />
			<span className="min-w-0">
				{action === "delete"
					? `${person.isViewer ? "Tu" : "Su"} pago de ${amount} deja de contar. Sigue en el historial.`
					: person.paymentMinor > 0
						? `Se anula ${whose} pago de ${amount}${person.proofRemoved ? " y se quita su comprobante" : ""}.`
						: `Se quita ${whose} comprobante de pago.`}
				{action === "correct" && !person.active && person.paymentMinor > 0
					? " Como ya no está en la casa, no podrá registrarlo otra vez."
					: null}
			</span>
		</p>
	);
}

/** Everyone whose part, payment, or balance changes, with the figures before and after. */
export function ImpactList({
	action,
	currency,
	people,
}: {
	action: "correct" | "delete";
	currency: string;
	people: PersonImpact[];
}) {
	const share = (amount: number | null) =>
		amount === null ? "No participa" : formatMoney(amount, currency);
	return (
		<section aria-labelledby="impact-title" className="min-w-0">
			<h3 className="font-semibold" id="impact-title">
				{people.length === 1 ? "Cambia 1 persona" : `Cambian ${people.length} personas`}
			</h3>
			<p className="text-ink-muted mt-0.5 text-sm leading-5">
				Saldo neto: lo que le deben menos lo que debe en toda la casa.
			</p>
			<ul className="divide-line border-line mt-3 divide-y border-y">
				{people.map((person) => (
					<li className="min-w-0 py-3" key={person.id}>
						<p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 leading-6 font-semibold">
							<span className="min-w-0 [overflow-wrap:anywhere]">{person.name}</span>
							{person.isViewer ? <Badge className="py-0.5">Tú</Badge> : null}
							{person.active ? null : <Badge className="py-0.5">Ya no está en la casa</Badge>}
						</p>
						<dl className="mt-1 grid gap-0.5 text-sm leading-6">
							{person.shareBeforeMinor === null && person.shareAfterMinor === null ? null : (
								<ChangeRow
									after={share(
										action === "delete" ? person.shareBeforeMinor : person.shareAfterMinor,
									)}
									before={action === "delete" ? undefined : share(person.shareBeforeMinor)}
									label={action === "delete" ? "Parte que deja de contar" : "Parte"}
								/>
							)}
							{person.creditorChange ? (
								<ChangeRow
									after={person.creditorChange.after}
									before={person.creditorChange.before ?? "Nadie"}
									label="Paga su parte a"
								/>
							) : null}
							<ChangeRow
								after={formatBalance(person.balanceAfterMinor, currency)}
								before={formatBalance(person.balanceBeforeMinor, currency)}
								label="Saldo neto"
							/>
						</dl>
						<PaymentConsequence action={action} currency={currency} person={person} />
					</li>
				))}
			</ul>
		</section>
	);
}

/**
 * Says what someone else changed since the person last looked. It takes focus, because the figures
 * below are new and confirming the old ones is no longer possible.
 */
export function StaleNotice({ changes, children }: { changes: FactChange[]; children: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		ref.current?.focus();
	}, [changes]);
	return (
		<div
			className="border-warning/25 bg-warning/8 focus-visible:outline-ink min-w-0 rounded-2xl border p-4 text-sm leading-6 focus-visible:outline-2 focus-visible:outline-offset-2"
			ref={ref}
			role="alert"
			tabIndex={-1}
		>
			<p className="text-warning-strong flex gap-2 font-semibold">
				<TriangleAlert aria-hidden className="mt-1 shrink-0" size={16} />
				El gasto cambió mientras lo revisabas
			</p>
			<p className="mt-1">{children}</p>
			{changes.length > 0 ? (
				<div className="border-warning/25 mt-3 border-t pt-3">
					<FieldChanges changes={changes} />
				</div>
			) : (
				<p className="text-ink-muted mt-1">
					Cambió un detalle que no afecta los montos, como un comprobante o una línea del recibo.
				</p>
			)}
		</div>
	);
}

/** The note and the error share one space, so an error never moves the button being pressed. */
export function ReviewActions({
	cancelLabel,
	children,
	confirmLabel,
	disabled = false,
	error,
	onCancel,
	onConfirm,
	pending,
	pendingLabel,
	variant = "primary",
}: {
	cancelLabel: string;
	children?: ReactNode;
	confirmLabel: string;
	disabled?: boolean;
	error: string;
	onCancel: () => void;
	onConfirm: () => void;
	pending: boolean;
	pendingLabel: string;
	variant?: "danger" | "primary";
}) {
	const blocked = pending || disabled;
	return (
		<div className="min-w-0">
			<div className="grid min-h-10 text-sm leading-5 *:col-start-1 *:row-start-1 sm:min-h-5">
				<p className={cn("text-ink-muted", error && "invisible")}>{children}</p>
				{error ? (
					<p className="text-danger" role="alert">
						{error}
					</p>
				) : null}
			</div>
			<div className="mt-4 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
				<Button disabled={pending} onClick={onCancel} variant="secondary">
					{cancelLabel}
				</Button>
				{/* Not `disabled`, which would drop keyboard focus just before a retry. */}
				<Button
					aria-busy={pending}
					aria-disabled={blocked}
					className="aria-disabled:cursor-not-allowed aria-disabled:opacity-55"
					onClick={() => {
						if (!blocked) onConfirm();
					}}
					variant={variant}
				>
					{pending ? <LoaderCircle aria-hidden className="animate-spin" size={16} /> : null}
					{pending ? pendingLabel : confirmLabel}
				</Button>
			</div>
		</div>
	);
}
