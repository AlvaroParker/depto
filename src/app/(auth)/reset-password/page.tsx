import type { Metadata } from "next";
import { PasswordResetForm } from "@/components/auth/password-reset-form";

export const metadata: Metadata = { referrer: "no-referrer", title: "Contraseña nueva" };

export default function ResetPasswordPage() {
	return <PasswordResetForm />;
}
