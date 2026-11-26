import { useEffect, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Plus,
  Printer,
  RefreshCw,
  Trash2,
  Usb,
  Wifi,
  HardDrive,
  X,
} from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { supabase } from "../lib/supabase";
import type { Printer as PrinterRecord, PrinterConnectionType } from "../types/database";

export function PrintersPage() {
  const { shop, role } = useAuth();
  const [printers, setPrinters] = useState<PrinterRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [name, setName] = useState("");
  const [manufacturer, setManufacturer] = useState("Canon");
  const [model, setModel] = useState("PIXMA G3010");
  const [connectionType, setConnectionType] = useState<PrinterConnectionType>("usb");
  const [saving, setSaving] = useState(false);

  const canManage = role === "owner" || role === "manager";

  async function loadPrinters() {
    if (!supabase || !shop) {
      setLoading(false);
      return;
    }
    setError(null);
    try {
      const { data, error: fetchError } = await supabase
        .from("printers")
        .select("*")
        .eq("shop_id", shop.id)
        .order("created_at", { ascending: false });

      if (fetchError) throw fetchError;
      setPrinters((data as PrinterRecord[]) || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load shop printers.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    loadPrinters();
  }, [shop]);

  async function handleRegisterPrinter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase || !shop || !canManage) return;

    setSaving(true);
    setError(null);

    try {
      const { error: insertError } = await supabase.from("printers").insert({
        shop_id: shop.id,
        name: name.trim(),
        manufacturer: manufacturer.trim(),
        model: model.trim() || null,
        connection_type: connectionType,
        status: "not_configured", // Honest status: agent not yet installed
      });

      if (insertError) throw insertError;

      setName("");
      setModel("PIXMA G3010");
      setModalOpen(false);
      await loadPrinters();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not register printer.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDeletePrinter(id: string) {
    if (!supabase || !shop || !canManage) return;
    if (!confirm("Are you sure you want to remove this printer profile?")) return;

    try {
      const { error: deleteError } = await supabase
        .from("printers")
        .delete()
        .eq("id", id)
        .eq("shop_id", shop.id);

      if (deleteError) throw deleteError;
      await loadPrinters();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete printer.");
    }
  }

  return (
    <div className="page-stack">
      <div className="page-heading">
        <div>
          <span className="eyebrow">HARDWARE MANAGEMENT</span>
          <h1>Printers</h1>
          <p>Register and monitor shop printers configured for document and photo output.</p>
        </div>
        <div className="heading-actions">
          {canManage && (
            <button
              className="primary-button"
              onClick={() => setModalOpen(true)}
              type="button"
            >
              <Plus size={16} /> Register Printer
            </button>
          )}
          <button
            className="secondary-button"
            onClick={() => {
              setRefreshing(true);
              loadPrinters();
            }}
            disabled={refreshing || loading}
            type="button"
          >
            <RefreshCw size={15} className={refreshing ? "spin-animation" : ""} />
            <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="notice notice-error" role="alert">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="panel loading-panel">
          <RefreshCw size={24} className="spin-animation" />
          <p>Querying registered printers from database…</p>
        </div>
      ) : printers.length === 0 ? (
        <section className="empty-state-panel panel">
          <div className="empty-icon-wrapper">
            <Printer size={34} />
          </div>
          <span className="subtle-tag">NO HARDWARE REGISTERED</span>
          <h2>No Printers Registered</h2>
          <p>
            No printers have been registered for <strong>{shop?.name}</strong> yet. You can register your shop&apos;s Canon printer profile now, which will be targeted by the Windows 11 print agent in Phase 4.
          </p>
          {canManage && (
            <button
              className="primary-button"
              onClick={() => setModalOpen(true)}
              type="button"
              style={{ marginTop: "16px" }}
            >
              <Plus size={16} /> Register First Printer
            </button>
          )}
        </section>
      ) : (
        <section className="panel table-panel">
          <div className="panel-heading">
            <div>
              <h3>Configured Hardware Profiles</h3>
              <p>{printers.length} printer(s) registered in shop database</p>
            </div>
          </div>

          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Printer Name</th>
                  <th>Manufacturer &amp; Model</th>
                  <th>Connection</th>
                  <th>Agent Status</th>
                  <th>Date Added</th>
                  {canManage && <th style={{ textAlign: "right" }}>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {printers.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <div className="printer-cell">
                        <Printer size={18} className="cell-icon" />
                        <strong>{p.name}</strong>
                      </div>
                    </td>
                    <td>
                      {p.manufacturer} {p.model ?? "Standard Series"}
                    </td>
                    <td>
                      <span className="connection-pill">
                        {p.connection_type === "usb" && <Usb size={13} />}
                        {p.connection_type === "wifi" && <Wifi size={13} />}
                        {p.connection_type === "lan" && <HardDrive size={13} />}
                        <span>{p.connection_type.toUpperCase()}</span>
                      </span>
                    </td>
                    <td>
                      <span className={`status-pill status-${p.status}`}>
                        {p.status === "not_configured"
                          ? "Agent Required (Phase 4)"
                          : p.status === "online"
                          ? "Online"
                          : "Offline"}
                      </span>
                    </td>
                    <td>{new Date(p.created_at).toLocaleDateString()}</td>
                    {canManage && (
                      <td style={{ textAlign: "right" }}>
                        <button
                          className="icon-button danger"
                          onClick={() => handleDeletePrinter(p.id)}
                          title="Delete printer"
                          aria-label="Delete printer"
                        >
                          <Trash2 size={16} />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div className="hardware-info-card panel">
        <div className="panel-heading">
          <div>
            <h3>Canon Hardware Compatibility Note</h3>
            <p>Phase 4 Windows Print Agent Architecture</p>
          </div>
        </div>
        <p className="card-description">
          PK Jan Sewa is optimized for Canon PIXMA continuous ink tank printers (G3010, G2020 series) and Canon imageRUNNER multi-function photocopiers. The local Windows background service communicates directly with Windows GDI and spooler APIs to ensure silent, rapid printing without browser dialog prompts.
        </p>
      </div>

      {modalOpen && (
        <div className="modal-backdrop">
          <div className="modal-dialog">
            <div className="modal-header">
              <div>
                <h3>Register Printer Profile</h3>
                <p>Add a printer target for shop print routing</p>
              </div>
              <button
                className="icon-button"
                onClick={() => setModalOpen(false)}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleRegisterPrinter} className="modal-form">
              <label>
                Printer Display Name
                <input
                  type="text"
                  placeholder="e.g. Counter Canon G3010"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </label>

              <div className="form-row">
                <label>
                  Manufacturer
                  <select
                    value={manufacturer}
                    onChange={(e) => setManufacturer(e.target.value)}
                  >
                    <option value="Canon">Canon (Recommended)</option>
                    <option value="Epson">Epson</option>
                    <option value="HP">HP</option>
                    <option value="Brother">Brother</option>
                  </select>
                </label>

                <label>
                  Model Number / Series
                  <input
                    type="text"
                    placeholder="e.g. PIXMA G3010 Series"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                  />
                </label>
              </div>

              <label>
                Connection Type
                <select
                  value={connectionType}
                  onChange={(e) =>
                    setConnectionType(e.target.value as PrinterConnectionType)
                  }
                >
                  <option value="usb">USB 2.0 / 3.0 Direct Cable</option>
                  <option value="wifi">Shop Wi-Fi Local Network</option>
                  <option value="lan">Ethernet LAN Cable</option>
                </select>
              </label>

              <div className="notice notice-info">
                Hardware will register with status &ldquo;Agent Required&rdquo; until the Phase 4 Windows background agent is installed on the shop computer.
              </div>

              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setModalOpen(false)}
                  disabled={saving}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="primary-button"
                  disabled={saving || !name.trim()}
                >
                  {saving ? "Registering…" : "Register Printer"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
