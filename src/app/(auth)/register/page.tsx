import type { Metadata } from "next";
import { RegistrationPanel } from "@/components/auth/registration-panel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Crear una casa" };

export default function RegisterPage() {
	return <RegistrationPanel />;
}
