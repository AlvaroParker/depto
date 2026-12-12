import type { ReactNode } from "react";

function focusHeading(heading: HTMLHeadingElement | null) {
	heading?.focus();
}

interface AuthCardProps {
	children: ReactNode;
	/** Moves focus to the title when this card replaces another step, so it is announced. */
	focusTitle?: boolean;
	title: string;
}

export function AuthCard({ children, focusTitle = false, title }: AuthCardProps) {
	return (
		<div className="flex min-h-screen items-center justify-center px-5 py-12">
			<section className="animate-rise border-line bg-paper/90 shadow-card w-full max-w-lg rounded-[2rem] border p-6 sm:p-10">
				<h1
					className="font-display text-ink text-3xl leading-tight font-semibold tracking-[-0.03em] text-balance outline-none sm:text-4xl"
					ref={focusTitle ? focusHeading : undefined}
					tabIndex={focusTitle ? -1 : undefined}
				>
					{title}
				</h1>
				{children}
			</section>
		</div>
	);
}

export function AuthText({ children }: { children: ReactNode }) {
	return (
		<p className="text-ink-muted mt-3 text-sm leading-6 [overflow-wrap:anywhere]">{children}</p>
	);
}

export const authLinkClassName =
	"text-accent-strong focus-visible:outline-accent inline-flex min-h-11 items-center rounded-lg text-sm font-semibold underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2";

export const authPrimaryLinkClassName =
	"bg-accent text-accent-foreground hover:bg-accent-strong focus-visible:outline-accent mt-7 inline-flex min-h-11 w-full items-center justify-center rounded-full px-5 text-center text-sm font-semibold transition duration-200 focus-visible:outline-2 focus-visible:outline-offset-2";

/** Reload this exact URL so sign-in and invitation links keep their destination. */
export function SessionUnavailable() {
	return (
		<AuthCard title="No pudimos comprobar tu sesión">
			<AuthText>Espera unos segundos y vuelve a intentarlo.</AuthText>
			<a className={authPrimaryLinkClassName} href="">
				Volver a intentar
			</a>
		</AuthCard>
	);
}
