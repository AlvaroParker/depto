import type { Metadata } from "next";
import { RegistrationPanel } from "@/components/auth/registration-panel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
	// The address is a single-use credential.
	robots: { follow: false, index: false },
	title: "Crear una casa",
};

interface RegisterWithInvitationPageProps {
	params: Promise<{ token: string }>;
}

export default async function RegisterWithInvitationPage({
	params,
}: RegisterWithInvitationPageProps) {
	return <RegistrationPanel token={(await params).token} />;
}
