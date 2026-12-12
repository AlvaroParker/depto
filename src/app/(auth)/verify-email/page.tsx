import type { Metadata } from "next";
import { EmailVerification } from "@/components/auth/email-verification";

export const metadata: Metadata = { referrer: "no-referrer", title: "Verificar correo" };

export default function VerifyEmailPage() {
	return <EmailVerification />;
}
