import { Skeleton } from "@/components/ui/skeleton";

export function DepartureLoading() {
	return (
		<main
			aria-busy="true"
			aria-label="Cargando"
			className="mx-auto max-w-4xl px-4 pt-6 sm:px-7 lg:px-10"
		>
			<Skeleton className="h-5 w-24" />
			<Skeleton className="mt-6 h-12 w-4/5" />
			<Skeleton className="mt-8 h-24 rounded-2xl" />
			<div className="mt-10 grid gap-4 md:grid-cols-2">
				<Skeleton className="h-44 rounded-2xl" />
				<Skeleton className="h-44 rounded-2xl" />
			</div>
		</main>
	);
}
