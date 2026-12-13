"use client";

import { LoaderCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type ExpenseChoice, ExpensePicker } from "@/components/transfers/expense-picker";
import { Notice, UnsupportedCurrencyNotice } from "@/components/transfers/notice";
import { usePurchaseLabels } from "@/components/transfers/purchase-labels";
import { TransferLines } from "@/components/transfers/transfer-lines";
import { Button } from "@/components/ui/button";
import { useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { applyTransfer, previewApplication } from "@/lib/api/transfers";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import { TRANSFER_CHANGED_CODE } from "@/lib/const/transfers";
import type { TransferApplicationPreview } from "@/lib/types/transfer";
import type { PayableExpense } from "@/lib/util/allocate-transfer";
import { formatMoney } from "@/lib/util/format";

type Review = TransferApplicationPreview & { confirmationToken: string; expenseIds?: string[] };

interface ApplicationProps {
	/** What is owed to the recipient, oldest first. */
	expenses: PayableExpense[];
	recipientName: string;
	transferId: string;
	unappliedMinor: number;
}

/** Only a different transfer starts over. A refreshed balance keeps the person's review. */
export function TransferApplicationForm(props: ApplicationProps) {
	return <Application key={props.transferId} {...props} />;
}

function Application({ expenses, recipientName, transferId, unappliedMinor }: ApplicationProps) {
	const router = useRouter();
	const gesture = useConfirmationGesture();
	const [choice, setChoice] = useState<ExpenseChoice>({ mode: "oldest", order: [] });
	const [selectionError, setSelectionError] = useState("");
	const [error, setError] = useState("");
	const [unsupported, setUnsupported] = useState(false);
	const [review, setReview] = useState<Review | null>(null);
	const { labelOf } = usePurchaseLabels(expenses, review?.lines);
	const [rejected, setRejected] = useState<{ message: string; previous: Review } | null>(null);
	const [pending, setPending] = useState(false);
	const request = useRef<symbol | null>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const notice = useRef<HTMLDivElement>(null);
	const stepChanged = useRef(false);

	const owed = new Set(expenses.map(({ expenseId }) => expenseId));
	const selectedIds =
		choice.mode === "chosen" ? choice.order.filter((id) => owed.has(id)) : undefined;

	useEffect(() => {
		if (!stepChanged.current) return;
		stepChanged.current = false;
		heading.current?.focus({ preventScroll: true });
		heading.current?.scrollIntoView({ block: "start" });
	}, [review]);

	useEffect(() => {
		if (rejected) notice.current?.focus();
	}, [rejected]);

	// Back can leave either the application or its follow-up preview in flight.
	useLayoutEffect(
		() => () => {
			request.current = null;
		},
		[],
	);

	async function run(action: (current: () => boolean) => Promise<void>) {
		if (request.current) return;
		const id = Symbol();
		const url = window.location.href;
		request.current = id;
		setPending(true);
		setError("");
		try {
			await action(() => request.current === id && window.location.href === url);
		} finally {
			if (request.current === id) {
				request.current = null;
				setPending(false);
			}
		}
	}

	function showFields(message = "") {
		stepChanged.current = true;
		setReview(null);
		setRejected(null);
		setError("");
		setSelectionError(message);
	}

	/** Loads what the money would pay now. After a rejection, `previous` shows what is different. */
	async function load(current: () => boolean, previous: Review | null) {
		const expenseIds = previous ? previous.expenseIds : selectedIds;
		const result = await previewApplication(transferId, expenseIds);
		if (!current()) return;
		if (result.err) {
			if (result.val.code === UNSUPPORTED_PAYMENT_CURRENCY.code) setUnsupported(true);
			else setError(result.val.message);
			return;
		}
		const { amountMinor, confirmationToken, unappliedAfterMinor } = result.val;
		const available = amountMinor + unappliedAfterMinor;
		if (confirmationToken === null) {
			showFields(
				!available
					? "Esta transferencia ya no tiene dinero disponible para aplicar."
					: expenseIds
						? "Uno de los gastos que elegiste ya no está pendiente. Revisa la selección."
						: "No hay gastos pendientes que pagar con este dinero.",
			);
			router.refresh();
			return;
		}
		if (available !== unappliedMinor) router.refresh();
		setRejected(
			previous && {
				message:
					available === previous.amountMinor + previous.unappliedAfterMinor
						? "Cambió el reparto entre los gastos. No aplicamos el dinero."
						: "Cambió el saldo disponible de la transferencia. No aplicamos el dinero.",
				previous,
			},
		);
		if (!previous) stepChanged.current = true;
		setReview({ ...result.val, confirmationToken, expenseIds });
	}

	function submitFields(event: FormEvent) {
		event.preventDefault();
		if (selectedIds?.length === 0) {
			setSelectionError("Elige al menos un gasto.");
			return;
		}
		setSelectionError("");
		void run((current) => load(current, null));
	}

	function apply(reviewed: Review) {
		void run(async (current) => {
			const result = await applyTransfer(transferId, {
				confirmationToken: reviewed.confirmationToken,
				expenseIds: reviewed.expenseIds,
			});
			if (!current()) return;
			if (result.ok) {
				// The money an earlier attempt applied may have been released or voided since.
				const notice = result.val.replayed ? "ya-aplicada" : "aplicada";
				router.replace(`/transfers/${encodeURIComponent(transferId)}?aviso=${notice}`);
				router.refresh();
			} else if (result.val.code === UNSUPPORTED_PAYMENT_CURRENCY.code) {
				setUnsupported(true);
			} else if (result.val.code === TRANSFER_CHANGED_CODE) {
				await load(current, reviewed);
			} else setError(`${result.val.message} Reintentar no aplicará el dinero dos veces.`);
		});
	}

	if (unsupported) return <UnsupportedCurrencyNotice />;
	const errorMessage = error ? (
		<p className="text-danger text-sm" role="alert">
			{error}
		</p>
	) : null;
	const spinner = pending ? (
		<LoaderCircle aria-hidden className="motion-safe:animate-spin" size={16} />
	) : null;

	if (review) {
		return (
			<section aria-labelledby="application-step" className="grid gap-6">
				<h2
					className="font-display scroll-mt-6 text-2xl font-semibold outline-none"
					id="application-step"
					ref={heading}
					tabIndex={-1}
				>
					Revisa antes de aplicar
				</h2>
				{rejected ? (
					<Notice noticeRef={notice} role="alert">
						<p>{rejected.message} Así quedaría ahora.</p>
					</Notice>
				) : null}
				<div className="min-w-0">
					<TransferLines
						labelOf={labelOf}
						lines={review.lines}
						previous={rejected?.previous.lines ?? null}
					/>
					<p className="mt-3 text-sm leading-6 [overflow-wrap:anywhere]">
						{review.unappliedAfterMinor ? (
							<>
								Quedarán{" "}
								<strong className="tabular-nums">{formatMoney(review.unappliedAfterMinor)}</strong>{" "}
								sin aplicar, a favor de lo que le debas más adelante a {recipientName}.
							</>
						) : (
							"Con esto todo el dinero de la transferencia queda aplicado."
						)}
					</p>
				</div>
				<div className="border-line grid gap-4 border-t pt-5">
					{errorMessage}
					<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
						<Button disabled={pending} onClick={() => showFields()} variant="ghost">
							Volver a elegir
						</Button>
						<Button
							disabled={pending}
							onPointerDown={gesture.onPointerDown}
							onClick={(event) => {
								if (gesture.accept(event)) apply(review);
							}}
						>
							{spinner}
							Aplicar {formatMoney(review.amountMinor)}
						</Button>
					</div>
				</div>
			</section>
		);
	}

	return (
		<form
			aria-labelledby="application-step"
			className="grid gap-6"
			noValidate
			onSubmit={submitFields}
		>
			<h2
				className="font-display scroll-mt-6 text-2xl font-semibold outline-none"
				id="application-step"
				ref={heading}
				tabIndex={-1}
			>
				Usa el dinero que ya transferiste
			</h2>
			<ExpensePicker
				amountMinor={unappliedMinor}
				choice={choice}
				disabled={pending}
				error={selectionError || undefined}
				expenses={expenses}
				labelOf={labelOf}
				onChange={(next) => {
					setSelectionError("");
					setChoice(next);
				}}
			/>
			<div className="border-line grid gap-3 border-t pt-5">
				{errorMessage}
				<div className="flex justify-end">
					<Button
						className="max-sm:w-full"
						disabled={pending}
						onClick={gesture.remember}
						type="submit"
					>
						{spinner}
						Revisar
					</Button>
				</div>
			</div>
		</form>
	);
}
