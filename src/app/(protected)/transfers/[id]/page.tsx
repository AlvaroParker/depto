import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { TransferDetailView } from "@/components/transfers/transfer-detail";
import { requireHouseholdPage } from "@/lib/auth/page";
import { findTransferDetail } from "@/lib/db/transfer-history";

export const metadata: Metadata = { title: "Transferencia" };

/** What just happened, when the person arrives here after recording or applying. */
const NOTICES: Record<string, string> = {
	aplicada: "Aplicamos el dinero a los gastos que elegiste.",
	registrada: "Transferencia registrada.",
	"ya-aplicada":
		"Un intento anterior ya había aplicado este dinero. Este intento no cambió nada. Revisa cómo está la transferencia ahora.",
	"ya-registrada":
		"Esta transferencia ya estaba registrada. No registramos otra ni cambiamos su comprobante.",
};

export default async function TransferPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string }>;
	searchParams: Promise<{ aviso?: string | string[] }>;
}) {
	const { actor } = await requireHouseholdPage();
	const [{ id }, { aviso }] = await Promise.all([params, searchParams]);
	const result = await findTransferDetail(actor, id);
	if (result.err) throw new Error("Could not load transfer.");
	if (!result.val) notFound();
	return (
		<main className="mx-auto max-w-3xl min-w-0 px-4 py-7 sm:px-7 sm:py-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
				href="/transfers"
			>
				← Transferencias
			</Link>
			<TransferDetailView
				initialStatus={
					typeof aviso === "string" && Object.hasOwn(NOTICES, aviso)
						? { message: NOTICES[aviso], informational: aviso.startsWith("ya-") }
						: null
				}
				sent={result.val.debtorId === actor.participantId}
				transfer={result.val}
			/>
		</main>
	);
}
