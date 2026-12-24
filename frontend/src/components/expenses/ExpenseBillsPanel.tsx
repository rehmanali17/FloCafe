'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Download, Eye, FileText, Loader2, Paperclip, Trash2 } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useConfirm } from '@/hooks/use-confirm';
import { useFormatDate } from '@/hooks/useFormatDate';
import { extractApiErrorMessage } from '@/lib/api-error';
import {
  BillPrepareFailure,
  blobToDataUri,
  downloadBill,
  fetchBillBlob,
  isImageBill,
  prepareBillUpload,
} from '@/lib/expense-bills';
import { EXPENSE_BILL_MAX_PER_EXPENSE, type ExpenseBill } from '@shared/expense-bills';

interface ExpenseBillsPanelProps {
  expenseId: string;
  /** Attach and remove are offered only for an active expense the operator may manage. */
  canEdit: boolean;
  /** Shown instead of the attach button when the expense can no longer change. */
  readOnly?: boolean;
  /** Called after a bill is attached or removed. */
  onChanged?: () => void;
}

function BillThumbnail({ bill, onOpen }: { bill: ExpenseBill; onOpen: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!isImageBill(bill.mime_type)) return;
    let active = true;
    fetchBillBlob(bill)
      .then(blobToDataUri)
      .then((uri) => active && setSrc(uri))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [bill]);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted"
      data-testid="expense-bill-thumbnail"
    >
      {src ? (
        <img src={src} alt={bill.file_name} className="size-full object-cover" />
      ) : isImageBill(bill.mime_type) ? (
        <Loader2 size={18} className="animate-spin text-muted-foreground" />
      ) : (
        <FileText size={22} className="text-muted-foreground" />
      )}
    </button>
  );
}

function BillViewer({ bill, onClose }: { bill: ExpenseBill | null; onClose: () => void }) {
  const t = useTranslations('expenses');
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!bill) return;
    let active = true;
    fetchBillBlob(bill)
      .then(blobToDataUri)
      .then((uri) => active && setSrc(uri))
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
  }, [bill]);
  return (
    <Dialog open={Boolean(bill)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl" data-testid="expense-bill-viewer">
        <DialogHeader>
          <DialogTitle className="truncate pe-8">{bill?.file_name}</DialogTitle>
          <DialogDescription className="sr-only">{t('billView')}</DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[70vh] min-h-40 items-center justify-center overflow-auto rounded-lg bg-muted">
          {failed ? (
            <p className="p-6 text-sm text-red-600">{t('billsLoadFailed')}</p>
          ) : src ? (
            <img src={src} alt={bill?.file_name ?? ''} className="max-h-[68vh] object-contain" />
          ) : (
            <Loader2 size={22} className="animate-spin text-muted-foreground" />
          )}
        </div>
        {bill && (
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClick={() => void downloadBill(bill)}>
              <Download size={14} /> {t('billDownload')}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Lists, previews, attaches and removes the bills of one expense. */
export function ExpenseBillsPanel({
  expenseId,
  canEdit,
  readOnly = false,
  onChanged,
}: ExpenseBillsPanelProps) {
  const t = useTranslations('expenses');
  const { formatDateTime } = useFormatDate();
  const { confirm, ConfirmDialog } = useConfirm();
  const [bills, setBills] = useState<ExpenseBill[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [viewing, setViewing] = useState<ExpenseBill | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const { data } = await api.get(`/expenses/${expenseId}/bills`);
      const next = (data.bills ?? []) as ExpenseBill[];
      setBills(next);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, [expenseId]);

  useEffect(() => {
    let active = true;
    api
      .get(`/expenses/${expenseId}/bills`)
      .then(({ data }) => active && setBills((data.bills ?? []) as ExpenseBill[]))
      .catch(() => active && setLoadFailed(true));
    return () => {
      active = false;
    };
  }, [expenseId]);

  const attach = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        try {
          const body = await prepareBillUpload(file);
          await api.post(`/expenses/${expenseId}/bills`, body);
        } catch (error) {
          if (error instanceof BillPrepareFailure) {
            toast.error(error.reason === 'too_large' ? t('billTooLarge') : t('billUnsupported'));
          } else {
            const code = (error as { response?: { data?: { code?: string } } })?.response?.data
              ?.code;
            toast.error(
              code === 'bill_limit_reached'
                ? t('billLimitReached', { max: EXPENSE_BILL_MAX_PER_EXPENSE })
                : code === 'bill_type_unsupported'
                  ? t('billUnsupported')
                  : code === 'bill_too_large'
                    ? t('billTooLarge')
                    : extractApiErrorMessage(error, t('billUploadFailed')),
            );
            if (code === 'bill_limit_reached') break;
          }
        }
      }
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
      await load();
      onChanged?.();
    }
  };

  const remove = async (bill: ExpenseBill) => {
    if (!(await confirm(t('billRemoveConfirm'), { destructive: true }))) return;
    try {
      await api.delete(`/expenses/${expenseId}/bills/${bill.id}`);
      await load();
      onChanged?.();
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('billRemoveFailed')));
    }
  };

  const full = (bills?.length ?? 0) >= EXPENSE_BILL_MAX_PER_EXPENSE;

  return (
    <div data-testid="expense-bills">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">{t('bills')}</h3>
        {canEdit && !readOnly && (
          <>
            <input
              ref={inputRef}
              type="file"
              accept="image/*,application/pdf"
              multiple
              className="hidden"
              data-testid="expense-bill-input"
              onChange={(event) => void attach(event.target.files)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={uploading || full || bills === null}
              onClick={() => inputRef.current?.click()}
              data-testid="expense-bill-attach"
            >
              {uploading ? <Loader2 size={14} className="animate-spin" /> : <Paperclip size={14} />}
              {uploading ? t('attachingBill') : t('attachBill')}
            </Button>
          </>
        )}
      </div>
      {loadFailed && <p className="text-sm text-red-600">{t('billsLoadFailed')}</p>}
      {bills !== null && bills.length === 0 && (
        <p className="text-sm text-muted-foreground" data-testid="expense-bills-empty">
          {t('billsEmpty')}
        </p>
      )}
      <ul className="space-y-2">
        {(bills ?? []).map((bill) => (
          <li key={bill.id} className="flex items-center gap-3" data-testid="expense-bill-row">
            <BillThumbnail
              bill={bill}
              onOpen={() => (isImageBill(bill.mime_type) ? setViewing(bill) : downloadBill(bill))}
            />
            <div className="min-w-0 flex-1 text-sm">
              <p className="truncate font-medium text-foreground">{bill.file_name}</p>
              <p className="text-xs text-muted-foreground">
                {bill.created_by_name ?? bill.created_by} · {formatDateTime(bill.created_at)}
              </p>
            </div>
            {isImageBill(bill.mime_type) && (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('billView')}
                onClick={() => setViewing(bill)}
              >
                <Eye size={16} />
              </Button>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('billDownload')}
              onClick={() => void downloadBill(bill)}
            >
              <Download size={16} />
            </Button>
            {canEdit && !readOnly && (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('billRemove')}
                onClick={() => void remove(bill)}
                data-testid="expense-bill-remove"
              >
                <Trash2 size={16} className="text-red-600" />
              </Button>
            )}
          </li>
        ))}
      </ul>
      {canEdit && !readOnly && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('billsHint', { max: EXPENSE_BILL_MAX_PER_EXPENSE })}
        </p>
      )}
      {readOnly && (bills?.length ?? 0) > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">{t('billsReadOnly')}</p>
      )}
      <BillViewer key={viewing?.id ?? 'none'} bill={viewing} onClose={() => setViewing(null)} />
      {ConfirmDialog}
    </div>
  );
}
