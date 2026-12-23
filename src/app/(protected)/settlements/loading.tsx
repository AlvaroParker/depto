import { Skeleton } from "@/components/ui/skeleton";

/** The title, explanation and position take the same place here as in the simulation. */
export default function SettlementsLoading() {
	return (
		<main
			aria-busy="true"
			aria-label="Cargando la simulación"
			className="mx-auto max-w-3xl px-4 pt-3 pb-10 sm:px-7 sm:pt-6 lg:px-10"
		>
			<Skeleton className="h-11 w-28" />
			<Skeleton className="mt-2 h-10 w-80 max-w-full sm:h-12" />
			<Skeleton className="mt-4 h-12 w-full max-w-lg" />
			<Skeleton className="mt-5 h-36 rounded-2xl" />
			<Skeleton className="mt-8 h-64" />
		</main>
	);
}
