import { SearchX } from "lucide-react";
import Link from "next/link";

export default function TransferNotFound() {
	return (
		<main className="grid min-h-[70vh] place-items-center px-5">
			<div className="max-w-md text-center">
				<SearchX aria-hidden className="text-ink-faint mx-auto" size={40} />
				<h1 className="font-display mt-4 text-3xl font-semibold">No encontramos lo que buscas</h1>
				<p className="text-ink-muted mt-3 text-sm leading-6">
					El enlace ya no es válido o es una transferencia entre otras personas. Solo pueden verla
					quien la hizo y quien la recibió.
				</p>
				<Link
					className="bg-accent text-accent-foreground mt-6 inline-flex min-h-11 items-center rounded-full px-5 text-sm font-semibold"
					href="/transfers"
				>
					Ver mis transferencias
				</Link>
			</div>
		</main>
	);
}
