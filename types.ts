// PK Jan Sewa Printing System: Print Agent Types

export interface AgentConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  agentId: string;
  agentToken: string; // Stored securely (DPAPI on Windows, encrypted on Linux)
  shopId: string;
  printerName?: string;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
}

export type JobStatus =
  | 'queued'
  | 'claimed'
  | 'downloading'
  | 'processing'
  | 'submitted_to_spooler'
  | 'spooler_processing'
  | 'spooler_completed'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface PrintSettings {
  color_mode?: 'bw' | 'color';
  print_sides?: 'single' | 'double';
  copies?: number;
  paper_size?: 'a4' | 'a3' | 'a5';
  printer_name?: string;
  page_range?: string;
  pageRange?: string;
}

export interface DocumentItem {
  itemId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  storagePath?: string;
  colorMode: 'bw' | 'color';
  printSides: 'single' | 'double';
  copies: number;
  paperSize: 'a4' | 'a3' | 'a5';
}

export interface ClaimedPrintJob {
  jobId: string;
  orderId: string;
  orderNumber: string;
  customerName: string;
  printerId?: string | null;
  printerName?: string | null;
  document: DocumentItem;
  printSettings: PrintSettings;
  attempt: number;
}

export interface PrinterInfo {
  name: string;
  isDefault: boolean;
  status: 'Ready' | 'Offline' | 'PaperJam' | 'Error' | 'Unknown';
  driverName?: string;
  portName?: string;
  isCanon: boolean;
}

export interface PrintOptions {
  colorMode: 'bw' | 'color';
  printSides: 'single' | 'double';
  copies: number;
  paperSize: string;
  printerName?: string;
  pageRange?: string;
}

export interface PrintResult {
  success: boolean;
  spoolJobId?: number;
  printerName: string;
  status: 'submitted_to_spooler' | 'completed';
  error?: string;
}
