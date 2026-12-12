import { ArrowRight, ExternalLink, LoaderCircle, TriangleAlert, Undo2 } from "lucide-react";
import {
	createContext,
	type MouseEvent,
	type ReactNode,
	type Ref,
	type RefObject,
	useContext,
	useEffect,
	useRef,
} from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { ExpenseFacts, PersonImpact } from "@/lib/types/expense-review";
import type { FactChange } from "@/lib/util/expense-review";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { withoutDepartureNote } from "@/lib/util/participant-names";

export function purchaseDescription(expense: ExpenseFacts, householdName?: string): string {
	return [
		expense.name,
		formatExpenseDate(expense.expenseDate),
		formatMoney(expense.amountMinor, expense.currency),
		householdName,
	]
		.filter(Boolean)
		.join(" · ");
}

function ChangeRow({
	after,
	before,
	label,
	collapseText = false,
}: {
	after: string;
	before?: string;
	label: string;
	collapseText?: boolean;
}) {
	const changed = before !== undefined && before !== after;
	if (changed && Math.max(before.length, after.length) > 80) {
		const comparison = (
			<>
				<p className="whitespace-pre-wrap">
					<strong>Antes</strong> · {before}
				</p>
				<p className="mt-2 whitespace-pre-wrap">
					<strong>Después</strong> · {after}
				</p>
			</>
		);
		return (
			<div className="min-w-0 [overflow-wrap:anywhere]">
				<dt className="text-ink-muted">{label}</dt>
				<dd>
					{collapseText ? (
						<details>
							<summary className="cursor-pointer py-2.5 font-semibold underline underline-offset-4">
								Comparar los textos completos
							</summary>
							{comparison}
						</details>
					) : (
						comparison
					)}
				</dd>
			</div>
		);
	}
	return (
		<div className="relative flex min-w-0 flex-wrap justify-between gap-x-2 gap-y-0.5">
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
				) : before !== undefined ? (
					<span className="text-ink-muted">Sin cambios · </span>
				) : null}
				<strong className="font-semibold">{after}</strong>
			</dd>
		</div>
	);
}

export function FieldChanges({ changes }: { changes: FactChange[] }) {
	return (
		<dl className="grid min-w-0 gap-2 text-sm leading-6">
			{changes.map(({ key, ...change }) => (
				<ChangeRow collapseText={key === "description"} key={key} {...change} />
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
	const proof = person.proofFilename ? ` «${person.proofFilename}»` : "";
	return (
		<p className="text-warning-strong mt-2 flex gap-2 text-sm leading-5">
			<Undo2 aria-hidden className="mt-0.5 shrink-0" size={16} />
			<span className="min-w-0 [overflow-wrap:anywhere]">
				{action === "delete"
					? `Lo pagado por ${whose} parte (${amount}) deja de contar. Sigue en el historial.`
					: person.paymentMinor > 0
						? `Se anula lo pagado por ${whose} parte: ${amount}${person.proofRemoved ? `. También se quita ${whose} comprobante${proof}` : ""}.`
						: `Se quita ${whose} comprobante de pago${proof}.`}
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
	headingRef,
	people,
}: {
	action: "correct" | "delete";
	currency: string;
	headingRef?: Ref<HTMLHeadingElement>;
	people: PersonImpact[];
}) {
	const share = (amount: number | null) =>
		amount === null ? "No participa" : formatMoney(amount, currency);
	return (
		<section aria-labelledby="impact-title" className="min-w-0">
			<h3 className="font-semibold" id="impact-title" ref={headingRef} tabIndex={-1}>
				{people.length === 1 ? "Cambia 1 persona" : `Cambian ${people.length} personas`}
			</h3>
			<p className="text-ink-muted mt-0.5 text-sm leading-5">
				Saldo neto: lo que le deben menos lo que debe en toda la casa.
			</p>
			<ul className="divide-line border-line mt-3 divide-y border-y">
				{people.map((person) => (
					<li className="min-w-0 py-3" key={person.id}>
						<p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 leading-6 font-semibold">
							<span className="min-w-0 [overflow-wrap:anywhere]">
								{person.active ? person.name : withoutDepartureNote(person.name)}
							</span>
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
export function StaleNotice({
	changes,
	children,
	expenseId,
}: {
	changes: FactChange[];
	children: ReactNode;
	expenseId: string;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		ref.current?.focus();
	}, [changes]);
	return (
		<div
			className="border-warning/25 bg-warning/8 focus-visible:outline-ink min-w-0 rounded-2xl border p-4 text-sm leading-6 focus-visible:outline-2 focus-visible:outline-offset-2"
			data-dialog-initial-focus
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
				<p className="mt-1">Cambió un detalle que no aparece aquí, como el folio.</p>
			)}
			<a
				className="text-warning-strong focus-visible:outline-ink -mb-2 inline-flex min-h-11 items-center gap-1.5 font-semibold underline-offset-4 hover:underline focus-visible:outline-2"
				href={`/expenses/${expenseId}`}
				rel="noreferrer"
				target="_blank"
			>
				Ver el gasto guardado <ExternalLink aria-hidden size={14} />
				<span className="sr-only">Se abre en otra pestaña</span>
			</a>
		</div>
	);
}

/**
 * Keep payment consequences visible during retries. Without a `confirmLabel` only the way out is
 * left, for a failure that trying again cannot fix.
 */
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
	confirmLabel: string | null;
	disabled?: boolean;
	error: string;
	onCancel: () => void;
	onConfirm: () => void;
	pending: boolean;
	pendingLabel: string;
	variant?: "danger" | "primary";
}) {
	const blocked = pending || disabled;
	const alert = useRef<HTMLParagraphElement>(null);
	const own = useRef<Tap | null>(null);
	const lastTap = useContext(ReviewTaps) ?? own;
	function repeatedTap({ timeStamp, clientX, clientY }: MouseEvent) {
		const previous = lastTap.current;
		return (
			previous &&
			timeStamp - previous.timeStamp < 500 &&
			Math.hypot(clientX - previous.clientX, clientY - previous.clientY) < 22
		);
	}
	// Removing the confirm button would otherwise leave keyboard focus outside the dialog.
	useEffect(() => {
		if (error && document.activeElement === document.body) alert.current?.focus();
	}, [confirmLabel, error]);
	return (
		<div className="min-w-0">
			<div className="grid gap-2 text-sm leading-5">
				{children ? <p className="text-ink-muted">{children}</p> : null}
				{error ? (
					<p className="text-danger outline-none" ref={alert} role="alert" tabIndex={-1}>
						{error}
					</p>
				) : null}
			</div>
			<div className="mt-4 flex flex-col gap-3 sm:flex-row sm:justify-end">
				<Button disabled={pending} onClick={onCancel} variant="secondary">
					{cancelLabel}
				</Button>
				{/* Keep focus during a write. A preview still loading has no action to confirm. */}
				{confirmLabel ? (
					<Button
						aria-busy={pending}
						aria-disabled={blocked}
						disabled={disabled}
						className="aria-disabled:bg-paper-strong aria-disabled:text-ink-muted transition-transform aria-disabled:cursor-not-allowed aria-disabled:shadow-none"
						onPointerDown={(event) => {
							if (repeatedTap(event)) event.preventDefault();
						}}
						onClick={(event) => {
							// Keyboard and assistive activation have no pointer click count.
							if (event.detail > 0) {
								const repeat = event.detail > 1 || repeatedTap(event);
								lastTap.current = tap(event);
								if (repeat) return;
							}
							if (!blocked) onConfirm();
						}}
						variant={variant}
					>
						{pending ? <LoaderCircle aria-hidden className="animate-spin" size={16} /> : null}
						{pending ? pendingLabel : confirmLabel}
					</Button>
				) : null}
			</div>
		</div>
	);
}

// An answer can replace the whole dialog under the same finger, even when the browser reports
// two single clicks. Share only the last tap within this workflow, never between editors.
type Tap = Pick<MouseEvent, "clientX" | "clientY" | "timeStamp">;
const tap = ({ clientX, clientY, timeStamp }: MouseEvent): Tap => ({ clientX, clientY, timeStamp });
export const ReviewTaps = createContext<RefObject<Tap | null> | null>(null);

export function useReviewTrigger() {
	const lastTap = useRef<Tap | null>(null);
	function remember(event: MouseEvent) {
		if (event.detail > 0) lastTap.current = tap(event);
	}
	return { lastTap, remember };
}
