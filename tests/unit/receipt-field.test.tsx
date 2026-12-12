// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Err } from "ts-results";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	refresh: vi.fn(),
	uploadReceipt: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ refresh: mocks.refresh }),
}));

vi.mock("@/lib/api/receipts", () => ({
	uploadReceipt: mocks.uploadReceipt,
}));

import { ReceiptField } from "@/components/expenses/receipt-field";

describe("ReceiptField", () => {
	beforeEach(() => {
		mocks.refresh.mockReset();
		mocks.uploadReceipt.mockReset();
	});

	afterEach(cleanup);

	it("opens the file picker from its button and announces progress", async () => {
		mocks.uploadReceipt.mockImplementation(
			(_id: string, _file: File, _replaces: null, onProgress?: (percent: number) => void) => {
				onProgress?.(37);
				return new Promise(() => undefined);
			},
		);
		const user = userEvent.setup();
		const { container } = render(<ReceiptField expenseId="expense-1" receipt={null} />);
		const input = container.querySelector<HTMLInputElement>('input[type="file"]');
		const button = screen.getByRole("button", { name: "Subir comprobante" });

		expect(input).not.toBeNull();
		expect(input).toHaveAttribute("aria-hidden", "true");
		expect(input).toHaveAttribute("tabindex", "-1");
		const click = vi.spyOn(input!, "click");
		await user.click(button);
		expect(click).toHaveBeenCalledOnce();

		fireEvent.change(input!, {
			target: {
				files: [new File(["receipt"], "boleta.pdf", { type: "application/pdf" })],
			},
		});

		expect(await screen.findByRole("button", { name: "Subiendo 37%" })).toHaveAttribute(
			"aria-busy",
			"true",
		);
		expect(screen.getByRole("status")).toHaveTextContent("Subiendo comprobante: 37%");
	});

	it("replaces a file only after asking, and says when it cannot tell whether it did", async () => {
		const receipt = { filename: "original.pdf", id: "original", sizeBytes: 10 };
		const file = new File(["receipt"], "boleta.pdf", { type: "application/pdf" });
		mocks.uploadReceipt.mockResolvedValueOnce(
			Err({ code: "NETWORK_ERROR", message: "Se perdió la conexión durante la carga." }),
		);
		const user = userEvent.setup();
		const { container } = render(<ReceiptField expenseId="expense-1" receipt={receipt} />);
		await user.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, file);
		const dialog = await screen.findByRole("dialog", { name: "¿Reemplazar el comprobante?" });
		expect(dialog).toHaveTextContent("original.pdf");
		expect(mocks.uploadReceipt).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "Reemplazar comprobante" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"No pudimos confirmar si el comprobante se subió.",
		);
		expect(mocks.uploadReceipt).toHaveBeenCalledExactlyOnceWith(
			"expense-1",
			file,
			receipt,
			expect.any(Function),
		);
		expect(mocks.refresh).toHaveBeenCalled();
	});

	it("does not let a second tap accept a different file that just arrived", async () => {
		const receipt = { filename: "original.pdf", id: "original", sizeBytes: 10 };
		const newer = { ...receipt, filename: "otra.pdf", id: "newer" };
		const file = new File(["%PDF-1.4"], "mia.pdf", { type: "application/pdf" });
		mocks.uploadReceipt
			.mockResolvedValueOnce(Err({ code: "RECEIPT_CHANGED", message: "Cambió.", receipt: newer }))
			.mockResolvedValueOnce(Err({ code: "NETWORK_ERROR", message: "Sin respuesta." }))
			.mockResolvedValueOnce(Err({ code: "RECEIPT_NOT_SAVED", message: "No se guardó." }));
		const user = userEvent.setup();
		const { container } = render(<ReceiptField expenseId="expense-1" receipt={receipt} />);
		await user.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, file);
		const confirm = () => screen.getByRole("button", { name: "Reemplazar comprobante" });
		// Two taps at the same position can both have a click count of one.
		fireEvent.click(confirm(), { detail: 1 });
		await screen.findByText("otra.pdf");
		fireEvent.click(confirm(), { detail: 1 });
		expect(mocks.uploadReceipt).toHaveBeenCalledOnce();

		confirm().focus();
		await user.keyboard("{Enter}");
		expect(mocks.uploadReceipt).toHaveBeenLastCalledWith(
			"expense-1",
			file,
			newer,
			expect.any(Function),
		);
		await screen.findByText(/No pudimos confirmar si el comprobante se subió/);
		confirm().focus();
		await user.keyboard("{Enter}");
		expect(screen.getByRole("dialog")).not.toHaveTextContent("Todavía no lo reemplazamos");
		expect(screen.getByRole("alert")).toHaveTextContent("No pudimos confirmar");
	});

	it("announces invalid file errors without starting an upload", () => {
		const { container } = render(<ReceiptField expenseId="expense-1" receipt={null} />);
		const input = container.querySelector<HTMLInputElement>('input[type="file"]');

		fireEvent.change(input!, {
			target: {
				files: [new File(["notes"], "notas.txt", { type: "text/plain" })],
			},
		});

		expect(screen.getByRole("alert")).toHaveTextContent("Usa un archivo JPG, PNG, WebP o PDF.");
		expect(mocks.uploadReceipt).not.toHaveBeenCalled();
	});

	it.each([
		[new File(["gif"], "imagen.gif", { type: "image/gif" }), "Usa un archivo JPG"],
		[new File([], "vacio.png", { type: "image/png" }), "El comprobante está vacío"],
		[
			new File([new Uint8Array(10 * 1024 * 1024 + 1)], "grande.png", { type: "image/png" }),
			"no puede superar 10 MB",
		],
	])("validates pasted images before uploading (case %#)", (file, message) => {
		render(<ReceiptField expenseId="expense-1" receipt={null} />);
		fireEvent.paste(screen.getByRole("button", { name: "Pegar imagen" }), {
			clipboardData: { files: [file] },
		});
		expect(screen.getByRole("alert")).toHaveTextContent(message);
		expect(mocks.uploadReceipt).not.toHaveBeenCalled();
	});
});
