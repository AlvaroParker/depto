"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";

/** Retrying asks the server again for the month in the address. */
export default function StatementError({ retry }: { retry: () => void }) {
	return (
		<main className="grid min-h-[60vh] place-items-center px-5 text-center">
			<div className="max-w-md" role="alert">
				<h1 className="font-display text-3xl font-semibold">
					No pudimos cargar tu estado de cuenta
				</h1>
				<p className="text-ink-muted mt-2 text-sm leading-6">
					Tus gastos y pagos no cambiaron. Vuelve a intentarlo o revisa tu saldo de hoy en Resumen.
				</p>
				<div className="mt-5 flex flex-wrap items-center justify-center gap-x-5 gap-y-2">
					<Button onClick={() => retry()}>Volver a intentar</Button>
					<Link
						className="inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-4"
						href="/"
					>
						Ir a Resumen
					</Link>
				</div>
			</div>
		</main>
	);
}
