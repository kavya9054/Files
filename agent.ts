// PK Jan Sewa Printing System: Print Agent Core Daemon
// Manages periodic heartbeat, atomic queue polling, verified downloading, hardware spooler dispatch,
// and honest background Windows Spooler completion monitoring.
// Engineered for Windows 11 with network resilience, exponential backoff, and duplicate print prevention.

import path from 'path';
import type { AgentConfig, ClaimedPrintJob, JobStatus } from './types.js';
import type { PrinterEngine, SpoolerJobStatus } from './printer/types.js';
import { DocumentDownloader } from './downloader.js';
import { SpoolerTracker } from './tracker.js';
import { extractPdfPageRange } from './pageExtractor.js';

export function isTransientNetworkError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  return (
    lower.includes('fetch failed') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('etimedout') ||
    lower.includes('enotfound') ||
    lower.includes('eai_again') ||
    lower.includes('und_err_') ||
    lower.includes('socket hung up') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('abort') ||
    lower.includes('server error (50')
  );
}

/**
 * Validates that a signed download URL is secure:
 * 1. Must be a valid parseable URL.
 * 2. Protocol must be HTTPS (or HTTP only for localhost in testing).
 * 3. Hostname must match the configured Supabase URL hostname or a valid Supabase Storage domain.
 * 4. Pathname must target a valid Supabase Storage endpoint.
 * Never logs the full URL or cryptographic token query parameters.
 */
export function validateSignedUrl(signedUrl: string, configuredSupabaseUrl: string): URL {
  if (!signedUrl || typeof signedUrl !== 'string' || signedUrl.trim().length === 0) {
    throw new Error('Download URL is empty or invalid');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(signedUrl);
  } catch {
    throw new Error('Invalid download URL format received from authorization gateway');
  }

  let configuredUrl: URL;
  try {
    configuredUrl = new URL(configuredSupabaseUrl);
  } catch {
    throw new Error('Invalid configured Supabase URL in agent configuration');
  }

  const isLocal =
    parsedUrl.hostname === 'localhost' ||
    parsedUrl.hostname === '127.0.0.1' ||
    configuredUrl.hostname === 'localhost' ||
    configuredUrl.hostname === '127.0.0.1';

  if (!isLocal && parsedUrl.protocol !== 'https:') {
    throw new Error(
      `Insecure download protocol rejected (${parsedUrl.protocol}); HTTPS is strictly required`
    );
  }

  // Ensure origin/hostname strictly matches configured Supabase instance
  const targetHost = parsedUrl.hostname.toLowerCase();
  const configuredHost = configuredUrl.hostname.toLowerCase();

  // Defense-in-depth: Exact hostname equality required.
  // Rejects wildcards, sibling projects, or arbitrary other .supabase.co subdomains.
  if (targetHost !== configuredHost) {
    throw new Error(
      `Download URL domain mismatch rejected for security: target host "${targetHost}" does not match configured backend host "${configuredHost}"`
    );
  }

  // Ensure path points to a valid storage endpoint
  if (!parsedUrl.pathname.includes('/storage/v1/')) {
    throw new Error('Download URL does not target a valid Supabase Storage endpoint');
  }

  return parsedUrl;
}

export class AgentJobError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AgentJobError';
    this.code = code;
  }
}

export class PrintAgentDaemon {
  private config: AgentConfig;
  private printerEngine: PrinterEngine;
  private downloader: DocumentDownloader;
  private tracker: SpoolerTracker;
  private isRunning = false;
  private isProcessing = false;
  private isOnlineConfirmed = false;
  private consecutivePollFailures = 0;
  private pollTimeout?: NodeJS.Timeout;
  private heartbeatInterval?: NodeJS.Timeout;
  private activeMonitors = new Set<string>();
  private monitorTimeouts = new Map<string, NodeJS.Timeout>();

  constructor(config: AgentConfig, printerEngine: PrinterEngine, tracker?: SpoolerTracker) {
    this.config = config;
    this.printerEngine = printerEngine;
    this.downloader = new DocumentDownloader();
    this.tracker = tracker || new SpoolerTracker();
  }

  public getIsOnline(): boolean {
    return this.isOnlineConfirmed;
  }

  public getIsProcessing(): boolean {
    return this.isProcessing;
  }

  public getTracker(): SpoolerTracker {
    return this.tracker;
  }

  /**
   * Resilient RPC invocation with timeout and exponential backoff retry.
   * Transient network errors (fetch failed, DNS drops, server 502/503) are retried with jitter.
   * Terminal authentication errors (401, 403, revoked agent) fail immediately without useless retries.
   */
  private async callRpcWithRetry(
    rpcName: string,
    params: Record<string, any>,
    maxRetries = 3,
    timeoutMs = 10000
  ): Promise<any> {
    const rpcUrl = `${this.config.supabaseUrl}/rest/v1/rpc/${rpcName}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      apikey: this.config.supabaseAnonKey,
      Authorization: `Bearer ${this.config.supabaseAnonKey}`,
    };

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(rpcUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!res.ok) {
          let errText = '';
          try {
            const errJson = (await res.json()) as any;
            errText = errJson?.message || errJson?.error || JSON.stringify(errJson);
          } catch {
            errText = await res.text();
          }

          const status = res.status;
          // Terminal client errors (400, 401, 403, 404, or revoked) should NOT be retried
          if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
            throw new Error(`RPC ${rpcName} rejected (${status}): ${errText}`);
          }

          // Server errors (500, 502, 503, 504) are transient and eligible for retry
          throw new Error(`RPC ${rpcName} server error (${status}): ${errText}`);
        }

        return await res.json();
      } catch (err: any) {
        lastError = err;

        const errMsg = err.message || '';
        // If the error is terminal authentication or revocation, rethrow immediately
        if (
          errMsg.includes('rejected (4') ||
          errMsg.includes('revoked') ||
          errMsg.includes('invalid credentials') ||
          errMsg.includes('Invalid status transition') ||
          errMsg.includes('check constraint') ||
          errMsg.includes('does not exist')
        ) {
          throw err;
        }

        if (attempt < maxRetries) {
          const backoffMs =
            Math.min(8000, 1000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 500);
          console.warn(
            `[Network Retry] RPC ${rpcName} transient failure (attempt ${attempt}/${maxRetries}): ${err.message}. Retrying in ${backoffMs}ms...`
          );
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
      }
    }

    throw lastError || new Error(`RPC ${rpcName} failed after ${maxRetries} attempts`);
  }

  // Report status transition with backward-compatible schema fallback
  public async reportStatus(
    jobId: string,
    status: JobStatus,
    errorCode?: string,
    errorMessage?: string,
    spoolerJobId?: number
  ): Promise<void> {
    const payload: Record<string, any> = {
      p_agent_id: this.config.agentId,
      p_agent_token: this.config.agentToken,
      p_job_id: jobId,
      p_status: status,
      p_error_code: errorCode || null,
      p_error_message: errorMessage || null,
    };

    if (typeof spoolerJobId === 'number' && spoolerJobId > 0) {
      payload.p_spooler_job_id = spoolerJobId;
    }

    try {
      await this.callRpcWithRetry('report_job_status', payload, 3, 10000);
      return;
    } catch (err: any) {
      const errMsg = err.message || '';

      // Fallback 1: If the RPC rejected due to p_spooler_job_id not existing in older DB RPC definition
      if (
        errMsg.includes('p_spooler_job_id') ||
        errMsg.includes('schema cache') ||
        errMsg.includes('does not exist')
      ) {
        try {
          const fallbackPayload = {
            p_agent_id: this.config.agentId,
            p_agent_token: this.config.agentToken,
            p_job_id: jobId,
            p_status: status,
            p_error_code: errorCode || (spoolerJobId ? `SPOOL_ID:${spoolerJobId}` : null),
            p_error_message: errorMessage || null,
          };
          await this.callRpcWithRetry('report_job_status', fallbackPayload, 3, 10000);
          return;
        } catch (innerErr: any) {
          // If inner error is an invalid status transition, handle below
          err = innerErr;
        }
      }

      // Fallback 2: If the status is not allowed by current database check constraint (unmigrated DB)
      if (
        err.message?.includes('Invalid status transition') ||
        err.message?.includes('check constraint')
      ) {
        let compatibleStatus: JobStatus | null = null;
        if (status === 'spooler_processing') {
          compatibleStatus = 'submitted_to_spooler';
        } else if (status === 'spooler_completed') {
          compatibleStatus = 'completed';
        }

        if (compatibleStatus) {
          try {
            await this.callRpcWithRetry(
              'report_job_status',
              {
                p_agent_id: this.config.agentId,
                p_agent_token: this.config.agentToken,
                p_job_id: jobId,
                p_status: compatibleStatus,
                p_error_code: errorCode || (spoolerJobId ? `SPOOL_ID:${spoolerJobId}` : null),
                p_error_message: errorMessage || null,
              },
              3,
              10000
            );
            return;
          } catch (fallbackErr: any) {
            console.error(
              `Fallback status report ${compatibleStatus} failed for job ${jobId}:`,
              fallbackErr.message
            );
          }
        }
      }

      console.error(`Failed to report status ${status} for job ${jobId}:`, err.message);
    }
  }

  // Send heartbeat with online confirmation
  public async sendHeartbeat(): Promise<boolean> {
    try {
      const printerStatus = await this.printerEngine.checkPrinterStatus(this.config.printerName);
      const agentStatus =
        printerStatus === 'Offline' ? 'offline' : this.isProcessing ? 'busy' : 'online';

      await this.callRpcWithRetry(
        'agent_heartbeat',
        {
          p_agent_id: this.config.agentId,
          p_agent_token: this.config.agentToken,
          p_printer_name: this.config.printerName || null,
          p_status: agentStatus,
        },
        2,
        8000
      );

      if (!this.isOnlineConfirmed) {
        this.isOnlineConfirmed = true;
        console.log(
          `[Online Confirmed] Agent heartbeat acknowledged by server at ${new Date().toLocaleTimeString()}. Agent is ONLINE.`
        );
      }
      return true;
    } catch (err: any) {
      if (this.isOnlineConfirmed) {
        console.warn(
          `[Connection Warning] Heartbeat failed: ${err.message}. Agent status temporarily unconfirmed.`
        );
        this.isOnlineConfirmed = false;
      }
      return false;
    }
  }

  // Poll and process next job
  public async pollAndProcess(): Promise<void> {
    if (!this.isRunning || this.isProcessing) return;

    try {
      const claimResult = await this.callRpcWithRetry(
        'claim_next_print_job',
        {
          p_agent_id: this.config.agentId,
          p_agent_token: this.config.agentToken,
        },
        2,
        8000
      );

      // Successfully reached server
      if (!this.isOnlineConfirmed) {
        this.isOnlineConfirmed = true;
        console.log(`[Network Active] Communication established. Agent is confirmed ONLINE.`);
      }
      this.consecutivePollFailures = 0;

      if (!claimResult || !claimResult.has_job) {
        // No jobs in queue
        return;
      }

      this.isProcessing = true;
      const job: ClaimedPrintJob = {
        jobId: claimResult.job_id,
        orderId: claimResult.order_id,
        orderNumber: claimResult.order_number,
        customerName: claimResult.customer_name || 'Walk-in Customer',
        printerId: claimResult.printer_id || null,
        printerName: claimResult.printer_name || null,
        document: {
          itemId: claimResult.document.item_id,
          fileName: claimResult.document.file_name,
          fileSize: claimResult.document.file_size,
          fileType: claimResult.document.file_type,
          storagePath: claimResult.document.storage_path || claimResult.document.storagePath,
          colorMode: claimResult.document.color_mode || 'bw',
          printSides: claimResult.document.print_sides || 'single',
          copies: claimResult.document.copies || 1,
          paperSize: claimResult.document.paper_size || 'a4',
        },
        printSettings: claimResult.print_settings || {},
        attempt: claimResult.attempt || 1,
      };

      console.log(
        `\n[Claimed Job] Order #${job.orderNumber} | Customer: ${job.customerName} | File: ${job.document.fileName} | Printer: ${job.printerName || job.printSettings?.printer_name || this.config.printerName || 'Default'} (Attempt ${job.attempt})`
      );

      await this.processJob(job);
    } catch (err: any) {
      this.consecutivePollFailures++;

      if (isTransientNetworkError(err)) {
        if (this.consecutivePollFailures === 1 || this.consecutivePollFailures % 10 === 0) {
          console.warn(
            `[Network Standby] Unable to reach print queue: ${err.message}. Retrying with backoff...`
          );
        }
      } else {
        console.error('Error claiming/processing print job:', err.message);
      }
    } finally {
      this.isProcessing = false;
      if (this.isRunning) {
        let nextPollDelay = this.config.pollIntervalMs;
        if (this.consecutivePollFailures > 0) {
          // Exponential backoff capped at 30 seconds
          nextPollDelay = Math.min(
            30000,
            this.config.pollIntervalMs *
              Math.pow(1.5, Math.min(8, this.consecutivePollFailures))
          );
        }
        this.schedulePoll(nextPollDelay);
      }
    }
  }

  /**
   * Resolves the target Windows printer for a job in strict priority order:
   *   1. job.printerName (authoritative claimed column)
   *   2. job.printSettings?.printer_name
   *   3. this.config.printerName (agent default / Canon)
   *   4. 'Canon USB'
   *
   * When a job specifically selects a printer (1 or 2), verifies that the printer
   * exists in the Windows printer list and is not offline before dispatching.
   * Never silently redirects a specifically selected job to Canon.
   */
  public async resolveAndValidateTargetPrinter(job: ClaimedPrintJob): Promise<string> {
    const explicitPrinter =
      (typeof job.printerName === 'string' && job.printerName.trim()) ||
      (typeof job.printSettings?.printer_name === 'string' &&
        job.printSettings.printer_name.trim()) ||
      null;

    if (!explicitPrinter) {
      return this.config.printerName || 'Canon USB';
    }

    const availablePrinters = await this.printerEngine.listPrinters();
    const normalizedTarget = explicitPrinter.toLowerCase();
    const matched = availablePrinters.find(
      (p) => p.name.trim().toLowerCase() === normalizedTarget
    );

    if (!matched) {
      throw new AgentJobError(
        'PRINTER_NOT_FOUND',
        `Selected printer "${explicitPrinter}" was not found on this Windows computer.`
      );
    }

    if (matched.status === 'Offline') {
      throw new AgentJobError(
        'PRINTER_OFFLINE',
        `Selected printer "${matched.name}" is currently offline.`
      );
    }

    const liveStatus = await this.printerEngine.checkPrinterStatus(matched.name);
    if (liveStatus === 'Offline') {
      throw new AgentJobError(
        'PRINTER_OFFLINE',
        `Selected printer "${matched.name}" is currently offline.`
      );
    }

    return matched.name;
  }

  // Process a single job through download, verification, and spooling
  private async processJob(job: ClaimedPrintJob): Promise<void> {
    let localFilePath: string | null = null;
    let extractedFilePath: string | null = null;

    try {
      // 0. Validate target printer availability before downloading/dispatching
      const targetPrinter = await this.resolveAndValidateTargetPrinter(job);

      // 1. Report downloading
      console.log(`[Job ${job.jobId}] Requesting download authorization...`);
      await this.reportStatus(job.jobId, 'downloading');

      let downloadUrl: string | null = null;
      const authHeaders: Record<string, string> = {
        apikey: this.config.supabaseAnonKey,
        Authorization: `Bearer ${this.config.supabaseAnonKey}`,
      };

      // Strategy A: Dedicated Hardware Print Agent Gateway (Authoritative Method)
      // Authenticates with paired agent credentials (x-agent-id & x-agent-token)
      // Insecure unauthenticated fallbacks (Strategy B & C) removed per SEC-01 remediation.
      try {
        const edgeRes = await fetch(
          `${this.config.supabaseUrl}/functions/v1/print-agent/document-url`,
          {
            method: 'POST',
            headers: {
              ...authHeaders,
              'Content-Type': 'application/json',
              'x-agent-id': this.config.agentId,
              'x-agent-token': this.config.agentToken,
            },
            body: JSON.stringify({ job_id: job.jobId }),
            signal: AbortSignal.timeout(10000),
          }
        );

        if (!edgeRes.ok) {
          let errText = '';
          try {
            const errJson = (await edgeRes.json()) as any;
            errText = errJson?.error || errJson?.message || JSON.stringify(errJson);
          } catch {
            errText = await edgeRes.text();
          }
          throw new Error(
            `Authorization gateway rejected request (${edgeRes.status}): ${errText || edgeRes.statusText}`
          );
        }

        const edgeData = (await edgeRes.json()) as any;
        if (!edgeData?.signed_url) {
          throw new Error('Authorization gateway did not return a signed download URL');
        }

        // Validate that the returned signed URL is secure (HTTPS) and strictly matches configured backend origin
        validateSignedUrl(edgeData.signed_url, this.config.supabaseUrl);
        downloadUrl = edgeData.signed_url;
      } catch (authErr: any) {
        console.error(`[Job ${job.jobId}] Download authorization failed:`, authErr.message);
        throw new Error(`Document download authorization failed: ${authErr.message}`);
      }

      if (!downloadUrl) {
        throw new Error(`Unable to resolve authorized document URL for: ${job.document.fileName}`);
      }

      // 2. Download and verify integrity & magic bytes
      console.log(
        `[Job ${job.jobId}] Downloading and verifying magic bytes for: ${job.document.fileName}...`
      );
      localFilePath = await this.downloader.downloadAndVerify(
        downloadUrl,
        job.document.fileType,
        job.document.fileName,
        job.document.fileSize,
        authHeaders
      );

      // 3. Report processing
      console.log(`[Job ${job.jobId}] Verified OK. Preparing hardware spooler dispatch...`);
      await this.reportStatus(job.jobId, 'processing');

      // 3b. Custom Page Range Processing (PDF only)
      let fileToPrint = localFilePath;
      const rawPageRange = job.printSettings?.page_range || job.printSettings?.pageRange;
      const isPdf = Boolean(
        job.document.fileType?.toLowerCase().includes('pdf') ||
        job.document.fileName?.toLowerCase().endsWith('.pdf') ||
        (job.document.storagePath ? job.document.storagePath.toLowerCase().endsWith('.pdf') : false)
      );

      if (isPdf && rawPageRange && rawPageRange.trim().toLowerCase() !== 'all') {
        const spoolDir = path.dirname(localFilePath);
        console.log(
          `[Job ${job.jobId}] Custom page range requested: "${rawPageRange}". Extracting pages with pdf-lib...`
        );
        const extractResult = await extractPdfPageRange(localFilePath, rawPageRange, spoolDir);
        if (extractResult.extracted) {
          extractedFilePath = extractResult.filePath;
          fileToPrint = extractedFilePath;
          console.log(
            `[Job ${job.jobId}] Extracted ${extractResult.pageCount} page(s) [${extractResult.normalizedRange}] to temporary spool file: ${extractedFilePath}`
          );
        } else {
          console.log(
            `[Job ${job.jobId}] Page range "${rawPageRange}" encompasses all document pages. Proceeding with full file.`
          );
        }
      }

      // 4. Dispatch to printer engine using verified target printer
      const printResult = await this.printerEngine.printDocument(fileToPrint, {
        colorMode: job.printSettings?.color_mode || job.document.colorMode,
        printSides: job.printSettings?.print_sides || job.document.printSides,
        copies: job.printSettings?.copies || job.document.copies,
        paperSize: job.printSettings?.paper_size || job.document.paperSize,
        printerName: targetPrinter,
        pageRange: rawPageRange,
      });

      if (!printResult.success) {
        throw new Error(printResult.error || 'Failed to dispatch document to printer');
      }

      const spoolJobId = printResult.spoolJobId;
      const actualPrinter = printResult.printerName || targetPrinter;

      // 5. Save Windows printer name and spooler job ID persistently
      if (spoolJobId && spoolJobId > 0) {
        this.tracker.trackJob({
          jobId: job.jobId,
          orderNumber: job.orderNumber,
          fileName: job.document.fileName,
          spoolJobId,
          printerName: actualPrinter,
          submittedAt: Date.now(),
        });
      }

      console.log(
        `[Job ${job.jobId}] Successfully submitted to Windows Spooler! Spool ID: ${spoolJobId ?? 'N/A'} (Printer: ${actualPrinter})`
      );

      // Report initial submitted_to_spooler (Dashboard: Submitted to printer)
      await this.reportStatus(
        job.jobId,
        'submitted_to_spooler',
        spoolJobId ? `SPOOL_ID:${spoolJobId}` : undefined,
        `Submitted to printer ${actualPrinter} (Spool ID: ${spoolJobId ?? 'N/A'})`,
        spoolJobId
      );

      // 6. Launch non-blocking background monitoring for this specific spooler job
      if (spoolJobId && spoolJobId > 0) {
        this.startBackgroundSpoolerMonitor(job.jobId, actualPrinter, spoolJobId);
      } else {
        // Immediate despool or mock engine completion
        console.log(`[Job ${job.jobId}] Windows spooler completed dispatch without queue retention.`);
        await this.reportStatus(
          job.jobId,
          'spooler_completed',
          undefined,
          `Spooler completed on ${actualPrinter}`,
          undefined
        );
      }
    } catch (err: any) {
      console.error(`[Job ${job.jobId}] Failed:`, err.message);
      const explicitCode = err instanceof AgentJobError ? err.code : undefined;
      const isDownloadError =
        err.message?.includes('Document download authorization failed') ||
        err.message?.includes('download') ||
        err.message?.includes('integrity');
      const isPageRangeError =
        err.message?.includes('page range') ||
        err.message?.includes('page extraction') ||
        err.message?.includes('password-protected');
      await this.reportStatus(
        job.jobId,
        'failed',
        explicitCode ||
          (isPageRangeError
            ? 'PAGE_RANGE_EXTRACTION_ERROR'
            : isDownloadError
            ? 'DOWNLOAD_FAILED'
            : 'PRINT_DISPATCH_ERROR'),
        err.message
      );
    } finally {
      if (localFilePath) {
        this.downloader.cleanupFile(localFilePath);
        console.log(`[Job ${job.jobId}] Local temporary spool file purged.`);
      }
      if (extractedFilePath) {
        this.downloader.cleanupFile(extractedFilePath);
        console.log(`[Job ${job.jobId}] Extracted page-range temporary spool file purged.`);
      }
    }
  }

  /**
   * Non-blocking background Windows Spooler job completion monitor.
   * Continues monitoring the specific Windows spooler job with bounded polling.
   * Detects processing, printing, paused, error, and completed states.
   * Handles jobs that disappear from the Windows queue as spooler completion.
   */
  public startBackgroundSpoolerMonitor(
    jobId: string,
    printerName: string,
    spoolJobId: number,
    initialCheckCount = 0
  ): void {
    if (this.activeMonitors.has(jobId)) {
      return;
    }
    this.activeMonitors.add(jobId);

    const pollIntervalMs = 2000; // 2s bounded polling
    const maxTimeoutMs = 120000; // 2 minutes bounded timeout
    const startTime = Date.now();
    let checkCount = initialCheckCount;
    let lastReportedState: string | null = null;

    console.log(
      `[Spooler Monitor] Monitoring started for Job ${jobId} (Spool ID: ${spoolJobId}) on '${printerName}'...`
    );

    const checkJob = async () => {
      // Clear existing timer entry
      this.monitorTimeouts.delete(jobId);

      if (!this.isRunning) {
        this.activeMonitors.delete(jobId);
        return;
      }

      checkCount++;
      const elapsed = Date.now() - startTime;

      try {
        const status: SpoolerJobStatus = await this.printerEngine.getJobStatus(
          printerName,
          spoolJobId
        );

        this.tracker.updateJob(jobId, {
          lastCheckedAt: Date.now(),
          checkCount,
          lastState: status.state,
        });

        // 1. Spooler completed state: Job disappeared from queue OR explicitly reported complete
        if (status.state === 'not_found' || status.state === 'completed') {
          console.log(
            `[Spooler Monitor] Job ${jobId} (Spool ID: ${spoolJobId}) finished Windows Spooler processing. Windows queue cleared.`
          );
          // Honest reporting: Spooler completed
          await this.reportStatus(
            jobId,
            'spooler_completed',
            `SPOOL_ID:${spoolJobId}`,
            `Spooler completed on ${printerName} (Spool ID: ${spoolJobId})`,
            spoolJobId
          );
          this.tracker.untrackJob(jobId);
          this.activeMonitors.delete(jobId);
          return;
        }

        // 2. Hardware / Spooler Error state
        if (status.state === 'error') {
          const errMsg = status.errorDetails || 'Windows Spooler reported hardware error';
          console.error(
            `[Spooler Monitor] Job ${jobId} (Spool ID: ${spoolJobId}) reported error: ${errMsg}`
          );
          await this.reportStatus(
            jobId,
            'failed',
            'SPOOLER_HARDWARE_ERROR',
            errMsg,
            spoolJobId
          );
          this.tracker.untrackJob(jobId);
          this.activeMonitors.delete(jobId);
          return;
        }

        // 3. Paused state
        if (status.state === 'paused') {
          if (lastReportedState !== 'paused') {
            lastReportedState = 'paused';
            console.warn(
              `[Spooler Monitor] Job ${jobId} (Spool ID: ${spoolJobId}) is PAUSED in Windows Spooler on '${printerName}'.`
            );
            await this.reportStatus(
              jobId,
              'submitted_to_spooler',
              'SPOOLER_PAUSED',
              `Print job is paused in Windows Spooler on ${printerName} (Spool ID: ${spoolJobId})`,
              spoolJobId
            );
          }
        }

        // 4. Actively printing or processing state
        if (status.state === 'printing' || status.state === 'processing') {
          const pagesInfo =
            status.totalPages && status.totalPages > 0
              ? ` (${status.pagesPrinted || 0}/${status.totalPages} pages)`
              : '';
          if (lastReportedState !== status.state) {
            lastReportedState = status.state;
            console.log(
              `[Spooler Monitor] Job ${jobId} (Spool ID: ${spoolJobId}) on '${printerName}': Spooler ${status.state}${pagesInfo}...`
            );
            await this.reportStatus(
              jobId,
              'spooler_processing',
              `SPOOL_ID:${spoolJobId}`,
              `Spooler processing: ${status.state}${pagesInfo} on ${printerName} (Spool ID: ${spoolJobId})`,
              spoolJobId
            );
          }
        }

        // 5. Bounded timeout check
        if (elapsed >= maxTimeoutMs) {
          console.warn(
            `[Spooler Monitor] Job ${jobId} monitoring reached bounded timeout (${maxTimeoutMs / 1000}s). Checking printer health...`
          );
          const printerHealth = await this.printerEngine.checkPrinterStatus(printerName);
          if (
            printerHealth === 'Offline' ||
            printerHealth === 'PaperJam' ||
            printerHealth === 'Error'
          ) {
            await this.reportStatus(
              jobId,
              'failed',
              `PRINTER_${printerHealth.toUpperCase()}`,
              `Printer '${printerName}' is ${printerHealth}. Job stopped in Windows Spooler (Spool ID: ${spoolJobId}).`,
              spoolJobId
            );
          } else {
            // Retain last known status without falsely claiming paper exit or resubmitting
            console.warn(
              `[Spooler Monitor] Retaining last known status for Job ${jobId}. No duplicate submission.`
            );
          }
          this.tracker.untrackJob(jobId);
          this.activeMonitors.delete(jobId);
          return;
        }

        // Schedule next check
        if (this.isRunning) {
          const timer = setTimeout(checkJob, pollIntervalMs);
          this.monitorTimeouts.set(jobId, timer);
        } else {
          this.activeMonitors.delete(jobId);
        }
      } catch (err: any) {
        console.warn(`[Spooler Monitor] Query warning for Job ${jobId}:`, err.message);
        if (elapsed < maxTimeoutMs && this.isRunning) {
          const timer = setTimeout(checkJob, pollIntervalMs * 2);
          this.monitorTimeouts.set(jobId, timer);
        } else {
          this.activeMonitors.delete(jobId);
        }
      }
    };

    const initialTimer = setTimeout(checkJob, 1000);
    this.monitorTimeouts.set(jobId, initialTimer);
  }

  private schedulePoll(delayMs: number): void {
    if (this.pollTimeout) clearTimeout(this.pollTimeout);
    this.pollTimeout = setTimeout(() => {
      this.pollAndProcess();
    }, delayMs);
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    console.log('======================================================');
    console.log(' PK Jan Sewa Printing System - Windows 11 Print Agent');
    console.log('======================================================');
    console.log(`Engine: ${this.printerEngine.name}`);
    console.log(`Agent ID: ${this.config.agentId}`);
    console.log(`Shop ID: ${this.config.shopId}`);

    // Startup cleanup: Purge any abandoned files from prior crashes or restarts
    this.downloader.purgeAbandonedSpoolFiles(0);

    // Resume monitoring for active spooler jobs from prior sessions/restarts
    const activeJobs = this.tracker.load();
    if (activeJobs.length > 0) {
      console.log(
        `[Spooler Tracker] Found ${activeJobs.length} active spooler job(s) from prior session. Resuming monitoring...`
      );
      for (const aj of activeJobs) {
        this.startBackgroundSpoolerMonitor(
          aj.jobId,
          aj.printerName,
          aj.spoolJobId,
          aj.checkCount
        );
      }
    }

    // Printer selection
    const printers = await this.printerEngine.listPrinters();
    console.log(`Detected ${printers.length} printer(s) on this system:`);
    for (const p of printers) {
      const canonBadge = p.isCanon ? ' [CANON USB]' : '';
      const defaultBadge = p.isDefault ? ' (Default)' : '';
      console.log(`  - ${p.name}${canonBadge}${defaultBadge} [${p.status}]`);
    }

    if (!this.config.printerName) {
      const defaultPrinter = await this.printerEngine.getDefaultPrinter();
      this.config.printerName = defaultPrinter || undefined;
    }
    console.log(
      `Active target printer: ${this.config.printerName || 'None (will use system default)'}`
    );

    // Initial heartbeat: Check server connectivity honestly
    console.log('\nVerifying server connectivity and sending initial heartbeat...');
    const initialHeartbeatOk = await this.sendHeartbeat();

    if (!initialHeartbeatOk) {
      console.warn(
        '[Connection Notice] Initial heartbeat unacknowledged (network initializing / server standby).'
      );
      console.warn(
        'Agent daemon is running and will confirm ONLINE automatically when connectivity is established.'
      );
    } else {
      console.log(
        `Agent is confirmed ONLINE and polling queue every ${this.config.pollIntervalMs}ms...`
      );
    }

    // Start periodic heartbeat interval (default 30s)
    this.heartbeatInterval = setInterval(() => {
      this.sendHeartbeat();
    }, this.config.heartbeatIntervalMs || 30000);

    // Start polling loop
    this.schedulePoll(500);
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    this.isOnlineConfirmed = false;
    if (this.pollTimeout) clearTimeout(this.pollTimeout);
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);

    // Clear all active spooler monitor timers
    for (const timer of this.monitorTimeouts.values()) {
      clearTimeout(timer);
    }
    this.monitorTimeouts.clear();
    this.activeMonitors.clear();

    try {
      await this.callRpcWithRetry(
        'agent_heartbeat',
        {
          p_agent_id: this.config.agentId,
          p_agent_token: this.config.agentToken,
          p_printer_name: this.config.printerName || null,
          p_status: 'offline',
        },
        1,
        3000
      );
    } catch {
      // Ignore on shutdown
    }
    console.log('\nPrint agent daemon stopped cleanly.');
  }
}
