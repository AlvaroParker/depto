import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { SessionUnavailable } from "@/components/auth/auth-card";
import { LoginForm } from "@/components/auth/login-form";
import { getSessionPolicy } from "@/lib/auth/session-policy";
import { getRegistrationMode } from "@/lib/db/bindings";
import { hasAnyAccount } from "@/lib/db/users";
import { safeLocalPath } from "@/lib/util/request";

export const metadata: Metadata = { title: "Ingresar" };
export const dynamic = "force-dynamic";

interface LoginPageProps {
	searchParams: Promise<{ callbackUrl?: string | string[] }>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
	const configured = await hasAnyAccount();
	if (configured.err) return <SessionUnavailable />;
	if (!configured.val) redirect("/setup");
	const session = await auth();
	if (session?.storageUnavailable) return <SessionUnavailable />;
	const callbackUrl = safeLocalPath((await searchParams).callbackUrl);
	if (session?.user) redirect(/^\/login\/*(?:[?#]|$)/.test(callbackUrl) ? "/" : callbackUrl);

	return (
		<div className="grid min-h-screen lg:grid-cols-[minmax(0,1.1fr)_minmax(28rem,0.9fr)]">
			<section className="border-line bg-ink text-paper relative hidden overflow-hidden border-r px-12 py-14 lg:flex lg:flex-col lg:justify-between">
				<div className="border-paper/12 absolute top-28 -right-24 size-80 rounded-full border" />
				<div className="border-accent/60 absolute top-52 -right-2 size-36 rounded-full border" />
				<p className="text-paper/60 text-xs font-semibold tracking-[0.24em]">CUENTAS DE CASA</p>
				<div className="relative max-w-xl">
					<p className="font-display text-6xl leading-[0.98] font-semibold tracking-[-0.04em]">
						Lo compartido, claro para todos.
					</p>
					<p className="text-paper/65 mt-7 max-w-md text-base leading-7 text-pretty">
						Gastos, comprobantes y reembolsos en un solo cuaderno común.
					</p>
				</div>
				<p className="text-paper/65 text-xs">Un registro privado para la casa.</p>
			</section>

			<section className="flex items-center justify-center px-4 py-5 sm:px-10 sm:py-12">
				<div className="animate-rise border-line bg-paper/90 shadow-card w-full max-w-md rounded-[2rem] border p-5 backdrop-blur sm:p-10">
					<p className="text-accent-strong text-xs font-bold tracking-[0.2em] lg:hidden">
						CUENTAS DE CASA
					</p>
					<h1 className="font-display text-ink mt-3 text-4xl font-semibold tracking-[-0.03em]">
						Bienvenidos a casa
					</h1>
					<p className="text-ink-muted mt-3 mb-5 text-sm leading-6 text-pretty sm:mb-8">
						Ingresa con tu usuario para revisar los gastos compartidos.
					</p>
					<LoginForm callbackUrl={callbackUrl} sessionPolicy={getSessionPolicy()} />
					<p className="text-ink-muted mt-5 text-sm leading-5 text-pretty">
						¿Te invitaron a una casa? Abre el enlace que te enviaron para unirte.
					</p>
					{getRegistrationMode() === "public" ? (
						<p className="text-ink-muted mt-2 text-sm">
							¿Quieres iniciar una casa nueva?{" "}
							<Link
								className="text-accent-strong inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
								href="/register"
							>
								Crea tu casa
							</Link>
						</p>
					) : null}
				</div>
			</section>
		</div>
	);
}
