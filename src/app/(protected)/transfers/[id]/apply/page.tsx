import { redirect } from "next/navigation";

// Older links still open the payment and its receipts.
export default async function PreviousApplicationPage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	redirect(`/transfers/${encodeURIComponent((await params).id)}`);
}
