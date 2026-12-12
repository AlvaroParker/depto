import type { Metadata } from "next";
import Link from "next/link";
import { auth } from "@/auth";
import { AuthCard, authPrimaryLinkClassName, AuthText } from "@/components/auth/auth-card";
import { PasswordRecoveryForm } from "@/components/auth/password-recovery-form";
import { isAccountMailAvailable } from "@/lib/services/account-email";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Recuperar cuenta" };

export default async function RecoverPage() {
	const signedIn = Boolean((await auth())?.user);
	const back = signedIn
		? { href: "/settings#contrasena", label: "Volver a Ajustes" }
		: { href: "/login", label: "Volver a ingresar" };
	if (isAccountMailAvailable()) return <PasswordRecoveryForm back={back} />;
	return (
		<AuthCard title="La recuperación por correo no está disponible">
			<AuthText>
				Esta instalación no puede enviar correos por ahora, así que no podemos mandarte un enlace.
				Pide ayuda a quien mantiene la aplicación. Si no sabes quién es, la persona que te invitó
				puede ayudarte a contactarla.
			</AuthText>
			<Link className={authPrimaryLinkClassName} href={back.href}>
				{back.label}
			</Link>
		</AuthCard>
	);
}
