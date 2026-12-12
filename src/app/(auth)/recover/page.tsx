import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard, authPrimaryLinkClassName, AuthText } from "@/components/auth/auth-card";
import { PasswordRecoveryForm } from "@/components/auth/password-recovery-form";
import { isAccountMailAvailable } from "@/lib/services/account-email";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Recuperar cuenta" };

export default function RecoverPage() {
	if (isAccountMailAvailable()) return <PasswordRecoveryForm />;
	return (
		<AuthCard title="La recuperación por correo no está disponible">
			<AuthText>
				Esta instalación no puede enviar correos por ahora, así que no podemos mandarte un enlace.
				Pide ayuda a quien la mantiene.
			</AuthText>
			<Link className={authPrimaryLinkClassName} href="/login">
				Volver a ingresar
			</Link>
		</AuthCard>
	);
}
