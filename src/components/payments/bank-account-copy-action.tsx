"use client";

import { Check, Copy, Landmark } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { BankTransferDetails } from "@/lib/types/bank-account";
import { formatBankTransferDetails } from "@/lib/util/bank-accounts";

interface BankAccountCopyActionProps {
	details: BankTransferDetails | null;
	disabled?: boolean;
}

export function BankAccountCopyAction({ details, disabled }: BankAccountCopyActionProps) {
	const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");

	async function copy() {
		if (!details) return;
		try {
			await navigator.clipboard.writeText(formatBankTransferDetails(details));
			setStatus("copied");
		} catch {
			setStatus("error");
		}
	}

	return (
		<div className="border-line bg-paper-strong @container rounded-2xl border px-4 py-4">
			<div className="flex flex-col gap-3 @min-[24rem]:flex-row @min-[24rem]:items-center @min-[24rem]:justify-between">
				<div className="flex min-w-0 items-center gap-3">
					<span className="bg-accent/10 text-accent-strong grid size-10 shrink-0 place-items-center rounded-xl @max-[12rem]:hidden">
						<Landmark aria-hidden size={18} />
					</span>
					<div className="min-w-0">
						<p className="text-sm font-semibold [overflow-wrap:anywhere]">Datos para transferir</p>
						<p className="text-ink-muted text-xs [overflow-wrap:anywhere]">
							{details
								? `${details.bankName} · ${details.accountType}`
								: "Sin información disponible"}
						</p>
					</div>
				</div>
				<Button
					aria-label={details && status !== "copied" ? "Copiar datos bancarios" : undefined}
					className="min-w-0 py-1 @max-[12rem]:px-2 @min-[24rem]:w-40 @min-[24rem]:shrink-0"
					disabled={!details || disabled}
					onClick={copy}
					variant="secondary"
				>
					{status === "copied" ? <Check aria-hidden size={16} /> : <Copy aria-hidden size={16} />}
					{!details
						? "Datos bancarios no registrados"
						: status === "copied"
							? "Copiado"
							: "Copiar datos"}
				</Button>
			</div>
			{status === "copied" ? (
				<p className="sr-only" role="status">
					Datos bancarios copiados.
				</p>
			) : status === "error" ? (
				<p className="text-danger mt-3 text-xs" role="alert">
					No pudimos copiar los datos bancarios. Inténtalo nuevamente.
				</p>
			) : null}
		</div>
	);
}
