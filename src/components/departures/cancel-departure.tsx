"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ErrorMessage } from "@/components/departures/parts";
import { useRequest } from "@/components/departures/use-request";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { cancelDeparture } from "@/lib/api/departures";

export function CancelDeparture({
	id,
	own,
	version,
}: {
	id: string;
	own: boolean;
	version: number;
}) {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const { clear, error, pending, run } = useRequest();
	return (
		<>
			<Button
				onClick={() => {
					clear();
					setOpen(true);
				}}
				variant="ghost"
			>
				{own ? "Al final me quedo" : "Al final se queda"}
			</Button>
			<Dialog
				description="Las propuestas sin acordar dejan de contar. Lo que ya se acordó o se guardó en un estado final no cambia."
				onClose={() => {
					if (!pending) setOpen(false);
				}}
				open={open}
				title="Descartar esta salida"
			>
				<div className="grid gap-5 text-sm">
					{error ? <ErrorMessage>{error.message}</ErrorMessage> : null}
					<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
						<Button disabled={pending} onClick={() => setOpen(false)} variant="secondary">
							Volver
						</Button>
						<Button
							disabled={pending}
							onClick={() =>
								run(
									() => cancelDeparture(id, version),
									() => router.push("/departures"),
								)
							}
							variant="danger"
						>
							{pending ? "Descartando…" : "Descartar salida"}
						</Button>
					</div>
				</div>
			</Dialog>
		</>
	);
}
