"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import {
  approvePaymentRequestAction,
  correctPurchaseInvoicePaymentRequestAction,
  payPaymentRequestAction,
  payPaymentRequestGroupAction,
  rejectPaymentRequestAction,
  softDeletePaymentRequestAction,
} from "./actions";
import { getSignedDocumentUrlAction } from "../documentos/actions";
import { notifyPendingActionsChanged } from "@/components/layout/pending-actions-inbox";
import { Badge } from "@/components/ui/primitives";
import {
  QuickCreateField,
  QuickCreateSelect,
  QuickCreateSelectField,
} from "@/components/ui/quick-create";
import { quickCreateBankAccountAction } from "../tesoreria/actions";
import { formatCOP, money, toMoneyString } from "@/lib/money";
import { formatDateCO, todayInBogota } from "@/lib/dates";
import { roundMoney } from "@/lib/purchases/invoice-charges";
import {
  parsePaymentInvoiceNotes,
} from "@/lib/purchases/payment-invoice-detail";
import { formatPurchaseQty } from "@/lib/purchases/qty";
import { cn } from "@/lib/utils";

export type SupplierOption = { id: string; name: string };
export type BankAccountOption = {
  id: string;
  bank_name: string;
  account_kind?: string | null;
  masked_number: string | null;
  available_balance?: number | string;
  is_cash_float?: boolean | null;
  fund_purpose?: "VENTAS" | "EMPRESA" | null;
};
export type PaymentRequestRow = {
  id: string;
  source: string;
  status: string;
  priority: string;
  concept: string;
  amount: number | string;
  paid_amount?: number | string | null;
  requested_at: string;
  due_date: string | null;
  supplier_id: string | null;
  document_number: string | null;
  document_type: string | null;
  notes: string | null;
  rejection_reason: string | null;
  paid_at: string | null;
  payment_reference: string | null;
  payment_proof_document_id?: string | null;
};

function remainingForRequest(request: {
  amount: number | string;
  paid_amount?: number | string | null;
}) {
  return Math.max(
    0,
    Number(request.amount || 0) - Number(request.paid_amount || 0),
  );
}

export type PaymentInvoiceLine = {
  id: string;
  productName: string;
  supplierInvoiceLabel: string | null;
  unit: string;
  quantityOrdered: number;
  quantityReceived: number;
  billedQty: number;
  unitCost: number;
  lineTotal: number;
};

export type PaymentInvoiceDetail = {
  purchaseRequestId: string;
  purchaseTitle: string | null;
  lines: PaymentInvoiceLine[];
};

const inputClass =
  "w-full rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--ink)] outline-none ring-[var(--accent)] focus:ring-2";

type QueueKey = "review" | "pay" | "history";

function sourceMeta(
  source: string,
  extras?: { document_type?: string | null; concept?: string | null },
) {
  if (source === "FACTURA_PROVEEDOR") {
    return { label: "Costo / CxP", tone: "info" as const, href: "/proveedores/cxp" };
  }
  if (source === "GASTO") {
    return { label: "Gasto", tone: "accent" as const, href: "/gastos" };
  }
  if (
    source === "NOMINA" ||
    extras?.document_type === "COLILLA" ||
    (extras?.concept ?? "").startsWith("Nómina ")
  ) {
    return {
      label: "Nómina",
      tone: "ok" as const,
      href: "/personal/liquidacion",
    };
  }
  return { label: "Interna", tone: "neutral" as const, href: null };
}

function statusLabel(status: string) {
  const map: Record<string, string> = {
    BORRADOR: "Borrador",
    EN_REVISION: "Por aprobar",
    APROBADA: "Aprobada",
    EN_COLA_PAGO: "Por pagar",
    PAGADA: "Pagada",
    RECHAZADA: "Rechazada",
    ANULADA: "Anulada",
  };
  return map[status] ?? status;
}

function statusTone(status: string) {
  if (status === "PAGADA") return "ok" as const;
  if (status === "EN_COLA_PAGO" || status === "APROBADA") return "info" as const;
  if (status === "RECHAZADA" || status === "ANULADA") return "danger" as const;
  return "warn" as const;
}

function priorityLabel(priority: string) {
  const map: Record<string, string> = {
    CRITICA: "Crítica",
    ALTA: "Alta",
    NORMAL: "Normal",
    BAJA: "Baja",
  };
  return map[priority] ?? priority;
}

function priorityTone(priority: string) {
  if (priority === "CRITICA") return "danger" as const;
  if (priority === "ALTA") return "warn" as const;
  return "neutral" as const;
}

function isOverdue(dueDate: string | null, status: string) {
  if (!dueDate) return false;
  if (["PAGADA", "RECHAZADA", "ANULADA"].includes(status)) return false;
  return dueDate < todayInBogota();
}

function accountOptionLabel(a: BankAccountOption) {
  const kind = a.is_cash_float
    ? "Caja operativa"
    : a.account_kind === "CAJA"
      ? "Caja"
      : a.account_kind === "BANCO"
        ? "Banco"
        : a.account_kind === "PASARELA"
          ? "Pasarela"
          : a.account_kind || "Cuenta";
  const purpose =
    (a.fund_purpose ?? "VENTAS") === "EMPRESA" ? "Empresa" : "Ventas";
  return `${purpose} · ${kind} · ${a.bank_name}${a.masked_number ? ` · ${a.masked_number}` : ""}${
    a.available_balance !== undefined
      ? ` · disp. ${formatCOP(a.available_balance)}`
      : ""
  }`;
}

function PayForm({
  requestId,
  totalAmount,
  paidAmount,
  bankAccounts: initialBankAccounts,
}: {
  requestId: string;
  totalAmount: number | string;
  paidAmount?: number | string | null;
  bankAccounts: BankAccountOption[];
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [bankAccounts, setBankAccounts] = useState(initialBankAccounts);
  const total = Number(totalAmount) || 0;
  const alreadyPaid = Number(paidAmount || 0);
  const remaining = Math.max(0, total - alreadyPaid);
  const floatAcc = bankAccounts.find((a) => a.is_cash_float);
  const otherAccounts = bankAccounts.filter((a) => !a.is_cash_float);
  const defaultPrimary =
    otherAccounts.find((a) => a.account_kind === "BANCO")?.id ??
    otherAccounts[0]?.id ??
    bankAccounts[0]?.id ??
    "";

  const [split, setSplit] = useState(false);
  const [primaryId, setPrimaryId] = useState(defaultPrimary);
  const [primaryAmt, setPrimaryAmt] = useState(
    remaining > 0 ? toMoneyString(remaining) : "",
  );
  const [secondaryAmt, setSecondaryAmt] = useState("");

  const primaryN = Number(String(primaryAmt).replace(/,/g, "")) || 0;
  const secondaryN = Number(String(secondaryAmt).replace(/,/g, "")) || 0;
  const payNow = split ? primaryN + secondaryN : primaryN;
  const overRemaining = payNow - remaining > 0.009;
  const isAbono = payNow > 0 && payNow < remaining - 0.009;
  const partsOk = !split || (payNow > 0 && !overRemaining);

  return (
    <form
      className="mt-4 grid gap-3 rounded-lg border border-[var(--line)] bg-[var(--surface-muted)] p-4 text-[var(--ink)] md:grid-cols-12"
      action={(fd) => {
        setError(null);
        startTransition(async () => {
          const r = await payPaymentRequestAction(requestId, fd);
          if (!r.ok) setError(r.error ?? "Error");
          else notifyPendingActionsChanged();
        });
      }}
    >
      <div className="md:col-span-12 space-y-1">
        <p className="text-xs font-medium uppercase tracking-[0.12em] text-[var(--muted)]">
          {alreadyPaid > 0 ? "Registrar abono" : "Registrar pago o abono"}
        </p>
        <p className="text-sm text-[var(--muted)]">
          Total {formatCOP(total)}
          {alreadyPaid > 0 ? (
            <>
              {" "}
              · abonado {formatCOP(alreadyPaid)} · saldo{" "}
              <span className="font-medium text-[var(--ink)]">
                {formatCOP(remaining)}
              </span>
            </>
          ) : (
            <>
              {" "}
              · puede pagar el total o un abono parcial
            </>
          )}
        </p>
      </div>

      {floatAcc ? (
        <label className="md:col-span-12 flex cursor-pointer items-center gap-2 text-sm text-[var(--ink)]">
          <input
            type="checkbox"
            checked={split}
            onChange={(e) => {
              const on = e.target.checked;
              setSplit(on);
              if (on) {
                const floatAvail = Number(floatAcc.available_balance ?? 0);
                const target = payNow > 0 ? Math.min(payNow, remaining) : remaining;
                const fromBase = Math.min(Math.max(floatAvail, 0), target);
                const fromOther = Math.max(0, target - fromBase);
                setSecondaryAmt(fromBase > 0 ? String(fromBase) : "");
                setPrimaryAmt(String(fromOther));
                if (!primaryId || primaryId === floatAcc.id) {
                  setPrimaryId(defaultPrimary);
                }
              } else {
                setPrimaryAmt(String(payNow > 0 ? Math.min(payNow, remaining) : remaining));
                setSecondaryAmt("");
              }
            }}
          />
          <span>
            Repartir entre <strong>Caja</strong> y otra cuenta (banco)
          </span>
        </label>
      ) : (
        <p className="md:col-span-12 text-xs text-[var(--danger)]">
          Aún no hay caja operativa. Se crea al entrar a{" "}
          <Link href="/tesoreria" className="underline">
            Tesorería
          </Link>
          .
        </p>
      )}

      <QuickCreateSelect
        className="md:col-span-5"
        name="bank_account_id"
        label={split ? "Cuenta principal (caja/banco)" : "Cuenta"}
        required
        value={primaryId}
        onChange={setPrimaryId}
        options={(split ? otherAccounts : bankAccounts).map((a) => ({
          id: a.id,
          label: accountOptionLabel(a),
        }))}
        placeholder="Seleccione…"
        createLabel="Nueva cuenta"
        createTitle="Alta rápida de cuenta"
        onCreate={async (fd) => {
          const r = await quickCreateBankAccountAction(fd);
          if (!r.ok || !r.id) {
            return { ok: false, error: r.error ?? "No se pudo crear" };
          }
          const label = r.name ?? String(fd.get("bank_name") ?? "Cuenta");
          const kind = String(fd.get("account_kind") ?? "BANCO") as
            | "BANCO"
            | "CAJA"
            | "PASARELA"
            | "OTRO";
          const row: BankAccountOption = {
            id: r.id,
            bank_name: label,
            account_kind: kind,
            masked_number: null,
            available_balance: 0,
            is_cash_float: false,
            fund_purpose: "EMPRESA",
          };
          setBankAccounts((prev) =>
            prev.some((a) => a.id === r.id) ? prev : [...prev, row],
          );
          return { ok: true, id: r.id, label: accountOptionLabel(row) };
        }}
      >
        <QuickCreateField
          name="bank_name"
          label="Nombre"
          required
          placeholder="Ej. Caja principal"
        />
        <QuickCreateSelectField
          name="account_kind"
          label="Tipo"
          required
          defaultValue="BANCO"
        >
          <option value="BANCO">Banco</option>
          <option value="CAJA">Caja</option>
          <option value="PASARELA">Pasarela</option>
          <option value="OTRO">Otro</option>
        </QuickCreateSelectField>
      </QuickCreateSelect>
      <label className="block text-sm md:col-span-3">
        <span className="mb-1 block text-[var(--muted)]">Fecha</span>
        <input
          type="date"
          name="payment_date"
          defaultValue={todayInBogota()}
          required
          className={inputClass}
        />
      </label>
      <label className="block text-sm md:col-span-4">
        <span className="mb-1 block text-[var(--muted)]">
          {split ? "Monto desde cuenta principal *" : "Monto a pagar / abonar"}
        </span>
        <input
          name="amount"
          value={primaryAmt}
          onChange={(e) => setPrimaryAmt(e.target.value)}
          className={inputClass}
          inputMode="decimal"
        />
      </label>

      {split && floatAcc ? (
        <>
          <input type="hidden" name="secondary_account_id" value={floatAcc.id} />
          <label className="block text-sm md:col-span-8">
            <span className="mb-1 block text-[var(--muted)]">
              Monto desde Caja operativa * · disp.{" "}
              {formatCOP(floatAcc.available_balance ?? 0)}
            </span>
            <input
              name="secondary_amount"
              value={secondaryAmt}
              onChange={(e) => setSecondaryAmt(e.target.value)}
              className={inputClass}
              inputMode="decimal"
            />
          </label>
          <div className="md:col-span-4 flex items-end pb-2 text-sm text-[var(--muted)]">
            Suma {formatCOP(payNow)}
            {overRemaining ? (
              <span className="ml-2 text-[var(--danger)]">
                &gt; saldo {formatCOP(remaining)}
              </span>
            ) : (
              <span className="ml-2 text-[var(--ok)]">
                {isAbono ? "abono" : "= saldo"}
              </span>
            )}
          </div>
        </>
      ) : null}

      {!split && overRemaining ? (
        <p className="md:col-span-12 text-sm text-[var(--danger)]">
          El monto supera el saldo pendiente ({formatCOP(remaining)}).
        </p>
      ) : null}
      {!split && isAbono ? (
        <p className="md:col-span-12 text-sm text-[var(--muted)]">
          Quedará un saldo de {formatCOP(remaining - payNow)} por pagar.
        </p>
      ) : null}

      <label className="block text-sm md:col-span-5">
        <span className="mb-1 block text-[var(--muted)]">Referencia</span>
        <input
          name="payment_reference"
          placeholder="Nº transferencia"
          className={inputClass}
        />
      </label>
      <label className="block text-sm md:col-span-3">
        <span className="mb-1 block text-[var(--muted)]">
          Comprobante (PDF/img)
        </span>
        <input
          name="payment_proof"
          type="file"
          accept="image/*,.pdf,application/pdf"
          className="w-full text-sm file:mr-2 file:rounded-md file:border-0 file:bg-neutral-100 file:px-2 file:py-1.5"
        />
      </label>
      <div className="flex items-end md:col-span-4">
        <button
          type="submit"
          disabled={
            pending ||
            bankAccounts.length === 0 ||
            payNow <= 0 ||
            overRemaining ||
            (split && !partsOk)
          }
          className="w-full rounded-lg bg-[var(--solid)] px-3 py-2.5 text-sm font-medium text-[var(--on-solid)] disabled:opacity-60"
        >
          {pending
            ? isAbono
              ? "Registrando abono…"
              : "Pagando…"
            : isAbono
              ? "Registrar abono"
              : "Confirmar pago"}
        </button>
      </div>
      {error ? (
        <p className="md:col-span-12 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      {bankAccounts.length === 0 ? (
        <p className="md:col-span-12 text-sm text-[var(--muted)]">
          Configure una cuenta en{" "}
          <Link href="/tesoreria" className="underline">
            Tesorería
          </Link>{" "}
          para poder pagar.
        </p>
      ) : null}
      {floatAcc && Number(floatAcc.available_balance ?? 0) <= 0 ? (
        <p className="md:col-span-12 text-xs text-[var(--danger)]">
          La caja tiene disponible $0. Registre apertura o traspase saldo en
          Tesorería antes de usarla.
        </p>
      ) : null}
    </form>
  );
}

function sortOldestFirst(items: PaymentRequestRow[]) {
  return [...items].sort((a, b) => {
    const byReq = a.requested_at.localeCompare(b.requested_at);
    if (byReq !== 0) return byReq;
    const aDue = a.due_date ?? "9999-99-99";
    const bDue = b.due_date ?? "9999-99-99";
    if (aDue !== bDue) return aDue.localeCompare(bDue);
    return a.id.localeCompare(b.id);
  });
}

function allocateGroupPaymentFifo(
  items: PaymentRequestRow[],
  amount: number,
): { request: PaymentRequestRow; amount: number; closes: boolean }[] {
  let left = amount;
  const out: { request: PaymentRequestRow; amount: number; closes: boolean }[] =
    [];
  for (const request of sortOldestFirst(items)) {
    if (left <= 0.009) break;
    const remaining = remainingForRequest(request);
    if (remaining <= 0.009) continue;
    const apply = Math.min(remaining, left);
    out.push({
      request,
      amount: apply,
      closes: apply >= remaining - 0.009,
    });
    left -= apply;
  }
  return out;
}

function GroupPayForm({
  requests,
  bankAccounts: initialBankAccounts,
  payeeName,
}: {
  requests: PaymentRequestRow[];
  bankAccounts: BankAccountOption[];
  payeeName: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [bankAccounts, setBankAccounts] = useState(initialBankAccounts);
  const payable = requests.filter(
    (r) =>
      (r.status === "EN_COLA_PAGO" || r.status === "APROBADA") &&
      remainingForRequest(r) > 0.009,
  );
  const groupRemaining = payable.reduce(
    (acc, r) => acc + remainingForRequest(r),
    0,
  );
  const defaultPrimary =
    bankAccounts.find((a) => !a.is_cash_float && a.account_kind === "BANCO")
      ?.id ??
    bankAccounts.find((a) => !a.is_cash_float)?.id ??
    bankAccounts[0]?.id ??
    "";
  const [primaryId, setPrimaryId] = useState(defaultPrimary);
  const [amount, setAmount] = useState(
    groupRemaining > 0 ? toMoneyString(groupRemaining) : "",
  );
  const payNow = Number(String(amount).replace(/,/g, "")) || 0;
  const overRemaining = payNow - groupRemaining > 0.009;
  const isAbono = payNow > 0 && payNow < groupRemaining - 0.009;
  const allocations =
    payNow > 0 && !overRemaining
      ? allocateGroupPaymentFifo(payable, payNow)
      : [];

  if (payable.length === 0 || groupRemaining <= 0.009) {
    return (
      <p className="px-4 py-3 text-sm text-[var(--muted)]">
        No hay saldo pendiente en este grupo.
      </p>
    );
  }

  return (
    <form
      className="grid gap-3 border-t border-[var(--line)] bg-[var(--surface-muted)]/50 px-4 py-4 text-[var(--ink)] md:grid-cols-12"
      onClick={(e) => e.stopPropagation()}
      action={(fd) => {
        setError(null);
        startTransition(async () => {
          const r = await payPaymentRequestGroupAction(
            payable.map((p) => p.id),
            fd,
          );
          if (!r.ok) setError(r.error ?? "Error");
          else notifyPendingActionsChanged();
        });
      }}
    >
      <div className="md:col-span-12 space-y-1">
        <p className="text-xs font-medium uppercase tracking-[0.12em] text-[var(--muted)]">
          Pagar / abonar a {payeeName}
        </p>
        <p className="text-sm text-[var(--muted)]">
          Saldo del grupo {formatCOP(groupRemaining)} · si paga menos, se aplica
          del más viejo al más nuevo
        </p>
      </div>

      <QuickCreateSelect
        className="md:col-span-5"
        name="bank_account_id"
        label="Cuenta"
        required
        value={primaryId}
        onChange={setPrimaryId}
        options={bankAccounts.map((a) => ({
          id: a.id,
          label: accountOptionLabel(a),
        }))}
        placeholder="Seleccione…"
        createLabel="Nueva cuenta"
        createTitle="Alta rápida de cuenta"
        onCreate={async (fd) => {
          const r = await quickCreateBankAccountAction(fd);
          if (!r.ok || !r.id) {
            return { ok: false, error: r.error ?? "No se pudo crear" };
          }
          const label = r.name ?? String(fd.get("bank_name") ?? "Cuenta");
          const kind = String(fd.get("account_kind") ?? "BANCO") as
            | "BANCO"
            | "CAJA"
            | "PASARELA"
            | "OTRO";
          const row: BankAccountOption = {
            id: r.id,
            bank_name: label,
            account_kind: kind,
            masked_number: null,
            available_balance: 0,
            is_cash_float: false,
            fund_purpose: "EMPRESA",
          };
          setBankAccounts((prev) =>
            prev.some((a) => a.id === r.id) ? prev : [...prev, row],
          );
          return { ok: true, id: r.id, label: accountOptionLabel(row) };
        }}
      >
        <QuickCreateField
          name="bank_name"
          label="Nombre"
          required
          placeholder="Ej. Caja principal"
        />
        <QuickCreateSelectField
          name="account_kind"
          label="Tipo"
          required
          defaultValue="BANCO"
        >
          <option value="BANCO">Banco</option>
          <option value="CAJA">Caja</option>
          <option value="PASARELA">Pasarela</option>
          <option value="OTRO">Otro</option>
        </QuickCreateSelectField>
      </QuickCreateSelect>

      <label className="block text-sm md:col-span-3">
        <span className="mb-1 block text-[var(--muted)]">Fecha</span>
        <input
          type="date"
          name="payment_date"
          defaultValue={todayInBogota()}
          required
          className={inputClass}
        />
      </label>

      <label className="block text-sm md:col-span-4">
        <span className="mb-1 block text-[var(--muted)]">
          Monto a pagar / abonar
        </span>
        <input
          name="amount"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className={inputClass}
          inputMode="decimal"
        />
      </label>

      <label className="block text-sm md:col-span-5">
        <span className="mb-1 block text-[var(--muted)]">Referencia</span>
        <input
          name="payment_reference"
          placeholder="Nº transferencia"
          className={inputClass}
        />
      </label>
      <label className="block text-sm md:col-span-3">
        <span className="mb-1 block text-[var(--muted)]">
          Comprobante (PDF/img)
        </span>
        <input
          name="payment_proof"
          type="file"
          accept="image/*,.pdf,application/pdf"
          className="w-full text-sm file:mr-2 file:rounded-md file:border-0 file:bg-neutral-100 file:px-2 file:py-1.5"
        />
      </label>
      <div className="flex items-end md:col-span-4">
        <button
          type="submit"
          disabled={
            pending ||
            bankAccounts.length === 0 ||
            payNow <= 0 ||
            overRemaining ||
            allocations.length === 0
          }
          className="w-full rounded-lg bg-[var(--accent)] px-3 py-2.5 text-sm font-medium text-[var(--on-solid)] disabled:opacity-60"
        >
          {pending
            ? isAbono
              ? "Aplicando abono…"
              : "Pagando…"
            : isAbono
              ? "Registrar abono grupal"
              : "Confirmar pago grupal"}
        </button>
      </div>

      {overRemaining ? (
        <p className="md:col-span-12 text-sm text-[var(--danger)]">
          El monto supera el saldo del grupo ({formatCOP(groupRemaining)}).
        </p>
      ) : null}

      {allocations.length > 0 ? (
        <div className="md:col-span-12 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2.5">
          <p className="text-xs font-medium uppercase tracking-[0.12em] text-[var(--muted)]">
            Cómo se aplica
          </p>
          <ul className="mt-2 space-y-1.5 text-sm">
            {allocations.map((row) => (
              <li
                key={row.request.id}
                className="flex flex-wrap items-baseline justify-between gap-2"
              >
                <span className="min-w-0 text-[var(--ink)]">
                  {requestTitle(row.request)}
                  <span className="text-[var(--muted)]">
                    {" "}
                    · saldo {formatCOP(remainingForRequest(row.request))}
                  </span>
                </span>
                <span className="tabular-nums font-medium">
                  {formatCOP(row.amount)}
                  <span className="ml-1.5 text-xs font-normal text-[var(--muted)]">
                    {row.closes ? "salda" : "abono"}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          {isAbono ? (
            <p className="mt-2 text-xs text-[var(--muted)]">
              Quedará un saldo de {formatCOP(groupRemaining - payNow)} en el
              grupo.
            </p>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p className="md:col-span-12 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function RejectForm({ requestId }: { requestId: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (!open) {
    return (
      <button
        type="button"
        className="rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-1.5 text-sm text-[var(--danger)] hover:bg-[var(--accent-soft)]"
        onClick={() => setOpen(true)}
      >
        Rechazar
      </button>
    );
  }

  return (
    <form
      className="mt-3 flex w-full flex-wrap items-end gap-2 rounded-lg border border-[var(--line)] bg-[var(--accent-soft)] p-3 text-[var(--ink)]"
      action={(fd) => {
        setError(null);
        startTransition(async () => {
          const r = await rejectPaymentRequestAction(requestId, fd);
          if (!r.ok) setError(r.error ?? "Error");
          else {
            setOpen(false);
            notifyPendingActionsChanged();
          }
        });
      }}
    >
      <label className="min-w-[220px] flex-1 text-sm">
        <span className="mb-1 block text-[var(--muted)]">Motivo del rechazo</span>
        <input
          name="rejection_reason"
          required
          placeholder="Indique el motivo"
          className={inputClass}
        />
      </label>
      <button
        type="submit"
        disabled={pending}
        className="rounded-lg bg-[var(--solid)] px-3 py-2 text-sm text-[var(--on-solid)] disabled:opacity-60"
      >
        Confirmar rechazo
      </button>
      <button
        type="button"
        className="rounded-lg px-3 py-2 text-sm text-[var(--muted)]"
        onClick={() => setOpen(false)}
      >
        Cancelar
      </button>
      {error ? <p className="w-full text-sm text-[var(--danger)]">{error}</p> : null}
    </form>
  );
}

function InvoiceDetailPanel({
  request,
  detail,
}: {
  request: PaymentRequestRow;
  detail?: PaymentInvoiceDetail;
}) {
  const parsed = parsePaymentInvoiceNotes(request.notes);
  const purchaseRequestId =
    detail?.purchaseRequestId ?? parsed.purchaseRequestId;
  const payAmount = roundMoney(Number(request.amount) || 0);

  const noteLines = parsed.noteLines;
  const useNoteLines = noteLines.length > 0;
  const lines = useNoteLines
    ? noteLines.map((l, idx) => ({
        id: `note-${idx}`,
        label: l.label,
        qty: l.qty,
        unit: "",
        unitCost: l.unitCost,
        lineTotal: l.lineTotal,
        hint: null as string | null,
      }))
    : (detail?.lines ?? []).map((l) => ({
        id: l.id,
        label: l.supplierInvoiceLabel
          ? `${l.productName} (${l.supplierInvoiceLabel})`
          : l.productName,
        qty: l.billedQty,
        unit: l.unit,
        unitCost: l.unitCost,
        lineTotal: l.lineTotal,
        hint:
          l.quantityOrdered !== l.quantityReceived
            ? `Pedida ${formatPurchaseQty(l.quantityOrdered)} · recibida ${formatPurchaseQty(l.quantityReceived)}`
            : null,
      }));

  const linesSubtotal = roundMoney(
    lines.reduce((acc, l) => acc + l.lineTotal, 0),
  );
  const merchandise = parsed.merchandise;
  const adjustments = parsed.adjustments;
  const adjustmentsNet = roundMoney(
    adjustments.reduce(
      (acc, a) => acc + (a.kind === "descuento" ? -a.amount : a.amount),
      0,
    ),
  );
  const expectedFromNotes =
    merchandise != null
      ? roundMoney(merchandise + adjustmentsNet)
      : lines.length > 0
        ? roundMoney(linesSubtotal + adjustmentsNet)
        : null;
  const delta =
    expectedFromNotes != null
      ? roundMoney(payAmount - expectedFromNotes)
      : lines.length > 0
        ? roundMoney(payAmount - linesSubtotal)
        : null;

  if (!purchaseRequestId && lines.length === 0 && !merchandise) {
    return null;
  }

  return (
    <details className="mt-3 rounded-lg border border-[var(--line)] bg-[var(--surface-muted)]/60">
      <summary className="cursor-pointer px-3 py-2.5 text-sm font-medium text-[var(--ink)]">
        Ver detalle de factura / compra
        {merchandise != null ? (
          <span className="ml-2 font-normal text-[var(--muted)]">
            · mercancía {formatCOP(merchandise)}
            {adjustmentsNet !== 0
              ? ` · ajustes ${formatCOP(adjustmentsNet)}`
              : ""}
          </span>
        ) : null}
      </summary>
      <div className="space-y-3 border-t border-[var(--line)] px-3 py-3">
        {purchaseRequestId ? (
          <p className="text-sm text-[var(--muted)]">
            Origen:{" "}
            <Link
              href={`/compras/solicitudes/${purchaseRequestId}`}
              className="font-medium text-[var(--accent)] underline"
            >
              {detail?.purchaseTitle
                ? detail.purchaseTitle
                : "Solicitud de compra"}
            </Link>
          </p>
        ) : null}

        {lines.length > 0 ? (
          <div className="overflow-x-auto rounded-lg border border-[var(--line)] bg-[var(--surface)]">
            <table className="w-full min-w-[28rem] text-sm">
              <thead>
                <tr className="border-b border-[var(--line)] text-left text-[var(--muted)]">
                  <th className="px-3 py-2 font-medium">Producto</th>
                  <th className="px-3 py-2 text-right font-medium">Cant.</th>
                  <th className="px-3 py-2 text-right font-medium">Unitario</th>
                  <th className="px-3 py-2 text-right font-medium">Línea</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line) => (
                  <tr
                    key={line.id}
                    className="border-b border-[var(--line)] last:border-b-0"
                  >
                    <td className="px-3 py-2">
                      <p className="font-medium">{line.label}</p>
                      {line.hint ? (
                        <p className="text-xs text-[var(--muted)]">{line.hint}</p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {formatPurchaseQty(line.qty)}
                      {line.unit ? ` ${line.unit}` : ""}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {formatCOP(line.unitCost)}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums font-medium">
                      {formatCOP(line.lineTotal)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-[var(--muted)]">
            No hay líneas ligadas a esta solicitud. Use el enlace a la compra o
            el resumen de notas.
          </p>
        )}

        <dl className="grid gap-1 text-sm sm:grid-cols-2">
          {merchandise != null ? (
            <div className="flex justify-between gap-3 sm:col-span-2">
              <dt className="text-[var(--muted)]">Mercancía (al facturar)</dt>
              <dd className="tabular-nums font-medium">{formatCOP(merchandise)}</dd>
            </div>
          ) : lines.length > 0 ? (
            <div className="flex justify-between gap-3 sm:col-span-2">
              <dt className="text-[var(--muted)]">
                Suma de líneas{useNoteLines ? "" : " (reconstruida)"}
              </dt>
              <dd className="tabular-nums font-medium">
                {formatCOP(linesSubtotal)}
              </dd>
            </div>
          ) : null}

          {adjustments.map((adj, idx) => (
            <div
              key={`${adj.concept}-${idx}`}
              className="flex justify-between gap-3 sm:col-span-2"
            >
              <dt className="text-[var(--muted)]">
                {adj.kind === "descuento" ? "Descuento" : "Cargo"} ·{" "}
                {adj.concept}
                {adj.affectsCost ? " → costo" : " (gasto)"}
              </dt>
              <dd className="tabular-nums">
                {adj.kind === "descuento" ? "−" : "+"}
                {formatCOP(adj.amount)}
              </dd>
            </div>
          ))}

          <div className="flex justify-between gap-3 border-t border-[var(--line)] pt-1 sm:col-span-2">
            <dt className="font-medium">Total a pagar</dt>
            <dd className="tabular-nums font-semibold">{formatCOP(payAmount)}</dd>
          </div>
        </dl>

        {delta != null && Math.abs(delta) >= 0.01 ? (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-sm text-amber-950">
            Hay una diferencia de {formatCOP(delta)} entre el total a pagar y
            mercancía
            {adjustments.length > 0 ? " + ajustes" : ""}
            {merchandise == null && !useNoteLines
              ? " (las líneas reconstruidas pueden incluir cargos ya prorrateados al costo unitario)"
              : ""}
            . Revise cargos/descuentos o el digitado en la factura de compra.
          </p>
        ) : merchandise != null || lines.length > 0 ? (
          <p className="text-xs text-[var(--muted)]">
            El total cuadra con el desglose disponible.
          </p>
        ) : null}

        {!useNoteLines && detail?.lines.length ? (
          <p className="text-xs text-[var(--muted)]">
            Factura anterior al desglose en notas: las cantidades/unitarios se
            reconstruyen desde los ítems de la compra (el unitario puede ya
            incluir cargos prorrateados al costo).
          </p>
        ) : null}

        <p className="text-xs text-[var(--muted)]">
          Para cambiar precios o el total, use{" "}
          <strong className="font-medium text-[var(--ink)]">
            Corregir factura
          </strong>{" "}
          en esta tarjeta: se libera la compra para volver a cargar la factura.
        </p>
      </div>
    </details>
  );
}

function formatDocType(type: string | null) {
  if (!type) return "Doc";
  return type.replaceAll("_", " ");
}

/** Nombre tras " · " en conceptos de nómina: `Nómina … · Chase Ochoa` */
function employeeNameFromConcept(concept: string | null | undefined) {
  if (!concept) return null;
  const sep = concept.lastIndexOf(" · ");
  if (sep < 0) return null;
  const name = concept.slice(sep + 3).trim();
  return name || null;
}

function payrollPeriodLabel(concept: string | null | undefined) {
  if (!concept) return null;
  if (!concept.startsWith("Nómina ") && !concept.startsWith("Nomina ")) {
    return null;
  }
  const sep = concept.lastIndexOf(" · ");
  const label = (sep >= 0 ? concept.slice(0, sep) : concept).trim();
  return label || null;
}

function requestDocLabel(request: PaymentRequestRow) {
  // Colillas usan el id de línea como document_number: no mostrar el UUID
  if (request.document_type === "COLILLA") {
    return payrollPeriodLabel(request.concept) ?? "Colilla de nómina";
  }
  if (!request.document_number) return null;
  return `${formatDocType(request.document_type)} ${request.document_number}`;
}

function requestTitle(request: PaymentRequestRow) {
  return requestDocLabel(request) ?? request.concept;
}

function latestRequestedAt(items: PaymentRequestRow[]) {
  return items.reduce(
    (max, r) => (r.requested_at > max ? r.requested_at : max),
    "",
  );
}

function payeeFromRequest(
  request: PaymentRequestRow,
  supplierMap: Map<string, string>,
): { key: string; name: string; namedPayee: boolean } {
  if (request.supplier_id) {
    return {
      key: `sup:${request.supplier_id}`,
      name: supplierMap.get(request.supplier_id) ?? "Proveedor",
      namedPayee: true,
    };
  }
  const employee = employeeNameFromConcept(request.concept);
  if (employee) {
    return {
      key: `person:${employee.toLowerCase()}`,
      name: employee,
      namedPayee: true,
    };
  }
  return {
    key: `solo:${request.id}`,
    name: request.concept?.trim() || "Sin beneficiario",
    namedPayee: false,
  };
}

function RequestCard({
  request,
  supplierName,
  bankAccounts,
  invoiceDetail,
  canApprove,
  canPay,
  canCorrectPurchaseInvoice,
  queue,
  nested = false,
}: {
  request: PaymentRequestRow;
  supplierName?: string;
  bankAccounts: BankAccountOption[];
  invoiceDetail?: PaymentInvoiceDetail;
  canApprove: boolean;
  canPay: boolean;
  canCorrectPurchaseInvoice: boolean;
  queue: QueueKey;
  /** Dentro de un grupo de proveedor: no repetir el nombre arriba */
  nested?: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const [payOpen, setPayOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const source = sourceMeta(request.source, {
    document_type: request.document_type,
    concept: request.concept,
  });
  const overdue = isOverdue(request.due_date, request.status);
  const inReview = queue === "review";
  const inPayQueue = queue === "pay";
  const alreadyPaid = Number(request.paid_amount || 0);
  const remaining = remainingForRequest(request);
  const hasPartialPayment = alreadyPaid > 0.009 && request.status !== "PAGADA";
  const parsedNotes = parsePaymentInvoiceNotes(request.notes);
  const purchaseRequestId =
    invoiceDetail?.purchaseRequestId ?? parsedNotes.purchaseRequestId;
  const purchaseHref = purchaseRequestId
    ? `/compras/solicitudes/${purchaseRequestId}`
    : source.href;
  const canCorrectThis =
    canCorrectPurchaseInvoice &&
    request.source === "FACTURA_PROVEEDOR" &&
    !["PAGADA", "ANULADA", "RECHAZADA"].includes(request.status) &&
    alreadyPaid <= 0.009;
  const docLabel = requestDocLabel(request);
  const title = docLabel ?? request.concept;
  const showConceptUnderTitle =
    Boolean(docLabel) &&
    request.document_type !== "COLILLA" &&
    request.concept.trim().length > 0 &&
    request.concept.trim() !== title &&
    !(request.document_number &&
      request.concept.includes(request.document_number));
  const showPriority =
    request.priority === "CRITICA" || request.priority === "ALTA";
  const showStatus =
    queue === "history" ||
    !["EN_COLA_PAGO", "APROBADA", "EN_REVISION"].includes(request.status);

  function runCorrectInvoice() {
    const doc =
      request.document_number != null
        ? `${request.document_type ?? "Factura"} ${request.document_number}`
        : "esta factura";
    if (
      !confirm(
        `¿Corregir ${doc}?\n\nSe anula esta solicitud de pago y la CxP (si no tiene pagos), se liberan los productos en la compra y podrá volver a cargar la factura con los valores correctos.`,
      )
    ) {
      return;
    }
    setActionError(null);
    startTransition(async () => {
      const r = await correctPurchaseInvoicePaymentRequestAction(request.id);
      if (!r.ok) {
        setActionError(r.error ?? "Error");
        return;
      }
      notifyPendingActionsChanged();
      if (r.id && r.id !== request.id) {
        window.location.href = `/compras/solicitudes/${r.id}`;
      } else if (purchaseRequestId) {
        window.location.href = `/compras/solicitudes/${purchaseRequestId}`;
      } else {
        window.location.href = "/solicitudes-pago";
      }
    });
  }

  const amountBlock = (
    <div className={cn("shrink-0 text-right", nested ? "min-w-[7.5rem]" : "")}>
      <p
        className={cn(
          "font-display font-semibold tracking-tight tabular-nums",
          nested ? "text-lg" : "text-2xl",
        )}
      >
        {formatCOP(hasPartialPayment ? remaining : request.amount)}
      </p>
      {hasPartialPayment ? (
        <p className="mt-0.5 text-[11px] text-[var(--muted)]">
          de {formatCOP(request.amount)}
        </p>
      ) : null}
      {purchaseHref && !nested ? (
        <Link
          href={purchaseHref}
          className="mt-1 inline-block text-xs text-[var(--muted)] underline decoration-[var(--line)] underline-offset-2 hover:text-[var(--accent)]"
        >
          {invoiceDetail || parsedNotes.purchaseRequestId
            ? "Ir a la compra"
            : "Ver origen"}
        </Link>
      ) : null}
    </div>
  );

  const metaParts = [
    source.label,
    request.due_date
      ? overdue
        ? `Vencida ${formatDateCO(request.due_date)}`
        : `Vence ${formatDateCO(request.due_date)}`
      : null,
    `Solicitada ${formatDateCO(request.requested_at)}`,
  ].filter(Boolean);

  const actions = (
    <>
      {inReview && canApprove ? (
        <div
          className={cn(
            "flex flex-wrap items-center gap-2",
            nested ? "mt-3" : "mt-4 border-t border-[var(--line)] pt-3",
          )}
        >
          <button
            type="button"
            disabled={pending}
            className="rounded-lg bg-[var(--solid)] px-3.5 py-2 text-sm font-medium text-[var(--on-solid)] disabled:opacity-60"
            onClick={() => {
              setActionError(null);
              startTransition(async () => {
                const r = await approvePaymentRequestAction(request.id);
                if (!r.ok) setActionError(r.error ?? "Error");
                else notifyPendingActionsChanged();
              });
            }}
          >
            Aprobar → cola de pago
          </button>
          <RejectForm requestId={request.id} />
          {canCorrectThis ? (
            <button
              type="button"
              disabled={pending}
              className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm hover:bg-neutral-50 disabled:opacity-60"
              onClick={runCorrectInvoice}
            >
              Corregir factura
            </button>
          ) : (
            <button
              type="button"
              disabled={pending}
              className="rounded-lg px-3 py-2 text-sm text-[var(--muted)] hover:text-[var(--danger)] disabled:opacity-60"
              onClick={() => {
                if (!confirm("¿Anular esta solicitud?")) return;
                setActionError(null);
                startTransition(async () => {
                  const r = await softDeletePaymentRequestAction(request.id);
                  if (!r.ok) setActionError(r.error ?? "Error");
                  else notifyPendingActionsChanged();
                });
              }}
            >
              Anular
            </button>
          )}
          {actionError ? (
            <p className="w-full text-sm text-[var(--danger)]">{actionError}</p>
          ) : null}
        </div>
      ) : null}

      {inPayQueue ? (
        <div
          className={cn(
            "flex flex-wrap items-center gap-2",
            nested ? "mt-3" : "mt-4 border-t border-[var(--line)] pt-3",
          )}
        >
          {canPay ? (
            !payOpen ? (
              <button
                type="button"
                className="rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-medium text-[var(--on-solid)] hover:bg-[var(--accent-hover)]"
                onClick={() => setPayOpen(true)}
              >
                {hasPartialPayment ? "Abonar / pagar saldo" : "Pagar"}
              </button>
            ) : (
              <div className="w-full">
                <button
                  type="button"
                  className="mb-1 text-xs text-[var(--muted)] underline"
                  onClick={() => setPayOpen(false)}
                >
                  Cancelar
                </button>
                <PayForm
                  requestId={request.id}
                  totalAmount={request.amount}
                  paidAmount={request.paid_amount}
                  bankAccounts={bankAccounts}
                />
              </div>
            )
          ) : null}
          {canCorrectThis && !payOpen ? (
            <button
              type="button"
              disabled={pending}
              className="rounded-lg border border-[var(--line)] px-3.5 py-2 text-sm hover:bg-neutral-50 disabled:opacity-60"
              onClick={runCorrectInvoice}
            >
              Corregir factura
            </button>
          ) : null}
          {purchaseHref && nested ? (
            <Link
              href={purchaseHref}
              className="text-xs text-[var(--muted)] underline decoration-[var(--line)] underline-offset-2 hover:text-[var(--accent)]"
            >
              {invoiceDetail || parsedNotes.purchaseRequestId
                ? "Ir a la compra"
                : "Ver origen"}
            </Link>
          ) : null}
          {actionError ? (
            <p className="w-full text-sm text-[var(--danger)]">{actionError}</p>
          ) : null}
        </div>
      ) : null}

      {!inReview && !inPayQueue && canCorrectThis ? (
        <div
          className={cn(
            nested ? "mt-3" : "mt-4 border-t border-[var(--line)] pt-3",
          )}
        >
          <button
            type="button"
            disabled={pending}
            className="rounded-lg border border-[var(--line)] px-3.5 py-2 text-sm hover:bg-neutral-50 disabled:opacity-60"
            onClick={runCorrectInvoice}
          >
            Corregir factura
          </button>
          {actionError ? (
            <p className="mt-2 text-sm text-[var(--danger)]">{actionError}</p>
          ) : null}
        </div>
      ) : null}
    </>
  );

  if (nested) {
    return (
      <article className="px-4 py-3.5 text-[var(--ink)]">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="truncate font-medium leading-snug">{title}</h4>
              {overdue ? <Badge tone="danger">Vencida</Badge> : null}
              {hasPartialPayment ? <Badge tone="warn">Abono</Badge> : null}
              {showPriority ? (
                <Badge tone={priorityTone(request.priority)}>
                  {priorityLabel(request.priority)}
                </Badge>
              ) : null}
            </div>
            {showConceptUnderTitle ? (
              <p className="truncate text-sm text-[var(--muted)]">
                {request.concept}
              </p>
            ) : null}
            <p
              className={cn(
                "text-xs text-[var(--muted)]",
                overdue && "text-[var(--danger)]",
              )}
            >
              {metaParts.join(" · ")}
            </p>
          </div>
          {amountBlock}
        </div>
        {request.source === "FACTURA_PROVEEDOR" ? (
          <InvoiceDetailPanel request={request} detail={invoiceDetail} />
        ) : null}
        {request.rejection_reason ? (
          <p className="mt-2 rounded-md bg-[var(--accent-soft)] px-2.5 py-1.5 text-sm text-[var(--danger)]">
            Rechazo: {request.rejection_reason}
          </p>
        ) : null}
        {actions}
      </article>
    );
  }

  return (
    <article className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4 text-[var(--ink)] shadow-[0_1px_0_rgba(18,18,18,0.03)]">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          {supplierName ? (
            <h3 className="font-display text-lg font-semibold tracking-tight text-[var(--ink)]">
              {supplierName}
            </h3>
          ) : (
            <h3 className="font-display text-lg font-semibold tracking-tight text-[var(--ink)]">
              {title}
            </h3>
          )}
          <p className="text-sm text-[var(--muted)]">
            {supplierName ? (
              <>
                <span className="text-[var(--ink)]/80">{title}</span>
                {showConceptUnderTitle ? (
                  <span> · {request.concept}</span>
                ) : null}
              </>
            ) : showConceptUnderTitle ? (
              request.concept
            ) : null}
          </p>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p
              className={cn(
                "text-xs text-[var(--muted)]",
                overdue && "text-[var(--danger)]",
              )}
            >
              {metaParts.join(" · ")}
            </p>
            {overdue ? <Badge tone="danger">Vencida</Badge> : null}
            {hasPartialPayment ? <Badge tone="warn">Con abono</Badge> : null}
            {showPriority ? (
              <Badge tone={priorityTone(request.priority)}>
                {priorityLabel(request.priority)}
              </Badge>
            ) : null}
            {showStatus ? (
              <Badge tone={statusTone(request.status)}>
                {statusLabel(request.status)}
              </Badge>
            ) : null}
          </div>
          {request.rejection_reason ? (
            <p className="rounded-md bg-[var(--accent-soft)] px-2.5 py-1.5 text-sm text-[var(--danger)]">
              Rechazo: {request.rejection_reason}
            </p>
          ) : null}
          {request.paid_at ? (
            <p className="flex flex-wrap items-center gap-2 text-sm text-[var(--muted)]">
              <span>
                Pagada {formatDateCO(request.paid_at)}
                {request.payment_reference
                  ? ` · ref. ${request.payment_reference}`
                  : ""}
              </span>
              {request.payment_proof_document_id ? (
                <button
                  type="button"
                  className="rounded-md border border-[var(--line)] px-2 py-0.5 text-xs text-[var(--ink)]"
                  onClick={() => {
                    void (async () => {
                      const r = await getSignedDocumentUrlAction(
                        request.payment_proof_document_id!,
                      );
                      if (r.ok && r.url) window.open(r.url, "_blank");
                      else alert(r.error ?? "No se pudo abrir el comprobante");
                    })();
                  }}
                >
                  Ver comprobante
                </button>
              ) : null}
            </p>
          ) : null}
        </div>
        {amountBlock}
      </div>

      {request.source === "FACTURA_PROVEEDOR" ? (
        <InvoiceDetailPanel request={request} detail={invoiceDetail} />
      ) : request.notes ? (
        <p className="mt-3 text-sm text-[var(--muted)]">{request.notes}</p>
      ) : null}

      {actions}
    </article>
  );
}

type SupplierGroup = {
  key: string;
  supplierId: string | null;
  name: string;
  namedPayee: boolean;
  items: PaymentRequestRow[];
};

function groupRequestsBySupplier(
  items: PaymentRequestRow[],
  supplierMap: Map<string, string>,
): SupplierGroup[] {
  const groups = new Map<string, SupplierGroup>();

  for (const item of items) {
    const payee = payeeFromRequest(item, supplierMap);
    const existing = groups.get(payee.key);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    groups.set(payee.key, {
      key: payee.key,
      supplierId: item.supplier_id,
      name: payee.name,
      namedPayee: payee.namedPayee,
      items: [item],
    });
  }

  for (const group of groups.values()) {
    // Vigentes primero (más recientes arriba); vencidos al final
    group.items.sort((a, b) => {
      const aOver = isOverdue(a.due_date, a.status) ? 1 : 0;
      const bOver = isOverdue(b.due_date, b.status) ? 1 : 0;
      if (aOver !== bOver) return aOver - bOver;
      return b.requested_at.localeCompare(a.requested_at);
    });
  }

  return [...groups.values()].sort((a, b) => {
    const aAllOver = a.items.every((r) => isOverdue(r.due_date, r.status))
      ? 1
      : 0;
    const bAllOver = b.items.every((r) => isOverdue(r.due_date, r.status))
      ? 1
      : 0;
    if (aAllOver !== bAllOver) return aAllOver - bAllOver;
    const byRecent = latestRequestedAt(b.items).localeCompare(
      latestRequestedAt(a.items),
    );
    if (byRecent !== 0) return byRecent;
    return a.name.localeCompare(b.name, "es");
  });
}

function groupSourceSummary(items: PaymentRequestRow[]) {
  const labels = new Map<string, number>();
  for (const item of items) {
    const label = sourceMeta(item.source, {
      document_type: item.document_type,
      concept: item.concept,
    }).label;
    labels.set(label, (labels.get(label) ?? 0) + 1);
  }
  return [...labels.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label));
}

function SupplierPaymentGroup({
  group,
  queue,
  bankAccounts,
  invoiceDetailByRequestId,
  canApprove,
  canPay,
  canCorrectPurchaseInvoice,
  defaultOpen,
}: {
  group: SupplierGroup;
  queue: QueueKey;
  bankAccounts: BankAccountOption[];
  invoiceDetailByRequestId: Record<string, PaymentInvoiceDetail>;
  canApprove: boolean;
  canPay: boolean;
  canCorrectPurchaseInvoice: boolean;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [payOpen, setPayOpen] = useState(false);
  const count = group.items.length;
  const overdueCount = group.items.filter((r) =>
    isOverdue(r.due_date, r.status),
  ).length;
  const partialCount = group.items.filter((r) => {
    const paid = Number(r.paid_amount || 0);
    return paid > 0.009 && r.status !== "PAGADA";
  }).length;
  const total = group.items.reduce((acc, r) => {
    const value = queue === "pay" ? remainingForRequest(r) : Number(r.amount || 0);
    return acc.plus(money(value));
  }, money(0));
  const sources = groupSourceSummary(group.items);
  const earliestDue = group.items
    .map((r) => r.due_date)
    .filter((d): d is string => Boolean(d))
    .sort()[0];
  const single = group.items[0];
  const singleTitle =
    count === 1 ? requestTitle(single) : null;
  const groupPayable =
    queue === "pay" &&
    canPay &&
    group.items.some(
      (r) =>
        (r.status === "EN_COLA_PAGO" || r.status === "APROBADA") &&
        remainingForRequest(r) > 0.009,
    );
  const headerName = group.namedPayee
    ? group.name
    : (singleTitle ?? group.name);

  const summaryParts = [
    count === 1
      ? group.namedPayee
        ? singleTitle
        : null
      : `${count} pagos`,
    sources.length > 0 ? sources.join(", ") : null,
    earliestDue
      ? overdueCount === count
        ? count === 1
          ? `Vencida ${formatDateCO(earliestDue)}`
          : `Vencidas desde ${formatDateCO(earliestDue)}`
        : `Vence ${formatDateCO(earliestDue)}`
      : null,
  ].filter(Boolean);

  return (
    <section className="overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--surface)] shadow-[0_1px_0_rgba(18,18,18,0.03)]">
      <div className="flex items-center gap-2 px-4 py-3.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center justify-between gap-4 text-left transition"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-2">
              <span
                aria-hidden
                className={cn(
                  "inline-flex h-5 w-5 shrink-0 items-center justify-center text-xs text-[var(--muted)] transition-transform",
                  open && "rotate-90",
                )}
              >
                ▸
              </span>
              <h3 className="min-w-0 truncate font-display text-lg font-semibold tracking-tight text-[var(--ink)]">
                {headerName}
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-7">
              <p
                className={cn(
                  "truncate text-xs text-[var(--muted)]",
                  overdueCount === count && "text-[var(--danger)]",
                )}
              >
                {summaryParts.join(" · ")}
              </p>
              {overdueCount > 0 ? (
                <Badge tone="danger">
                  {overdueCount === count
                    ? count === 1
                      ? "Vencida"
                      : "Vencidas"
                    : `${overdueCount} vencidas`}
                </Badge>
              ) : null}
              {partialCount > 0 ? (
                <Badge tone="warn">
                  {partialCount === 1
                    ? "Con abono"
                    : `${partialCount} con abono`}
                </Badge>
              ) : null}
            </div>
          </div>
          <div className="shrink-0 text-right">
            <p className="font-display text-2xl font-semibold tracking-tight tabular-nums">
              {formatCOP(total)}
            </p>
            <p className="mt-0.5 text-xs text-[var(--muted)]">
              {open ? "Ocultar" : count === 1 ? "Ver detalle" : "Ver pagos"}
            </p>
          </div>
        </button>

        {groupPayable ? (
          <button
            type="button"
            className="shrink-0 rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-medium text-[var(--on-solid)] hover:bg-[var(--accent-hover)]"
            onClick={() => setPayOpen((v) => !v)}
          >
            {payOpen ? "Cerrar" : "Pagar"}
          </button>
        ) : null}
      </div>

      {payOpen && groupPayable ? (
        <GroupPayForm
          requests={group.items}
          bankAccounts={bankAccounts}
          payeeName={headerName}
        />
      ) : null}

      {open ? (
        <div className="divide-y divide-[var(--line)] border-t border-[var(--line)] bg-[var(--surface-muted)]/35">
          {group.items.map((r) => (
            <RequestCard
              key={r.id}
              request={r}
              supplierName={group.namedPayee ? group.name : undefined}
              bankAccounts={bankAccounts}
              invoiceDetail={invoiceDetailByRequestId[r.id]}
              canApprove={canApprove}
              canPay={canPay}
              canCorrectPurchaseInvoice={canCorrectPurchaseInvoice}
              queue={queue}
              nested
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function PaymentRequestQueues({
  review,
  payQueue,
  history,
  suppliers,
  bankAccounts,
  invoiceDetailByRequestId = {},
  canApprove,
  canPay,
  canCorrectPurchaseInvoice = false,
}: {
  review: PaymentRequestRow[];
  payQueue: PaymentRequestRow[];
  history: PaymentRequestRow[];
  suppliers: SupplierOption[];
  bankAccounts: BankAccountOption[];
  invoiceDetailByRequestId?: Record<string, PaymentInvoiceDetail>;
  canApprove: boolean;
  canPay: boolean;
  canCorrectPurchaseInvoice?: boolean;
}) {
  const supplierMap = useMemo(
    () => new Map(suppliers.map((s) => [s.id, s.name])),
    [suppliers],
  );
  const defaultTab: QueueKey =
    review.length > 0 ? "review" : payQueue.length > 0 ? "pay" : "history";
  const [tab, setTab] = useState<QueueKey>(defaultTab);

  const sections = useMemo(
    () =>
      [
        {
          key: "review" as const,
          title: "Por aprobar",
          hint: "Revisión antes de pasar a tesorería",
          items: review,
        },
        {
          key: "pay" as const,
          title: "Por pagar",
          hint: "Cola de tesorería lista para desembolsar",
          items: payQueue,
        },
        {
          key: "history" as const,
          title: "Histórico",
          hint: "Pagadas, rechazadas o anuladas",
          items: history,
        },
      ] as const,
    [review, payQueue, history],
  );

  const active = sections.find((s) => s.key === tab) ?? sections[0];
  const activeTotal = active.items.reduce((acc, r) => {
    const value =
      active.key === "pay" ? remainingForRequest(r) : Number(r.amount || 0);
    return acc.plus(money(value));
  }, money(0));
  const grouped = useMemo(
    () => groupRequestsBySupplier(active.items, supplierMap),
    [active.items, supplierMap],
  );

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label="Colas de solicitudes"
        className="flex flex-wrap gap-1 rounded-xl border border-[var(--line)] bg-[var(--surface-muted)] p-1"
      >
        {sections.map((section) => {
          const selected = section.key === tab;
          return (
            <button
              key={section.key}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setTab(section.key)}
              className={cn(
                "flex min-w-[9rem] flex-1 items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-sm transition",
                selected
                  ? "bg-[var(--surface)] font-medium text-[var(--ink)] shadow-sm"
                  : "text-[var(--muted)] hover:text-[var(--ink)]",
              )}
            >
              <span>{section.title}</span>
              <span
                className={cn(
                  "rounded-md px-1.5 py-0.5 text-xs tabular-nums",
                  selected
                    ? "bg-[var(--surface-muted)] text-[var(--ink)]"
                    : "bg-transparent",
                )}
              >
                {section.items.length}
              </span>
            </button>
          );
        })}
      </div>

      <section className="space-y-3" role="tabpanel">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h3 className="font-medium">{active.title}</h3>
            <p className="text-sm text-[var(--muted)]">
              {active.hint}
              {grouped.length > 0 && grouped.length !== active.items.length
                ? ` · ${grouped.length} ${grouped.length === 1 ? "proveedor" : "proveedores"}`
                : ""}
            </p>
          </div>
          {active.items.length > 0 ? (
            <p className="text-sm text-[var(--muted)]">
              {active.items.length}{" "}
              {active.items.length === 1 ? "solicitud" : "solicitudes"} ·{" "}
              <span className="font-medium text-[var(--ink)]">
                {formatCOP(activeTotal)}
              </span>
            </p>
          ) : null}
        </div>

        {active.items.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--line)] bg-[var(--surface-muted)] px-4 py-10 text-center text-sm text-[var(--muted)]">
            Sin solicitudes en esta cola.
          </p>
        ) : (
          <div className="space-y-2.5">
            {grouped.map((group) => (
              <SupplierPaymentGroup
                key={`${active.key}:${group.key}`}
                group={group}
                queue={active.key}
                bankAccounts={bankAccounts}
                invoiceDetailByRequestId={invoiceDetailByRequestId}
                canApprove={canApprove}
                canPay={canPay}
                canCorrectPurchaseInvoice={canCorrectPurchaseInvoice}
                defaultOpen={false}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
