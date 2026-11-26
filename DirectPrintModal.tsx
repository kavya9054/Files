import React, { useEffect, useState, useMemo } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Loader2,
  Printer,
  RotateCcw,
  X,
} from "lucide-react";
import { supabase } from "../lib/supabase";
import { useAuth } from "../context/AuthContext";
import { formatBytes } from "../lib/pdfUtils";
import { parseAndValidatePageRange } from "../lib/pageRangeUtils";
import type { OrderItem } from "../types/database";

interface PrinterRecord {
  id: string;
  name: string;
  printer_name?: string | null;
  manufacturer?: string;
  status: string;
  supports_color: boolean;
  supports_duplex: boolean;
  supported_paper_sizes?: string[];
}

interface DirectPrintModalProps {
  isOpen: boolean;
  onClose: () => void;
  document: OrderItem | null;
  orderNumber?: string;
  customerName?: string;
  onPrintSuccess?: (jobResult: any) => void;
}

export const DirectPrintModal: React.FC<DirectPrintModalProps> = ({
  isOpen,
  onClose,
  document: item,
  orderNumber,
  customerName,
  onPrintSuccess,
}) => {
  const { shop } = useAuth();
  const [printers, setPrinters] = useState<PrinterRecord[]>([]);
  const [loadingPrinters, setLoadingPrinters] = useState(false);
  const [selectedPrinterId, setSelectedPrinterId] = useState<string>("");
  const [copies, setCopies] = useState<number>(1);
  const [colorMode, setColorMode] = useState<"bw" | "color">("bw");
  const [printSides, setPrintSides] = useState<"single" | "double">("single");
  const [paperSize, setPaperSize] = useState<string>("a4");
  const [pageSelectionMode, setPageSelectionMode] = useState<"all" | "custom">("all");
  const [customPageRange, setCustomPageRange] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  

  const isPdf = Boolean(
    item?.file_type?.toLowerCase().includes("pdf") ||
    item?.file_name?.toLowerCase().endsWith(".pdf") ||
    item?.storage_path?.toLowerCase().endsWith(".pdf")
  );
  const totalPages =
    typeof item?.page_count === "number" && item.page_count > 0
      ? item.page_count
      : undefined;

  const pageRangeValidation = useMemo(() => {
    if (!isPdf || pageSelectionMode === "all") {
      return {
        valid: true,
        pages: totalPages ? Array.from({ length: totalPages }, (_, i) => i + 1) : [],
        pageIndices: totalPages ? Array.from({ length: totalPages }, (_, i) => i) : [],
        normalizedRange: "all",
        totalPages,
        error: undefined,
        isAllPages: true,
      };
    }
    return parseAndValidatePageRange(customPageRange, totalPages);
  }, [isPdf, pageSelectionMode, customPageRange, totalPages]);

  useEffect(() => {
    if (!isOpen || !item) {
      setStatusMessage(null);
      setSubmitting(false);
      return;
    }

    setCopies(item.copies || 1);
    setColorMode((item.color_mode as "bw" | "color") || "bw");
    setPrintSides((item.print_sides as "single" | "double") || "single");
    setPaperSize(item.paper_size || "a4");
    setPageSelectionMode("all");
    setCustomPageRange("");

    async function loadPrinters() {
      if (!shop?.id || !supabase) return;
      setLoadingPrinters(true);
      try {
        const { data, error } = await supabase
          .from("printers")
          .select("id, name, printer_name, manufacturer, status, supports_color, supports_duplex, supported_paper_sizes")
          .eq("shop_id", shop.id)
          .order("name", { ascending: true });

        if (error) throw error;

        const list = (data as PrinterRecord[]) || [];
        setPrinters(list);

        // Auto-select online printer or first printer
        const onlinePrinter = list.find((p) => p.status === "online" || p.status === "ready");
        if (onlinePrinter) {
          setSelectedPrinterId(onlinePrinter.id);
        } else if (list.length > 0) {
          setSelectedPrinterId(list[0].id);
        }
      } catch (err: any) {
        console.warn("Could not load printers:", err.message);
      } finally {
        setLoadingPrinters(false);
      }
    }

    loadPrinters();
  }, [isOpen, item?.id, shop?.id]);

  const selectedPrinter = printers.find((p) => p.id === selectedPrinterId);
  const isPurged = item?.retention_status === "deleted";

  async function handleSubmitPrint(e: React.FormEvent) {
    e.preventDefault();
    if (!item || !shop?.id || !supabase) return;

    if (isPurged) {
      setStatusMessage({
        type: "error",
        text: "Cannot print: This document has been purged under the shop retention policy.",
      });
      return;
    }

    // Validate page range for PDF before proceeding
    if (isPdf && pageSelectionMode === "custom") {
      if (!pageRangeValidation.valid) {
        setStatusMessage({
          type: "error",
          text: `Invalid page range: ${pageRangeValidation.error || "Please correct the page numbers."}`,
        });
        return;
      }
    }

    setSubmitting(true);
    setStatusMessage(null);

    // Explicitly resolve page range: null for All Pages, or normalized string for Custom Range
    const resolvedPageRange =
      isPdf && pageSelectionMode === "custom" && !pageRangeValidation.isAllPages && pageRangeValidation.valid
        ? String(pageRangeValidation.normalizedRange)
        : null;

    try {
      const { data, error } = await supabase.rpc("submit_direct_print_job", {
        p_shop_id: shop.id,
        p_order_item_id: item.id,
        p_printer_id: selectedPrinterId || null,
        p_printer_name: selectedPrinter?.printer_name || selectedPrinter?.name || null,
        p_copies: copies,
        p_color_mode: colorMode,
        p_print_sides: printSides,
        p_paper_size: paperSize,
        p_page_range: resolvedPageRange,
      });

      if (error) throw error;

      // Defense-in-depth: Ensure custom page range is persisted to print_jobs record
      if (resolvedPageRange && data?.job_id) {
        const { error: updateErr } = await supabase
          .from("print_jobs")
          .update({
            print_settings: {
              ...(data.print_settings || {}),
              page_range: resolvedPageRange,
            },
          })
          .eq("id", data.job_id);

        if (updateErr) {
          console.warn("Failed to persist custom page range to print_jobs:", updateErr.message);
        }
      }

      setStatusMessage({
        type: "success",
        text: `Job enqueued successfully! Windows Print Agent will claim and spool to ${selectedPrinter?.name || "the hardware printer"}.`,
      });

      if (onPrintSuccess) {
        onPrintSuccess(data);
      }

      // Auto close after 1.8 seconds on success
      setTimeout(() => {
        onClose();
      }, 1800);
    } catch (err: any) {
      setStatusMessage({
        type: "error",
        text: err.message || "Failed to dispatch print job to queue.",
      });
    } finally {
      setSubmitting(false);
    }
  }

  if (!isOpen || !item) return null;

  return (
    <div className="modal-backdrop direct-print-backdrop" onClick={onClose}>
      <div
        className="modal-container direct-print-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="print-dialog-title"
      >
        <div className="modal-header">
          <div className="modal-title-with-icon">
            <div className="brand-mark small">
              <Printer size={18} />
            </div>
            <div>
              <h2 id="print-dialog-title" className="text-lg font-bold">
                Direct Print to Hardware Agent
              </h2>
              <p className="modal-subtitle">
                Dispatch document to Windows Print Agent spooler without manual downloading
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-button close-btn"
            onClick={onClose}
            aria-label="Close print dialog"
          >
            <X size={20} />
          </button>
        </div>

        <form onSubmit={handleSubmitPrint} className="modal-body p-6 space-y-5">
          {/* Document Summary Card */}
          <div className="print-doc-summary-card">
            <div className="print-doc-icon">
              <FileText size={22} />
            </div>
            <div className="print-doc-info">
              <strong className="print-doc-name" title={item.file_name}>
                {item.file_name}
              </strong>
              <div className="print-doc-meta">
                {orderNumber && <span>Order #{orderNumber}</span>}
                {customerName && <span> • {customerName}</span>}
                <span> • {formatBytes(item.file_size)}</span>
                {item.page_count && <span> • {item.page_count} {item.page_count === 1 ? "page" : "pages"}</span>}
              </div>
            </div>
            {item.retention_status && (
              <span className={`retention-status-badge ${item.retention_status}`}>
                {item.retention_status === "deleted" ? "Purged" : "Available"}
              </span>
            )}
          </div>

          {statusMessage && (
            <div
              className={`alert ${
                statusMessage.type === "success" ? "alert-success" : "alert-danger"
              }`}
            >
              {statusMessage.type === "success" ? (
                <CheckCircle2 size={18} className="flex-shrink-0" />
              ) : (
                <AlertCircle size={18} className="flex-shrink-0" />
              )}
              <span>{statusMessage.text}</span>
            </div>
          )}

          {isPurged && (
            <div className="alert alert-warning">
              <AlertCircle size={18} className="flex-shrink-0" />
              <div>
                <strong>Document Purged:</strong> This file has already been removed according to the shop retention policy. Printing is unavailable.
              </div>
            </div>
          )}

          {/* Printer Selection */}
          <div className="form-group">
            <label htmlFor="printer-select" className="form-label">
              Hardware Printer
            </label>
            {loadingPrinters ? (
              <div className="loading-placeholder">Loading registered printers...</div>
            ) : printers.length === 0 ? (
              <div className="no-printers-notice">
                <Printer size={16} />
                <span>No hardware printers configured. Register a printer in Windows Print Agent.</span>
              </div>
            ) : (
              <select
                id="printer-select"
                className="form-select"
                value={selectedPrinterId}
                onChange={(e) => setSelectedPrinterId(e.target.value)}
                disabled={isPurged || submitting}
              >
                {printers.map((p) => {
                  const isOnline = p.status === "online" || p.status === "ready";
                  const statusLabel = isOnline ? "Online" : p.status === "busy" ? "Busy" : "Offline";
                  return (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.manufacturer || "Canon"}) — [{statusLabel}]
                    </option>
                  );
                })}
              </select>
            )}
            {selectedPrinter && (
              <div className="printer-status-hint">
                <span className={`status-pill ${selectedPrinter.status}`}>
                  {selectedPrinter.status}
                </span>
                <span>
                  Supports: {selectedPrinter.supports_color ? "Colour & B&W" : "B&W Only"} •{" "}
                  {selectedPrinter.supports_duplex ? "2-Sided Duplex" : "1-Sided Simplex"}
                </span>
              </div>
            )}
          </div>

          {/* Print Settings Grid */}
          <div className="grid grid-cols-2 gap-4">
            {/* Copies */}
            <div className="form-group">
              <label htmlFor="copies-input" className="form-label">
                Number of Copies
              </label>
              <input
                id="copies-input"
                type="number"
                min={1}
                max={99}
                className="form-input"
                value={copies}
                onChange={(e) => setCopies(Math.max(1, parseInt(e.target.value) || 1))}
                disabled={isPurged || submitting}
              />
            </div>

            {/* Paper Size */}
            <div className="form-group">
              <label htmlFor="paper-size-select" className="form-label">
                Paper Size
              </label>
              <select
                id="paper-size-select"
                className="form-select"
                value={paperSize}
                onChange={(e) => setPaperSize(e.target.value)}
                disabled={isPurged || submitting}
              >
                <option value="a4">A4 (Standard 210×297mm)</option>
                <option value="a3">A3 (Large 297×420mm)</option>
                <option value="a5">A5 (Half-page 148×210mm)</option>
                <option value="4x6">4×6" (Photo Studio Card)</option>
                <option value="letter">Letter (8.5×11")</option>
              </select>
            </div>

            {/* Color Mode */}
            <div className="form-group">
              <label className="form-label">Colour Mode</label>
              <div className="btn-toggle-group">
                <button
                  type="button"
                  className={`toggle-option ${colorMode === "bw" ? "active" : ""}`}
                  onClick={() => setColorMode("bw")}
                  disabled={isPurged || submitting}
                >
                  Black & White
                </button>
                <button
                  type="button"
                  className={`toggle-option ${colorMode === "color" ? "active" : ""}`}
                  onClick={() => setColorMode("color")}
                  disabled={isPurged || submitting}
                >
                  Full Colour
                </button>
              </div>
            </div>

            {/* Print Sides */}
            <div className="form-group">
              <label className="form-label">Sides</label>
              <div className="btn-toggle-group">
                <button
                  type="button"
                  className={`toggle-option ${printSides === "single" ? "active" : ""}`}
                  onClick={() => setPrintSides("single")}
                  disabled={isPurged || submitting}
                >
                  1-Sided
                </button>
                <button
                  type="button"
                  className={`toggle-option ${printSides === "double" ? "active" : ""}`}
                  onClick={() => setPrintSides("double")}
                  disabled={isPurged || submitting}
                >
                  2-Sided (Duplex)
                </button>
              </div>
            </div>
          </div>

          {/* Pages to Print Section */}
          {isPdf ? (
            <div className="form-group border rounded-lg p-3.5 bg-slate-50 border-slate-200">
              <div className="flex items-center justify-between mb-2">
                <label className="form-label font-semibold mb-0 text-slate-800">
                  Pages to Print
                </label>
                {totalPages && (
                  <span className="text-xs text-slate-600 font-medium bg-slate-200/80 px-2 py-0.5 rounded">
                    Total: {totalPages} {totalPages === 1 ? "page" : "pages"}
                  </span>
                )}
              </div>

              {/* Selection Modes: 1. All Pages (default), 2. Custom Range */}
              <div className="btn-toggle-group mb-2.5">
                <button
                  type="button"
                  className={`toggle-option ${pageSelectionMode === "all" ? "active" : ""}`}
                  onClick={() => {
                    setPageSelectionMode("all");
                    setCustomPageRange("");
                  }}
                  disabled={isPurged || submitting}
                >
                  All Pages {totalPages ? `(1-${totalPages})` : ""}
                </button>
                <button
                  type="button"
                  className={`toggle-option ${pageSelectionMode === "custom" ? "active" : ""}`}
                  onClick={() => setPageSelectionMode("custom")}
                  disabled={isPurged || submitting}
                >
                  Custom Range
                </button>
              </div>

              {pageSelectionMode === "custom" && (
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between">
                    <label htmlFor="custom-page-range-input" className="text-xs text-slate-600 font-medium mb-0">
                      Enter page numbers or ranges:
                    </label>
                    {/* Clear/Reset Control returning to All Pages */}
                    <button
                      type="button"
                      className="text-xs text-blue-600 hover:text-blue-800 font-medium flex items-center gap-1 cursor-pointer bg-transparent border-none p-0"
                      onClick={() => {
                        setCustomPageRange("");
                        setPageSelectionMode("all");
                      }}
                      title="Reset to All Pages"
                      disabled={isPurged || submitting}
                    >
                      <RotateCcw size={12} />
                      <span>Reset to All Pages</span>
                    </button>
                  </div>

                  {/* Full-width input field with exact placeholder Example: 1-5, 8, 10-12 */}
                  <input
                    id="custom-page-range-input"
                    type="text"
                    className={`form-input w-full ${
                      customPageRange.trim() && !pageRangeValidation.valid
                        ? "border-red-500 focus:border-red-500 ring-1 ring-red-500"
                        : ""
                    }`}
                    placeholder="Example: 1-5, 8, 10-12"
                    value={customPageRange}
                    onChange={(e) => setCustomPageRange(e.target.value)}
                    disabled={isPurged || submitting}
                    autoFocus
                  />

                  {/* Real-time Validation Feedback */}
                  {customPageRange.trim().length > 0 ? (
                    pageRangeValidation.valid ? (
                      <div className="flex items-center gap-1.5 text-xs text-emerald-800 bg-emerald-50 px-2.5 py-1.5 rounded border border-emerald-300">
                        <CheckCircle2 size={14} className="flex-shrink-0 text-emerald-600" />
                        <span>
                          Valid selection: {pageRangeValidation.pages.length}{" "}
                          {pageRangeValidation.pages.length === 1 ? "page" : "pages"} selected (
                          {pageRangeValidation.normalizedRange})
                        </span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5 text-xs text-red-800 bg-red-50 px-2.5 py-1.5 rounded border border-red-300">
                        <AlertCircle size={14} className="flex-shrink-0 text-red-600" />
                        <span>{pageRangeValidation.error}</span>
                      </div>
                    )
                  ) : (
                    <p className="text-xs text-slate-500 mb-0">
                      Example: <code>1-5, 8, 10-12</code> (use commas and hyphens)
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : (
            /* Disabled / informative state for non-PDF documents */
            <div className="form-group border rounded-lg p-3.5 bg-slate-100/70 border-slate-200">
              <div className="flex items-center justify-between mb-1.5">
                <label className="form-label font-semibold mb-0 text-slate-500">
                  Pages to Print
                </label>
                <span className="text-xs text-slate-400 bg-slate-200/60 px-2 py-0.5 rounded">
                  Non-PDF
                </span>
              </div>
              <p className="text-xs text-slate-500 mb-0">
                Page selection is only available for PDF documents. Image and other document formats print in full.
              </p>
            </div>
          )}

          <div className="modal-footer pt-4 border-t border-slate-200 flex justify-end gap-3">
            <button
              type="button"
              className="secondary-button"
              onClick={onClose}
              disabled={submitting}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={
                isPurged ||
                submitting ||
                statusMessage?.type === "success" ||
                (isPdf && pageSelectionMode === "custom" && (!customPageRange.trim() || !pageRangeValidation.valid))
              }
            >
              {submitting ? (
                <>
                  <Loader2 size={16} className="spin-animation" />
                  <span>Dispatching to Spooler...</span>
                </>
              ) : (
                <>
                  <Printer size={16} />
                  <span>Send to Printer</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
